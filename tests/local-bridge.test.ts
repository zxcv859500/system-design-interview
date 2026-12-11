import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createPlanBridge } from '../scripts/local/plan-bridge.mjs';

const secret = 'bridge-test-secret-is-not-an-oauth-token';
const oauth = 'fake-oauth-token-for-mocked-tests';
const prefix = '/__local-ai/v1/responses';
const modelsPath = '/__local-ai/v1/models';
const modelsUrl = 'https://api.openai.com/v1/models';
const catalogModel = (slug = 'gpt-6-astra', extra = {}) => ({ slug, display_name: slug, visibility: 'list',
  supported_in_api: true, input_modalities: ['text', 'image'], supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }], ...extra });
const validRequest = { model: 'gpt-6-astra', instructions: '한국어로 질문하세요.', input: [{ role: 'user', content: '요구사항을 확인하겠습니다.' }] };
const event = (type: string, fields = {}) => `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`;
const message = (text: string) => [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }];
const complete = (text = '완료') => event('response.completed', { response: { output: message(text), usage: { input_tokens: 12, output_tokens: 7 } } });

function streamed(text: string, byteByByte = false) {
  const encoded = new TextEncoder().encode(text);
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      if (byteByByte) for (const byte of encoded) controller.enqueue(Uint8Array.of(byte));
      else controller.enqueue(encoded);
      controller.close();
    },
  }), { headers: { 'Content-Type': 'text/event-stream' } });
}

async function fixture(accessToken = async () => oauth, modelFetch?: (options?: RequestInit) => Promise<Response>) {
  const directory = await mkdtemp(join(tmpdir(), 'interview-bridge-'));
  const bridge = await createPlanBridge({ auth: { accessToken }, secret, directory,
    fetchImpl: (url: string | URL | Request, options?: RequestInit) => String(url) === modelsUrl
      ? modelFetch ? modelFetch(options) : Promise.resolve(Response.json({ models: [catalogModel()] }))
      : fetch(url, options) });
  const server = createServer((req, res) => {
    void bridge.handle(req, res).then(handled => { if (!handled) { res.writeHead(404); res.end('{}'); } });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  async function call(path = prefix, method = 'POST', data: unknown = validRequest, authorization: string | null = `Bearer ${secret}`) {
    const body = data === undefined ? undefined : JSON.stringify(data);
    return new Promise<{ status: number; data: any }>((resolve, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port, path, method, headers: {
        ...(authorization === null ? {} : { Authorization: authorization }),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }),
      } }, res => {
        const chunks: Buffer[] = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => {
          try { resolve({ status: res.statusCode!, data: JSON.parse(Buffer.concat(chunks).toString()) }); }
          catch (error) { reject(error); }
        });
      });
      req.on('error', reject);
      req.end(body);
    });
  }
  function callEvents(path: string) {
    let connected!: (status:number) => void;
    const opened = new Promise<number>(resolve => { connected = resolve; });
    const completed = new Promise<{ status:number; events:{event:string;data:any}[] }>((resolve, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port, path, method: 'GET', headers: { Authorization: `Bearer ${secret}`, Accept: 'text/event-stream' } }, res => {
        connected(res.statusCode!); let buffer = ''; const events: {event:string;data:any}[] = [];
        res.setEncoding('utf8');
        res.on('data', chunk => {
          buffer += chunk;
          while (buffer.includes('\n\n')) {
            const index = buffer.indexOf('\n\n'), frame = buffer.slice(0, index); buffer = buffer.slice(index + 2);
            const event = frame.split('\n').find(line => line.startsWith('event:'))?.slice(6).trim();
            const data = frame.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trim()).join('\n');
            if (event && data) events.push({ event, data: JSON.parse(data) });
          }
        });
        res.on('end', () => resolve({ status: res.statusCode!, events }));
      });
      req.on('error', reject); req.end();
    });
    return { opened, completed };
  }
  async function terminal(id: string) {
    for (let attempt = 0; attempt < 50; attempt++) {
      const response = await call(`${prefix}/${id}`, 'GET', undefined);
      if (!['queued', 'in_progress'].includes(response.data.status)) return response;
      await new Promise(resolve => setImmediate(resolve));
    }
    throw new Error('Mock response did not complete');
  }
  return { bridge, directory, server, port, call, callEvents, terminal, async close() {
    await bridge.close();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await rm(directory, { recursive: true, force: true });
  } };
}

