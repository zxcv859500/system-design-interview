import { createServer, request as httpRequest } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { isIPv4 } from 'node:net';
import { fileURLToPath } from 'node:url';

const GATEWAY_COOKIE = '__seolgye_lan';
const WORKSPACE_COOKIE = '__seolgye_local';
const MAX_BODY = 2 * 1024 * 1024;
const SESSION_MS = 12 * 60 * 60 * 1000;
const HOP_HEADERS = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade'];
const SAFE_REQUEST_HEADERS = new Set(['accept', 'accept-language', 'accept-encoding', 'content-type', 'content-length', 'user-agent', 'range', 'if-range', 'if-none-match', 'if-modified-since', 'cache-control', 'rsc', 'next-router-state-tree', 'next-router-prefetch', 'next-url']);
const CLIENT_PROXY_PREFIX = '/@id/__x00__virtual:vite-rsc/client-in-server-package-proxy/';
const CLIENT_PROXY_FILES = new Set(['slot.js', 'error-boundary.js', 'default-global-error.js', 'layout-segment-context.js', 'app-router-scroll.js'].map(name => fileURLToPath(new URL(`../../node_modules/vinext/dist/shims/${name}`, import.meta.url))));
const equal = (a, b) => typeof a === 'string' && Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const ipv4Number = value => value.split('.').reduce((n, octet) => (n * 256 + Number(octet)) >>> 0, 0);
const privateIPv4 = value => isIPv4(value) && (value.startsWith('10.') || value.startsWith('192.168.') || (value.startsWith('172.') && Number(value.split('.')[1]) >= 16 && Number(value.split('.')[1]) <= 31));

function cookieValue(header, name) {
  const values = (header ?? '').split(';').map(part => part.trim()).filter(part => part.startsWith(`${name}=`)).map(part => part.slice(name.length + 1));
  return values.length === 1 && /^[A-Za-z0-9_-]{1,200}$/.test(values[0]) ? values[0] : '';
}

function send(response, status, data) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...(status === 413 ? { Connection: 'close' } : {}) });
  response.end(JSON.stringify({ error: data }));
}

function loginPage(response, status = 200, message = '') {
  response.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'same-origin',
    'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  });
  response.end(`<!doctype html><html lang="ko"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>설계 — LAN 접속</title><style>body{font:16px system-ui;background:#f7f6f2;color:#252525;max-width:420px;margin:12vh auto;padding:24px}input,button{box-sizing:border-box;width:100%;padding:13px;margin-top:12px;font:inherit}button{background:#242d29;color:white;border:0;border-radius:7px}p{line-height:1.6;color:#555}</style><h1>설계에 접속하기</h1><p>서버 컴퓨터에 표시된 접속 코드를 입력하세요. ChatGPT 연결 설정은 서버 컴퓨터에서 관리합니다.</p>${message ? `<p role="alert">${message}</p>` : ''}<form method="post" action="/__lan/login"><label for="code">접속 코드</label><input id="code" name="code" type="password" required autocomplete="off" maxlength="200" autofocus><button type="submit">접속</button></form></html>`);
}

function redirect(response, cookie) {
  response.writeHead(303, { Location: '/', 'Cache-Control': 'no-store', ...(cookie ? { 'Set-Cookie': cookie } : {}) });
  response.end();
}

