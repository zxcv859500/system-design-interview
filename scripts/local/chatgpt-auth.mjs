import { constants } from 'node:fs';
import { chmod, lstat, mkdir, open, rename, unlink } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createLocalJWKSet, jwtVerify } from 'jose';

const ISSUER = 'https://auth.openai.com';
const AUTHORIZE = `${ISSUER}/api/accounts/authorize`;
const TOKEN = `${ISSUER}/api/accounts/oauth/token`;
const RESOURCE = 'https://api.openai.com/v1';
const SCOPES = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';
const PLAN_SCOPE = 'chatgpt.tokens.use.direct';
const INITIAL_CLIENT = 'dynamic_agent_client';
const queues = new Map();
const messages = {
  INVALID_CALLBACK: '로그인 응답을 확인할 수 없습니다. 다시 연결해 주세요.',
  EXPIRED_ATTEMPT: '로그인 요청이 만료되었습니다. 다시 연결해 주세요.',
  ACCESS_DENIED: 'ChatGPT 연결 승인이 취소되었습니다.',
  INVALID_IDENTITY: 'ChatGPT 계정의 서명 또는 계정 정보를 확인할 수 없습니다.',
  ACCOUNT_MISMATCH: '기존에 연결한 ChatGPT 계정으로 다시 로그인해 주세요.',
  NOT_CONNECTED: '먼저 ChatGPT 계정을 연결해 주세요.',
  PLAN_DISABLED: 'ChatGPT 플랜 사용 권한을 승인한 뒤 다시 시도해 주세요.',
  REAUTH_REQUIRED: 'ChatGPT 연결이 만료되었습니다. 다시 연결해 주세요.',
  AUTH_UNAVAILABLE: 'ChatGPT 인증 서버에 연결하지 못했습니다. 잠시 후 다시 시도해 주세요.',
  INVALID_CLIENT: 'ChatGPT 앱 등록 정보를 확인할 수 없습니다. 연결 설정을 확인해 주세요.',
  AUTH_BUSY: '다른 인증 작업이 진행 중입니다. 계속되면 로컬 서버를 종료하고 남은 auth.lock 파일을 확인해 주세요.',
  UNSAFE_STORAGE: '로컬 인증 저장소의 소유자, 권한 또는 파일 상태를 확인해 주세요.',
};

export class ChatGPTAuthError extends Error {
  constructor(code) { super(messages[code] ?? messages.AUTH_UNAVAILABLE); this.name = 'ChatGPTAuthError'; this.code = code; }
}
const fail = code => { throw new ChatGPTAuthError(code); };
const validString = value => typeof value === 'string' && value.length > 0 && value.length <= 65_536;
const issuedClient = value => typeof value === 'string' && value !== INITIAL_CLIENT && /^[A-Za-z0-9_-]{1,256}$/.test(value);
const same = (a, b) => typeof a === 'string' && typeof b === 'string' && Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const owned = stat => typeof process.getuid !== 'function' || stat.uid === process.getuid();
const safeError = error => error instanceof ChatGPTAuthError ? error : new ChatGPTAuthError('UNSAFE_STORAGE');

