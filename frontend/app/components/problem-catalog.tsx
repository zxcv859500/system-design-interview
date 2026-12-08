'use client';

import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { LoaderCircle, RotateCcw } from 'lucide-react';
import { ApiError, api } from '@/lib/api-client';
import type { Problem, ProblemCatalog, ProblemSet } from '@/lib/problem-types';
import type { SessionView } from '@/lib/types';
import { useServerAuth } from './server-auth';

type CatalogState = { kind: 'loading' } | { kind: 'error'; unauthorized: boolean } | { kind: 'ready'; catalog: ProblemCatalog };
const CatalogContext = createContext<{ state: CatalogState; refresh: () => Promise<void> }>({
  state: { kind: 'loading' }, refresh: async () => {},
});
export const useProblemCatalog = () => useContext(CatalogContext);

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid catalog response');
  return value as Record<string, unknown>;
}
function text(value: unknown): string {
  if (typeof value !== 'string') throw new Error('Invalid catalog response');
  return value;
}
function strings(value: unknown): string[] {
  if (!Array.isArray(value)) throw new Error('Invalid catalog response');
  return value.map(text);
}
function readCatalog(raw: unknown): ProblemCatalog {
  const data = object(raw);
  if (!Array.isArray(data.problems) || !Array.isArray(data.sets)) throw new Error('Invalid catalog response');
  const problems: Problem[] = data.problems.map(value => {
    const problem = object(value);
    if (!['beginner', 'intermediate', 'advanced'].includes(String(problem.level)) ||
        typeof problem.duration_minutes !== 'number' || !Number.isFinite(problem.duration_minutes) || problem.duration_minutes <= 0) {
      throw new Error('Invalid catalog response');
    }
    return {
      id: text(problem.id), version: text(problem.version), title: text(problem.title),
      level: problem.level as Problem['level'], duration_minutes: problem.duration_minutes,
      summary: text(problem.summary), prompt: text(problem.prompt), scope: strings(problem.scope),
      deliverables: strings(problem.deliverables), tags: strings(problem.tags),
    };
  });
  const sets: ProblemSet[] = data.sets.map(value => {
    const set = object(value);
    return { id: text(set.id), title: text(set.title), description: text(set.description), problem_ids: strings(set.problem_ids) };
  });
  return { problems, sets };
}

export default function ProblemCatalogProvider({ children }: { children: ReactNode }) {
  const { state: auth } = useServerAuth();
  const authenticated = auth.kind === 'hosted' || auth.kind === 'ready' && !!auth.session.user;
  const accountId = auth.kind === 'ready' ? auth.session.user?.id : auth.kind;
  const [state, setState] = useState<CatalogState>({ kind: 'loading' });
  const sequence = useRef(0);
  const refresh = useCallback(async () => {
    if (!authenticated) return;
    const request = ++sequence.current;
    setState({ kind: 'loading' });
    try {
      const catalog = readCatalog(await api<unknown>('/api/problems', { cache: 'no-store' }));
      if (request === sequence.current) setState({ kind: 'ready', catalog });
    } catch (error) {
      if (request === sequence.current) setState({ kind: 'error', unauthorized: error instanceof ApiError && error.status === 401 });
    }
  }, [authenticated, accountId]);
  useEffect(() => {
    if (authenticated) void refresh();
    else setState({ kind: 'loading' });
    return () => { sequence.current++; };
  }, [authenticated, refresh]);
  return <CatalogContext.Provider value={{ state, refresh }}>{children}</CatalogContext.Provider>;
}

export function ProblemCatalogStatus() {
  const { state, refresh } = useProblemCatalog();
  if (state.kind === 'ready') return null;
  if (state.kind === 'loading') return <div className="loading-state" role="status"><LoaderCircle size={21} className="spin" />문제를 불러오고 있습니다.</div>;
  return <div className="notice error-notice" role="alert">
    <span>{state.unauthorized ? '로그인이 만료되었습니다. 다시 로그인해 주세요.' : '문제 목록을 불러오지 못했습니다.'}</span>
    <button type="button" className="button button-small" onClick={() => state.unauthorized ? window.location.reload() : void refresh()}>
      <RotateCcw size={15} />{state.unauthorized ? '로그인 화면 열기' : '다시 불러오기'}
    </button>
  </div>;
}

export function useProblemById(id: string) {
  const { state } = useProblemCatalog();
  return state.kind === 'ready' ? state.catalog.problems.find(problem => problem.id === id) : undefined;
}

export function useSessionProblem(session: SessionView | null) {
  const current = useProblemById(session?.problemId || '');
  // An old interview must never silently display a different revision of the problem.
  return session?.problem || (current?.version === session?.problemVersion ? current : undefined);
}
