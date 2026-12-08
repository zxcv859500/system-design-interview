import test from 'node:test';
import assert from 'node:assert/strict';
import { createSession, mutateSession, elapsedAt, DomainError, MAX_DURATION_MS } from '../legacy/cloud/lib/domain.ts';
import { mutationSchema, workspaceSchema } from '../legacy/cloud/lib/validation.ts';
import { validateReport } from '../legacy/cloud/lib/report.ts';
import { CRITERIA, emptyWorkspace } from '../legacy/cloud/lib/types.ts';
import type { Mutation, Session } from '../legacy/cloud/lib/types.ts';

const started = 1_000;
const fresh = (problem = 'simple-url-shortener') => createSession(crypto.randomUUID(), 'test-owner', problem, started);
const operation = (session: Session, action: Mutation['action'], fields: Partial<Mutation> = {}): Mutation => ({
  requestId: crypto.randomUUID(), version: session.version, action, ...fields,
});
const rejectsStatus = (status: number) => (error: unknown) => error instanceof DomainError && error.status === status;

test('exactly the three known seeds create versioned sessions with isolated documents', () => {
  for (const id of ['payment-system', 'inventory-system', 'simple-url-shortener']) {
    const session = fresh(id);
    assert.equal(session.problemId, id);
    assert.equal(session.problemVersion, '1.0.0');
    assert.equal(session.promptVersion, 'interview-ko-v1');
    assert.equal(session.turns[0].role, 'assistant');
    assert.equal(session.version, 0);
  }
  assert.throws(() => fresh('missing'), rejectsStatus(404));
  const a = fresh();
  a.revisions[0].document.notes = 'changed';
  assert.equal(fresh().revisions[0].document.notes, '');
});

test('answer pins a new revision and job without modifying the original aggregate', async () => {
  const session = fresh();
  const document = { ...emptyWorkspace(), notes: '읽기가 쓰기보다 100배 많습니다.' };
  const next = await mutateSession(session, operation(session, 'answer', { text: '캐시를 사용하겠습니다.', document }), started + 5_000);
  assert.equal(session.turns.length, 1);
  assert.equal(session.revisions.length, 1);
  assert.equal(next.turns.at(-1)!.revision, 1);
  assert.equal(next.job?.revision, 1);
  assert.equal(next.job?.phase, 0);
  assert.equal(next.elapsedMs, 5_000);
  assert.equal(next.activeSince, null);
  document.notes = 'client changed';
  assert.equal(next.revisions[1].document.notes, '읽기가 쓰기보다 100배 많습니다.');
});

test('idempotency is checked before stale versions and status, and rejects reused IDs with a different body', async () => {
  const session = fresh();
  const input = operation(session, 'answer', { text: '답변입니다.' });
  const accepted = await mutateSession(session, input, started + 1_000);
  const finished = await mutateSession(accepted, operation(accepted, 'finish'), started + 2_000);
  const replay = await mutateSession(finished, input, started + 3_000);
  assert.deepEqual(replay, finished);
  await assert.rejects(mutateSession(finished, { ...input, text: '다른 답변' }, started + 3_000), rejectsStatus(409));
  await assert.rejects(mutateSession(accepted, operation(session, 'save', { document: emptyWorkspace() }), started + 3_000), rejectsStatus(409));
});

test('same-document saves create no extra revision and pending saves cannot change the job input', async () => {
  const session = fresh();
  const saved = await mutateSession(session, operation(session, 'save', { document: emptyWorkspace() }), started + 100);
  assert.equal(saved.revisions.length, 1);
  const answering = await mutateSession(saved, operation(saved, 'answer', { text: '설계를 설명합니다.' }), started + 200);
  const changed = await mutateSession(answering, operation(answering, 'save', { document: { ...emptyWorkspace(), notes: '다음 설계' } }), started + 300);
  assert.equal(changed.revisions.length, 2);
  assert.equal(changed.job?.revision, 0);
  assert.equal(changed.elapsedMs, 200);
  assert.equal(changed.activeSince, null);
});

test('pending AI serializes answers and phases but finish freezes the latest revision', async () => {
  const session = fresh();
  const answering = await mutateSession(session, operation(session, 'answer', { text: '저장한 답변' }), started + 1_000);
  await assert.rejects(mutateSession(answering, operation(answering, 'answer', { text: '두 번째 답변' }), started + 2_000), rejectsStatus(409));
  await assert.rejects(mutateSession(answering, operation(answering, 'phase'), started + 2_000), rejectsStatus(409));
  const finished = await mutateSession(answering, operation(answering, 'finish', { document: { ...emptyWorkspace(), notes: '최종 설계' } }), started + 2_000);
  assert.equal(finished.status, 'FINISHING');
  assert.equal(finished.frozenRevision, 1);
  assert.equal(finished.job?.id, answering.job?.id);
  assert.equal(finished.turns.filter(turn => turn.role === 'user').length, 1);
  await assert.rejects(mutateSession(finished, operation(finished, 'save', { document: emptyWorkspace() }), started + 3_000), rejectsStatus(409));
});

