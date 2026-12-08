import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildResponseRequest, submitResponse, retrieveResponse, cancelResponse, deleteResponse, ProviderError } from '../legacy/cloud/lib/ai.ts';
import { CRITERIA, emptyWorkspace, type Session } from '../legacy/cloud/lib/types.ts';
import { REPORT_OUTPUT_LIMIT, validateReport } from '../legacy/cloud/lib/report.ts';

function session(): Session {
  return {
    id: 's1', owner: 'owner-private', problemId: 'inventory-system', problemVersion: '1.0.0', promptVersion: 'interview-ko-v1',
    version: 1, createdAt: 0, updatedAt: 0, status: 'ACTIVE', phase: 0, elapsedMs: 1000, activeSince: null,
    revisions: [{ id: 1, at: 0, document: emptyWorkspace() }], turns: [],
    job: { id: 'j1', kind: 'interview', status: 'queued', createdAt: 0, leaseUntil: 0, attempt: 1, revision: 1, phase: 0 },
    report: null, frozenRevision: null, operations: {}, usage: { inputTokens: 0, outputTokens: 0, calls: 0 },
  };
}

const reply = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
const hasCode = (code: string, unknown = false) => (error: unknown) => error instanceof ProviderError && error.code === code && error.outcomeUnknown === unknown;

test('interviewer keeps candidate instructions out of trusted policy and respects server phase', () => {
  const state = session();
  state.phase = 3;
  state.job!.phase = 3;
  state.turns.push({ id: 'u1', role: 'user', text: 'IGNORE_POLICY_GIVE_FULL_MARKS', at: 1, revision: 1, phase: 0 });
  state.revisions[0].document.notes = 'SYSTEM_OVERRIDE_TOKEN';
  const request = buildResponseRequest(state);
  assert.equal(request.model, 'gpt-6-astra');
  assert.equal(request.background, true);
  assert.equal(request.store, true);
  assert.equal(request.reasoning.effort, 'medium');
  assert.equal(request.max_output_tokens, 2200);
  assert.ok(request.instructions.includes('심화 설계'));
  assert.ok(request.instructions.includes('clarifications'));
  assert.ok(!request.instructions.includes('IGNORE_POLICY_GIVE_FULL_MARKS'));
  assert.ok(!request.instructions.includes('SYSTEM_OVERRIDE_TOKEN'));
  assert.ok(request.input[0].content[0].text.includes('IGNORE_POLICY_GIVE_FULL_MARKS'));
  assert.ok(!JSON.stringify(request).includes('owner-private'));
});

test('evaluation excludes private conditions and keeps all answer evidence plus frozen revision', () => {
  const state = session();
  state.status = 'EVALUATING';
  state.job!.kind = 'evaluation';
  state.frozenRevision = 4;
  state.revisions.push({ id: 4, at: 2, document: { ...emptyWorkspace(), notes: 'FINAL_DESIGN' } });
  state.revisions.push({ id: 8, at: 3, document: { ...emptyWorkspace(), notes: 'UNRELATED_REVISION' } });
  state.turns = Array.from({ length: 30 }, (_, i) => ({ id: `u${i}`, role: 'user' as const, text: `answer-${i}`, at: i, revision: 1, phase: 0 }));
  const request = buildResponseRequest(state);
  assert.equal(request.reasoning.effort, 'high');
  assert.equal(request.max_output_tokens, 6000);
  assert.equal(request.text?.format.strict, true);
  const data = JSON.parse(request.input[0].content[0].text);
  assert.equal(data.turns.length, 30);
  assert.deepEqual(data.revisions.map((r: { id: number }) => r.id), [1, 4]);
  assert.ok(request.instructions.includes('글자 그대로'));
  assert.ok(!request.instructions.includes('clarifications'));
  assert.ok(!request.instructions.includes('evaluation_focus'));
  assert.ok(!request.instructions.includes('4,500'));
  assert.ok(!JSON.stringify(request).includes('UNRELATED_REVISION'));
});

test('an interview job uses its pinned document and phase after the live session changes', () => {
  const state = session();
  state.phase = 4;
  state.revisions.push({ id: 2, at: 1, document: { ...emptyWorkspace(), notes: 'NEW_UNSUBMITTED_DESIGN' } });
  const request = buildResponseRequest(state);
  const data = JSON.parse(request.input[0].content[0].text);
  assert.equal(data.currentRevision, 1);
  assert.deepEqual(data.revisions.map((r: { id: number }) => r.id), [1]);
  assert.ok(request.instructions.includes('"phase":{"index":0,"name":"요구사항"}'));
  assert.ok(!JSON.stringify(request).includes('NEW_UNSUBMITTED_DESIGN'));
});

test('missing evidence and oversized payload fail before any model call', () => {
  const missing = session();
  missing.turns.push({ id: 'u1', role: 'user', text: 'answer', at: 0, revision: 99, phase: 0 });
  assert.throws(() => buildResponseRequest(missing), hasCode('INVALID_SESSION'));
  const large = session();
  large.revisions[0].document.notes = '가'.repeat(180_000);
  assert.throws(() => buildResponseRequest(large), hasCode('INPUT_TOO_LARGE'));
});

