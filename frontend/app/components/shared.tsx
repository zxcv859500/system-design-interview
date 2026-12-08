'use client';

import { usePathname } from 'next/navigation';
import { ArrowUpRight, Check, LoaderCircle, Network, LogIn } from 'lucide-react';
import type { ReactNode } from 'react';
import PlanConnection from './plan-connection';
import ServerModels from './server-models';
import { AccountControls, AuthScreen, useServerAuth } from './server-auth';

export type { Problem } from '@/lib/problem-types';
export const levels: Record<string, string> = { beginner: '입문', intermediate: '중급', advanced: '고급' };
export const statusLabels: Record<string, string> = { ACTIVE: '진행 중', FINISHING: '면접 마무리 중', EVALUATING: '피드백 작성 중', COMPLETED: '완료', EVALUATION_FAILED: '피드백 재시도 필요' };

export { ApiError, api } from '@/lib/api-client';
export function Shell({ children, wide = false, dirty = false }: { children: ReactNode; wide?: boolean; dirty?: boolean }) {
  return <ShellContent wide={wide} dirty={dirty}>{children}</ShellContent>;
}
function ShellContent({ children, wide = false, dirty = false }: { children: ReactNode; wide?: boolean; dirty?: boolean }) {
  const path = usePathname();
  const {state}=useServerAuth();
  const authenticated=state.kind==='hosted' || state.kind==='ready' && !!state.session.user;
  function leave(event: React.MouseEvent<HTMLAnchorElement>) {
    if (dirty && !window.confirm('저장하지 않은 변경이 있습니다. 이 화면을 나갈까요?')) event.preventDefault();
  }
  return <div className="app-shell">
    <header className="site-header"><div className="header-inner">
      <a href="/" className="brand" onClick={leave}><span className="brand-icon"><Network size={20} strokeWidth={2.3} /></span><span>설계면접<span className="brand-dot">.</span></span></a>
      <nav aria-label="주요 메뉴"><a className={path === '/' || path.startsWith('/problems') ? 'nav-active' : ''} href="/" onClick={leave}>문제 연습</a><a className={path.startsWith('/history') ? 'nav-active' : ''} href="/history" onClick={leave}>내 기록</a></nav>
      <span className="header-label"><span className="status-dot" /> 한국어 AI 모의면접</span>
      <AccountControls dirty={dirty} />
    </div></header>
    {authenticated ? <ServerModels><PlanConnection><main className={wide ? 'page-container page-wide' : 'page-container'}>{children}</main></PlanConnection></ServerModels> : <main className="page-container"><AuthScreen /></main>}
    {!wide && <footer className="site-footer"><span>좋은 설계는, 좋은 질문에서 시작됩니다.</span><span>설계면접 © {new Date().getFullYear()}</span></footer>}
  </div>;
}
export function AuthNotice() {
  const path = usePathname();
  const {state}=useServerAuth();
  if(state.kind!=='hosted') return <div className="notice auth-notice"><LogIn size={20} /><div><strong>로그인이 필요합니다.</strong><p>세션이 만료되었거나 로그인 상태를 확인하지 못했습니다. 새로고침하면 로그인 화면으로 이동합니다.</p><button className="button button-primary" type="button" onClick={()=>window.location.reload()}>로그인 화면 열기</button></div></div>;
  return <div className="notice auth-notice"><LogIn size={20} /><div><strong>내 면접을 안전하게 보관하려면 로그인해 주세요.</strong><p>로그인한 계정에서 대화와 설계 기록을 이어갈 수 있습니다.</p><a className="button button-primary" href={`/signin-with-chatgpt?return_to=${encodeURIComponent(path)}`} target="_top">ChatGPT로 로그인 <ArrowUpRight size={16} /></a></div></div>;
}
export function Loading({ text = '불러오는 중입니다' }: { text?: string }) { return <div className="loading-state" role="status"><LoaderCircle className="spin" size={23} /><span>{text}</span></div>; }
export function CheckList({ items }: { items: string[] }) { return <ul className="check-list">{items.map(item => <li key={item}><Check size={16} /><span>{item}</span></li>)}</ul>; }
export function formatDate(value: number) { return new Intl.DateTimeFormat('ko-KR', { month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(value)); }
export function clockText(ms: number) { const total = Math.max(0, Math.floor(ms / 1000)); return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`; }