test('SIWC transformation strips unsupported fields; split UTF-8 and multiline SSE complete durably', async t => {
  let sent: Record<string, any> = {};
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, options?: RequestInit) => {
    assert.equal(String(url), 'https://api.openai.com/v1/responses');
    assert.equal(new Headers(options?.headers).get('authorization'), `Bearer ${oauth}`);
    sent = JSON.parse(String(options?.body));
    const delta = 'event: response.output_text.delta\r\ndata: {"type":"response.output_text.delta",\r\ndata: "delta":"안녕하세요🙂"}\r\n\r\n';
    return streamed(`: heartbeat\r\n\r\n${delta}${complete('안녕하세요🙂')}`, true);
  });
  const f = await fixture();
  try {
    const accepted = await f.call(prefix, 'POST', { ...validRequest, background: true, store: true, stream: false, max_output_tokens: 999,
      temperature: 1, previous_response_id: 'private', metadata: { secret: 'not-forwarded' }, reasoning: { effort: 'medium' }, text: { format: { type: 'text' } } });
    assert.equal(accepted.status, 200);
    assert.equal(accepted.data.status, 'queued');
    assert.match(accepted.data.id, /^resp_local_[0-9a-f-]{36}$/);
    const result = await f.terminal(accepted.data.id);
    assert.equal(result.data.status, 'completed');
    assert.equal(result.data.output[0].content[0].text, '안녕하세요🙂');
    assert.equal(result.data.usage.input_tokens, 12);
    assert.ok(result.data.completed_at > 0);
    assert.deepEqual(Object.keys(sent).sort(), ['input', 'instructions', 'model', 'reasoning', 'store', 'stream', 'text']);
    assert.equal(sent.store, false); assert.equal(sent.stream, true);
    const filename = join(f.directory, `${accepted.data.id}.json`);
    assert.equal((await stat(filename)).mode & 0o777, 0o600);
    assert.equal((await stat(f.directory)).mode & 0o777, 0o700);
    const saved = await readFile(filename, 'utf8');
    assert.equal(saved.includes(oauth), false);
    assert.equal(saved.includes(validRequest.instructions), false);
    assert.equal(JSON.parse(saved).status, 'completed');
  } finally { await f.close(); }
});

test('local bridge relays token deltas to SSE subscribers and replays the current text snapshot', async t => {
  let release: (() => void) | undefined;
  const encoder = new TextEncoder();
  t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(event('response.output_text.delta', { delta: '먼저' })));
      release = () => {
        controller.enqueue(encoder.encode(event('response.output_text.delta', { delta: ' 바로' })));
        controller.enqueue(encoder.encode(complete('먼저 바로')));
        controller.close();
      };
    },
  }), { headers: { 'Content-Type': 'text/event-stream' } }));
  const f = await fixture();
  try {
    const accepted = await f.call();
    while (!release) await new Promise(resolve => setImmediate(resolve));
    const stream = f.callEvents(`${prefix}/${accepted.data.id}/events`);
    assert.equal(await stream.opened, 200);
    release();
    const result = await stream.completed;
    assert.equal(result.status, 200);
    assert.deepEqual(result.events.map(item => item.event), ['snapshot', 'delta', 'complete']);
    assert.equal(result.events[0].data.text, '먼저');
    assert.equal(result.events[1].data.text, ' 바로');
  } finally { await f.close(); }
});

test('only completed is success; interrupted, incomplete and usage-limit streams stay distinct and safe', async t => {
  const cases = [
    { body: event('response.output_text.delta', { delta: '부분 답변' }) + 'data: [DONE]\n\n', status: 'failed', code: 'LOCAL_RESPONSE_INTERRUPTED' },
    { body: event('response.incomplete', { response: {} }), status: 'incomplete', code: 'LOCAL_RESPONSE_INCOMPLETE' },
    { body: event('response.failed', { response: { error: { code: 'subscription_sharing_usage_limit_exceeded', message: oauth } } }), status: 'failed', code: 'subscription_sharing_usage_limit_exceeded' },
    { body: event('error', { code: oauth, message: oauth }), status: 'failed', code: 'LOCAL_PROVIDER_ERROR' },
    { body: 'data: {invalid}\n\n', status: 'failed', code: 'LOCAL_RESPONSE_INVALID' },
  ];
  let body = '';
  t.mock.method(globalThis, 'fetch', async () => streamed(body));
  const f = await fixture();
  try {
    for (const scenario of cases) {
      body = scenario.body;
      const accepted = await f.call();
      const result = await f.terminal(accepted.data.id);
      assert.equal(result.data.status, scenario.status);
      assert.equal(result.data.error.code, scenario.code);
      assert.equal(JSON.stringify(result.data).includes(oauth), false);
    }
  } finally { await f.close(); }
});

