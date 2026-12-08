import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, symlink, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { createChatGPTAuth, ChatGPTAuthError } from '../scripts/local/chatgpt-auth.mjs';

const ISSUER = 'https://auth.openai.com';
const CALLBACK = 'http://127.0.0.1:3131/__plan/callback';
const CLIENT = 'issued-client_test-0123';
const PLAN = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';
const pair = await generateKeyPair('ES256');
const publicKey = { ...await exportJWK(pair.publicKey), kid: 'test-key', alg: 'ES256', use: 'sig' };
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
const hasCode = (code: string) => (error: unknown) => error instanceof ChatGPTAuthError && error.code === code;

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'seolgye-auth-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'credentials');
  const options = {
    subject: 'test-subject', scopes: PLAN, expiresIn: 3600,
    claims: {} as Record<string, unknown>, refreshError: '',
    revokeStatus: 200, maliciousDiscovery: false, invalidSignature: false, authorizationError: '',
  };
  const calls: { url: string; body: URLSearchParams }[] = [];
  let attempt: URL;
  let refreshCount = 0;
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    const body = new URLSearchParams(init?.body as string);
    calls.push({ url, body });
    assert.equal(init?.redirect, 'error');
    assert.ok(init?.signal instanceof AbortSignal);
    if (url.endsWith('/openid-configuration')) return json({
      issuer: ISSUER, authorization_endpoint: `${ISSUER}/api/accounts/authorize`, token_endpoint: `${ISSUER}/api/accounts/oauth/token`,
      jwks_uri: options.maliciousDiscovery ? 'https://evil.invalid/keys' : `${ISSUER}/.well-known/jwks.json`, revocation_endpoint: `${ISSUER}/api/accounts/oauth/revoke`,
    });
    if (url.endsWith('/jwks.json')) return json({ keys: [publicKey] });
    if (url.endsWith('/revoke')) return new Response(null, { status: options.revokeStatus });
    assert.equal(url, `${ISSUER}/api/accounts/oauth/token`);
    assert.equal(body.get('client_id'), CLIENT);
    assert.equal(body.get('resource'), 'https://api.openai.com/v1');
    assert.equal(body.has('client_secret'), false);
    if (body.get('grant_type') === 'refresh_token') {
      refreshCount++;
      assert.equal(body.get('refresh_token'), 'synthetic-refresh-1');
      assert.equal(body.has('scope'), false);
      if (options.refreshError) return json({ error: options.refreshError, error_description: 'SECRET_RAW_PROVIDER_MESSAGE' }, 400);
      await new Promise(resolve => setTimeout(resolve, 10));
      return json({ access_token: 'synthetic-access-2', refresh_token: 'synthetic-refresh-2', token_type: 'Bearer', expires_in: 3600, scope: options.scopes });
    }
    assert.equal(body.get('redirect_uri'), CALLBACK);
    assert.equal(createHash('sha256').update(body.get('code_verifier')!).digest('base64url'), attempt.searchParams.get('code_challenge'));
    if (options.authorizationError === 'network') throw new Error('SECRET_RAW_PROVIDER_MESSAGE');
    if (options.authorizationError) return json({ error: options.authorizationError }, 400);
    const now = Math.floor(Date.now() / 1000);
    const claims = { iss: ISSUER, aud: CLIENT, sub: options.subject, iat: now, exp: now + 3600, nonce: attempt.searchParams.get('nonce'), email: 'test@example.invalid', name: 'Test Account', ...options.claims };
    const key = options.invalidSignature ? (await generateKeyPair('ES256')).privateKey : pair.privateKey;
    const idToken = await new SignJWT(claims).setProtectedHeader({ alg: 'ES256', kid: 'test-key' }).sign(key);
    return json({ id_token: idToken, scope: options.scopes, access_token: 'synthetic-access-1', refresh_token: 'synthetic-refresh-1', token_type: 'Bearer', expires_in: options.expiresIn });
  };
  const auth = await createChatGPTAuth({ directory, redirectUri: CALLBACK, fetchImpl });
  async function begin(client = auth) { attempt = new URL(await client.begin()); return attempt; }
  function callback(params: Record<string, string> = {}) {
    const url = new URL(CALLBACK);
    url.search = new URLSearchParams({ state: attempt.searchParams.get('state')!, code: 'synthetic-code', client_id: CLIENT, ...params }).toString();
    return url.href;
  }
  return { root, directory, auth, options, calls, fetchImpl, begin, callback, refreshCount: () => refreshCount };
}

