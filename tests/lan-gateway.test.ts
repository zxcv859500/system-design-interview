import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request, type IncomingHttpHeaders, type Server, type IncomingMessage, type ServerResponse } from 'node:http';
import { networkInterfaces } from 'node:os';
import { fileURLToPath } from 'node:url';
import { startLanGateway } from '../scripts/local/lan-gateway.mjs';

const lan = Object.values(networkInterfaces()).flat().find(info => info?.family === 'IPv4' && !info.internal && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(info.address));
const options = { skip: !lan && 'No private IPv4 interface is available' };
const code = 'example-access-code-never-in-url';
type Reply = { status: number; headers: IncomingHttpHeaders; text: string };

async function listen(server: Server, host: string) {
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, host, () => { server.off('error', reject); resolve(); }); });
  return (server.address() as { port: number }).port;
}
async function close(server: Server) {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
}
function call(origin: string, path: string, extras: { method?: string; headers?: Record<string, string>; body?: string | Buffer } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request(origin, { path, method: extras.method ?? 'GET', headers: extras.headers }, res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, text: Buffer.concat(chunks).toString() }));
      res.on('error', reject);
    });
    req.on('error', reject); req.end(extras.body);
  });
}

async function fixture() {
  const received: { path: string; method: string; headers: IncomingHttpHeaders; body: string }[] = [];
  let upstreamOrigin = '';
  const upstream = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    received.push({ path: req.url!, method: req.method!, headers: req.headers, body: Buffer.concat(chunks).toString() });
    const url = new URL(req.url!, upstreamOrigin);
    if (url.searchParams.has('redirect')) {
      const destinations: Record<string, string> = { local: `${upstreamOrigin}/history`, external: 'https://auth.openai.com/authorize?secret=hidden', private: `${upstreamOrigin}/__plan/authorize?ticket=hidden`, encoded: `${upstreamOrigin}/%5f%5fplan/authorize?ticket=hidden` };
      res.writeHead(302, { Location: destinations[url.searchParams.get('redirect')!] }); res.end(); return;
    }
    if (url.pathname === '/') res.setHeader('Set-Cookie', ['__seolgye_local=local-session; HttpOnly; SameSite=Lax; Path=/', 'auth_token=NEVER_FORWARD; HttpOnly; Path=/']);
    res.setHeader('Content-Type', 'application/json');
    if (decodeURIComponent(url.pathname) === '/__plan/status') {
      res.end(JSON.stringify({ local: true, connected: true, planEnabled: true, csrfToken: 'PRIVATE_CSRF', account: { email: 'private@example.com' }, extra: 'PRIVATE_EXTRA' })); return;
    }
    res.end(JSON.stringify({ ok: true, headers: req.headers, body: Buffer.concat(chunks).toString() }));
  });
  upstreamOrigin = `http://127.0.0.1:${await listen(upstream, '127.0.0.1')}`;
  const reservation = createServer();
  const port = await listen(reservation, lan!.address); await close(reservation);
  const gateway = await startLanGateway({ host: lan!.address, netmask: lan!.netmask, port, targetOrigin: upstreamOrigin, accessCode: code, proxySecret: 'trusted-lan-marker' });
  const origin = `http://${lan!.address}:${port}`;
  const get = (path: string, extras?: Parameters<typeof call>[2]) => call(origin, path, extras);
  async function login() {
    const res = await get('/__lan/login', { method: 'POST', headers: { origin, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ code }).toString() });
    assert.equal(res.status, 303);
    assert.match(res.headers['set-cookie']![0], /HttpOnly; SameSite=Strict; Path=\/; Max-Age=43200/);
    return res.headers['set-cookie']![0].split(';')[0];
  }
  return { origin, upstreamOrigin, get, received, login, async close() { await gateway.close(); await close(upstream); } };
}

test('gateway refuses wildcard/public hosts, invalid masks and non-loopback upstreams', async () => {
  for (const override of [{ host: '0.0.0.0' }, { host: '8.8.8.8' }, { host: '127.0.0.1' }, { netmask: '255.0.255.0' }, { targetOrigin: 'http://192.168.1.1:5173' }, { targetOrigin: 'http://user:secret@127.0.0.1:5173' }, { accessCode: 'short' }]) {
    await assert.rejects(startLanGateway({ host: '192.168.1.2', netmask: '255.255.255.0', accessCode: code, ...override }));
  }
});
test('LAN supports account sessions and model choice but cannot manage connections or bootstrap admin',options,async()=>{
  const f=await fixture();
  try{
    const cookie=await f.login();const token='a'.repeat(43);
    const headers={origin:f.origin,cookie:`${cookie}; __seolgye_local=workspace; __seolgye_session=${token}`,'content-type':'application/json','x-seolgye-admin':'1','x-seolgye-lan-proxy':'spoof'};
    for(const path of ['/api/auth/login','/api/auth/register','/api/auth/logout','/api/preferences']){
      assert.equal((await f.get(path,{method:'POST',headers,body:'{}'})).status,200);
      assert.equal(f.received.at(-1)!.headers['x-seolgye-lan-proxy'],'trusted-lan-marker');
      assert.equal(f.received.at(-1)!.headers['x-seolgye-admin'],undefined);
      assert.ok(f.received.at(-1)!.headers.cookie?.includes(`__seolgye_session=${token}`));
    }
    assert.equal((await f.get('/api/models',{headers})).status,200);
    assert.equal((await f.get('/api/auth/session',{headers})).status,200);
    for(const path of ['/api/auth/setup','/api/providers/anthropic','/api/providers/gemini'])
      assert.equal((await f.get(path,{method:'POST',headers,body:'{}'})).status,403);
  }finally{await f.close();}
});

