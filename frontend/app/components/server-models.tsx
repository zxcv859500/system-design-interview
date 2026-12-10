'use client';

import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { Check, ChevronDown, LoaderCircle, RotateCcw, Settings2, Unplug } from 'lucide-react';
import type { ModelCatalog, ModelConnection, ModelProvider, ModelSelection } from '@/lib/types';
import { ApiError, api } from '@/lib/api-client';
import { useServerAuth } from './server-auth';

type CatalogState = {kind:'loading'|'hosted'|'error';catalog:null;error?:string} | {kind:'ready';catalog:ModelCatalog};
type ModelsContextValue = {state:CatalogState;refreshing:boolean;refresh:()=>Promise<void>};
const ModelsContext = createContext<ModelsContextValue>({state:{kind:'loading',catalog:null},refreshing:false,refresh:async()=>{}});
const providerIds:ModelProvider[] = ['chatgpt','anthropic','gemini','openrouter'];
const providerNames:Record<ModelProvider,string> = {chatgpt:'ChatGPT',anthropic:'Claude',gemini:'Gemini',openrouter:'OpenRouter'};
export const modelKey = (model:ModelSelection) => `${model.provider}:${model.id}`;
export const useServerModels = () => useContext(ModelsContext);

export function modelLabel(model?:ModelSelection) {
  if(!model) return 'GPT-6 Astra · ChatGPT';
  return `${model.name || model.id} · ${providerNames[model.provider] || model.provider}`;
}

function readCatalog(value:unknown):ModelCatalog {
  if(!value || typeof value!=='object') throw new Error('모델 목록을 확인하지 못했습니다.');
  const data=value as Record<string,unknown>;
  if(typeof data.canManage!=='boolean' || !Array.isArray(data.providers) || data.providers.length>providerIds.length) throw new Error('모델 목록을 확인하지 못했습니다.');
  const providers=data.providers.map((raw):ModelConnection=>{
    if(!raw || typeof raw!=='object') throw new Error('제공자 정보를 확인하지 못했습니다.');
    const entry=raw as Record<string,unknown>;
    if(!providerIds.includes(entry.id as ModelProvider) || typeof entry.name!=='string' || typeof entry.connected!=='boolean' || !Array.isArray(entry.models) || entry.models.length>500) throw new Error('제공자 정보를 확인하지 못했습니다.');
    const models=entry.models.map(rawModel=>{
      if(!rawModel || typeof rawModel!=='object') throw new Error('모델 정보를 확인하지 못했습니다.');
      const model=rawModel as Record<string,unknown>;
      if(typeof model.id!=='string' || !model.id || model.id.length>200 || typeof model.name!=='string' || model.name.length>200) throw new Error('모델 정보를 확인하지 못했습니다.');
      return {id:model.id,name:model.name};
    });
    return {id:entry.id as ModelProvider,name:entry.name,connected:entry.connected,models,
      ...(typeof entry.error==='string' ? {error:entry.error} : {})};
  });
  if(new Set(providers.map(provider=>provider.id)).size!==providers.length) throw new Error('제공자 정보를 확인하지 못했습니다.');
  const selected=data.defaultModel as Partial<ModelSelection>|null;
  if(selected!==null && (!selected || !providerIds.includes(selected.provider as ModelProvider) || typeof selected.id!=='string' || !selected.id)) throw new Error('기본 모델을 확인하지 못했습니다.');
  const preferred=data.preferredModel as Partial<ModelSelection>|null;
  const preferredModel=preferred && providerIds.includes(preferred.provider as ModelProvider) && typeof preferred.id==='string'
    ? {provider:preferred.provider as ModelProvider,id:preferred.id} : null;
  return {canManage:data.canManage,providers,defaultModel:selected ? {provider:selected.provider as ModelProvider,id:selected.id!} : null,preferredModel};
}