test('local registration uses fresh PKCE and stable host, validates identity, and protects saved credentials', async t => {
  const f = await fixture(t);
  const first = await f.begin();
  const second = await f.begin();
  assert.equal(second.origin, ISSUER);
  assert.equal(second.searchParams.get('client_id'), 'dynamic_agent_client');
  assert.equal(second.searchParams.get('agent_name_hint'), '설계면접');
  for (const name of ['state', 'nonce', 'code_challenge']) assert.notEqual(first.searchParams.get(name), second.searchParams.get(name));
  assert.equal(first.searchParams.get('ext_agent_host_id'), second.searchParams.get('ext_agent_host_id'));
  assert.match(second.searchParams.get('ext_agent_host_id')!, /^urn:uuid:/);
  await f.auth.complete(f.callback());
  assert.deepEqual(await f.auth.status(), { connected: true, planEnabled: true, account: { email: 'test@example.invalid', name: 'Test Account' } });
  assert.equal(await f.auth.accessToken(), 'synthetic-access-1');
  assert.equal((await stat(f.directory)).mode & 0o777, 0o700);
  assert.equal((await stat(join(f.directory, 'auth.json'))).mode & 0o777, 0o600);
  assert.ok(!JSON.stringify(await f.auth.status()).includes('synthetic-'));
  const resumed = await createChatGPTAuth({ directory: f.directory, redirectUri: CALLBACK, fetchImpl: f.fetchImpl });
  const reauthorize = new URL(await resumed.begin());
  assert.equal(reauthorize.searchParams.get('client_id'), CLIENT);
  assert.equal(reauthorize.searchParams.has('agent_name_hint'), false);
  assert.equal(reauthorize.searchParams.get('ext_agent_host_id'), first.searchParams.get('ext_agent_host_id'));
});

test('callback validates exact route/state, is one-use, and expires after ten minutes', async t => {
  const f = await fixture(t);
  await f.begin();
  await assert.rejects(f.auth.complete(f.callback({ state: 'attacker-state' })), hasCode('INVALID_CALLBACK'));
  await assert.rejects(f.auth.complete(f.callback().replace('/__plan/callback', '/other')), hasCode('INVALID_CALLBACK'));
  await assert.rejects(f.auth.complete(f.callback() + '&state=duplicate'), hasCode('INVALID_CALLBACK'));
  assert.equal(f.calls.length, 0);
  await f.auth.complete(f.callback());
  const count = f.calls.length;
  await assert.rejects(f.auth.complete(f.callback()), hasCode('INVALID_CALLBACK'));
  assert.equal(f.calls.length, count);
  await f.begin();
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 600_001 });
  await assert.rejects(f.auth.complete(f.callback()), hasCode('EXPIRED_ATTEMPT'));
});

test('denied authorization and issued-client substitution never exchange a code', async t => {
  const f = await fixture(t);
  await f.begin();
  await assert.rejects(f.auth.complete(f.callback({ error: 'access_denied' })), hasCode('ACCESS_DENIED'));
  assert.equal(f.calls.length, 0);
  await f.begin();
  await assert.rejects(f.auth.complete(f.callback({ client_id: 'dynamic_agent_client' })), hasCode('INVALID_CALLBACK'));
  assert.equal(f.calls.length, 0);
  await f.begin();
  await f.auth.complete(f.callback());
  const count = f.calls.length;
  await f.begin();
  await assert.rejects(f.auth.complete(f.callback({ client_id: 'oaiapp_attacker' })), hasCode('INVALID_CALLBACK'));
  assert.equal(f.calls.length, count);
});