test('bridge authorization, auth gating, model syntax, body bound and path validation precede inference', async t => {
  let calls = 0, authCalls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; return streamed(complete()); });
  const f = await fixture(async () => { authCalls++; throw new Error(oauth); });
  try {
    assert.equal((await f.call(prefix, 'POST', validRequest, null)).status, 401);
    assert.equal((await f.call(prefix, 'POST', validRequest, 'Bearer wrong')).status, 401);
    assert.equal(authCalls, 0);
    assert.equal((await f.call(prefix, 'POST', { ...validRequest, model: '../other-model' })).status, 400);
    assert.equal((await f.call(prefix, 'POST', { ...validRequest, instructions: 'x'.repeat(600_001) })).status, 413);
    assert.equal((await f.call(`${prefix}/%2e%2e/secret`, 'GET', undefined)).status, 404);
    assert.equal((await f.call(prefix, 'GET', undefined)).status, 405);
    const denied = await f.call();
    assert.equal(denied.status, 401);
    assert.equal(denied.data.error.code, 'LOCAL_AUTH_REQUIRED');
    assert.equal(JSON.stringify(denied).includes(oauth), false);
    assert.equal(calls, 0);
    assert.deepEqual(await readdir(f.directory), []);
  } finally { await f.close(); }
});

test('three concurrent jobs, cancellation, delete and late upstream completion cannot resurrect a response', async t => {
  const pending: Array<(value: Response) => void> = [];
  t.mock.method(globalThis, 'fetch', () => new Promise<Response>(resolve => pending.push(resolve)));
  const f = await fixture();
  try {
    const accepted = await Promise.all([f.call(), f.call(), f.call()]);
    assert.ok(accepted.every(response => response.status === 200));
    assert.equal((await f.call()).status, 429);
    const first = accepted[0].data.id;
    const cancelled = await f.call(`${prefix}/${first}/cancel`, 'POST', undefined);
    assert.equal(cancelled.data.status, 'cancelled');
    assert.equal((await f.call(`${prefix}/${first}`, 'DELETE', undefined)).data.deleted, true);
    pending.splice(0).forEach(resolve => resolve(streamed(complete('late'))));
    await f.bridge.cancelAll();
    assert.equal((await f.call(`${prefix}/${first}`, 'GET', undefined)).status, 404);
    assert.equal((await readdir(f.directory)).some(name => name.includes(first)), false);
    assert.equal((await f.call(`${prefix}/${accepted[1].data.id}`, 'GET', undefined)).data.status, 'cancelled');
  } finally {
    pending.splice(0).forEach(resolve => resolve(streamed(complete())));
    await f.close();
  }
});

test('restart makes pending files explicitly failed while completed files remain collectable', async t => {
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('Must not infer while loading'); });
  const f = await fixture();
  try {
    const pendingId = `resp_local_${randomUUID()}`, completedId = `resp_local_${randomUUID()}`;
    const base = { object: 'response', created_at: 1, completed_at: null, output: [], usage: { input_tokens: 0, output_tokens: 0 }, error: null };
    await writeFile(join(f.directory, `${pendingId}.json`), JSON.stringify({ ...base, id: pendingId, status: 'in_progress' }), { mode: 0o600 });
    await writeFile(join(f.directory, `${completedId}.json`), JSON.stringify({ ...base, id: completedId, status: 'completed', completed_at: 2, output: message('보관된 결과') }), { mode: 0o600 });
    const interrupted = await f.call(`${prefix}/${pendingId}`, 'GET', undefined);
    assert.equal(interrupted.data.status, 'failed');
    assert.equal(interrupted.data.error.code, 'LOCAL_PROCESS_RESTARTED');
    assert.equal(JSON.parse(await readFile(join(f.directory, `${pendingId}.json`), 'utf8')).error.code, 'LOCAL_PROCESS_RESTARTED');
    const done = await f.call(`${prefix}/${completedId}`, 'GET', undefined);
    assert.equal(done.data.status, 'completed');
    assert.equal(done.data.output[0].content[0].text, '보관된 결과');
  } finally { await f.close(); }
});