function ProviderConnection({provider,canManage,refresh}:{provider:ModelConnection;canManage:boolean;refresh:()=>Promise<void>}) {
  const [key,setKey]=useState('');
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const [notice,setNotice]=useState('');
  const inFlight=useRef(false);
  const apiProvider=provider.id!=='chatgpt';

  async function update(disconnect=false) {
    if(!canManage || !apiProvider || inFlight.current || !disconnect && !key.trim()) return;
    inFlight.current=true;setBusy(true);setError('');setNotice('');
    const submittedKey=key.trim();
    setKey('');
    try {
      await api(`/api/providers/${provider.id}`,disconnect ? {method:'DELETE'} : {method:'POST',body:JSON.stringify({apiKey:submittedKey})});
      await refresh();
      setNotice(disconnect ? '서버 연결을 해제했습니다.' : '서버에 연결했습니다. 면접에서 모델을 선택할 수 있습니다.');
    } catch(error) {
      // Credentials and upstream error bodies never become visible form feedback.
      setError(error instanceof ApiError && error.status===403
        ? '연결 설정은 서버 컴퓨터에서 변경해 주세요.'
        : disconnect ? '연결을 해제하지 못했습니다. 다시 확인해 주세요.' : '연결하지 못했습니다. API 키의 유효성·권한과 서버의 네트워크를 확인해 주세요.');
    } finally {inFlight.current=false;setBusy(false);}
  }

  return <article className="model-provider">
    <div className="model-provider-heading"><strong>{provider.name}</strong><span className={provider.connected ? 'provider-connected' : ''}>{provider.connected ? <><Check size={13} /> 연결됨 · {provider.models.length}개 모델</> : '연결 안 됨'}</span></div>
    <p>{provider.id==='chatgpt' ? '서버에 연결한 ChatGPT 플랜의 모델을 사용합니다.' : provider.id==='openrouter' ? '여러 제공자의 모델을 선택할 수 있으며, 사용량은 서버에 연결한 OpenRouter 계정에 청구됩니다.' : '서버의 API 키를 사용하며, 해당 제공자의 API 사용량이 발생합니다.'}</p>
    {provider.error && <p className="error-text" role="status">{provider.error}</p>}
    {canManage && provider.id==='chatgpt' && <a className="model-provider-link" href="#chatgpt-plan-connection">ChatGPT 플랜 연결 관리</a>}
    {canManage && provider.id==='openrouter' && <a className="model-provider-link" href="https://openrouter.ai/settings/keys" target="_blank" rel="noopener noreferrer">OpenRouter API 키 관리</a>}
    {canManage && apiProvider && <form className="provider-key-form" onSubmit={event=>{event.preventDefault();void update();}}>
      <label htmlFor={`provider-key-${provider.id}`}>{provider.connected ? 'API 키 변경' : 'API 키'}</label>
      <input id={`provider-key-${provider.id}`} name={`provider-key-${provider.id}`} type="password" autoComplete="off" spellCheck={false} value={key} maxLength={4096} disabled={busy} onChange={event=>setKey(event.target.value)} placeholder="서버에 연결할 API 키" />
      <div><button className="button button-small" type="submit" disabled={busy || !key.trim()}>{busy ? <LoaderCircle size={14} className="spin" /> : null}{provider.connected ? '키 변경' : '연결하기'}</button>{provider.connected && <button type="button" className="plan-disconnect" disabled={busy} onClick={()=>void update(true)}><Unplug size={13} /> 연결 해제</button>}</div>
    </form>}
    {error && <p className="error-text" role="alert">{error}</p>}
    {notice && <p className="provider-notice" role="status">{notice}</p>}
  </article>;
}

export default function ServerModels({children}:{children:ReactNode}) {
  const {state:auth}=useServerAuth();
  const authenticated=auth.kind==='hosted' || auth.kind==='ready' && !!auth.session.user;
  const [state,setState]=useState<CatalogState>({kind:'loading',catalog:null});
  const [refreshing,setRefreshing]=useState(false);
  const sequence=useRef(0);
  const refresh=useCallback(async()=>{
    if(!authenticated) {setRefreshing(false);setState({kind:'loading',catalog:null});return;}
    const request=++sequence.current;
    setRefreshing(true);
    setState(previous=>previous.kind==='ready' ? previous : {kind:'loading',catalog:null});
    try {
      const catalog=readCatalog(await api<unknown>('/api/models',{cache:'no-store'}));
      if(request===sequence.current) setState({kind:'ready',catalog});
    } catch(error) {
      if(request!==sequence.current) return;
      if(error instanceof ApiError && error.status===404) setState({kind:'hosted',catalog:null});
      else setState({kind:'error',catalog:null,error:'서버의 모델 목록을 불러오지 못했습니다. 연결 상태를 확인해 주세요.'});
    } finally {if(request===sequence.current) setRefreshing(false);}
  },[authenticated]);
  useEffect(()=>{if(!authenticated) {sequence.current++;setState({kind:'loading',catalog:null});return;} void refresh();return()=>{sequence.current++;};},[authenticated,refresh]);
  const count=state.kind==='ready' ? state.catalog.providers.filter(provider=>provider.connected).length : 0;

  return <ModelsContext.Provider value={{state,refreshing,refresh}}>
    {authenticated && state.kind!=='hosted' && <details id="server-model-connections" className="server-model-connections">
      <summary><Settings2 size={17} /><span>서버 모델 연결</span><small>{state.kind==='loading' ? '확인 중' : state.kind==='ready' ? `${count}개 제공자 연결됨` : '확인 필요'}</small><ChevronDown size={16} /></summary>
      <div className="server-model-content">
        <div className="server-model-intro"><p>{state.kind==='ready' && !state.catalog.canManage ? '서버에 연결된 모델을 면접에서 선택할 수 있습니다. 연결 변경은 서버 컴퓨터의 관리자가 진행합니다.' : '제공자 연결은 서버에서 관리합니다. Claude·Gemini·OpenRouter API 모델은 사용자에게 제공하며, ChatGPT 플랜은 관리자 본인이 사용합니다.'}</p><button className="button button-small" type="button" disabled={refreshing} onClick={()=>void refresh()}><RotateCcw size={14} /> 목록 새로고침</button></div>
        {state.kind==='loading' && <p className="model-catalog-status" role="status"><LoaderCircle size={16} className="spin" /> 연결과 모델 목록을 확인하고 있어요.</p>}
        {state.kind==='error' && <p className="error-text" role="alert">{state.error}</p>}
        {state.kind==='ready' && <div className="model-provider-grid">{state.catalog.providers.map(provider=><ProviderConnection key={provider.id} provider={provider} canManage={state.catalog.canManage} refresh={refresh} />)}</div>}
      </div>
    </details>}
    {children}
  </ModelsContext.Provider>;
}
