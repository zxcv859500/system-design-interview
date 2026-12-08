import { randomBytes, timingSafeEqual } from 'node:crypto';
import { resolve } from 'node:path';
import { createChatGPTAuth } from './chatgpt-auth.mjs';
import { createPlanBridge } from './plan-bridge.mjs';
import { startLanGateway } from './lan-gateway.mjs';
import { startFastApiBackend } from './fastapi-backend.mjs';

const COOKIE = '__seolgye_local';
const random = () => randomBytes(32).toString('base64url');
export const equalSecret = (a, b) => typeof a === 'string' && typeof b === 'string' && Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export function isLoopbackRequest(request, origin) {
  if (!['127.0.0.1', '::ffff:127.0.0.1', '::1'].includes(request.socket.remoteAddress)) return false;
  if (request.headers.host !== new URL(origin).host) return false;
  try { return new URL(request.url, origin).origin === origin; } catch { return false; }
}

function send(response, status, data) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  response.end(JSON.stringify(data));
}
function redirect(response, path) {
  response.writeHead(303, { Location: path, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
  response.end();
}
function removeHeader(request, name) {
  delete request.headers[name];
  for (let i = request.rawHeaders.length - 2; i >= 0; i -= 2) if (request.rawHeaders[i].toLowerCase() === name) request.rawHeaders.splice(i, 2);
}
function setHeader(request, name, value) {
  removeHeader(request, name); request.headers[name] = value; request.rawHeaders.push(name, value);
}

/** @param {{auth:any,bridge:any,origin:string,lanProxySecret?:string,authorizePlan?:(request:any)=>Promise<any>}} options */
export function createLocalPlanMiddleware({ auth, bridge, origin, lanProxySecret, authorizePlan = async () => null }) {
  const sessions = new Map();
  let authorization = null;
  let loginError = null;
  let disconnecting = false;

  return async function handle(request, response, next) {
    if (!isLoopbackRequest(request, origin)) return send(response, 403, { error: '이 컴퓨터의 로컬 주소에서만 접속할 수 있습니다.' });
    const url = new URL(request.url, origin);
    let decodedPath;
    try { decodedPath = decodeURIComponent(url.pathname).replaceAll('\\', '/'); }
    catch { return send(response, 400, { error: '잘못된 요청 경로입니다.' }); }
    const pathname = decodedPath;
    const remote = !!lanProxySecret && equalSecret(request.headers['x-seolgye-lan-proxy'], lanProxySecret);
    removeHeader(request, 'x-seolgye-lan-proxy');
    removeHeader(request, 'x-seolgye-admin');
    request.seolgyeCanManage = false;
    // Vite can serve root and /@fs paths; never expose private state as a static asset.
    if (/(^|\/)\.(local-chatgpt|local-backend|venv|wrangler)(\/|$)/i.test(decodedPath) || /(^|\/)backend(\/|$)/i.test(decodedPath)) return send(response, 403, { error: '로컬 저장소는 브라우저에서 열 수 없습니다.' });
    if (request.headers.origin && request.headers.origin !== origin && pathname !== '/auth/callback') return send(response, 403, { error: '이 앱에서 시작한 요청만 허용합니다.' });
    for (const name of Object.keys(request.headers)) if (name.startsWith('oai-authenticated-user-')) removeHeader(request, name);
    try {
      if (disconnecting && pathname.startsWith('/__local-ai/')) return send(response, 409, { error: { code: 'LOCAL_AUTH_REQUIRED' } });
      if (await bridge.handle(request, response)) return;
      const values = (request.headers.cookie ?? '').split(';').map(s => s.trim()).filter(s => s.startsWith(`${COOKIE}=`)).map(s => s.slice(COOKIE.length + 1));
      let cookie = values.length === 1 ? values[0] : '';
      let session = sessions.get(cookie);
      const privatePath = pathname.startsWith('/api/') || pathname === '/api' || pathname.startsWith('/__plan/') || pathname === '/auth/callback' || ['/docs', '/docs/oauth2-redirect', '/openapi.json'].includes(pathname);
      const crossSite = request.headers['sec-fetch-site'] === 'cross-site';
      if (crossSite && privatePath && pathname !== '/auth/callback') return send(response, 403, { error: '이 앱에서 시작한 요청만 허용합니다.' });
      if (!session && !privatePath && request.method === 'GET') {
        cookie = random(); session = { csrfToken: random() }; sessions.set(cookie, session);
        if (sessions.size > 32) sessions.delete(sessions.keys().next().value);
        response.setHeader('Set-Cookie', `${COOKIE}=${cookie}; HttpOnly; SameSite=Lax; Path=/`);
      }
      if (!session && privatePath) return send(response, 401, { error: '로컬 앱의 시작 화면을 다시 열어 주세요.' });
      if (session) request.seolgyeCanManage = !remote;

      if (pathname.startsWith('/__plan/') || pathname === '/auth/callback') {
        const user = await authorizePlan(request);
        if (!user) return send(response, 401, { error: '관리자 계정으로 로그인해 주세요.' });
        if (user.role !== 'admin' || remote && pathname !== '/__plan/status') return send(response, 403, { error: 'ChatGPT 연결은 서버 컴퓨터의 관리자만 관리할 수 있습니다.' });
      }

      if (pathname === '/auth/callback') {
        if (request.method !== 'GET' || !authorization || authorization.cookie !== cookie || authorization.expires < Date.now() || url.searchParams.getAll('state').length !== 1 || !equalSecret(url.searchParams.get('state'), authorization.state)) return send(response, 400, { error: '로그인 연결이 만료되었습니다. 앱에서 다시 연결해 주세요.' });
        authorization = null;
        try { await auth.complete(url.href); loginError = null; }
        catch (error) { loginError = `ChatGPT 연결을 완료하지 못했습니다${typeof error?.code === 'string' && /^[A-Z_]{1,50}$/.test(error.code) ? ` (${error.code})` : ''}. 다시 연결해 주세요.`; }
        return redirect(response, '/');
      }
      if (pathname === '/__plan/status' && request.method === 'GET') return send(response, 200, { ...await auth.status(), local: true, csrfToken: session.csrfToken, ...(loginError ? { error: loginError } : {}) });
      if (pathname === '/__plan/authorize' && request.method === 'GET') {
        if (!authorization || authorization.cookie !== cookie || authorization.expires < Date.now() || !equalSecret(url.searchParams.get('ticket'), authorization.ticket)) return send(response, 400, { error: '로그인 연결이 만료되었습니다.' });
        const destination = authorization.url;
        authorization.ticket = null;
        return redirect(response, destination);
      }
      if (pathname.startsWith('/__plan/')) {
        if (request.method !== 'POST' || request.headers.origin !== origin || crossSite || !equalSecret(request.headers['x-local-csrf'], session.csrfToken)) return send(response, 403, { error: '앱 화면에서 연결을 시작해 주세요.' });
        if (pathname === '/__plan/connect') {
          if (disconnecting) return send(response, 409, { error: '연결 해제가 끝난 뒤 다시 연결해 주세요.' });
          const destination = await auth.begin();
          const ticket = random(); authorization = { cookie, ticket, url: destination, state: new URL(destination).searchParams.get('state'), expires: Date.now() + 10 * 60_000 }; loginError = null;
          return send(response, 200, { url: `/__plan/authorize?ticket=${ticket}` });
        }
        if (pathname === '/__plan/disconnect') {
          if (disconnecting) return send(response, 409, { error: '연결을 해제하고 있습니다.' });
          disconnecting = true;
          authorization = null; loginError = null;
          try {
            await bridge.cancelAll();
            return send(response, 200, await auth.disconnect());
          } finally { disconnecting = false; }
        }
        return send(response, 404, { error: '요청 경로를 찾을 수 없습니다.' });
      }
      if (privatePath && !['GET', 'HEAD'].includes(request.method) && request.headers.origin !== origin) return send(response, 403, { error: '앱 화면에서 보낸 요청만 허용합니다.' });
      if (pathname === '/signin-with-chatgpt' || pathname === '/signout-with-chatgpt') {
        // Local workspace access is independent of the explicit ChatGPT plan grant.
        const target = new URL(url.searchParams.get('return_to') || '/', origin);
        return redirect(response, target.origin === origin && !target.pathname.startsWith('/__') && !target.pathname.startsWith('/sign') ? target.pathname + target.search : '/');
      }
      if (session) {
        setHeader(request, 'oai-authenticated-user-id', 'local_seedy');
        setHeader(request, 'oai-authenticated-user-email', 'local@localhost');
        setHeader(request, 'oai-authenticated-user-full-name', encodeURIComponent('내 로컬 기록'));
        setHeader(request, 'oai-authenticated-user-full-name-encoding', 'percent-encoded-utf-8');
      }
      next();
    } catch {
      if (!response.headersSent) send(response, 503, { error: '로컬 ChatGPT 연결을 처리하지 못했습니다. 연결 상태를 확인한 뒤 다시 시도해 주세요.' });
      else response.end();
    }
  };
}

/** @param {{secret:string, port?:number, directory:string, lan?:{host:string,netmask:string,accessCode:string}}} options */
export function localChatGPT({ secret, port = 5173, directory, lan }) {
  let backend;
  let gateway;
  let bridge;
  return {
    name: 'local-chatgpt-plan', enforce: 'pre', apply: 'serve',
    async configureServer(server) {
      const origin = `http://127.0.0.1:${port}`;
      if (server.config.server.host !== '127.0.0.1' || server.config.server.port !== port || !server.config.server.strictPort) throw new Error('로컬 플랜 연결은 고정된 127.0.0.1 주소에서만 실행할 수 있습니다.');
      const auth = await createChatGPTAuth({ directory, redirectUri: `${origin}/auth/callback` });
      bridge = await createPlanBridge({ auth, secret, directory: resolve(directory, 'jobs') });
      backend = await startFastApiBackend({ directory: resolve(directory, '..'), bridgeSecret: secret });
      const lanProxySecret = random();
      const handler = createLocalPlanMiddleware({ auth, bridge, origin, lanProxySecret, authorizePlan: backend.userFor });
      server.middlewares.use((req, res, next) => { void handler(req, res, next); });
      server.middlewares.use(backend.middleware);
      const runningBackend = backend;
      server.httpServer?.once('close', () => { void runningBackend.close(); });
      server.httpServer?.once('close', () => { void bridge.close(); });
      if (lan) {
        gateway = await startLanGateway({ ...lan, targetOrigin: origin, port: 5174, proxySecret: lanProxySecret });
        server.httpServer?.once('close', () => { void gateway.close(); });
        server.httpServer?.once('error', () => { void gateway.close(); });
      }
    },
    async closeBundle() {
      await gateway?.close();
      await backend?.close();
      await bridge?.close();
    },
  };
}