/** @param {{directory: string, redirectUri: string, fetchImpl?: typeof fetch}} options */
export async function createChatGPTAuth({ directory, redirectUri, fetchImpl = fetch }) {
  let callback;
  try { callback = new URL(redirectUri); } catch { fail('INVALID_CALLBACK'); }
  if (callback.protocol !== 'http:' || callback.hostname !== '127.0.0.1' || !callback.port || callback.username || callback.password || callback.search || callback.hash) fail('INVALID_CALLBACK');
  directory = resolve(directory);
  const statePath = join(directory, 'auth.json');
  const lockPath = join(directory, 'auth.lock');
  let pending = null;
  let metadata = null;
  let keys = null;
  let keysAt = 0;

  async function checkDirectory() {
    const stat = await lstat(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink() || !owned(stat) || (stat.mode & 0o077)) fail('UNSAFE_STORAGE');
  }
  async function readState() {
    await checkDirectory();
    let file;
    try {
      file = await open(statePath, constants.O_RDONLY | constants.O_NOFOLLOW);
      const stat = await file.stat();
      if (!stat.isFile() || stat.nlink !== 1 || !owned(stat) || (stat.mode & 0o077) || stat.size > 200_000) fail('UNSAFE_STORAGE');
      const state = JSON.parse(await file.readFile('utf8'));
      if (state.version !== 1 || !/^urn:uuid:[0-9a-f-]{36}$/.test(state.hostId)) fail('UNSAFE_STORAGE');
      const r = state.registration;
      const c = state.credentials;
      if (state.pendingClientId != null && !issuedClient(state.pendingClientId)) fail('UNSAFE_STORAGE');
      if (state.generation != null && (!Number.isSafeInteger(state.generation) || state.generation < 0)) fail('UNSAFE_STORAGE');
      if (r && (!issuedClient(r.clientId) || r.issuer !== ISSUER || !validString(r.subject))) fail('UNSAFE_STORAGE');
      if (c && (!r || !Array.isArray(c.scopes) || !c.scopes.every(s => typeof s === 'string') || !Number.isFinite(c.expiresAt) || !validString(c.idToken) || (c.accessToken !== null && !validString(c.accessToken)) || (c.refreshToken !== null && !validString(c.refreshToken)))) fail('UNSAFE_STORAGE');
      return state;
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw safeError(error);
    } finally { await file?.close().catch(() => {}); }
  }
  async function writeState(state) {
    await checkDirectory();
    try {
      const stat = await lstat(statePath);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || !owned(stat)) fail('UNSAFE_STORAGE');
    } catch (error) { if (error.code !== 'ENOENT') throw safeError(error); }
    const temporary = join(directory, `.auth-${randomUUID()}.tmp`);
    let file;
    try {
      file = await open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
      await file.writeFile(JSON.stringify(state), 'utf8');
      await file.sync();
      await file.close();
      file = null;
      await rename(temporary, statePath);
    } catch (error) { throw safeError(error); }
    finally { await file?.close().catch(() => {}); await unlink(temporary).catch(() => {}); }
  }
  async function locked(operation) {
    const prior = queues.get(directory) ?? Promise.resolve();
    let release;
    const gate = new Promise(resolveGate => { release = resolveGate; });
    queues.set(directory, gate);
    await prior;
    let lock;
    try {
      await checkDirectory();
      const deadline = Date.now() + 20_000;
      while (!lock) {
        try { lock = await open(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600); }
        catch (error) {
          if (error.code !== 'EEXIST') throw safeError(error);
          let stat;
          try { stat = await lstat(lockPath); }
          catch (error) { if (error.code === 'ENOENT') continue; throw error; }
          if (!stat.isFile() || stat.isSymbolicLink() || !owned(stat) || (stat.mode & 0o077)) fail('UNSAFE_STORAGE');
          // A crash leaves a fail-closed lock; never steal a rotating-token operation from another process.
          if (Date.now() >= deadline) fail('AUTH_BUSY');
          await delay(50);
        }
      }
      await lock.writeFile(String(process.pid));
      return await operation();
    } catch (error) { throw safeError(error); }
    finally {
      if (lock) { await lock.close().catch(() => {}); await unlink(lockPath).catch(() => {}); }
      release();
      if (queues.get(directory) === gate) queues.delete(directory);
    }
  }
  async function request(url, init = {}) {
    try { return await fetchImpl(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(15_000) }); }
    catch { fail('AUTH_UNAVAILABLE'); }
  }
  async function json(response) {
    try {
      const body = await response.text();
      if (body.length > 200_000) fail('AUTH_UNAVAILABLE');
      const parsed = JSON.parse(body);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) fail('AUTH_UNAVAILABLE');
      return parsed;
    } catch { fail('AUTH_UNAVAILABLE'); }
  }
  function trustedEndpoint(value) {
    try {
      const url = new URL(value);
      if (url.origin !== ISSUER || url.username || url.password || url.hash || url.search) fail('AUTH_UNAVAILABLE');
      return url.href;
    } catch { fail('AUTH_UNAVAILABLE'); }
  }
  async function discovery() {
    if (metadata) return metadata;
    const response = await request(`${ISSUER}/.well-known/openid-configuration`);
    if (!response.ok) fail('AUTH_UNAVAILABLE');
    const data = await json(response);
    if (data.issuer !== ISSUER || data.authorization_endpoint !== AUTHORIZE || data.token_endpoint !== TOKEN) fail('AUTH_UNAVAILABLE');
    metadata = { jwksUri: trustedEndpoint(data.jwks_uri), revoke: trustedEndpoint(data.revocation_endpoint) };
    return metadata;
  }
  async function verifyIdentity(idToken, clientId, nonce) {
    const { jwksUri } = await discovery();
    async function loadKeys() {
      const response = await request(jwksUri);
      if (!response.ok) fail('AUTH_UNAVAILABLE');
      try { keys = createLocalJWKSet(await json(response)); }
      catch { fail('AUTH_UNAVAILABLE'); }
      keysAt = Date.now();
    }
    if (!keys || Date.now() - keysAt > 3_600_000) await loadKeys();
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const { payload } = await jwtVerify(idToken, keys, { issuer: ISSUER, audience: clientId, algorithms: ['RS256', 'ES256'], requiredClaims: ['sub', 'exp', 'iat'], clockTolerance: 5 });
        if (!validString(payload.sub) || typeof payload.iat !== 'number' || payload.iat > Date.now() / 1000 + 5 || (nonce !== undefined && !same(payload.nonce, nonce)) || (Array.isArray(payload.aud) && payload.aud.length > 1 && payload.azp !== clientId) || (payload.azp !== undefined && payload.azp !== clientId)) fail('INVALID_IDENTITY');
        return payload;
      } catch (error) {
        if (attempt === 0 && error.code === 'ERR_JWKS_NO_MATCHING_KEY') { await loadKeys(); continue; }
        fail('INVALID_IDENTITY');
      }
    }
  }
  async function exchange(values) {
    const response = await request(TOKEN, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(values) });
    const data = await json(response);
    if (!response.ok) {
      const code = typeof data.error === 'string' ? data.error : data.error?.code;
      if (['invalid_grant', 'invalid_refresh_token', 'token_expired', 'refresh_token_expired', 'refresh_token_invalidated', 'refresh_token_reused'].includes(code)) fail('REAUTH_REQUIRED');
      if (code === 'invalid_client') fail('INVALID_CLIENT');
      fail('AUTH_UNAVAILABLE');
    }
    return data;
  }
  function credentials(data, old = null) {
    const scopes = typeof data.scope === 'string' ? data.scope.split(/\s+/).filter(Boolean) : old?.scopes;
    if (!Array.isArray(scopes)) fail('INVALID_IDENTITY');
    const plan = scopes.includes(PLAN_SCOPE);
    const accessToken = data.access_token ?? null;
    const refreshToken = data.refresh_token ?? null;
    if (plan && (!validString(accessToken) || !validString(refreshToken) || String(data.token_type).toLowerCase() !== 'bearer' || !Number.isFinite(data.expires_in) || data.expires_in <= 0)) fail('INVALID_IDENTITY');
    const idToken = data.id_token ?? old?.idToken;
    if (!validString(idToken)) fail('INVALID_IDENTITY');
    return { accessToken, refreshToken, idToken, scopes, expiresAt: Date.now() + (Number.isFinite(data.expires_in) ? data.expires_in * 1000 : 0) };
  }
  function account(registration) {
    return { ...(typeof registration?.email === 'string' ? { email: registration.email } : {}), ...(typeof registration?.name === 'string' ? { name: registration.name } : {}) };
  }

  try {
    try { await mkdir(directory, { mode: 0o700 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    const directoryStat = await lstat(directory);
    if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink() || !owned(directoryStat)) fail('UNSAFE_STORAGE');
    await chmod(directory, 0o700);
  } catch (error) { throw safeError(error); }
  await locked(async () => {
    if (!await readState()) await writeState({ version: 1, hostId: `urn:uuid:${randomUUID()}`, generation: 0, registration: null, pendingClientId: null, credentials: null });
  });

  return {
    async status() {
      try {
        const state = await readState();
        const connected = Boolean(state?.registration && state.credentials);
        return { connected, planEnabled: connected && state.credentials.scopes.includes(PLAN_SCOPE), ...(state?.registration ? { account: account(state.registration) } : {}) };
      } catch (error) { return { connected: false, planEnabled: false, error: safeError(error).message }; }
    },
    async begin() {
      return locked(async () => {
        const state = await readState();
        if (!state) fail('UNSAFE_STORAGE');
        const random = () => randomBytes(32).toString('base64url');
        const clientId = state.registration?.clientId ?? state.pendingClientId ?? INITIAL_CLIENT;
        pending = { state: random(), nonce: random(), verifier: random(), expiresAt: Date.now() + 600_000, clientId, subject: state.registration?.subject ?? null, generation: state.generation ?? 0 };
        const url = new URL(AUTHORIZE);
        url.search = new URLSearchParams({ client_id: clientId, ext_agent_host_id: state.hostId, response_type: 'code', redirect_uri: redirectUri, scope: SCOPES, resource: RESOURCE, state: pending.state, nonce: pending.nonce, code_challenge_method: 'S256', code_challenge: createHash('sha256').update(pending.verifier).digest('base64url') }).toString();
        if (clientId === INITIAL_CLIENT) url.searchParams.set('agent_name_hint', '설계면접');
        if (state.registration?.email) url.searchParams.set('login_hint', state.registration.email);
        if (state.credentials?.idToken) url.searchParams.set('id_token_hint', state.credentials.idToken);
        if (state.credentials && !state.credentials.scopes.includes(PLAN_SCOPE)) url.searchParams.set('prompt', 'consent');
        return url.href;
      });
    },
    async complete(callbackURL) {
      let received;
      try { received = new URL(callbackURL); } catch { fail('INVALID_CALLBACK'); }
      const attempt = pending;
      const params = received.searchParams;
      if (!attempt || received.origin !== callback.origin || received.pathname !== callback.pathname || received.username || received.password || received.hash || ['state', 'code', 'client_id', 'error'].some(key => params.getAll(key).length > 1) || !same(params.get('state'), attempt.state)) fail('INVALID_CALLBACK');
      pending = null;
      if (Date.now() >= attempt.expiresAt) fail('EXPIRED_ATTEMPT');
      if (params.has('error')) fail(params.get('error') === 'access_denied' ? 'ACCESS_DENIED' : 'INVALID_CALLBACK');
      const clientId = params.get('client_id') ?? attempt.clientId;
      if (!issuedClient(clientId) || (attempt.clientId !== INITIAL_CLIENT && attempt.clientId !== clientId) || !validString(params.get('code'))) fail('INVALID_CALLBACK');
      await locked(async () => {
        const state = await readState();
        if (state && (state.generation ?? 0) !== attempt.generation) fail('INVALID_CALLBACK');
        if (!state || (state.registration && (state.registration.clientId !== clientId || state.registration.subject !== attempt.subject))) fail('ACCOUNT_MISMATCH');
        if (!state.registration) {
          if (state.pendingClientId && state.pendingClientId !== clientId) fail('ACCOUNT_MISMATCH');
          // This is only a registration hint: identity and connection remain untrusted until JWT verification.
          state.pendingClientId = clientId;
          await writeState(state);
        }
        const data = await exchange({ grant_type: 'authorization_code', client_id: clientId, code: params.get('code'), code_verifier: attempt.verifier, redirect_uri: redirectUri, resource: RESOURCE });
        if (!validString(data.id_token)) fail('INVALID_IDENTITY');
        const identity = await verifyIdentity(data.id_token, clientId, attempt.nonce);
        if (state.registration && state.registration.subject !== identity.sub) fail('ACCOUNT_MISMATCH');
        const next = credentials(data);
        state.registration = { clientId, issuer: ISSUER, subject: identity.sub, ...account(identity) };
        state.credentials = next;
        state.pendingClientId = null;
        await writeState(state);
      });
    },
    async accessToken() {
      return locked(async () => {
        const state = await readState();
        if (!state?.credentials || !state.registration) fail('NOT_CONNECTED');
        if (!state.credentials.scopes.includes(PLAN_SCOPE)) fail('PLAN_DISABLED');
        if (state.credentials.expiresAt > Date.now() + 60_000) return state.credentials.accessToken;
        let data;
        try { data = await exchange({ grant_type: 'refresh_token', client_id: state.registration.clientId, refresh_token: state.credentials.refreshToken, resource: RESOURCE }); }
        catch (error) {
          if (error.code === 'REAUTH_REQUIRED') { state.credentials = null; await writeState(state); }
          throw error;
        }
        if (data.id_token) {
          const identity = await verifyIdentity(data.id_token, state.registration.clientId);
          if (identity.sub !== state.registration.subject) fail('ACCOUNT_MISMATCH');
        }
        state.credentials = credentials(data, state.credentials);
        await writeState(state);
        if (!state.credentials.scopes.includes(PLAN_SCOPE)) fail('PLAN_DISABLED');
        return state.credentials.accessToken;
      });
    },
    async disconnect() {
      return locked(async () => {
        pending = null;
        const state = await readState();
        if (!state) fail('UNSAFE_STORAGE');
        let revoked = !state.credentials?.refreshToken;
        if (state.credentials?.refreshToken) {
          try {
            const { revoke } = await discovery();
            for (let attempt = 0; attempt < 2; attempt++) {
              try {
                const response = await request(revoke, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: state.credentials.refreshToken, token_type_hint: 'refresh_token', client_id: state.registration.clientId }) });
                revoked = response.status === 200;
                if (revoked || response.status < 500) break;
              } catch { /* Clear locally even when remote revocation cannot be confirmed. */ }
              if (attempt === 0) await delay(200);
            }
          } catch { /* The caller receives revoked:false and can link to ChatGPT settings. */ }
        }
        state.credentials = null;
        state.generation = (state.generation ?? 0) + 1;
        await writeState(state);
        return { revoked };
      });
    },
  };
}