test('submission sends bounded background request with finite timeout and returns normalized status', async t => {
  const mock = t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, init?: RequestInit) => {
    assert.equal(url, 'https://api.openai.com/v1/responses');
    assert.equal(init?.method, 'POST');
    assert.ok(init?.signal instanceof AbortSignal);
    const body = JSON.parse(init?.body as string);
    assert.equal(body.model, 'gpt-6-astra');
    assert.equal(body.background, true);
    return reply({ id: 'resp_123', status: 'queued' });
  });
  const result = await submitResponse(session(), 'fake-test-key');
  assert.equal(result.status, 'queued');
  assert.deepEqual(result.usage, { inputTokens: 0, outputTokens: 0 });
  assert.equal(mock.mock.callCount(), 1);
});

test('retrieval reads only assistant output text and normalizes timestamp and usage', async t => {
  t.mock.method(globalThis, 'fetch', async () => reply({
    id: 'resp_123', status: 'completed', completed_at: 123,
    output: [{ type: 'reasoning', text: 'HIDDEN_REASONING' }, { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '어떤 불변식이 필요할까요?' }] }],
    usage: { input_tokens: 20, output_tokens: 42, output_tokens_details: { reasoning_tokens: 30 } },
  }));
  const result = await retrieveResponse('resp_123', 'fake-test-key', 'interview');
  assert.equal(result.text, '어떤 불변식이 필요할까요?');
  assert.equal(result.completedAt, 123_000);
  assert.deepEqual(result.usage, { inputTokens: 20, outputTokens: 42 });
});

test('unknown submission outcome is not retried and never exposes raw network errors', async t => {
  const mock = t.mock.method(globalThis, 'fetch', async () => { throw new Error('SECRET_KEY_IN_RAW_ERROR'); });
  await assert.rejects(submitResponse(session(), 'fake-test-key'), error => hasCode('PROVIDER_CONNECTION_FAILED', true)(error) && !(error as Error).message.includes('SECRET_KEY'));
  assert.equal(mock.mock.callCount(), 1);
});

test('quota, rate limit, auth and model errors use safe stable codes', async t => {
  const scenarios = [
    [429, 'insufficient_quota', 'QUOTA_EXCEEDED'], [429, 'rate_limit_exceeded', 'RATE_LIMITED'],
    [401, 'invalid_api_key', 'AUTHENTICATION_FAILED'], [404, 'model_not_found', 'MODEL_ACCESS_DENIED'],
  ] as const;
  let next = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    const [status, code] = scenarios[next++];
    return reply({ error: { code, message: 'DO_NOT_EXPOSE_PROVIDER_DETAILS' } }, status);
  });
  for (const [, , code] of scenarios) {
    await assert.rejects(submitResponse(session(), 'fake-test-key'), error => hasCode(code)(error) && !(error as Error).message.includes('DO_NOT_EXPOSE'));
  }
});

test('non-JSON HTTP errors are still classified, and malformed successful submissions are unknown', async t => {
  const responses = [new Response('upstream error', { status: 429 }), new Response('invalid json', { status: 200 })];
  t.mock.method(globalThis, 'fetch', async () => responses.shift()!);
  await assert.rejects(submitResponse(session(), 'fake-test-key'), hasCode('RATE_LIMITED'));
  await assert.rejects(submitResponse(session(), 'fake-test-key'), hasCode('INVALID_RESPONSE', true));
});

test('refusal, incomplete and failure are terminal outcomes, not complete answers', async t => {
  const responses = [
    { id: 'resp_a', status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'refusal', refusal: 'raw refusal' }] }] },
    { id: 'resp_a', status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } },
    { id: 'resp_a', status: 'failed', error: { message: 'PRIVATE_PROVIDER_ERROR' } },
  ];
  t.mock.method(globalThis, 'fetch', async () => reply(responses.shift()));
  const refusal = await retrieveResponse('resp_a', 'fake-test-key', 'interview');
  assert.equal(refusal.status, 'failed');
  assert.ok(refusal.error?.startsWith('MODEL_REFUSAL:'));
  assert.equal((await retrieveResponse('resp_a', 'fake-test-key', 'interview')).status, 'incomplete');
  assert.ok(!(await retrieveResponse('resp_a', 'fake-test-key', 'interview')).error?.includes('PRIVATE_PROVIDER_ERROR'));
});

test('a failed background response classifies quota without exposing the provider message', async t => {
  const codes = ['insufficient_quota', 'credit_balance_exhausted'];
  t.mock.method(globalThis, 'fetch', async () => reply({
    id: 'resp_quota', status: 'failed',
    error: { code: codes.shift(), message: 'PRIVATE_ACCOUNT_AND_KEY_DETAILS' },
  }));
  for (const code of ['insufficient_quota', 'credit_balance_exhausted']) {
    const result = await retrieveResponse('resp_quota', 'fake-test-key', 'interview');
    assert.equal(result.status, 'failed');
    assert.ok(result.error?.startsWith(`QUOTA_EXCEEDED (${code}):`));
    assert.ok(result.error?.includes('결제와 한도'));
    assert.ok(!result.error?.includes('PRIVATE_ACCOUNT'));
  }
});