test('output cap and ten-minute timeout are terminal errors', async t => {
  let hang = false;
  t.mock.method(globalThis, 'fetch', async () => hang
    ? new Response(new ReadableStream(), { headers: { 'Content-Type': 'text/event-stream' } })
    : streamed(complete('x'.repeat(100_001))));
  const f = await fixture();
  try {
    const accepted = await f.call();
    assert.equal((await f.terminal(accepted.data.id)).data.error.code, 'LOCAL_OUTPUT_TOO_LARGE');
    hang = true;
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const waiting = await f.call();
    t.mock.timers.tick(10 * 60_000);
    const timeout = await f.terminal(waiting.data.id);
    assert.equal(timeout.data.status, 'failed');
    assert.equal(timeout.data.error.code, 'LOCAL_TIMEOUT');
    t.mock.timers.reset();
  } finally { t.mock.timers.reset(); await f.close(); }
});

test('disconnect cancels an auth-in-flight request and reconnect can start new work', async t => {
  let release: ((token: string) => void) | undefined;
  let first = true, fetches = 0;
  t.mock.method(globalThis, 'fetch', async () => { fetches++; return streamed(complete()); });
  const f = await fixture(() => {
    if (first) { first = false; return new Promise<string>(resolve => { release = resolve; }); }
    return Promise.resolve(oauth);
  });
  try {
    const starting = f.call();
    while (!release) await new Promise(resolve => setImmediate(resolve));
    await f.bridge.cancelAll();
    release(oauth);
    assert.equal((await starting).data.error.code, 'LOCAL_CANCELLED');
    assert.equal(fetches, 0);
    const accepted = await f.call();
    assert.equal((await f.terminal(accepted.data.id)).data.status, 'completed');
    await f.bridge.close();
    assert.equal((await f.call()).status, 503);
  } finally { release?.(oauth); await f.close(); }
});

test('a slow request body cannot enter after cancelAll has completed', async t => {
  let fetches = 0, authCalls = 0;
  t.mock.method(globalThis, 'fetch', async () => { fetches++; return streamed(complete()); });
  const f = await fixture(async () => { authCalls++; return oauth; });
  const body = JSON.stringify(validRequest);
  const received = once(f.server, 'request');
  let req: ReturnType<typeof httpRequest> | undefined;
  const response = new Promise<{ status: number; data: any }>((resolve, reject) => {
    req = httpRequest({ host: '127.0.0.1', port: f.port, path: prefix, method: 'POST', headers: {
      Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body),
    } }, res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        try { resolve({ status: res.statusCode!, data: JSON.parse(Buffer.concat(chunks).toString()) }); }
        catch (error) { reject(error); }
      });
    });
    req.on('error', reject);
    req.write(body.slice(0, 10));
  });
  try {
    await received;
    await f.bridge.cancelAll();
    req!.end(body.slice(10));
    const rejected = await response;
    assert.equal(rejected.status, 409);
    assert.equal(rejected.data.error.code, 'LOCAL_CANCELLED');
    assert.equal(authCalls, 0);
    assert.equal(fetches, 0);
    assert.deepEqual(await readdir(f.directory), []);
  } finally { req?.destroy(); await f.close(); }
});

test('a 70,000-character Korean prompt fits the bridge byte limit', async t => {
  const instructions = '한'.repeat(70_000);
  let forwarded = '';
  t.mock.method(globalThis, 'fetch', async (_url: string | URL | Request, options?: RequestInit) => {
    forwarded = JSON.parse(String(options?.body)).instructions;
    return streamed(complete());
  });
  const f = await fixture();
  try {
    assert.ok(Buffer.byteLength(instructions, 'utf8') > 200_000);
    const accepted = await f.call(prefix, 'POST', { ...validRequest, instructions });
    assert.equal(accepted.status, 200);
    assert.equal((await f.terminal(accepted.data.id)).data.status, 'completed');
    assert.equal(forwarded, instructions);
  } finally { await f.close(); }
});

