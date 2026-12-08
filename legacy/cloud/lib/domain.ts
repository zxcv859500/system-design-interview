import publicData from '../../../data/problems.public.json' with { type: 'json' };
import { PHASES, emptyWorkspace } from './types.ts';
import type { Job, Mutation, Session, Workspace } from './types.ts';
import { mutationSchema } from './validation.ts';

export const PROMPT_VERSION = 'interview-ko-v1';
export const MAX_DURATION_MS = 60 * 60 * 1_000;
export const MAX_ANSWERS = 30;
export const MAX_REVISIONS = 100;
export const MAX_MODEL_CALLS = 40;
export const EVALUATION_CALL_RESERVE = 3;
export const MAX_MUTATIONS = 500;

export class DomainError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'DomainError';
    this.status = status;
  }
}

export function elapsedAt(session: Session, now: number): number {
  const running = session.activeSince === null ? 0 : Math.max(0, now - session.activeSince);
  return Math.min(MAX_DURATION_MS, session.elapsedMs + running);
}

export function createSession(id: string, owner: string, problemId: string, now: number): Session {
  const problem = publicData.problems.find(item => item.id === problemId);
  if (!problem) throw new DomainError(404, '문제를 찾을 수 없습니다.');
  if (!id || !owner || !Number.isFinite(now)) throw new DomainError(400, '유효한 세션 정보가 필요합니다.');
  return {
    id, owner, problemId: problem.id, problemVersion: problem.version, promptVersion: PROMPT_VERSION,
    version: 0, createdAt: now, updatedAt: now, status: 'ACTIVE', phase: 0,
    elapsedMs: 0, activeSince: now,
    revisions: [{ id: 0, at: now, document: emptyWorkspace() }],
    turns: [{
      id: crypto.randomUUID(), role: 'assistant', at: now, revision: 0, phase: 0,
      text: `안녕하세요. 한국어 시스템 설계 모의 면접을 시작하겠습니다.\n\n${problem.prompt}\n\n먼저 요구사항과 범위를 정리해 주세요. 필요한 조건은 질문하셔도 됩니다.`,
    }],
    job: null, report: null, frozenRevision: null, operations: {},
    usage: { inputTokens: 0, outputTokens: 0, calls: 0 },
  };
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.entries(value).filter(([, item]) => item !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

async function payloadHash(value: unknown): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical(value)));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

function queuedJob(kind: Job['kind'], now: number, revision: number, phase: number): Job {
  return { id: crypto.randomUUID(), kind, status: 'queued', revision, phase, createdAt: now, leaseUntil: 0, attempt: 0 };
}

function saveDocument(session: Session, document: Workspace | undefined, now: number) {
  if (!document || canonical(document) === canonical(session.revisions.at(-1)!.document)) return;
  if (session.revisions.length >= MAX_REVISIONS) {
    throw new DomainError(409, '설계 저장 한도에 도달했습니다. 마지막으로 저장된 설계로 면접을 종료해 주세요.');
  }
  session.revisions.push({ id: session.revisions.at(-1)!.id + 1, at: now, document: structuredClone(document) });
}

function requireCallBudget(session: Session, kind: Job['kind']) {
  const limit = kind === 'interview' ? MAX_MODEL_CALLS - EVALUATION_CALL_RESERVE : MAX_MODEL_CALLS;
  if (session.usage.calls >= limit) {
    throw new DomainError(429, kind === 'interview'
      ? '면접 AI 호출 한도에 도달했습니다. 면접을 종료하고 평가를 받아 주세요.'
      : '이 면접의 AI 호출 한도에 도달했습니다.');
  }
}