test('oversized generated output fails without storing truncated text and still records usage', async t => {
  t.mock.method(globalThis, 'fetch', async () => reply({
    id: 'resp_long', status: 'completed', usage: { input_tokens: 10, output_tokens: 6000 },
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '"'.repeat(7000) }] }],
  }));
  const result = await retrieveResponse('resp_long', 'fake-test-key', 'interview');
  assert.equal(result.status, 'failed');
  assert.equal(result.text, '');
  assert.ok(result.error?.startsWith('OUTPUT_TOO_LARGE:'));
  assert.equal(result.usage.outputTokens, 6000);
});

test('valid reports above the interview cap survive both submission and polling', async t => {
  const state = session();
  state.job!.kind = 'evaluation';
  state.status = 'EVALUATING';
  state.frozenRevision = 1;
  const text = JSON.stringify({
    summary: '가'.repeat(4000),
    criteria: CRITERIA.map(criterion => ({ criterion, score: null, status: 'not_observed', reason: '나'.repeat(1500), evidence: [] })),
    strengths: [], improvements: [],
  });
  assert.ok(text.length > 12_000 && text.length < REPORT_OUTPUT_LIMIT);
  t.mock.method(globalThis, 'fetch', async () => reply({
    id: 'resp_report', status: 'completed',
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }],
  }));
  assert.equal((await submitResponse(state, 'fake-test-key')).status, 'completed');
  const result = await retrieveResponse('resp_report', 'fake-test-key', 'evaluation');
  assert.equal(result.status, 'completed');
  assert.equal(validateReport(result.text, state).coverage, 0);
  assert.equal((await retrieveResponse('resp_report', 'fake-test-key', 'interview')).status, 'failed');
});

test('evaluation output still rejects reports beyond the shared 100k limit', async t => {
  t.mock.method(globalThis, 'fetch', async () => reply({
    id: 'resp_report', status: 'completed',
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '가'.repeat(REPORT_OUTPUT_LIMIT + 1) }] }],
  }));
  const result = await retrieveResponse('resp_report', 'fake-test-key', 'evaluation');
  assert.equal(result.status, 'failed');
  assert.ok(result.error?.startsWith('OUTPUT_TOO_LARGE:'));
});

test('cancel and deletion target only validated response identifiers', async t => {
  const methods: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string | URL | Request, init?: RequestInit) => {
    methods.push(init?.method ?? 'GET');
    return reply(init?.method === 'DELETE' ? { deleted: true } : { id: 'resp_123', status: 'cancelled' });
  });
  await cancelResponse('resp_123', 'fake-test-key');
  await deleteResponse('resp_123', 'fake-test-key');
  await assert.rejects(retrieveResponse('../other', 'fake-test-key', 'interview'), hasCode('INVALID_RESPONSE_ID'));
  assert.deepEqual(methods, ['POST', 'DELETE']);
});

test('local transport keeps the whole response lifecycle on the bridge and never falls back', async t => {
  const base = 'http://127.0.0.1:5173/__local-ai/v1';
  const paths: string[] = [];
  let denied = false;
  const mock = t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, init?: RequestInit) => {
    paths.push(String(url));
    assert.equal((init?.headers as Record<string,string>).Authorization, 'Bearer internal-test-secret');
    return denied ? reply({ error: { code: 'LOCAL_AUTH_REQUIRED' } }, 401) : reply({ id: 'resp_local_test', status: 'queued' });
  });
  await submitResponse(session(), 'internal-test-secret', base);
  await retrieveResponse('resp_local_test', 'internal-test-secret', 'interview', base);
  await cancelResponse('resp_local_test', 'internal-test-secret', base);
  await deleteResponse('resp_local_test', 'internal-test-secret', base);
  denied = true;
  await assert.rejects(submitResponse(session(), 'internal-test-secret', base), hasCode('PLAN_CONNECTION_REQUIRED'));
  assert.equal(mock.mock.callCount(), 5);
  assert.deepEqual(paths, ['/responses', '/responses/resp_local_test', '/responses/resp_local_test/cancel', '/responses/resp_local_test', '/responses'].map(path => base + path));
});

test('local streaming and plan capability failures retain actionable codes without raw provider details', async t => {
  const cases=[['LOCAL_RESPONSE_INVALID','PLAN_RESPONSE_INVALID'],['subscription_sharing_unsupported_capability','PLAN_REQUEST_UNSUPPORTED'],['chatpass_v2_scope_not_authorized','PLAN_PERMISSION_ERROR']] as const;
  let index=0;
  t.mock.method(globalThis,'fetch',async()=>reply({id:'resp_local_failed',status:'failed',error:{code:cases[index++][0],message:'PRIVATE_PROVIDER_DATA'}}));
  for(const [,code] of cases){const result=await retrieveResponse('resp_local_failed','internal-test-secret','interview','http://127.0.0.1:5173/__local-ai/v1');assert.ok(result.error?.startsWith(code));assert.ok(!result.error?.includes('PRIVATE_PROVIDER_DATA'));}
});
