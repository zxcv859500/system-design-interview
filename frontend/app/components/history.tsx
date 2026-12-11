'use client';

import { useCallback, useEffect, useState } from 'react';
import { ArrowRight, Clock3, FileText, RotateCcw, Trash2 } from 'lucide-react';
import type { HistorySession } from '@/lib/types';
import { ApiError, AuthNotice, Loading, Shell, api, clockText, formatDate, statusLabels } from './shared';
import { ProblemCatalogStatus, useProblemCatalog } from './problem-catalog';
import { useServerAuth } from './server-auth';

export default function History() {
  const { state: catalog } = useProblemCatalog();
  const { state: authState } = useServerAuth();
  const authenticated = authState.kind === 'hosted' || authState.kind === 'ready' && !!authState.session.user;
  const [sessions, setSessions] = useState<HistorySession[] | null>(null);
  const [error, setError] = useState('');
  const [auth, setAuth] = useState(false);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const load = useCallback(async () => {
    setError('');
    try { setSessions((await api<{ sessions: HistorySession[] }>('/api/interviews')).sessions); setAuth(false); }
    catch (error) {
      if (error instanceof ApiError && error.status === 401) setAuth(true);
      else setError('면접 기록을 불러오지 못했습니다.');
    }
  }, []);
  useEffect(() => { if (authenticated) void load(); }, [authenticated, load]);

  function title(session: HistorySession) {
    const current = catalog.kind === 'ready'
      ? catalog.catalog.problems.find(problem => problem.id === session.problemId && problem.version === session.problemVersion)
      : undefined;
    return session.problem?.title || current?.title || '시스템 디자인 면접';
  }
  async function remove(id: string) {
    setDeleting(true); setError('');
    try {
      await api(`/api/interviews/${id}`, { method: 'DELETE' });
      setSessions(list => list?.filter(session => session.id !== id) ?? null);
      setConfirm(null);
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) setAuth(true);
      else setError('삭제하지 못했습니다. 기록을 유지했습니다. 다시 시도해 주세요.');
    } finally { setDeleting(false); }
  }

  return <Shell>
    <div className="page-intro"><div className="eyebrow">YOUR PRACTICE LOG</div><h1>쌓이는 연습, 선명해지는 설계.</h1><p>진행하던 면접을 이어가고, 지난 선택을 돌아보세요. 각 기록은 직접 삭제할 수 있으며, 최근 30개만 보관해 새 세션이 31번째가 되면 가장 오래된 기록을 삭제합니다.</p></div>
    {auth ? <AuthNotice /> : <>
      {error && <div className="notice error-notice" role="alert"><span>{error}</span><button className="button button-small" onClick={() => void load()}><RotateCcw size={15} /> 다시 불러오기</button></div>}
      {sessions?.some(session => !session.problem) && catalog.kind !== 'ready' && <ProblemCatalogStatus />}
      {!sessions && !error ? <Loading /> : sessions?.length === 0 ? <div className="empty-state"><span className="empty-icon"><FileText size={30} /></span><h2>첫 번째 설계를 기다리고 있어요.</h2><p>문제를 고르고 면접을 시작하면 여기에 기록됩니다.</p><a href="/" className="button button-primary">문제 둘러보기 <ArrowRight size={17} /></a></div> : <div className="history-list">
        {sessions?.map(session => <article className="history-row" key={session.id}>
          <div className="history-icon"><FileText size={22} /></div>
          <div className="history-main">
            <div className="history-title"><h2>{title(session)}</h2><span className={`session-state state-${session.status.toLowerCase()}`}>{statusLabels[session.status]}</span></div>
            <p>{formatDate(session.createdAt)}<span>·</span><Clock3 size={13} /> {clockText(session.elapsedMs)} 진행 · {session.timeMode==='unlimited' ? '시간 무제한' : '60분 제한'}</p>
            {confirm === session.id && <div className="delete-confirm" role="alert"><p><strong>{title(session)}</strong> 면접의 대화, 설계와 피드백을 모두 영구 삭제합니다. 삭제한 기록은 복구할 수 없습니다.</p><div><button className="button button-danger button-small" disabled={deleting} onClick={() => void remove(session.id)}>{deleting ? '삭제 중…' : '영구 삭제'}</button><button className="button button-small" disabled={deleting} onClick={() => setConfirm(null)}>취소</button></div></div>}
          </div>
          <div className="history-actions">
            <a className="button button-small" href={`/interviews/${session.id}${session.status === 'COMPLETED' ? '/report' : ''}`}>{session.status === 'COMPLETED' ? '피드백 보기' : '이어 보기'}<ArrowRight size={15} /></a>
            <button className="button button-danger button-small history-delete" aria-label={`${title(session)} 기록 삭제`} onClick={() => setConfirm(session.id)} disabled={deleting}><Trash2 size={15} /> 기록 삭제</button>
          </div>
        </article>)}
      </div>}
    </>}
  </Shell>;
}