test('only the code page is public; authenticated app requests isolate cookies and owner headers', options, async () => {
  const f = await fixture();
  try {
    const anonymous = await f.get('/');
    assert.equal(anonymous.status, 200); assert.match(anonymous.text, /type="password"/); assert.ok(!anonymous.text.includes(code));
    assert.equal(anonymous.headers['referrer-policy'], 'same-origin');
    assert.equal((await f.get('/api/interviews')).status, 401);
    assert.equal((await f.get('/__plan/status')).status, 401);
    assert.match((await f.get('/@vite/client')).text, /type="password"/);
    assert.equal(f.received.length, 0);
    const cookie = await f.login();
    const home = await f.get('/', { headers: { cookie } });
    assert.equal(home.status, 200); assert.equal(home.headers['set-cookie']?.length, 1);
    assert.equal(home.headers['referrer-policy'], 'same-origin');
    assert.ok(!JSON.stringify(home.headers).includes('NEVER_FORWARD'));
    const workspace = home.headers['set-cookie']![0].split(';')[0];
    const reply = await f.get('/api/interviews', { method: 'POST', headers: {
      origin: f.origin, cookie: `${cookie}; ${workspace}; other=hidden`, 'content-type': 'application/json',
      authorization: 'Bearer hidden', forwarded: 'for=1.2.3.4', 'x-forwarded-host': 'attacker.example', 'x-real-ip': '1.2.3.4', 'oai-authenticated-user-id': 'victim', 'x-local-csrf': 'fake',
    }, body: '{"problemId":"simple-url-shortener"}' });
    assert.equal(reply.status, 200);
    const headers = JSON.parse(reply.text).headers;
    assert.equal(headers.host, new URL(f.upstreamOrigin).host); assert.equal(headers.origin, f.upstreamOrigin);
    assert.equal(headers.cookie, workspace);
    for (const key of ['authorization', 'forwarded', 'x-forwarded-host', 'x-real-ip', 'oai-authenticated-user-id', 'x-local-csrf']) assert.equal(headers[key], undefined);
    assert.equal(f.received.at(-1)?.body, '{"problemId":"simple-url-shortener"}');
  } finally { await f.close(); }
});

test('foreign origins, rebinding hosts and missing mutation origins never reach upstream', options, async () => {
  const f = await fixture();
  try {
    const cookie = await f.login();
    for (const path of ['/', '/api/interviews', '/__plan/status']) {
      assert.equal((await f.get(path, { headers: { cookie, origin: 'https://attacker.example' } })).status, 403);
      assert.equal((await f.get(path, { headers: { cookie, host: 'attacker.example' } })).status, 403);
      assert.equal((await f.get(path, { headers: { cookie, 'sec-fetch-site': 'cross-site' } })).status, 403);
    }
    assert.equal((await f.get('/api/interviews', { method: 'POST', headers: { cookie }, body: '{}' })).status, 403);
    assert.equal((await f.get('/__lan/login', { method: 'POST', headers: { origin: 'https://attacker.example' }, body: `code=${code}` })).status, 403);
    assert.equal((await f.get('http://attacker.example/', { headers: { cookie } })).status, 403);
    assert.equal(f.received.length, 0);
  } finally { await f.close(); }
});

test('private files, OAuth routes and server modules are blocked while required client modules load', options, async () => {
  const f = await fixture();
  try {
    const cookie = await f.login();
    for (const path of ['/__plan/connect', '/__plan/disconnect', '/__plan/authorize', '/auth/callback', '/oauth/authorize', '/__local-ai/v1/responses', '/@fs/tmp/file', '/.env', '/%2elocal-chatgpt/auth.json', '/.wrangler/state/v3/d1/db.sqlite', '/scripts/local/chatgpt-auth.mjs', '/data/problems.server.json', '/data/problems.public.json', '/data/problem-sets.public.json', '/lib/ai.ts', '/app/api/interviews/route.ts', '/app/chatgpt-auth.ts', '/@id/__x00__virtual:vinext-rsc-entry', '/@id/__x00__virtual:vite-rsc/encryption-key', '/%255f%255fplan/connect', '/app/components/../chatgpt-auth.ts', '/app/components%5c..%5cchatgpt-auth.ts']) {
      assert.equal((await f.get(path, { headers: { cookie } })).status, 403, path);
    }
    assert.equal(f.received.length, 0);
    for (const path of ['/@vite/client', '/@react-refresh', '/@id/__x00__vinext:async-hooks-stub', '/@id/__x00__virtual:vite-rsc/entry-browser', '/@id/__x00__virtual:vinext-app-browser-entry', '/node_modules/.vite/deps/react.js?v=abc', '/app/components/catalog.tsx', '/lib/types.ts', '/lib/browser-id.ts', '/app/globals.css', '/lib/api-client.ts', '/lib/problem-types.ts', '/app/components/application-providers.tsx', '/app/components/problem-catalog.tsx']) {
      assert.equal((await f.get(path, { headers: { cookie } })).status, 200, path);
    }
  } finally { await f.close(); }
});