async function readBody(request) {
  if (Number(request.headers['content-length']) > MAX_BODY) throw Object.assign(new Error('body'), { status: 413 });
  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_BODY) throw Object.assign(new Error('body'), { status: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function strippedHeaders(headers) {
  const result = { ...headers };
  for (const name of [...HOP_HEADERS, ...(headers.connection ?? '').split(',').map(value => value.trim().toLowerCase())]) delete result[name];
  return result;
}

function requestHeaders(request, target, proxySecret) {
  const clean = strippedHeaders(request.headers);
  const headers = {};
  for (const [name, value] of Object.entries(clean)) if (SAFE_REQUEST_HEADERS.has(name)) headers[name] = value;
  headers.host = target.host;
  headers.origin = target.origin;
  if (proxySecret) headers['x-seolgye-lan-proxy'] = proxySecret;
  const workspace = cookieValue(request.headers.cookie, WORKSPACE_COOKIE);
  const appSession = cookieValue(request.headers.cookie, '__seolgye_session');
  const cookies = [workspace && `${WORKSPACE_COOKIE}=${workspace}`, appSession && `__seolgye_session=${appSession}`].filter(Boolean);
  if (cookies.length) headers.cookie = cookies.join('; ');
  return headers;
}

function responseHeaders(headers, target, origin) {
  const clean = strippedHeaders(headers);
  delete clean['set-cookie'];
  delete clean['access-control-allow-origin'];
  delete clean['access-control-allow-credentials'];
  const cookies = (headers['set-cookie'] ?? []).filter(value => value.startsWith(`${WORKSPACE_COOKIE}=`) || value.startsWith('__seolgye_session='));
  if (cookies.length) clean['set-cookie'] = cookies.map(value => value.replace(/;\s*Domain=[^;]*/ig, '').replace(/;\s*SameSite=[^;]*/ig, '') + '; SameSite=Strict');
  if (clean.location) {
    const destination = new URL(clean.location, target);
    const path = decodeURIComponent(destination.pathname);
    if (![target.origin, origin].includes(destination.origin) || /[\\\0%]/.test(path) || !allowedPath(new URL(path, origin), 'GET')) throw new Error('redirect');
    clean.location = origin + destination.pathname + destination.search + destination.hash;
  }
  clean['referrer-policy'] = 'same-origin';
  return clean;
}

function forbiddenPath(path) {
  return /(?:^|\/)(?:\.(?!vite(?:\/|$))[^/]*|@fs|scripts|db|drizzle|worker)(?:\/|$)/i.test(path)
    || /(?:^|\/)(?:auth|oauth|signin-with-chatgpt|signout-with-chatgpt|__local-ai)(?:\/|$)/i.test(path)
    || path.startsWith('/__plan/') && path !== '/__plan/status'
    || /(?:^|\/)[^/]*\.(?:server\.json|sqlite(?:3)?|db|pem|key|crt)(?:\/|$)/i.test(path);
}

function allowedPath(url, method) {
  const path = decodeURIComponent(url.pathname);
  // Application accounts are separate from the host-only provider OAuth routes.
  if (path === '/api/auth/session') return method === 'GET';
  if (/^\/api\/auth\/(?:login|register|logout)$/.test(path)) return method === 'POST';
  if (forbiddenPath(path)) return false;
  if (path === '/__plan/status') return method === 'GET';
  if (path === '/api/models') return method === 'GET';
  if (path === '/api/preferences') return method === 'POST';
  if (/^\/api\/(?:problems|interviews(?:\/[A-Za-z0-9-]+)?)\/?$/.test(path)) return ['GET', 'POST', 'PATCH', 'DELETE'].includes(method);
  if (!['GET', 'HEAD'].includes(method)) return false;
  if (path.startsWith(CLIENT_PROXY_PREFIX)) return CLIENT_PROXY_FILES.has(path.slice(CLIENT_PROXY_PREFIX.length));
  if (/^\/(?:history\/?|problems\/[A-Za-z0-9-]+\/?|interviews\/[A-Za-z0-9-]+(?:\/report)?\/?)?$/.test(path)) return true;
  if (['/@vite/client', '/@vite/env', '/@react-refresh', '/@id/__x00__vinext:async-hooks-stub', '/favicon.svg', '/app/globals.css', '/lib/types.ts', '/lib/utils.ts', '/lib/browser-id.ts', '/lib/api-client.ts', '/lib/problem-types.ts'].includes(path)) return true;
  if (/^\/(?:app\/components|components)\/[A-Za-z0-9_/-]+\.(?:tsx?|css)$/.test(path)) return true;
  if (path.startsWith('/node_modules/')) return true;
  // Only browser virtual modules are public; RSC server entry and encryption-key modules are not.
  return /^\/@id\/(?:__x00__)?virtual:(?:vinext-(?:client-entry|app-browser-entry|app-capabilities|react-canary)|vite-rsc\/(?:entry-browser|client-references(?:\/[A-Za-z0-9_-]+)*|client-package-proxy\/[A-Za-z0-9_@/.-]+|reference-validation|css|remove-duplicate-server-css))$/.test(path);
}

/** @param {{host:string,netmask:string,port?:number,targetOrigin?:string,accessCode:string,proxySecret?:string}} options */
export async function startLanGateway({ host, netmask, port = 5174, targetOrigin = 'http://127.0.0.1:5173', accessCode, proxySecret = undefined }) {
  const target = new URL(targetOrigin);
  const mask = isIPv4(netmask) ? ipv4Number(netmask) : 0;
  const inverse = (~mask) >>> 0;
  if (!privateIPv4(host) || !mask || (inverse & (inverse + 1)) !== 0 || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('LAN gateway requires a private IPv4 address, netmask and port.');
  if (target.protocol !== 'http:' || target.hostname !== '127.0.0.1' || target.pathname !== '/' || target.search || target.hash || target.username || target.password) throw new Error('LAN gateway target must be a loopback HTTP origin.');
  if (typeof accessCode !== 'string' || accessCode.length < 16 || accessCode.length > 200) throw new Error('LAN access code must contain at least 16 characters.');
  const origin = `http://${host}:${port}`;
  const sessions = new Map();
  const failures = new Map();
  const sockets = new Set();
  let closing = false;

  function validatedURL(request) {
    const peer = request.socket.remoteAddress?.replace(/^::ffff:/, '');
    if (closing || !(peer === '::1' || isIPv4(peer ?? '') && (peer.startsWith('127.') || ((ipv4Number(peer) & mask) === (ipv4Number(host) & mask))))) throw new Error('peer');
    if (request.headers.host !== `${host}:${port}` || request.headers.origin && request.headers.origin !== origin || request.headers['sec-fetch-site'] === 'cross-site') throw new Error('origin');
    if (!['GET', 'HEAD'].includes(request.method) && request.headers.origin !== origin) throw new Error('origin');
    if (!request.url?.startsWith('/') || request.url.startsWith('//') || request.url.includes('\\')) throw new Error('path');
    const decoded = decodeURIComponent(request.url.split('?')[0]);
    if (/[\\\0%]/.test(decoded) || decoded.split('/').some(part => part === '.' || part === '..') || decoded.startsWith('//')) throw new Error('path');
    // Validate decoded paths, but preserve Vite's encoded module IDs when forwarding.
    return new URL(request.url, origin);
  }

  function sessionFor(request) {
    const now = Date.now();
    for (const [key, session] of sessions) if (session.expires <= now) sessions.delete(key);
    return sessions.get(cookieValue(request.headers.cookie, GATEWAY_COOKIE));
  }

  async function proxy(request, response, url, body) {
    const upstream = httpRequest(target, { method: request.method, path: url.pathname + url.search, headers: requestHeaders(request, target, proxySecret) });
    response.once('close', () => upstream.destroy());
    upstream.on('error', () => { if (!response.headersSent) send(response, 502, '서버 컴퓨터의 앱에 연결하지 못했습니다.'); else response.destroy(); });
    upstream.setTimeout(120_000, () => upstream.destroy());
    upstream.on('response', async incoming => {
      try {
        const headers = responseHeaders(incoming.headers, target, origin);
        if (decodeURIComponent(url.pathname) === '/__plan/status') {
          const chunks = []; let size = 0;
          for await (const chunk of incoming) { size += chunk.length; if (size > 64_000) throw new Error('status'); chunks.push(chunk); }
          const data = JSON.parse(Buffer.concat(chunks).toString());
          if (incoming.statusCode !== 200 || typeof data.connected !== 'boolean' || typeof data.planEnabled !== 'boolean') throw new Error('status');
          const safe = JSON.stringify({ local: true, remote: true, connected: data.connected, planEnabled: data.planEnabled, csrfToken: 'remote' });
          delete headers['content-encoding']; delete headers['content-length']; delete headers.etag;
          response.writeHead(200, { ...headers, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          response.end(safe);
        } else {
          response.writeHead(incoming.statusCode ?? 502, headers);
          incoming.on('error', () => response.destroy());
          incoming.pipe(response);
        }
      } catch { incoming.destroy(); if (!response.headersSent) send(response, 502, '원격에서 사용할 수 없는 서버 응답입니다.'); else response.destroy(); }
    });
    upstream.end(body);
  }

  const server = createServer(async (request, response) => {
    let url;
    try { url = validatedURL(request); } catch { return send(response, 403, '이 LAN 주소에서 보낸 요청만 허용합니다.'); }
    const pathname = decodeURIComponent(url.pathname);
    try {
      if (pathname === '/__lan/login') {
        if (request.method === 'GET') return loginPage(response);
        if (request.method !== 'POST') return send(response, 405, 'POST 요청이 필요합니다.');
        if (!request.headers['content-type']?.startsWith('application/x-www-form-urlencoded')) return send(response, 415, '접속 화면에서 코드를 입력해 주세요.');
        const peer = request.socket.remoteAddress;
        const now = Date.now();
        for (const [key, value] of failures) if (value.until <= now) failures.delete(key);
        if ((failures.get(peer)?.count ?? 0) >= 10) return loginPage(response, 429, '접속 시도가 많습니다. 잠시 후 다시 시도해 주세요.');
        const form = new URLSearchParams((await readBody(request)).toString());
        const failed = failures.get(peer) ?? { count: 0, until: Date.now() + 60_000 };
        if (failed.count >= 10) return loginPage(response, 429, '접속 시도가 많습니다. 잠시 후 다시 시도해 주세요.');
        if (form.getAll('code').length !== 1 || !equal(form.get('code'), accessCode)) {
          failed.count++; failures.set(peer, failed);
          return loginPage(response, 401, '접속 코드를 확인해 주세요.');
        }
        failures.delete(peer); sessionFor(request);
        const previous = cookieValue(request.headers.cookie, GATEWAY_COOKIE);
        if (previous) sessions.delete(previous);
        if (sessions.size >= 64) sessions.delete(sessions.keys().next().value);
        const id = randomBytes(32).toString('base64url');
        sessions.set(id, { expires: Date.now() + SESSION_MS });
        return redirect(response, `${GATEWAY_COOKIE}=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}`);
      }
      if (!sessionFor(request)) return pathname.startsWith('/api') || pathname.startsWith('/__') ? send(response, 401, 'LAN 접속 코드가 필요합니다.') : loginPage(response);
      if (pathname === '/__lan/logout' && request.method === 'POST') {
        sessions.delete(cookieValue(request.headers.cookie, GATEWAY_COOKIE));
        return redirect(response, `${GATEWAY_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
      }
      if (!allowedPath(url, request.method)) return send(response, 403, '이 경로는 서버 컴퓨터에서만 사용할 수 있습니다.');
      await proxy(request, response, url, await readBody(request));
    } catch (error) { if (!response.headersSent) send(response, error?.status === 413 ? 413 : 400, '요청 본문을 처리하지 못했습니다.'); else response.destroy(); }
  });

  server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;
  // Remote users need the app, not Vite's development command channel.
  server.on('upgrade', (_request, socket) => socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'));
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, () => { server.off('error', reject); resolve(); }); });
  return { async close() { if (closing) return; closing = true; sessions.clear(); failures.clear(); for (const socket of sockets) socket.destroy(); await new Promise(resolve => server.close(resolve)); } };
}