test('finish without a pending job creates evaluation at the frozen revision', async () => {
  const session = fresh();
  const next = await mutateSession(session, operation(session, 'finish'), started + 500);
  assert.equal(next.status, 'EVALUATING');
  assert.equal(next.job?.kind, 'evaluation');
  assert.equal(next.job?.revision, next.frozenRevision);
  assert.equal(next.activeSince, null);
});

test('phase is server-controlled and generates a job for the next phase', async () => {
  const session = fresh();
  const next = await mutateSession(session, operation(session, 'phase'), started + 500);
  assert.equal(next.phase, 1);
  assert.equal(next.job?.phase, 1);
  assert.equal(next.turns.length, 1);
  assert.equal(mutationSchema.safeParse({ ...operation(session, 'phase'), phase: 4 }).success, false);
  const last = { ...session, phase: 4 };
  await assert.rejects(mutateSession(last, operation(last, 'phase'), started + 500), rejectsStatus(409));
});

test('AI wait time is excluded and active time cannot overrun 60 minutes', async () => {
  const session = fresh();
  const answering = await mutateSession(session, operation(session, 'answer', { text: '답변' }), started + 10_000);
  assert.equal(elapsedAt(answering, started + 120_000), 10_000);
  const resumed = { ...answering, job: null, activeSince: started + 120_000 };
  assert.equal(elapsedAt(resumed, started + 125_000), 15_000);
  assert.equal(elapsedAt(session, started + MAX_DURATION_MS + 1_000), MAX_DURATION_MS);
  await assert.rejects(mutateSession(session, operation(session, 'answer', { text: '늦은 답변' }), started + MAX_DURATION_MS), rejectsStatus(409));
  const finished = await mutateSession(session, operation(session, 'finish'), started + MAX_DURATION_MS + 1_000);
  assert.equal(finished.elapsedMs, MAX_DURATION_MS);
});

test('interview retry preserves the accepted answer and original job revision', async () => {
  const session = fresh();
  const answering = await mutateSession(session, operation(session, 'answer', { text: '한 번만 저장' }), started + 1_000);
  answering.job!.status = 'failed';
  answering.job!.error = 'provider failed';
  answering.job!.responseId = 'old-response';
  const saved = await mutateSession(answering, operation(answering, 'save', { document: { ...emptyWorkspace(), notes: '나중 수정' } }), started + 1_100);
  const retried = await mutateSession(saved, operation(saved, 'retry'), started + 1_200);
  assert.equal(retried.turns.filter(turn => turn.role === 'user').length, 1);
  assert.equal(retried.job?.revision, 0);
  assert.equal(retried.job?.status, 'queued');
  assert.equal(retried.job?.responseId, undefined);
});

test('failed evaluation retry keeps frozen records and prevents answer/edit requests', async () => {
  const session = fresh();
  const finished = await mutateSession(session, operation(session, 'finish', { document: { ...emptyWorkspace(), notes: '확정본' } }), started + 1_000);
  finished.status = 'EVALUATION_FAILED';
  finished.job!.status = 'failed';
  await assert.rejects(mutateSession(finished, operation(finished, 'save', { document: emptyWorkspace() }), started + 2_000), rejectsStatus(409));
  const retried = await mutateSession(finished, operation(finished, 'retry'), started + 2_000);
  assert.equal(retried.status, 'EVALUATING');
  assert.equal(retried.frozenRevision, 1);
  assert.deepEqual(retried.revisions, finished.revisions);
  assert.deepEqual(retried.turns, finished.turns);
});

test('the 40-call limit reserves three calls for evaluation', async () => {
  const session = fresh();
  session.usage.calls = 37;
  await assert.rejects(mutateSession(session, operation(session, 'answer', { text: '추가 질문' }), started + 1_000), rejectsStatus(429));
  const finished = await mutateSession(session, operation(session, 'finish'), started + 1_000);
  assert.equal(finished.status, 'EVALUATING');
  finished.status = 'EVALUATION_FAILED';
  finished.job!.status = 'failed';
  finished.usage.calls = 40;
  await assert.rejects(mutateSession(finished, operation(finished, 'retry'), started + 2_000), rejectsStatus(429));
});