test('signature, issuer, audience, expiration, nonce, and returning account must validate', async t => {
  const f = await fixture(t);
  for (const claims of [{ iss: 'https://evil.invalid' }, { aud: 'oaiapp_other' }, { exp: 1 }, { nonce: 'wrong' }, { iat: Math.floor(Date.now() / 1000) + 60 }]) {
    f.options.claims = claims;
    await f.begin();
    await assert.rejects(f.auth.complete(f.callback()), hasCode('INVALID_IDENTITY'));
    assert.equal((await f.auth.status()).connected, false);
  }
  f.options.claims = {};
  f.options.invalidSignature = true;
  await f.begin();
  await assert.rejects(f.auth.complete(f.callback()), hasCode('INVALID_IDENTITY'));
  f.options.invalidSignature = false;
  await f.begin();
  await f.auth.complete(f.callback());
  f.options.subject = 'another-account';
  await f.begin();
  await assert.rejects(f.auth.complete(f.callback()), hasCode('ACCOUNT_MISMATCH'));
  assert.equal(await f.auth.accessToken(), 'synthetic-access-1');
});

test('identity-only consent cannot supply inference credentials and can request permission again', async t => {
  const f = await fixture(t);
  f.options.scopes = 'openid profile email';
  await f.begin();
  await f.auth.complete(f.callback());
  assert.equal((await f.auth.status()).connected, true);
  assert.equal((await f.auth.status()).planEnabled, false);
  await assert.rejects(f.auth.accessToken(), hasCode('PLAN_DISABLED'));
  assert.equal((await f.begin()).searchParams.get('prompt'), 'consent');
});

test('concurrent refreshes across instances serialize and atomically retain rotated credentials', async t => {
  const f = await fixture(t);
  f.options.expiresIn = 30;
  await f.begin();
  await f.auth.complete(f.callback());
  // Separate module state bypasses the in-memory queue and exercises the filesystem lock too.
  const isolated = await import(`../scripts/local/chatgpt-auth.mjs?isolated=${Date.now()}`);
  const second = await isolated.createChatGPTAuth({ directory: f.directory, redirectUri: CALLBACK, fetchImpl: f.fetchImpl });
  assert.deepEqual(await Promise.all([f.auth.accessToken(), second.accessToken(), f.auth.accessToken()]), ['synthetic-access-2', 'synthetic-access-2', 'synthetic-access-2']);
  assert.equal(f.refreshCount(), 1);
  const saved = JSON.parse(await readFile(join(f.directory, 'auth.json'), 'utf8'));
  assert.equal(saved.credentials.refreshToken, 'synthetic-refresh-2');
  assert.equal(saved.credentials.accessToken, 'synthetic-access-2');
});

test('issued client hint survives code-exchange failures and restart without becoming a connected identity', async t => {
  const f = await fixture(t);
  f.options.authorizationError = 'network';
  await f.begin();
  await assert.rejects(f.auth.complete(f.callback()), hasCode('AUTH_UNAVAILABLE'));
  const saved = JSON.parse(await readFile(join(f.directory, 'auth.json'), 'utf8'));
  assert.equal(saved.pendingClientId, CLIENT);
  assert.equal(saved.registration, null);
  assert.equal(saved.credentials, null);
  assert.deepEqual(await f.auth.status(), { connected: false, planEnabled: false });
  const resumed = await createChatGPTAuth({ directory: f.directory, redirectUri: CALLBACK, fetchImpl: f.fetchImpl });
  const next = await f.begin(resumed);
  assert.equal(next.searchParams.get('client_id'), CLIENT);
  assert.equal(next.searchParams.has('agent_name_hint'), false);
  f.options.authorizationError = '';
  await resumed.complete(f.callback());
  assert.equal((await resumed.status()).connected, true);
  assert.equal(JSON.parse(await readFile(join(f.directory, 'auth.json'), 'utf8')).pendingClientId, null);
});