export async function mutateSession(session: Session, mutation: Mutation, now: number): Promise<Session> {
  const parsed = mutationSchema.safeParse(mutation);
  if (!parsed.success) throw new DomainError(400, '요청 형식 또는 설계 입력 한도를 확인해 주세요.');
  if (!Number.isFinite(now)) throw new DomainError(400, '유효하지 않은 요청 시각입니다.');
  const input = parsed.data;
  const hash = await payloadHash(input);
  const previous = session.operations[input.requestId];
  // A retried accepted request succeeds even after version/status has advanced.
  if (previous) {
    if (previous.hash !== hash) throw new DomainError(409, '같은 요청 ID에 다른 내용을 사용할 수 없습니다.');
    return structuredClone(session);
  }
  if (input.version !== session.version) throw new DomainError(409, '다른 변경이 먼저 저장되었습니다. 최신 상태를 불러와 주세요.');
  if (session.status === 'COMPLETED' || session.status === 'FINISHING' || session.status === 'EVALUATING') {
    throw new DomainError(409, '종료된 면접은 변경할 수 없습니다.');
  }
  if (session.status === 'EVALUATION_FAILED' && input.action !== 'retry') {
    throw new DomainError(409, '평가 재시도만 가능합니다. 면접 기록은 이미 확정되었습니다.');
  }
  const operationCount = Object.keys(session.operations).length;
  const completing = input.action === 'finish' || (input.action === 'retry' && session.status === 'EVALUATION_FAILED');
  // Keep room for finishing and two evaluation retries even after many saves.
  if (operationCount >= MAX_MUTATIONS || (!completing && operationCount >= MAX_MUTATIONS - EVALUATION_CALL_RESERVE)) {
    throw new DomainError(429, '이 면접의 변경 요청 한도에 도달했습니다. 면접을 종료해 주세요.');
  }
  const elapsed = elapsedAt(session, now);
  if (elapsed >= MAX_DURATION_MS && input.action !== 'finish' && input.action !== 'retry') {
    throw new DomainError(409, '60분의 면접 시간이 끝났습니다. 면접을 종료해 주세요.');
  }

  const next = structuredClone(session);
  next.elapsedMs = elapsed;
  next.activeSince = session.activeSince === null ? null : Math.max(now, session.activeSince);
  next.updatedAt = Math.max(now, session.updatedAt);

  if (input.action === 'retry') {
    if (!next.job || next.job.status !== 'failed') throw new DomainError(409, '재시도할 실패 작업이 없습니다.');
    if (next.job.kind === 'interview' && next.status !== 'ACTIVE') throw new DomainError(409, '면접 질문을 재시도할 수 없습니다.');
    if (next.job.kind === 'interview' && elapsed >= MAX_DURATION_MS) throw new DomainError(409, '면접 시간이 끝났습니다. 종료 후 평가해 주세요.');
    if (next.job.kind === 'evaluation' && (next.status !== 'EVALUATION_FAILED' || next.frozenRevision === null)) {
      throw new DomainError(409, '평가 기록이 확정되지 않았습니다.');
    }
    requireCallBudget(next, next.job.kind);
    const kind = next.job.kind;
    next.job = queuedJob(kind, now, next.job.revision, next.job.phase);
    next.status = kind === 'evaluation' ? 'EVALUATING' : 'ACTIVE';
    next.activeSince = null;
  } else {
    if (next.status !== 'ACTIVE') throw new DomainError(409, '진행 중인 면접이 아닙니다.');
    if ((input.action === 'answer' || input.action === 'phase') && next.job !== null) {
      throw new DomainError(409, 'AI 작업이 진행 중이거나 재시도가 필요합니다.');
    }
    if (input.action === 'answer') {
      if (next.turns.filter(turn => turn.role === 'user').length >= MAX_ANSWERS) {
        throw new DomainError(409, '답변 30개를 모두 사용했습니다. 면접을 종료해 주세요.');
      }
      requireCallBudget(next, 'interview');
    }
    if (input.action === 'phase') {
      if (next.phase >= PHASES.length - 1) throw new DomainError(409, '이미 마지막 면접 단계입니다.');
      requireCallBudget(next, 'interview');
    }
    saveDocument(next, input.document, now);
    if (input.action === 'answer') {
      next.turns.push({ id: crypto.randomUUID(), role: 'user', text: input.text, at: now, revision: next.revisions.at(-1)!.id, phase: next.phase });
      next.job = queuedJob('interview', now, next.revisions.at(-1)!.id, next.phase);
      next.activeSince = null;
    } else if (input.action === 'phase') {
      next.phase += 1;
      next.job = queuedJob('interview', now, next.revisions.at(-1)!.id, next.phase);
      next.activeSince = null;
    } else if (input.action === 'finish') {
      next.frozenRevision = next.revisions.at(-1)!.id;
      next.activeSince = null;
      const pending = next.job?.kind === 'interview' && next.job.status !== 'failed';
      if (pending) {
        next.status = 'FINISHING';
      } else {
        requireCallBudget(next, 'evaluation');
        next.status = 'EVALUATING';
        next.job = queuedJob('evaluation', now, next.frozenRevision, next.phase);
      }
    }
  }
  next.version += 1;
  next.operations[input.requestId] = { hash };
  return next;
}
