'use client';

import { useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, ChevronDown, Clock3, LoaderCircle, MessageCircle, Pause, ShieldCheck } from 'lucide-react';
import { PHASES, type InterviewTimeMode, type ModelSelection, type SessionView } from '@/lib/types';
import { randomBrowserId } from '@/lib/browser-id';
import { ApiError, AuthNotice, CheckList, Shell, api, levels, type Problem } from './shared';
import { modelKey, useServerModels } from './server-models';
import { ProblemCatalogStatus, useProblemCatalog } from './problem-catalog';

export default function ProblemDetail({ problemId }: { problemId: string }) {
  const {state}=useProblemCatalog();
  if(state.kind!=='ready') return <Shell><ProblemCatalogStatus /></Shell>;
  const problem=state.catalog.problems.find(item=>item.id===problemId);
  if(!problem) return <Shell><div className="empty-state"><h1>이 문제를 찾을 수 없습니다.</h1><p>현재 연습할 수 있는 문제 목록에서 다른 문제를 골라 주세요.</p><a className="button button-primary" href="/">문제 목록으로 돌아가기</a></div></Shell>;
  return <Shell><ProblemDetailContent key={`${problem.id}:${problem.version}`} problem={problem} /></Shell>;
}

function ProblemDetailContent({problem}:{problem:Problem}) {
  const {state,refreshing,refresh}=useServerModels();
  const [busy,setBusy]=useState(false);
  const [savingPreference,setSavingPreference]=useState(false);
  const [preferenceNotice,setPreferenceNotice]=useState('');
  const [timeMode,setTimeMode]=useState<InterviewTimeMode>('timed');
  const [error,setError]=useState('');
  const [auth,setAuth]=useState(false);
  const [selection,setSelection]=useState('');
  const request=useRef<{id:string;model?:ModelSelection;timeMode:InterviewTimeMode}|null>(null);
  const inFlight=useRef(false);
  const preferenceSequence=useRef(0);
  const options=state.kind==='ready' ? state.catalog.providers.filter(provider=>provider.connected).flatMap(provider=>
    provider.models.map(model=>({provider:provider.id,id:model.id,name:model.name}))) : [];
  const defaultKey=state.kind==='ready' && state.catalog.defaultModel ? modelKey(state.catalog.defaultModel) : '';
  const savedUnavailable=state.kind==='ready' && !!state.catalog.preferredModel && !options.some(model=>modelKey(model)===modelKey(state.catalog.preferredModel!));
  const selectedKey=selection || (savedUnavailable ? '' : options.some(model=>modelKey(model)===defaultKey) ? defaultKey : options[0] ? modelKey(options[0]) : '');
  const selected=options.find(model=>modelKey(model)===selectedKey);
  const modelReady=state.kind==='hosted' || state.kind==='ready' && !!selected && !refreshing;

  async function choose(value:string) {
    if(inFlight.current || savingPreference) return;
    const model=options.find(option=>modelKey(option)===value);
    if(!model) return;
    setSelection(value);request.current=null;setError('');setPreferenceNotice('');
    const sequence=++preferenceSequence.current;
    setSavingPreference(true);
    try {
      await api('/api/preferences',{method:'POST',body:JSON.stringify({model:{provider:model.provider,id:model.id}})});
      if(sequence===preferenceSequence.current) setPreferenceNotice('다음 면접에도 이 모델을 기본으로 선택합니다.');
    } catch {
      if(sequence===preferenceSequence.current) setPreferenceNotice('기본 모델을 저장하지 못했습니다. 면접 시작 시 다시 저장합니다.');
    } finally {if(sequence===preferenceSequence.current) setSavingPreference(false);}
  }

  async function start() {
    if(inFlight.current || !modelReady || savingPreference) return;
    inFlight.current=true;setBusy(true);setError('');
    if(!request.current) {
      request.current={id:randomBrowserId(),timeMode,...(selected ? {model:{provider:selected.provider,id:selected.id}} : {})};
      if(selected) setSelection(modelKey(selected));
    }
    try {
      const pending=request.current;
      if(pending.model) await api('/api/preferences',{method:'POST',body:JSON.stringify({model:pending.model})});
      const session=await api<SessionView>('/api/interviews',{method:'POST',body:JSON.stringify({problemId:problem.id,requestId:pending.id,timeMode:pending.timeMode,...(pending.model ? {model:pending.model} : {})})});
      window.location.assign(`/interviews/${session.id}`);
    } catch(error) {
      if(error instanceof ApiError && error.status===401) setAuth(true);
      else setError(error instanceof ApiError && error.status<500 ? error.message : '면접을 시작하지 못했습니다. 다시 시도하면 같은 요청을 확인하므로 면접이 중복 생성되지 않습니다.');
      setBusy(false);inFlight.current=false;
    }
  }

  return <>
    <a className="back-link" href="/"><ArrowLeft size={16} /> 문제 목록</a>
    <div className="detail-layout">
      <article className="problem-detail">
        <div className="detail-badges"><span className={`level-label level-${problem.level}`}>{levels[problem.level]}</span><span>시스템 디자인</span></div>
        <h1>{problem.title}</h1><p className="detail-lead">{problem.summary}</p>
        <div className="detail-block"><h2>문제</h2><p>{problem.prompt}</p></div>
        <div className="detail-block"><h2>함께 다룰 범위</h2><CheckList items={problem.scope} /></div>
        <div className="detail-block"><h2>설계에 담아 주세요</h2><ol className="deliverables">{problem.deliverables.map((text,index)=><li key={text}><span>{String(index+1).padStart(2,'0')}</span>{text}</li>)}</ol></div>
        <div className="tag-list">{problem.tags.map(tag=><span key={tag}>{tag}</span>)}</div>
      </article>
      <aside className="start-panel">
        <div className="eyebrow">YOUR INTERVIEW</div><h2>생각을 말로 풀어볼까요?</h2>
        <div className="start-meta"><span><Clock3 size={18} /> {timeMode==='timed' ? '60분 제한' : '시간 무제한'}</span><span><MessageCircle size={18} /> 한국어</span></div>
        <fieldset className="time-mode-picker" disabled={busy}>
          <legend>면접 시간 모드</legend>
          <label className={timeMode==='timed' ? 'selected' : ''}><input type="radio" name="interview-time-mode" value="timed" checked={timeMode==='timed'} onChange={()=>{setTimeMode('timed');request.current=null;}} /><span><strong>실전 모드</strong><small>실제 면접처럼 60분 안에 진행</small></span></label>
          <label className={timeMode==='unlimited' ? 'selected' : ''}><input type="radio" name="interview-time-mode" value="unlimited" checked={timeMode==='unlimited'} onChange={()=>{setTimeMode('unlimited');request.current=null;}} /><span><strong>시간 무제한</strong><small>시간 압박 없이 충분히 연습</small></span></label>
        </fieldset>
        {state.kind!=='hosted' && <div className="interview-model-picker">
          <label htmlFor="interview-model">면접 모델</label>
          {state.kind==='loading' ? <p role="status">연결된 모델을 확인하고 있어요.</p>
            : state.kind==='error' ? <><p className="error-text" role="alert">모델 목록을 불러오지 못했습니다.</p><button className="model-provider-link" type="button" onClick={()=>void refresh()}>다시 확인</button></>
            : <>
              <div className="model-select-wrap"><select id="interview-model" value={selectedKey} disabled={busy || savingPreference || refreshing || !options.length} onChange={event=>void choose(event.target.value)}>
                {!options.length && <option value="">연결된 모델이 없습니다</option>}
                {!!options.length && !selectedKey && <option value="" disabled>사용할 모델을 선택해 주세요</option>}
                {selection && !selected && <option value={selection}>선택한 모델을 현재 사용할 수 없습니다</option>}
                {state.kind==='ready' && state.catalog.providers.filter(provider=>provider.connected && provider.models.length).map(provider=><optgroup key={provider.id} label={provider.name}>{provider.models.map(model=><option key={model.id} value={modelKey({provider:provider.id,id:model.id})}>{model.name}</option>)}</optgroup>)}
              </select><ChevronDown size={16} aria-hidden="true" /></div>
              {!options.length ? <p>관리자가 서버에 모델을 연결하면 면접을 시작할 수 있습니다.</p> : <p>이번 면접의 대화와 최종 평가에 같은 모델을 사용합니다.</p>}
              {savedUnavailable && !selection && <p className="model-unavailable" role="status">저장한 기본 모델을 현재 사용할 수 없습니다. 사용할 모델을 직접 선택해 주세요.</p>}
              {savingPreference && <p role="status">기본 모델을 저장하고 있어요.</p>}
              {preferenceNotice && <p role="status">{preferenceNotice}</p>}
              <a className="model-provider-link" href="#server-model-connections">서버 연결 확인</a>
            </>}
        </div>}
        <ol className="phase-list">{PHASES.map((phase,index)=><li key={phase}><span>{index+1}</span>{phase}</li>)}</ol>
        <div className="start-note"><Pause size={16} /><p>면접관이 응답을 준비하는 동안 면접 시간은 멈춥니다.</p></div>
        <p className="retention-note">면접 기록은 최근 30개까지 보관합니다. 새 세션이 31번째가 되면 가장 오래된 기록을 자동 삭제합니다.</p>
        <div className="privacy-note"><ShieldCheck size={17} /><p>답변과 설계는 선택한 모델 제공자에게 전달됩니다. 비밀키나 실제 고객 정보는 입력하지 마세요.</p></div>
        {auth ? <AuthNotice /> : <button className="button button-primary button-full" onClick={()=>void start()} disabled={busy || savingPreference || !modelReady}>{busy ? <><LoaderCircle size={18} className="spin" /> 면접 준비 중</> : <>면접 시작하기 <ArrowRight size={18} /></>}</button>}
        {error && <p className="error-text" role="alert">{error}</p>}
        <p className="start-footnote">하나의 정답보다, 일관된 판단 과정을 연습합니다.</p>
      </aside>
    </div>
  </>;
}
