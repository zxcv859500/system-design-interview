'use client';

import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { LoaderCircle, LogIn, LogOut, ShieldCheck, UserRound } from 'lucide-react';
import type { ModelSelection } from '@/lib/types';
import { ApiError, api } from '@/lib/api-client';

export type ServerUser = {id:string;username:string;role:'admin'|'user';preferredModel:ModelSelection|null};
type AuthSession = {user:ServerUser|null;needsSetup:boolean;canBootstrap:boolean};
type AuthState = {kind:'loading'|'hosted'|'error';session:null} | {kind:'ready';session:AuthSession};
const AuthContext=createContext<{state:AuthState;refresh:()=>Promise<void>}>({state:{kind:'loading',session:null},refresh:async()=>{}});
export const useServerAuth=()=>useContext(AuthContext);

function readSession(raw:unknown):AuthSession {
  if(!raw || typeof raw!=='object') throw new Error('Invalid authentication response');
  const data=raw as Record<string,unknown>;
  if(typeof data.needsSetup!=='boolean' || typeof data.canBootstrap!=='boolean') throw new Error('Invalid authentication response');
  if(data.user===null) return {user:null,needsSetup:data.needsSetup,canBootstrap:data.canBootstrap};
  if(!data.user || typeof data.user!=='object') throw new Error('Invalid authentication response');
  const user=data.user as Record<string,unknown>;
  if(typeof user.id!=='string' || typeof user.username!=='string' || !['admin','user'].includes(String(user.role))) throw new Error('Invalid authentication response');
  const model=user.preferredModel as Partial<ModelSelection>|null;
  const preferredModel=model && ['chatgpt','anthropic','gemini','openrouter'].includes(String(model.provider)) && typeof model.id==='string'
    ? {provider:model.provider as ModelSelection['provider'],id:model.id} : null;
  return {needsSetup:data.needsSetup,canBootstrap:data.canBootstrap,
    user:{id:user.id,username:user.username,role:user.role as ServerUser['role'],preferredModel}};
}

export default function ServerAuth({children}:{children:ReactNode}) {
  const [state,setState]=useState<AuthState>({kind:'loading',session:null});
  const sequence=useRef(0);
  const refresh=useCallback(async()=>{
    const request=++sequence.current;
    try {
      const session=readSession(await api<unknown>('/api/auth/session',{cache:'no-store'}));
      if(request===sequence.current) setState({kind:'ready',session});
    } catch(error) {
      if(request!==sequence.current) return;
      setState(error instanceof ApiError && error.status===404 ? {kind:'hosted',session:null} : {kind:'error',session:null});
    }
  },[]);
  useEffect(()=>{void refresh();return()=>{sequence.current++;};},[refresh]);
  return <AuthContext.Provider value={{state,refresh}}>{children}</AuthContext.Provider>;
}

export function AccountControls({dirty=false}:{dirty?:boolean}) {
  const {state}=useServerAuth();
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const inFlight=useRef(false);
  const user=state.kind==='ready' ? state.session.user : null;
  if(!user) return null;
  async function logout() {
    if(inFlight.current || dirty && !window.confirm('저장하지 않은 내용이 있습니다. 로그아웃할까요?')) return;
    inFlight.current=true;setBusy(true);setError('');
    try {
      await api('/api/auth/logout',{method:'POST',body:'{}'});
      window.location.reload();
    } catch {setError('로그아웃하지 못했습니다. 다시 시도해 주세요.');setBusy(false);inFlight.current=false;}
  }
  return <div className="account-controls"><span><UserRound size={14} />{user.username}<small>{user.role==='admin' ? '관리자' : '사용자'}</small></span><button type="button" onClick={()=>void logout()} disabled={busy}>{busy ? <LoaderCircle size={14} className="spin" /> : <LogOut size={14} />} 로그아웃</button>{error && <span className="error-text" role="alert">{error}</span>}</div>;
}

