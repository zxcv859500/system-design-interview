'use client';

import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowUpRight, Check, CircleAlert, LoaderCircle, LogIn, RotateCcw, Unplug } from 'lucide-react';
import type { ModelProvider } from '@/lib/types';
import { useServerAuth } from './server-auth';
import { useServerModels } from './server-models';

type PlanStatus = {
  local:true;
  remote?:boolean;
  connected:boolean;
  planEnabled:boolean;
  account?:{email?:string;name?:string};
  error?:string;
  csrfToken:string;
};
type ConnectionState = {kind:'loading'|'hosted'|'error';status:null;remote?:boolean} | {kind:'local';status:PlanStatus};
const PlanContext=createContext<ConnectionState>({kind:'loading',status:null});
const usageUrl='https://chatgpt.com/settings/usage';

function readStatus(value:unknown):PlanStatus {
  if(!value || typeof value!=='object') throw new Error('플랜 연결 상태를 확인할 수 없는 응답입니다.');
  const data=value as Record<string,unknown>;
  if(data.local!==true || typeof data.connected!=='boolean' || typeof data.planEnabled!=='boolean' || typeof data.csrfToken!=='string' || !data.csrfToken || (data.remote!==undefined && typeof data.remote!=='boolean')) {
    throw new Error('플랜 연결 상태를 확인할 수 없는 응답입니다.');
  }
  const account=data.account && typeof data.account==='object' ? data.account as Record<string,unknown> : null;
  return {local:true,connected:data.connected,planEnabled:data.planEnabled,csrfToken:data.csrfToken,
    ...(typeof data.remote==='boolean' ? {remote:data.remote} : {}),
    ...(typeof data.error==='string' ? {error:data.error} : {}),
    ...(account ? {account:{...(typeof account.email==='string' ? {email:account.email} : {}),...(typeof account.name==='string' ? {name:account.name} : {})}} : {})};
}

async function responseBody(response:Response):Promise<unknown> {
  return response.json().catch(()=>{throw new Error('연결 서버의 응답을 읽을 수 없습니다. 다시 확인해 주세요.');});
}
function errorMessage(body:unknown,fallback:string) {
  return body && typeof body==='object' && 'error' in body && typeof body.error==='string' ? body.error : fallback;
}

