import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { createHmac } from 'node:crypto';
import { createBackendProxy, verifiesBackendProof } from '../scripts/local/fastapi-backend.mjs';

async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}
async function close(server: Server) {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
}
test('FastAPI proxy uses its own credential, strips identity/cookies, and preserves body and status', async () => {
  const received: any[] = [];
  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(chunk);
    received.push({ headers: req.headers, path: req.url, body: Buffer.concat(chunks).toString() });
    res.writeHead(409, { 'content-type': 'application/json', 'set-cookie': 'private=never-forward' });
    res.end('{"error":"version conflict"}');
  });
  const origin = await listen(upstream);
  const proxy = createBackendProxy({ origin, secret: 'server-only-secret' });
  const frontend = createServer((req, res) => proxy(req, res, () => { res.writeHead(404); res.end(); }));
  const base = await listen(frontend);
  try {
    const response = await fetch(`${base}/api/interviews/test`, { method: 'POST', headers: {
      'content-type': 'application/json', cookie: '__seolgye_local=private', authorization: 'Bearer spoof',
      'x-seolgye-backend-secret': 'spoof', 'oai-authenticated-user-id': 'victim',
    }, body: '{"action":"save"}' });
    assert.equal(response.status, 409);
    assert.equal(response.headers.get('x-seolgye-backend'), 'FastAPI');
    assert.equal(response.headers.get('set-cookie'), null);
    assert.deepEqual(await response.json(), { error: 'version conflict' });
    assert.equal(received[0].body, '{"action":"save"}');
    assert.equal(received[0].headers['x-seolgye-backend-secret'], 'server-only-secret');
    for (const name of ['cookie', 'authorization', 'oai-authenticated-user-id']) assert.equal(received[0].headers[name], undefined);
    assert.equal((await fetch(`${base}/history`)).status, 404);
    assert.equal(received.length, 1);
    assert.equal((await fetch(`${base}/docs`)).status, 409);
  } finally { await close(frontend); await close(upstream); }
});
test('FastAPI proxy refuses non-loopback upstreams and never falls back when the backend stops', async () => {
  assert.throws(() => createBackendProxy({ origin: 'https://example.com', secret: 'secret' }));
  const stopped = createServer(); const origin = await listen(stopped); await close(stopped);
  const proxy = createBackendProxy({ origin, secret: 'secret' });
  let fallbacks = 0;
  const frontend = createServer((req, res) => proxy(req, res, () => { fallbacks++; res.end('legacy'); }));
  const base = await listen(frontend);
  try {
    const response = await fetch(`${base}/api/interviews`);
    assert.equal(response.status, 503); assert.equal(fallbacks, 0);
    const body = await response.json() as { error: string };
    assert.match(body.error, /FastAPI/);
  } finally { await close(frontend); }
});
test('readiness requires cryptographic proof instead of accepting another service HTTP 200', () => {
  const challenge = 'a'.repeat(64), secret = 'process-private';
  const proof = createHmac('sha256', secret).update(challenge).digest('hex');
  assert.equal(verifiesBackendProof({proof}, challenge, secret), true);
  for (const body of [{ok:true}, {proof:'ok'}, {proof:'0'.repeat(64)}, null]) assert.equal(verifiesBackendProof(body, challenge, secret), false);
  assert.equal(verifiesBackendProof({proof}, 'b'.repeat(64), secret), false);
});
test('an exited child closes the proxy even if a different server owns the old port', async () => {
  let received = 0;
  const upstream = createServer((_req, res) => { received++; res.end('unrelated service'); });
  const origin = await listen(upstream);
  const proxy = createBackendProxy({origin, secret:'never-send', isAlive:()=>false});
  const frontend = createServer((req,res)=>proxy(req,res,()=>res.end('wrong fallback')));
  const base = await listen(frontend);
  try {
    assert.equal((await fetch(base+'/api/interviews', {method:'POST',body:'private data'})).status,503);
    assert.equal(received,0);
  } finally {await close(frontend);await close(upstream);}
});
test('only the app session cookie crosses the proxy and HTTP headers cannot spoof admin locality',async()=>{
  let captured:any;
  const token='a'.repeat(43);
  const upstream=createServer((req,res)=>{captured=req.headers;res.setHeader('Set-Cookie',[`__seolgye_session=${token}; HttpOnly; SameSite=Lax; Path=/`,'private=hidden']);res.end('{}');});
  const origin=await listen(upstream);
  const proxy=createBackendProxy({origin,secret:'internal-test'});
  const frontend=createServer((req,res)=>proxy(req,res,()=>res.end('unexpected')));
  const base=await listen(frontend);
  try{
    const response=await fetch(base+'/api/auth/session',{headers:{cookie:`__seolgye_session=${token}; __seolgye_local=opaque; other=private`,'x-seolgye-admin':'1'}});
    assert.equal(captured.cookie,`__seolgye_session=${token}`);
    assert.equal(captured['x-seolgye-admin'],'0');
    assert.match(response.headers.get('set-cookie')!,/^__seolgye_session=/);
    assert.ok(!response.headers.get('set-cookie')!.includes('private='));
  }finally{await close(frontend);await close(upstream);}
});
