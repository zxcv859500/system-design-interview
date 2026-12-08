import { z } from 'zod';

export const problemIdSchema = z.enum(['payment-system', 'inventory-system', 'simple-url-shortener']);
const requestIdSchema = z.string().length(36).uuid();
export const createSessionSchema = z.object({ problemId: problemIdSchema, requestId: requestIdSchema }).strict();
const elementId = z.string().min(1).max(80).regex(/^[A-Za-z0-9_-]+$/);
const coordinate = z.number().finite().min(-1_000_000).max(1_000_000);

export const workspaceSchema = z.object({
  notes: z.string().max(12_000),
  api: z.string().max(12_000),
  data: z.string().max(12_000),
  nodes: z.array(z.object({
    id: elementId,
    position: z.object({ x: coordinate, y: coordinate }).strict(),
    data: z.object({ label: z.string().max(100), description: z.string().max(1_000) }).strict(),
    type: z.string().min(1).max(40).optional(),
  }).strict()).max(40),
  edges: z.array(z.object({
    id: elementId,
    source: elementId,
    target: elementId,
    label: z.string().max(100).optional(),
  }).strict()).max(80),
}).strict().superRefine((document, ctx) => {
  const nodeIds = new Set(document.nodes.map(node => node.id));
  const allIds = [...document.nodes, ...document.edges].map(element => element.id);
  if (new Set(allIds).size !== allIds.length) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: '설계 요소 ID는 서로 달라야 합니다.' });
  }
  document.edges.forEach((edge, index) => {
    if (!nodeIds.has(edge.source) || !nodeIds.has(edge.target)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['edges', index], message: '연결선은 존재하는 노드를 참조해야 합니다.' });
    }
  });
});

const mutationBase = {
  requestId: requestIdSchema,
  version: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
};

export const mutationSchema = z.discriminatedUnion('action', [
  z.object({ ...mutationBase, action: z.literal('save'), document: workspaceSchema }).strict(),
  z.object({ ...mutationBase, action: z.literal('answer'), text: z.string().trim().min(1).max(8_000), document: workspaceSchema.optional() }).strict(),
  z.object({ ...mutationBase, action: z.literal('phase'), document: workspaceSchema.optional() }).strict(),
  z.object({ ...mutationBase, action: z.literal('finish'), document: workspaceSchema.optional() }).strict(),
  z.object({ ...mutationBase, action: z.literal('retry') }).strict(),
]);