test('SIWC streams without content-type keep deltas when completed output is empty, but still require completion', async t => {
  const text = '요구사항을 먼저 확인해 주세요.';
  const partial = event('response.output_text.delta', { delta: text }) + event('response.output_text.done', { text });
  let body = partial + event('response.completed', { response: { status: 'completed', output: [], usage: { input_tokens: 19, output_tokens: 11 } } });
  t.mock.method(globalThis, 'fetch', async () => new Response(streamed(body).body));
  const f = await fixture();
  try {
    const accepted = await f.call();
    const completed = await f.terminal(accepted.data.id);
    assert.equal(completed.data.status, 'completed');
    assert.equal(completed.data.output[0].content[0].text, text);
    assert.equal(completed.data.usage.output_tokens, 11);
    body = partial;
    const interrupted = await f.call();
    const result = await f.terminal(interrupted.data.id);
    assert.equal(result.data.status, 'failed');
    assert.equal(result.data.error.code, 'LOCAL_RESPONSE_INTERRUPTED');
    assert.equal(result.data.output[0].content[0].text, text);
  } finally { await f.close(); }
});

test('official SIWC access error codes survive without their provider messages', async t => {
  const codes = ['subscription_sharing_unsupported_capability', 'subscription_sharing_route_not_supported',
    'subscription_sharing_invalid_user', 'subscription_sharing_user_unavailable',
    'chatpass_v2_scope_not_authorized', 'chatpass_v2_invalid_authorization_context'];
  let code = '';
  t.mock.method(globalThis, 'fetch', async () => streamed(event('response.failed', { response: { error: { code, message: oauth } } })));
  const f = await fixture();
  try {
    for (code of codes) {
      const accepted = await f.call();
      const failed = await f.terminal(accepted.data.id);
      assert.equal(failed.data.status, 'failed');
      assert.equal(failed.data.error.code, code);
      assert.equal(JSON.stringify(failed.data).includes(oauth), false);
    }
  } finally { await f.close(); }
});

test('authenticated catalog exposes only visible text models and sanitized metadata', async () => {
  let calls = 0;
  const f = await fixture(async () => oauth, async options => {
    calls++;
    assert.equal(options?.method, 'GET');
    assert.equal(options?.redirect, 'error');
    assert.equal(new Headers(options?.headers).get('authorization'), `Bearer ${oauth}`);
    return Response.json({ models: [
      catalogModel('gpt-6.2-sol', { display_name: 'GPT-6.2 Sol\u0000', supported_reasoning_levels: [{ effort: 'high' }, { effort: 'high' }, { effort: 'secret' }], base_instructions: oauth }),
      catalogModel('gpt-6-astra'), catalogModel('gpt-6-astra'),
      catalogModel('hidden-model', { visibility: 'hidden' }),
      catalogModel('gpt-image-1'), catalogModel('gpt-realtime'),
      catalogModel('no-text', { input_modalities: ['audio'] }),
      catalogModel('no-text-output', { output_modalities: ['audio'] }),
      catalogModel('no-api', { supported_in_api: false }),
      catalogModel('no-schema', { supports_json_schema: false }),
      catalogModel('../invalid'),
    ] });
  });
  try {
    assert.equal((await f.call(modelsPath, 'GET', undefined, null)).status, 401);
    assert.equal((await f.call(modelsPath, 'POST', undefined)).status, 405);
    assert.equal(calls, 0);
    const catalog = await f.call(modelsPath, 'GET', undefined);
    assert.equal(catalog.status, 200);
    assert.deepEqual(catalog.data, { connected: true, models: [
      { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', reasoningEfforts: ['high'] },
      { id: 'gpt-6-astra', name: 'gpt-6-astra', reasoningEfforts: ['low', 'medium', 'high'] },
    ] });
    assert.equal(JSON.stringify(catalog).includes(oauth), false);
    assert.deepEqual(await readdir(f.directory), []);
  } finally { await f.close(); }
});

test('inference uses advertised model and only supported reasoning effort', async t => {
  const sent: Array<Record<string, any>> = [];
  t.mock.method(globalThis, 'fetch', async (_url: string | URL | Request, options?: RequestInit) => {
    sent.push(JSON.parse(String(options?.body)));
    return streamed(complete());
  });
  const f = await fixture(async () => oauth, async () => Response.json({ models: [
    catalogModel('gpt-6.2-sol', { supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }] }),
    catalogModel('text-only', { supported_reasoning_levels: [] }),
  ] }));
  try {
    const denied = await f.call(prefix, 'POST', { ...validRequest, model: 'gpt-6-astra' });
    assert.equal(denied.status, 400);
    assert.equal(denied.data.error.code, 'LOCAL_MODEL_NOT_AVAILABLE');
    assert.equal(sent.length, 0);
    const accepted = await f.call(prefix, 'POST', { ...validRequest, model: 'gpt-6.2-sol', reasoning: { effort: 'high', unsupported: 'private' }, max_output_tokens: 2000 });
    assert.equal((await f.terminal(accepted.data.id)).data.status, 'completed');
    assert.equal(sent[0].model, 'gpt-6.2-sol');
    assert.deepEqual(sent[0].reasoning, { effort: 'medium' });
    assert.equal('max_output_tokens' in sent[0], false);
    const noReasoning = await f.call(prefix, 'POST', { ...validRequest, model: 'text-only', reasoning: { effort: 'high' } });
    assert.equal((await f.terminal(noReasoning.data.id)).data.status, 'completed');
    assert.equal('reasoning' in sent[1], false);
  } finally { await f.close(); }
});