test('status is redacted, safe redirects use LAN origin and OAuth redirects are blocked', options, async () => {
  const f = await fixture();
  try {
    const cookie = await f.login();
    const status = await f.get('/__plan/status', { headers: { cookie } });
    assert.equal(status.headers['referrer-policy'], 'same-origin');
    assert.deepEqual(JSON.parse(status.text), { local: true, remote: true, connected: true, planEnabled: true, csrfToken: 'remote' });
    assert.ok(!status.text.includes('PRIVATE')); assert.ok(!status.text.includes('private@example.com'));
    assert.deepEqual(JSON.parse((await f.get('/%5f%5fplan/status', { headers: { cookie } })).text), JSON.parse(status.text));
    const local = await f.get('/?redirect=local', { headers: { cookie } });
    assert.equal(local.status, 302); assert.equal(local.headers.location, `${f.origin}/history`);
    for (const target of ['external', 'private', 'encoded']) {
      const denied = await f.get(`/?redirect=${target}`, { headers: { cookie } });
      assert.equal(denied.status, 502); assert.ok(!denied.text.includes('hidden')); assert.equal(denied.headers.location, undefined);
    }
  } finally { await f.close(); }
});

test('RSC proxies allow only the five public client shims and preserve their encoded module IDs', options, async () => {
  const f = await fixture();
  const prefix = '/@id/__x00__virtual:vite-rsc/client-in-server-package-proxy/';
  try {
    const cookie = await f.login();
    for (const name of ['slot.js', 'error-boundary.js', 'default-global-error.js', 'layout-segment-context.js', 'app-router-scroll.js']) {
      const path = prefix + encodeURIComponent(fileURLToPath(new URL(`../node_modules/vinext/dist/shims/${name}`, import.meta.url)));
      assert.equal((await f.get(path, { headers: { cookie } })).status, 200, name);
      assert.equal(f.received.at(-1)?.path, path);
    }
    const forwarded = f.received.length;
    for (const file of ['../legacy/cloud/lib/ai.ts', '../scripts/local/chatgpt-auth.mjs', '../node_modules/vinext/dist/server/app-rsc-handler.js']) {
      const path = prefix + encodeURIComponent(fileURLToPath(new URL(file, import.meta.url)));
      assert.equal((await f.get(path, { headers: { cookie } })).status, 403, file);
    }
    assert.equal(f.received.length, forwarded);
  } finally { await f.close(); }
});

test('body limits and logout are enforced before forwarding, and WebSocket upgrades are disabled', options, async () => {
  const f = await fixture();
  try {
    const cookie = await f.login();
    const tooLarge = await f.get('/api/interviews', { method: 'POST', headers: { cookie, origin: f.origin, 'content-length': String(2 * 1024 * 1024 + 1) } });
    assert.equal(tooLarge.status, 413); assert.equal(f.received.length, 0);
    assert.equal((await f.get('/', { headers: { cookie, origin: f.origin, connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-protocol': 'vite-hmr' } })).status, 403);
    const logout = await f.get('/__lan/logout', { method: 'POST', headers: { cookie, origin: f.origin } });
    assert.equal(logout.status, 303); assert.match(logout.headers['set-cookie']![0], /Max-Age=0/);
    assert.equal((await f.get('/api/interviews', { headers: { cookie } })).status, 401);
  } finally { await f.close(); }
});

test('ten failed codes per IP per minute are allowed even when requests race', options, async () => {
  const f = await fixture();
  try {
    const replies = await Promise.all(Array.from({ length: 11 }, () => f.get('/__lan/login', { method: 'POST', headers: { origin: f.origin, 'content-type': 'application/x-www-form-urlencoded' }, body: 'code=wrong' })));
    assert.equal(replies.filter(reply => reply.status === 401).length, 10);
    assert.equal(replies.filter(reply => reply.status === 429).length, 1);
    assert.equal(f.received.length, 0);
  } finally { await f.close(); }
});

test('gateway retains at most 64 sessions and expires them after twelve hours', options, async () => {
  const f = await fixture();
  const originalNow = Date.now;
  try {
    const first = await f.login();
    let last = first;
    for (let i = 0; i < 64; i++) last = await f.login();
    assert.equal((await f.get('/api/interviews', { headers: { cookie: first } })).status, 401);
    assert.equal((await f.get('/api/interviews', { headers: { cookie: last } })).status, 200);
    Date.now = () => originalNow() + 12 * 60 * 60 * 1000 + 1;
    assert.equal((await f.get('/api/interviews', { headers: { cookie: last } })).status, 401);
  } finally { Date.now = originalNow; await f.close(); }
});