export function AuthScreen() {
  const {state,refresh}=useServerAuth();
  const [mode,setMode]=useState<'login'|'register'>('login');
  const [username,setUsername]=useState('');
  const [password,setPassword]=useState('');
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const inFlight=useRef(false);
  if(state.kind==='loading') return <div className="loading-state" role="status"><LoaderCircle className="spin" size={23} />로그인 상태를 확인하고 있어요.</div>;
  if(state.kind==='error') return <section className="auth-card"><h1>서버 연결을 확인해 주세요.</h1><p>로그인 상태를 불러오지 못했습니다.</p><button className="button" type="button" onClick={()=>void refresh()}>다시 확인</button></section>;
  if(state.kind!=='ready') return null;
  const setup=state.session.needsSetup;
  if(setup && !state.session.canBootstrap) return <section className="auth-card"><ShieldCheck size={25} /><h1>서버에서 먼저 설정해 주세요.</h1><p>서버 컴퓨터에서 앱을 열어 관리자 계정을 만든 뒤, 이 화면을 새로고침해 주세요.</p><button className="button" type="button" onClick={()=>void refresh()}>설정 상태 확인</button></section>;
  const action=setup ? 'setup' : mode;
  async function submit() {
    if(inFlight.current) return;
    inFlight.current=true;setBusy(true);setError('');
    const submittedPassword=password;
    setPassword('');
    try {
      await api(`/api/auth/${action}`,{method:'POST',body:JSON.stringify({username:username.trim(),password:submittedPassword})});
      window.location.reload();
    } catch(error) {
      setError(error instanceof ApiError && error.status===401 ? '아이디 또는 비밀번호를 확인해 주세요.'
        : error instanceof ApiError && error.status===409 ? '이미 사용 중인 아이디이거나 서버 설정이 완료되었습니다. 로그인 화면에서 확인해 주세요.'
        : error instanceof ApiError && error.status===400 ? '아이디와 비밀번호의 입력 조건을 확인해 주세요.'
        : error instanceof ApiError && error.status===429 ? '잠시 후 다시 시도해 주세요.'
        : '요청을 완료하지 못했습니다. 서버 연결을 확인해 주세요.');
      setBusy(false);inFlight.current=false;
    }
  }
  return <section className="auth-card">
    <span className="auth-card-icon">{setup ? <ShieldCheck size={25} /> : <LogIn size={25} />}</span>
    <div className="eyebrow">YOUR DESIGN PRACTICE</div>
    <h1>{setup ? '관리자 계정을 만들어 주세요.' : mode==='login' ? '나의 설계 연습을 이어가세요.' : '연습을 기록할 계정을 만드세요.'}</h1>
    <p>{setup ? '관리자는 서버의 모델 연결을 설정합니다. 대화와 선택한 모델은 각 사용자 계정에 저장됩니다.' : '내 면접 기록과 모델 선택을 계정에 보관합니다.'}</p>
    {!setup && <div className="auth-mode" aria-label="계정 작업"><button type="button" className={mode==='login' ? 'active' : ''} disabled={busy} onClick={()=>{setMode('login');setPassword('');setError('');}}>로그인</button><button type="button" className={mode==='register' ? 'active' : ''} disabled={busy} onClick={()=>{setMode('register');setPassword('');setError('');}}>회원가입</button></div>}
    <form onSubmit={event=>{event.preventDefault();void submit();}}>
      <label htmlFor="account-username">아이디</label>
      <input id="account-username" name="username" type="text" autoComplete="username" autoCapitalize="none" spellCheck={false} value={username} onChange={event=>setUsername(event.target.value)} required minLength={3} maxLength={40} pattern="[A-Za-z0-9_.\-]{3,40}" disabled={busy} aria-describedby="account-username-help" />
      <small id="account-username-help">영문·숫자·밑줄·마침표·하이픈, 3~40자</small>
      <label htmlFor="account-password">비밀번호</label>
      <input id="account-password" name="password" type="password" autoComplete={action==='login' ? 'current-password' : 'new-password'} value={password} onChange={event=>setPassword(event.target.value)} required minLength={10} maxLength={128} disabled={busy} aria-describedby="account-password-help" />
      <small id="account-password-help">10~128자</small>
      {error && <p className="error-text" role="alert">{error}</p>}
      <button className="button button-primary button-full" type="submit" disabled={busy}>{busy ? <LoaderCircle className="spin" size={17} /> : null}{setup ? '관리자 계정 만들기' : mode==='login' ? '로그인' : '계정 만들기'}</button>
    </form>
  </section>;
}