test('catalog cache expires in five minutes and is isolated across auth changes and disconnect', async t => {
  let token = oauth, calls = 0, now = 1_000;
  t.mock.method(Date, 'now', () => now);
  const f = await fixture(async () => token, async () => { calls++; return Response.json({ models: [catalogModel()] }); });
  try {
    await f.call(modelsPath, 'GET', undefined);
    now += 299_999;
    await f.call(modelsPath, 'GET', undefined);
    assert.equal(calls, 1);
    now++;
    await f.call(modelsPath, 'GET', undefined);
    assert.equal(calls, 2);
    token = 'different-account-token';
    await f.call(modelsPath, 'GET', undefined);
    assert.equal(calls, 3);
    await f.bridge.cancelAll();
    await f.call(modelsPath, 'GET', undefined);
    assert.equal(calls, 4);
  } finally { await f.close(); }
});

test('unavailable catalog falls back only to known Astra, but missing auth never does', async t => {
  let sends = 0;
  t.mock.method(globalThis, 'fetch', async () => { sends++; return streamed(complete()); });
  const f = await fixture(async () => oauth, async () => { throw new Error(oauth); });
  try {
    const catalog = await f.call(modelsPath, 'GET', undefined);
    assert.equal(catalog.data.connected, true);
    assert.equal(catalog.data.error, 'LOCAL_MODELS_UNAVAILABLE');
    assert.deepEqual(catalog.data.models.map((model: {id: string}) => model.id), ['gpt-6-astra']);
    assert.match(catalog.data.models[0].name, /목록 조회 실패/);
    assert.equal(JSON.stringify(catalog).includes(oauth), false);
    assert.equal((await f.call(prefix, 'POST', { ...validRequest, model: 'gpt-6.2-sol' })).status, 400);
    const accepted = await f.call();
    assert.equal((await f.terminal(accepted.data.id)).data.status, 'completed');
    assert.equal(sends, 1);
  } finally { await f.close(); }
  for (const failure of ['credentials', 'upstream']) {
    const disconnected = await fixture(async () => { if (failure === 'credentials') throw new Error(oauth); return oauth; },
      async () => new Response(oauth, { status: 401 }));
    try {
      assert.deepEqual((await disconnected.call(modelsPath, 'GET', undefined)).data,
        { connected: false, models: [], error: 'LOCAL_AUTH_REQUIRED' });
      assert.equal((await disconnected.call()).status, 401);
    } finally { await disconnected.close(); }
  }
});

test('valid empty catalog does not invent a legacy model', async () => {
  const f = await fixture(async () => oauth, async () => Response.json({ models: [] }));
  try {
    assert.deepEqual((await f.call(modelsPath, 'GET', undefined)).data, { connected: true, models: [] });
    assert.equal((await f.call()).data.error.code, 'LOCAL_MODEL_NOT_AVAILABLE');
  } finally { await f.close(); }
});

test('disconnect invalidates a catalog request before inference can launch', async t => {
  let release: ((value: Response) => void) | undefined, sends = 0;
  t.mock.method(globalThis, 'fetch', async () => { sends++; return streamed(complete()); });
  const f = await fixture(async () => oauth, () => new Promise(resolve => { release = resolve; }));
  try {
    const starting = f.call();
    while (!release) await new Promise(resolve => setImmediate(resolve));
    await f.bridge.cancelAll();
    release(Response.json({ models: [catalogModel()] }));
    assert.equal((await starting).data.error.code, 'LOCAL_CANCELLED');
    assert.equal(sends, 0);
    assert.deepEqual(await readdir(f.directory), []);
  } finally { release?.(Response.json({ models: [] })); await f.close(); }
});
