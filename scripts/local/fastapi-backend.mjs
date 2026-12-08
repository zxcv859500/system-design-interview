import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const BACKEND_ORIGIN = 'http://127.0.0.1:8000';
const SECRET_HEADER = 'x-seolgye-backend-secret';
// Vite reloads its config module; keep ownership across those module instances.
const BACKEND_REGISTRY = Symbol.for('seolgye.fastapi.backends');
const isBackendPath = path => path === '/api' || path.startsWith('/api/') || ['/docs', '/docs/oauth2-redirect', '/openapi.json'].includes(path);

export function verifiesBackendProof(body, challenge, secret) {
  const expected = createHmac('sha256', secret).update(challenge).digest('hex');
  return typeof body?.proof === 'string' && /^[0-9a-f]{64}$/.test(body.proof)
    && timingSafeEqual(Buffer.from(body.proof), Buffer.from(expected));
}

export function createBackendProxy({ origin = BACKEND_ORIGIN, secret, isAlive = () => true, signal = undefined }) {
  const target = new URL(origin);
  if (target.protocol !== 'http:' || target.hostname !== '127.0.0.1' || target.pathname !== '/' || target.search || target.hash || target.username || target.password) throw new Error('FastAPI must use a loopback HTTP origin.');
  if (!secret) throw new Error('FastAPI proxy secret is required.');
  return (request, response, next) => {
    let path;
    try { path = decodeURIComponent(new URL(request.url, 'http://127.0.0.1:5173').pathname); }
    catch { response.writeHead(400); response.end(); return; }
    if (!isBackendPath(path)) return next();
    const fail = () => {
      if (response.headersSent) return response.destroy();
      response.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      response.end(JSON.stringify({ error: 'FastAPI 서버에 연결하지 못했습니다. 로컬 서버를 다시 실행해 주세요.' }));
    };
    if (!isAlive() || signal?.aborted) return fail();
    const headers = { host: target.host, [SECRET_HEADER]: secret, 'x-seolgye-admin': request.seolgyeCanManage === true ? '1' : '0' };
    const cookies = (request.headers.cookie ?? '').split(';').map(part => part.trim()).filter(part => part.startsWith('__seolgye_session='));
    if (cookies.length === 1 && /^__seolgye_session=[A-Za-z0-9_-]{32,128}$/.test(cookies[0])) headers.cookie = cookies[0];
    for (const name of ['accept', 'content-type', 'content-length']) if (request.headers[name]) headers[name] = request.headers[name];
    const upstream = httpRequest(target, { method: request.method, path: request.url, headers, signal });
    upstream.on('error', fail);
    upstream.setTimeout(30_000, () => upstream.destroy());
    upstream.on('response', incoming => {
      const outputHeaders = { 'Cache-Control': 'no-store', 'X-Seolgye-Backend': 'FastAPI' };
      for (const name of ['content-type', 'content-length', 'allow']) if (incoming.headers[name]) outputHeaders[name] = incoming.headers[name];
      const sessionCookies = (incoming.headers['set-cookie'] ?? []).filter(value => value.startsWith('__seolgye_session='));
      if (sessionCookies.length) outputHeaders['set-cookie'] = sessionCookies;
      response.writeHead(incoming.statusCode ?? 502, outputHeaders);
      incoming.on('error', () => response.destroy());
      incoming.pipe(response);
    });
    request.on('aborted', () => upstream.destroy());
    request.on('error', () => upstream.destroy());
    response.on('close', () => upstream.destroy());
    request.pipe(upstream);
  };
}

export async function startFastApiBackend({ directory, bridgeSecret }) {
  const registry = process[BACKEND_REGISTRY] ??= new Map();
  await registry.get(directory)?.close();
  const python = resolve(directory, process.platform === 'win32' ? '.venv/Scripts/python.exe' : '.venv/bin/python');
  if (!existsSync(python)) throw new Error('Python 환경이 없습니다. npm run backend:setup을 먼저 실행해 주세요.');
  const secret = randomBytes(32).toString('base64url');
  const childEnv = { ...process.env, PYTHONUNBUFFERED: '1', PYTHONNOUSERSITE: '1',
    SEOLGYE_BACKEND_SECRET: secret, LOCAL_AI_BRIDGE_SECRET: bridgeSecret,
    LOCAL_AI_BASE_URL: 'http://127.0.0.1:5173/__local-ai/v1' };
  delete childEnv.OPENAI_API_KEY;
  delete childEnv.OPENAI_BASE_URL;
  const child = spawn(python, ['-m', 'uvicorn', 'backend.main:app', '--host', '127.0.0.1', '--port', '8000', '--no-access-log', '--no-proxy-headers'], {
    cwd: directory, env: childEnv, stdio: ['ignore', 'inherit', 'inherit'],
  });
  let ended = false;
  let spawnError;
  const lifetime = new AbortController();
  child.on('error', error => { spawnError = error; lifetime.abort(); });
  child.once('exit', () => { ended = true; lifetime.abort(); });
  const stopOnExit = () => child.kill('SIGTERM');
  process.once('exit', stopOnExit);
  let closing;
  let instance;
  const close = () => closing ??= (async () => {
    process.removeListener('exit', stopOnExit);
    lifetime.abort();
    if (ended || spawnError) return;
    child.kill('SIGTERM');
    await new Promise(resolve => {
      const timeout = setTimeout(() => child.kill('SIGKILL'), 5000);
      timeout.unref();
      child.once('exit', () => { clearTimeout(timeout); resolve(); });
    });
  })().finally(() => { if (registry.get(directory) === instance) registry.delete(directory); });
  try {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (spawnError) throw spawnError;
      if (ended) throw new Error('FastAPI 시작에 실패했습니다. Python 패키지와 8000 포트를 확인해 주세요.');
      try {
        const challenge = randomBytes(32).toString('hex');
        // Verify process identity before sending any credential or interview data to this port.
        const ready = await fetch(`${BACKEND_ORIGIN}/health`, { headers: { 'x-seolgye-health-challenge': challenge }, signal: AbortSignal.timeout(500), redirect: 'error' });
        if (ready.ok && verifiesBackendProof(await ready.json(), challenge, secret) && !ended && !spawnError) {
          const userFor = async request => {
            if (ended || spawnError) return null;
            const cookies = (request.headers.cookie ?? '').split(';').map(part => part.trim()).filter(part => part.startsWith('__seolgye_session='));
            if (cookies.length !== 1 || !/^__seolgye_session=[A-Za-z0-9_-]{32,128}$/.test(cookies[0])) return null;
            try {
              const result = await fetch(`${BACKEND_ORIGIN}/api/auth/session`, {
                headers: { [SECRET_HEADER]: secret, cookie: cookies[0] },
                signal: AbortSignal.timeout(5000), redirect: 'error',
              });
              return result.ok ? (await result.json()).user ?? null : null;
            } catch { return null; }
          };
          instance = { middleware: createBackendProxy({ secret, isAlive: () => !ended && !spawnError, signal: lifetime.signal }), userFor, close };
          registry.set(directory, instance);
          return instance;
        }
      } catch { /* Wait for Uvicorn to bind, without accepting another process's health response. */ }
      await delay(100);
    }
    throw new Error('FastAPI 시작 시간이 초과되었습니다.');
  } catch (error) { await close(); throw error; }
}