test('disconnect invalidates queued and other-instance sign-in attempts before any token exchange', async t => {
  const f = await fixture(t);
  const starting = f.begin();
  const stopping = f.auth.disconnect();
  await Promise.all([starting, stopping]);
  await assert.rejects(f.auth.complete(f.callback()), hasCode('INVALID_CALLBACK'));
  const second = await createChatGPTAuth({ directory: f.directory, redirectUri: CALLBACK, fetchImpl: f.fetchImpl });
  await f.begin(second);
  await f.auth.disconnect();
  await assert.rejects(second.complete(f.callback()), hasCode('INVALID_CALLBACK'));
  assert.equal(f.calls.length, 0);
  assert.equal((await f.auth.status()).connected, false);
});

test('terminal refresh error removes unusable tokens but retains account registration and safe errors', async t => {
  const f = await fixture(t);
  f.options.expiresIn = 30;
  await f.begin();
  await f.auth.complete(f.callback());
  f.options.refreshError = 'refresh_token_reused';
  await assert.rejects(f.auth.accessToken(), error => hasCode('REAUTH_REQUIRED')(error) && !(error as Error).message.includes('SECRET_RAW'));
  assert.equal((await f.auth.status()).connected, false);
  assert.equal((await f.begin()).searchParams.get('client_id'), CLIENT);
  assert.equal((await f.begin()).searchParams.has('id_token_hint'), false);
});

test('disconnect attempts revocation and clears tokens even when remote confirmation fails', async t => {
  const f = await fixture(t);
  await f.begin();
  await f.auth.complete(f.callback());
  const host = (await f.begin()).searchParams.get('ext_agent_host_id');
  f.options.revokeStatus = 503;
  assert.deepEqual(await f.auth.disconnect(), { revoked: false });
  const revokes = f.calls.filter(call => call.url.endsWith('/revoke'));
  assert.equal(revokes.length, 2);
  assert.equal(revokes[0].body.get('token_type_hint'), 'refresh_token');
  await assert.rejects(f.auth.accessToken(), hasCode('NOT_CONNECTED'));
  const reconnect = await f.begin();
  assert.equal(reconnect.searchParams.get('client_id'), CLIENT);
  assert.equal(reconnect.searchParams.get('ext_agent_host_id'), host);
  assert.equal(reconnect.searchParams.has('id_token_hint'), false);
  assert.equal(JSON.parse(await readFile(join(f.directory, 'auth.json'), 'utf8')).credentials, null);
});

test('discovery cannot redirect key or credential requests outside the trusted issuer', async t => {
  const f = await fixture(t);
  f.options.maliciousDiscovery = true;
  await f.begin();
  await assert.rejects(f.auth.complete(f.callback()), hasCode('AUTH_UNAVAILABLE'));
  assert.ok(f.calls.every(call => call.url.startsWith(`${ISSUER}/`)));
  assert.equal((await f.auth.status()).connected, false);
});

test('non-loopback callbacks and symlinked storage are rejected before reading credentials', async t => {
  const f = await fixture(t);
  await assert.rejects(createChatGPTAuth({ directory: f.directory, redirectUri: CALLBACK.replace('127.0.0.1', 'localhost'), fetchImpl: f.fetchImpl }), hasCode('INVALID_CALLBACK'));
  const outside = join(f.root, 'outside');
  await mkdir(outside);
  const linkedDirectory = join(f.root, 'linked');
  await symlink(outside, linkedDirectory);
  await assert.rejects(createChatGPTAuth({ directory: linkedDirectory, redirectUri: CALLBACK, fetchImpl: f.fetchImpl }), hasCode('UNSAFE_STORAGE'));
  const sentinel = join(outside, 'sentinel.json');
  await writeFile(sentinel, 'do-not-read-or-write');
  await rm(join(f.directory, 'auth.json'));
  await symlink(sentinel, join(f.directory, 'auth.json'));
  assert.equal((await f.auth.status()).connected, false);
  await assert.rejects(f.auth.begin(), hasCode('UNSAFE_STORAGE'));
  assert.equal(await readFile(sentinel, 'utf8'), 'do-not-read-or-write');
  assert.equal(f.calls.length, 0);
});