export default function PlanConnection({children}:{children:ReactNode}) {
  const {state:auth}=useServerAuth();
  const {state:models,refresh:refreshModels}=useServerModels();
  const canViewPlan=auth.kind==='hosted' || auth.kind==='ready' && auth.session.user?.role==='admin';
  const [connection,setConnection]=useState<ConnectionState>({kind:'loading',status:null});
  const [error,setError]=useState('');
  const [notice,setNotice]=useState('');
  const [busy,setBusy]=useState<'refresh'|'connect'|'disconnect'|null>(null);
  const inFlight=useRef(false);

  const refresh=useCallback(async()=>{
    try {
      const response=await fetch('/__plan/status',{credentials:'same-origin',cache:'no-store'});
      const localHost=['localhost','127.0.0.1','[::1]','::1'].includes(window.location.hostname);
      if(response.status===404 && !localHost) {setConnection({kind:'hosted',status:null});setError('');return;}
      const body=await responseBody(response);
      if(!response.ok) throw new Error(errorMessage(body,'플랜 연결 상태를 불러오지 못했습니다. 로컬 서버가 실행 중인지 확인해 주세요.'));
      const status=readStatus(body);
      setConnection({kind:'local',status});setError(status.error || '');
    } catch(e) {
      // Never keep an unverified connected badge or stale CSRF token after a failed check.
      setConnection(previous=>({kind:'error',status:null,remote:previous.kind==='local' ? previous.status.remote : previous.remote}));
      setError(e instanceof Error ? e.message : '플랜 연결 상태를 불러오지 못했습니다. 다시 확인해 주세요.');
    }
  },[]);
  useEffect(()=>{if(canViewPlan) void Promise.resolve().then(refresh);},[refresh,canViewPlan]);
  async function recheck() {
    if(inFlight.current) return;
    inFlight.current=true;setBusy('refresh');setNotice('');
    try {await Promise.all([refresh(),refreshModels()]);} finally {inFlight.current=false;setBusy(null);}
  }
  async function action(kind:'connect'|'disconnect') {
    if(inFlight.current || !canViewPlan || models.kind==='ready' && !models.catalog.canManage || connection.kind!=='local' || connection.status.remote || !connection.status.csrfToken) return;
    inFlight.current=true;setBusy(kind);setError('');setNotice('');
    try {
      const response=await fetch(`/__plan/${kind}`,{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json','X-Local-CSRF':connection.status.csrfToken},body:'{}'});
      const body=await responseBody(response);
      if(!response.ok) throw new Error(errorMessage(body,kind==='connect' ? 'ChatGPT 연결을 시작하지 못했습니다. 다시 확인해 주세요.' : '연결을 해제하지 못했습니다. 다시 확인해 주세요.'));
      if(kind==='connect') {
        if(!body || typeof body!=='object' || !('url' in body) || typeof body.url!=='string') throw new Error('로그인 주소를 확인하지 못했습니다. 다시 확인해 주세요.');
        const destination=new URL(body.url,window.location.origin);
        if(destination.origin!==window.location.origin || destination.pathname!=='/__plan/authorize' || destination.username || destination.password) throw new Error('ChatGPT 연결을 시작할 주소를 확인하지 못했습니다.');
        window.location.assign(destination.href);
      } else {
        const revoked=body && typeof body==='object' && 'revoked' in body && body.revoked===true;
        await Promise.all([refresh(),refreshModels()]);
        if(!revoked) setNotice('연결 해제 결과를 확인하지 못했습니다. ChatGPT 설정에서 연결 상태를 확인해 주세요.');
      }
    } catch(e) {setError(e instanceof Error ? e.message : '연결 요청을 완료하지 못했습니다. 다시 확인해 주세요.');}
    finally {inFlight.current=false;setBusy(null);}
  }

  const status=connection.status;
  const active=!!status?.connected && status.planEnabled;
  const remote=(connection.kind==='local' ? connection.status.remote===true : connection.remote===true) || models.kind==='ready' && !models.catalog.canManage;
  const account=[status?.account?.name,status?.account?.email].filter(Boolean).join(' · ');
  return <PlanContext.Provider value={connection}>
    {canViewPlan && connection.kind!=='loading' && connection.kind!=='hosted' && <section id="chatgpt-plan-connection" className={`plan-connection ${active ? 'plan-connected' : ''}`} aria-label="ChatGPT 플랜 연결">
      <div className="plan-connection-main"><span className="plan-connection-icon">{active ? <Check size={17} /> : connection.kind==='error' ? <CircleAlert size={17} /> : <LogIn size={17} />}</span><div className="plan-connection-copy"><strong>{remote ? active ? '서버의 ChatGPT 플랜 사용 중' : '서버에서 ChatGPT 플랜 연결이 필요합니다' : active ? '플랜 사용량 사용 중' : status?.connected ? 'ChatGPT 계정 연결됨 · 플랜 사용 권한 필요' : 'ChatGPT 플랜 연결'}</strong>{!remote && status?.connected && account && <span className="plan-account">{account}</span>}<p>{remote ? active ? '관리자 본인의 GPT 요청에 서버의 ChatGPT 플랜을 사용합니다. 연결 변경은 서버 컴퓨터에서 진행하세요.' : '서버 컴퓨터에서 ChatGPT 플랜을 연결한 뒤 상태를 새로고침해 주세요.' : active ? 'GPT 모델은 관리자 본인의 ChatGPT 플랜을 사용합니다. Claude·Gemini·OpenRouter는 별도의 API 연결을 사용합니다.' : 'GPT 모델의 사용량은 연결한 ChatGPT 플랜에서 차감됩니다.'}</p></div><div className="plan-connection-actions">
        {remote ? <button className="plan-recheck" disabled={!!busy} onClick={recheck}>{busy==='refresh' ? <LoaderCircle size={13} className="spin" /> : <RotateCcw size={13} />} 상태 새로고침</button> : active ? <a className="plan-usage-link" href={usageUrl} target="_blank" rel="noopener noreferrer">사용량 관리 <ArrowUpRight size={14} /></a> : <button className="plan-connect-button" disabled={!!busy || connection.kind!=='local'} onClick={()=>action('connect')}>{busy==='connect' ? <LoaderCircle size={15} className="spin" /> : null}Continue with ChatGPT</button>}
        {!remote && status?.connected && <button className="plan-disconnect" disabled={!!busy} onClick={()=>action('disconnect')}>{busy==='disconnect' ? <LoaderCircle size={13} className="spin" /> : <Unplug size={13} />} 연결 해제</button>}
        {!remote && (error || connection.kind==='error') && <button className="plan-recheck" disabled={!!busy} onClick={recheck}>{busy==='refresh' ? <LoaderCircle size={13} className="spin" /> : <RotateCcw size={13} />} 다시 확인</button>}
      </div></div>
      {error && <p className="plan-connection-error" role="alert">{error}</p>}
      {notice && <p className="plan-connection-error" role="status">{notice} <a href={usageUrl} target="_blank" rel="noopener noreferrer">ChatGPT 설정 열기</a></p>}
    </section>}
    {children}
  </PlanContext.Provider>;
}

export function PlanUsageRecovery({error,provider}:{error?:string;provider?:ModelProvider}) {
  const connection=useContext(PlanContext);
  if(error && provider && provider!=='chatgpt') return <a href="#server-model-connections">서버의 {{anthropic:'Claude',gemini:'Gemini',openrouter:'OpenRouter'}[provider]} 연결과 API 사용량을 확인해 주세요.</a>;
  if(!error || !/QUOTA_EXCEEDED|PLAN_|CHATGPT_|USAGE_LIMIT|LIMIT_REACHED|플랜|사용량|연결|로그인|권한/i.test(error)) return null;
  if(connection.kind==='loading') return null;
  if(connection.kind==='hosted') return error.includes('QUOTA_EXCEEDED') ? <a href="https://platform.openai.com/settings/organization/billing/" target="_blank" rel="noopener noreferrer">API 결제 설정 확인</a> : null;
  if((connection.kind==='local' && connection.status.remote) || (connection.kind==='error' && connection.remote)) return <a href="#chatgpt-plan-connection">서버 컴퓨터에서 ChatGPT 플랜 연결과 사용량을 확인해 주세요.</a>;
  if(connection.kind==='local' && connection.status.connected && connection.status.planEnabled) return <a href={usageUrl} target="_blank" rel="noopener noreferrer">ChatGPT 플랜 사용량 확인 <ArrowUpRight size={13} /></a>;
  return <a href="#chatgpt-plan-connection">ChatGPT 플랜 연결 확인 ↑</a>;
}