test('mutation storage is bounded with reserved room for finish and evaluation retries', async () => {
  const session = fresh();
  session.operations = Object.fromEntries(Array.from({ length: 497 }, (_, index) => [`old-${index}`, { hash: 'old' }]));
  await assert.rejects(mutateSession(session, operation(session, 'save', { document: emptyWorkspace() }), started + 1_000), rejectsStatus(429));
  const finished = await mutateSession(session, operation(session, 'finish'), started + 1_000);
  assert.equal(Object.keys(finished.operations).length, 498);
  finished.status = 'EVALUATION_FAILED';
  finished.job!.status = 'failed';
  const retried = await mutateSession(finished, operation(finished, 'retry'), started + 2_000);
  assert.equal(Object.keys(retried.operations).length, 499);
});

test('answer and revision limits cannot be exceeded', async () => {
  const session = fresh();
  session.turns.push(...Array.from({ length: 30 }, (_, index) => ({ id: `u-${index}`, role: 'user' as const, text: '답변', at: started, revision: 0, phase: 0 })));
  await assert.rejects(mutateSession(session, operation(session, 'answer', { text: '31번째' }), started + 1_000), rejectsStatus(409));
  session.revisions = Array.from({ length: 100 }, (_, id) => ({ id, at: started, document: emptyWorkspace() }));
  await assert.rejects(mutateSession(session, operation(session, 'save', { document: { ...emptyWorkspace(), notes: '101번째' } }), started + 1_000), rejectsStatus(409));
  const finished = await mutateSession(session, operation(session, 'finish'), started + 1_000);
  assert.equal(finished.frozenRevision, 99);
});

test('workspace validation rejects dangling/duplicate IDs, excessive fields and nonfinite positions', () => {
  const node = { id: 'n1', position: { x: 0, y: 0 }, data: { label: 'API', description: '' } };
  assert.equal(workspaceSchema.safeParse({ ...emptyWorkspace(), nodes: [node], edges: [{ id: 'e1', source: 'n1', target: 'missing' }] }).success, false);
  assert.equal(workspaceSchema.safeParse({ ...emptyWorkspace(), nodes: [node, node] }).success, false);
  assert.equal(workspaceSchema.safeParse({ ...emptyWorkspace(), nodes: [node], edges: [{ id: 'n1', source: 'n1', target: 'n1' }] }).success, false);
  assert.equal(workspaceSchema.safeParse({ ...emptyWorkspace(), nodes: [{ ...node, position: { x: Infinity, y: 0 } }] }).success, false);
  assert.equal(workspaceSchema.safeParse({ ...emptyWorkspace(), notes: 'x'.repeat(12_001) }).success, false);
  assert.equal(workspaceSchema.safeParse({ ...emptyWorkspace(), nodes: Array.from({ length: 41 }, (_, index) => ({ ...node, id: `n${index}` })) }).success, false);
  assert.equal(mutationSchema.safeParse({ ...operation(fresh(), 'answer', { text: 'x'.repeat(8_001) }) }).success, false);
  assert.equal(mutationSchema.safeParse({ ...operation(fresh(), 'retry'), requestId: '__proto__' }).success, false);
});

async function reportingFixture() {
  const session = fresh();
  const document = { ...emptyWorkspace(), notes: '조회 캐시 TTL은 만료 시각보다 짧습니다.', nodes: [{ id: 'cache', position: { x: 0, y: 0 }, data: { label: 'Redis', description: '원본 URL과 만료 시각을 저장합니다.' } }] };
  const answered = await mutateSession(session, operation(session, 'answer', { text: 'URL 매핑을 데이터베이스에 저장하고 만료 시각을 확인합니다.', document }), started + 1_000);
  answered.job = null;
  answered.activeSince = started + 2_000;
  const finished = await mutateSession(answered, operation(answered, 'finish'), started + 3_000);
  const user = finished.turns.find(turn => turn.role === 'user')!;
  const raw = {
    summary: '설계 기록에 근거한 평가입니다.',
    criteria: CRITERIA.map(criterion => ({ criterion, score: 4 as number | null, status: 'observed' as 'observed' | 'not_observed', reason: '근거를 확인했습니다.', evidence: [{ turnId: user.id as string | null, revision: user.revision as number | null, elementId: null as string | null, quote: '만료 시각을 확인합니다.' }] })),
    strengths: ['명시적인 만료 검사'], improvements: ['캐시 장애 흐름을 추가하세요.'],
  };
  return { finished, raw };
}

