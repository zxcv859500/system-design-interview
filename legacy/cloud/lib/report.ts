import { z } from 'zod';
import { CRITERIA, WEIGHTS } from './types.ts';
import type { Evidence, Report, Session } from './types.ts';
import { DomainError } from './domain.ts';

export const REPORT_OUTPUT_LIMIT = 100_000;

const evidenceSchema = z.object({
  turnId: z.string().min(1).max(80).nullable(),
  revision: z.number().int().min(0).nullable(),
  elementId: z.string().min(1).max(80).nullable(),
  quote: z.string().trim().min(1).max(2_000),
}).strict();

const assessmentSchema = z.object({
  criterion: z.enum(CRITERIA),
  score: z.number().int().min(1).max(5).nullable(),
  status: z.enum(['observed', 'not_observed']),
  reason: z.string().trim().min(1).max(2_000),
  evidence: z.array(evidenceSchema).max(5),
}).strict();

const resultSchema = z.object({
  summary: z.string().trim().min(1).max(4_000),
  criteria: z.array(assessmentSchema).length(6),
  strengths: z.array(z.string().trim().min(1).max(1_000)).max(3),
  improvements: z.array(z.string().trim().min(1).max(1_000)).max(3),
}).strict();

export const reportSchema = {
  type: 'object', additionalProperties: false,
  properties: {
    summary: { type: 'string', minLength: 1, maxLength: 4_000 },
    criteria: {
      type: 'array', minItems: 6, maxItems: 6,
      items: {
        type: 'object', additionalProperties: false,
        properties: {
          criterion: { type: 'string', enum: [...CRITERIA] },
          score: { type: ['integer', 'null'], enum: [1, 2, 3, 4, 5, null] },
          status: { type: 'string', enum: ['observed', 'not_observed'] },
          reason: { type: 'string', minLength: 1, maxLength: 2_000 },
          evidence: {
            type: 'array', maxItems: 5,
            items: {
              type: 'object', additionalProperties: false,
              properties: {
                turnId: { type: ['string', 'null'], minLength: 1, maxLength: 80 },
                revision: { type: ['integer', 'null'], minimum: 0 },
                elementId: { type: ['string', 'null'], minLength: 1, maxLength: 80 },
                quote: { type: 'string', minLength: 1, maxLength: 2_000 },
              },
              required: ['turnId', 'revision', 'elementId', 'quote'],
            },
          },
        },
        required: ['criterion', 'score', 'status', 'reason', 'evidence'],
      },
    },
    strengths: { type: 'array', maxItems: 3, items: { type: 'string', minLength: 1, maxLength: 1_000 } },
    improvements: { type: 'array', maxItems: 3, items: { type: 'string', minLength: 1, maxLength: 1_000 } },
  },
  required: ['summary', 'criteria', 'strengths', 'improvements'],
} as const;

function validEvidence(evidence: Evidence, session: Session): boolean {
  if (session.frozenRevision === null) return false;
  if (evidence.turnId !== null) {
    const turn = session.turns.find(item => item.id === evidence.turnId && item.role === 'user');
    return !!turn && turn.revision <= session.frozenRevision && evidence.elementId === null
      && (evidence.revision === null || evidence.revision === turn.revision)
      && turn.text.includes(evidence.quote);
  }
  if (evidence.revision === null || evidence.revision > session.frozenRevision) return false;
  const revision = session.revisions.find(item => item.id === evidence.revision);
  if (!revision) return false;
  const document = revision.document;
  if (evidence.elementId === null) return [document.notes, document.api, document.data].some(text => text.includes(evidence.quote));
  const node = document.nodes.find(item => item.id === evidence.elementId);
  if (node) return [node.data.label, node.data.description].some(text => text.includes(evidence.quote));
  const edge = document.edges.find(item => item.id === evidence.elementId);
  if (!edge) return false;
  if (edge.label?.includes(evidence.quote)) return true;
  return !edge.label?.trim() && (edge.source === evidence.quote || edge.target === evidence.quote);
}

export function validateReport(raw: unknown, session: Session): Report {
  if (session.frozenRevision === null || !session.revisions.some(revision => revision.id === session.frozenRevision)) {
    throw new DomainError(502, '평가할 면접 기록이 확정되지 않았습니다.');
  }
  let value = raw;
  if (typeof value === 'string') {
    if (value.length > REPORT_OUTPUT_LIMIT) throw new DomainError(502, '평가 응답이 허용 크기를 초과했습니다.');
    try { value = JSON.parse(value); } catch { throw new DomainError(502, '평가 응답이 올바른 JSON이 아닙니다.'); }
  }
  const parsed = resultSchema.safeParse(value);
  if (!parsed.success) throw new DomainError(502, '평가 응답 형식이 올바르지 않습니다.');
  const result = parsed.data;
  if (new Set(result.criteria.map(item => item.criterion)).size !== CRITERIA.length) {
    throw new DomainError(502, '평가 기준이 중복되거나 누락되었습니다.');
  }
  for (const assessment of result.criteria) {
    if (assessment.status === 'not_observed') {
      if (assessment.score !== null || assessment.evidence.length !== 0) throw new DomainError(502, '관찰되지 않은 기준에는 점수나 근거를 부여할 수 없습니다.');
    } else if (assessment.score === null || assessment.evidence.length === 0 || !assessment.evidence.every(item => validEvidence(item, session))) {
      throw new DomainError(502, '평가 근거가 실제 지원자 답변 또는 설계 기록과 일치하지 않습니다.');
    }
  }
  const criteria = CRITERIA.map(criterion => result.criteria.find(item => item.criterion === criterion)!);
  const coverage = criteria.reduce((sum, item) => sum + (item.status === 'observed' ? WEIGHTS[item.criterion] : 0), 0);
  const overall = coverage === 100 ? Math.round(criteria.reduce((sum, item) => sum + (item.score! / 5) * WEIGHTS[item.criterion], 0)) : null;
  return { ...result, criteria, coverage, overall };
}