test('report requires six unique criteria and computes weighted 0–100 aggregates', async () => {
  const { finished, raw } = await reportingFixture();
  const report = validateReport(JSON.stringify(raw), finished);
  assert.equal(report.overall, 80);
  assert.equal(report.coverage, 100);
  raw.criteria[0].criterion = 'capacity';
  assert.throws(() => validateReport(raw, finished), rejectsStatus(502));
});

test('unobserved criteria remain null and reduce weighted coverage without inventing an overall score', async () => {
  const { finished, raw } = await reportingFixture();
  raw.criteria[2] = { ...raw.criteria[2], score: null, status: 'not_observed', evidence: [] };
  const report = validateReport(raw, finished);
  assert.equal(report.coverage, 75);
  assert.equal(report.overall, null);
  raw.criteria[2].score = 1;
  assert.throws(() => validateReport(raw, finished), rejectsStatus(502));
});

test('report rejects assistant evidence, nonexistent or mismatched revisions and paraphrased quotes', async () => {
  const { finished, raw } = await reportingFixture();
  const source = structuredClone(raw.criteria[0].evidence[0]);
  raw.criteria[0].evidence[0] = { ...source, turnId: finished.turns[0].id, revision: 0, quote: '안녕하세요.' };
  assert.throws(() => validateReport(raw, finished), rejectsStatus(502));
  raw.criteria[0].evidence[0] = { ...source, revision: 0 };
  assert.throws(() => validateReport(raw, finished), rejectsStatus(502));
  raw.criteria[0].evidence[0] = { ...source, quote: '원문에 없는 설계입니다.' };
  assert.throws(() => validateReport(raw, finished), rejectsStatus(502));
  raw.criteria[0].evidence[0] = { turnId: null, revision: 999, elementId: 'cache', quote: 'Redis' };
  assert.throws(() => validateReport(raw, finished), rejectsStatus(502));
});

test('report accepts exact canvas evidence but rejects wrong element IDs and post-freeze revisions', async () => {
  const { finished, raw } = await reportingFixture();
  raw.criteria[0].evidence[0] = { turnId: null, revision: 1, elementId: 'cache', quote: 'Redis' };
  assert.equal(validateReport(raw, finished).overall, 80);
  raw.criteria[0].evidence[0].elementId = 'missing';
  assert.throws(() => validateReport(raw, finished), rejectsStatus(502));
  raw.criteria[0].evidence[0] = { turnId: null, revision: 1, elementId: null, quote: '조회 캐시 TTL' };
  assert.equal(validateReport(raw, finished).overall, 80);
  finished.revisions.push({ id: 2, at: started + 5_000, document: { ...emptyWorkspace(), notes: '나중 변경' } });
  raw.criteria[0].evidence[0] = { turnId: null, revision: 2, elementId: null, quote: '나중 변경' };
  assert.throws(() => validateReport(raw, finished), rejectsStatus(502));
});

test('report rejects extra model-written aggregate fields, out-of-range scores and excessive improvement lists', async () => {
  const { finished, raw } = await reportingFixture();
  assert.throws(() => validateReport({ ...raw, overall: 100, coverage: 100 }, finished), rejectsStatus(502));
  assert.throws(() => validateReport({ ...raw, improvements: ['1', '2', '3', '4'] }, finished), rejectsStatus(502));
  raw.criteria[0].score = 0;
  assert.throws(() => validateReport(raw, finished), rejectsStatus(502));
});

test('unlabeled edge evidence accepts exact endpoint IDs and rejects invented or partial endpoints', async () => {
  const { finished, raw } = await reportingFixture();
  const document = finished.revisions.find(revision => revision.id === 1)!.document;
  document.nodes.push({ id: 'database', position: { x: 100, y: 0 }, data: { label: 'DB', description: '' } });
  document.edges.push({ id: 'cache-db', source: 'cache', target: 'database' });
  raw.criteria[2].evidence = [{ turnId: null, revision: 1, elementId: 'cache-db', quote: 'cache' }];
  assert.equal(validateReport(raw, finished).overall, 80);
  raw.criteria[2].evidence[0].quote = 'database';
  assert.equal(validateReport(raw, finished).overall, 80);
  for (const quote of ['data', 'cache → database', 'Redis', 'unrelated']) {
    raw.criteria[2].evidence[0].quote = quote;
    assert.throws(() => validateReport(raw, finished), rejectsStatus(502));
  }
  document.edges[0].label = '캐시 미스 조회';
  raw.criteria[2].evidence[0].quote = '캐시 미스';
  assert.equal(validateReport(raw, finished).overall, 80);
  raw.criteria[2].evidence[0].quote = 'database';
  assert.throws(() => validateReport(raw, finished), rejectsStatus(502));
});
