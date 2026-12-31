'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, Check, CircleAlert, Clock3, FileCode2, FileText, Flag, LoaderCircle, MessageSquare, Mic, MicOff, Network, Pause, RotateCcw, Save, Send, ShieldCheck } from 'lucide-react';
import { PROMPT_VERSION, emptyWorkspace, isIterativePhase, phaseNamesForPrompt, substepNameForPhase, workspaceTabForPhase, type Mutation, type SessionView, type Workspace } from '@/lib/types';
import { randomBrowserId } from '@/lib/browser-id';
import DiagramEditor from './diagram-editor';
import InterviewReport from './report';
import { PlanUsageRecovery } from './plan-connection';
import { modelLabel, useServerModels } from './server-models';
import { ApiError, AuthNotice, Loading, Shell, api, clockText, statusLabels } from './shared';
import { useSessionProblem } from './problem-catalog';
import { useServerAuth } from './server-auth';
import { useVoiceInput } from './voice-input';

type WorkspaceTab = 'diagram'|'notes'|'api'|'data';
type PendingRequest = { mutation:Mutation; edit:number };
const tabs:{id:WorkspaceTab;label:string;icon:typeof Network}[]=[{id:'diagram',label:'설계 캔버스',icon:Network},{id:'notes',label:'메모',icon:FileText},{id:'api',label:'API 설계',icon:FileCode2},{id:'data',label:'Core Entities',icon:FileText}];

export default function InterviewRoom({id,reportOnly=false}:{id:string;reportOnly?:boolean}) {
  const [session,setSession]=useState<SessionView|null>(null);
  const {state:modelState,refresh:refreshModels}=useServerModels();
  const problem=useSessionProblem(session);
  const {state:authState}=useServerAuth();
  const authenticated=authState.kind==='hosted' || authState.kind==='ready' && !!authState.session.user;
  const latest=useRef<SessionView|null>(null);
  const [document,setDocument]=useState<Workspace>(emptyWorkspace);
  const documentRef=useRef<Workspace>(emptyWorkspace());
  const initialized=useRef(false);
  const editCount=useRef(0), savedEdit=useRef(0);
  const [dirty,setDirty]=useState(false);
  const [tab,setTab]=useState<WorkspaceTab>('diagram');
  const [draft,setDraft]=useState('');
  const draftRef=useRef('');
  const appendTranscript=useCallback((text:string)=>{
    const current=draftRef.current;
    const separator=current && !/\s$/.test(current) ? ' ' : '';
    const addition=`${separator}${text}`;
    const next=`${current}${addition}`.slice(0,8000);
    draftRef.current=next;setDraft(next);
    return next.length===current.length+addition.length;
  },[]);
  const voice=useVoiceInput(appendTranscript);
  const [busy,setBusy]=useState<Mutation['action']|null>(null);
  const inFlight=useRef(false);
  const [error,setError]=useState('');
  const [auth,setAuth]=useState(false);
  const [missing,setMissing]=useState(false);
  const [providerBlocked,setProviderBlocked]=useState(false);
  const [providerBlockMessage,setProviderBlockMessage]=useState('');
  const [pollError,setPollError]=useState(false);
  const [uncertain,setUncertain]=useState<PendingRequest|null>(null);
  const [confirmFinish,setConfirmFinish]=useState(false);
  const [now,setNow]=useState(()=>Date.now());
  const [serverOffset,setServerOffset]=useState(0);
  const chatEnd=useRef<HTMLDivElement>(null);

  useEffect(()=>{
    if(session) setTab(workspaceTabForPhase(session.promptVersion,session.phase));
  },[session?.phase,session?.promptVersion]);

  const accept=useCallback((incoming:SessionView,committed?:PendingRequest)=>{
    setProviderBlocked(false);setProviderBlockMessage('');
    if(committed?.mutation.document) savedEdit.current=Math.max(savedEdit.current,committed.edit);
    if(!latest.current || incoming.version>=latest.current.version) {
      latest.current=incoming;
      setServerOffset(incoming.serverNow-Date.now());
      setSession(incoming);
    }
    if(!initialized.current || editCount.current===savedEdit.current) {
      const newest=latest.current || incoming;
      const nextDocument=newest.revisions.at(-1)?.document || emptyWorkspace();
      documentRef.current=nextDocument; setDocument(nextDocument); initialized.current=true;
    }
    setDirty(editCount.current!==savedEdit.current);
    setPollError(false); setAuth(false);
  },[]);
  const load=useCallback(async(quiet=false)=>{
    try { accept(await api<SessionView>(`/api/interviews/${id}`)); if(!quiet) setError(''); }
    catch(e) {
      if(e instanceof ApiError && e.status===401) setAuth(true);
      else if(e instanceof ApiError && e.status===404) setMissing(true);
      else if(e instanceof ApiError && /PROVIDER_AUTH_REQUIRED|MODEL_UNAVAILABLE|연결된 모델이 없습니다/.test(e.message)) {setProviderBlocked(true);setProviderBlockMessage(e.message);setError('');}
      else if(quiet) setPollError(true);
      else setError('면접을 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.');
    }
  },[id,accept]);
  useEffect(()=>{if(authenticated) void Promise.resolve().then(()=>load());},[load,authenticated]);
  useEffect(()=>{const timer=setInterval(()=>setNow(Date.now()),1000);return()=>clearInterval(timer);},[]);
  const generating=session?.job?.status==='queued'||session?.job?.status==='running';
  useEffect(()=>{
    if(!generating && session?.status!=='FINISHING' && session?.status!=='EVALUATING') return;
    const stream=new EventSource(`/api/interviews/${id}/events`);
    let finished=false,checkedConnection=false;
    const updatePartial=(text:string,append:boolean)=>{
      const current=latest.current;
      if(!current?.job) return;
      const next={...current,job:{...current.job,partial:append ? (current.job.partial||'')+text : text}};
      latest.current=next;setSession(next);setPollError(false);checkedConnection=false;
    };
    stream.addEventListener('snapshot',event=>{
      const data=JSON.parse((event as MessageEvent<string>).data) as {text?:string};
      updatePartial(data.text||'',false);
    });
    stream.addEventListener('delta',event=>{
      const data=JSON.parse((event as MessageEvent<string>).data) as {text?:string};
      if(data.text) updatePartial(data.text,true);
    });
    stream.addEventListener('session',event=>{
      const incoming=JSON.parse((event as MessageEvent<string>).data) as SessionView;
      finished=true;accept(incoming);stream.close();
    });
    stream.addEventListener('error',event=>{
      if(!(event instanceof MessageEvent)) return;
      const data=JSON.parse(event.data) as {message?:string};
      finished=true;stream.close();setPollError(false);
      if(data.message && /PROVIDER_AUTH_REQUIRED|MODEL_UNAVAILABLE|연결된 모델이 없습니다/.test(data.message)) {
        setProviderBlocked(true);setProviderBlockMessage(data.message);
      } else if(data.message) setError(data.message);
      void load(true);
    });
    stream.onerror=()=>{if(!finished) {setPollError(true);if(!checkedConnection) {checkedConnection=true;void load(true);}}};
    return()=>{finished=true;stream.close();};
  },[id,generating,session?.status,accept,load]);
  useEffect(()=>{chatEnd.current?.scrollIntoView({behavior:generating?'auto':'smooth',block:'nearest'});},[session?.turns.length,generating,session?.job?.partial]);
  useEffect(()=>{
    if(!dirty && !draft) return;
    const warn=(event:BeforeUnloadEvent)=>{event.preventDefault();};
    window.addEventListener('beforeunload',warn);return()=>window.removeEventListener('beforeunload',warn);
  },[dirty,draft]);

  function changeDocument(next:Workspace) {documentRef.current=next;editCount.current++;setDocument(next);setDirty(true);}
  async function send(request:PendingRequest) {
    if(inFlight.current) return;
    inFlight.current=true;setBusy(request.mutation.action);setError('');
    try {
      const result=await api<SessionView>(`/api/interviews/${id}`,{method:'POST',body:JSON.stringify(request.mutation)});
      accept(result,request);setUncertain(null);setConfirmFinish(false);
      if((request.mutation.action==='answer' && draftRef.current.trim()===request.mutation.text) || request.mutation.action==='finish') {setDraft('');draftRef.current='';}
    } catch(e) {
      if(e instanceof ApiError && e.status===401) {setAuth(true);setUncertain(request);}
      else if(e instanceof ApiError && /PROVIDER_AUTH_REQUIRED|MODEL_UNAVAILABLE|연결된 모델이 없습니다/.test(e.message)) {setProviderBlocked(true);setProviderBlockMessage(e.message);setError('');setUncertain(null);}
      else if(e instanceof ApiError && e.status===409) {setUncertain(null);await load(true);setError(`${e.message} 작성 중인 내용은 그대로 유지했습니다.`);}
      else if(!(e instanceof ApiError) || e.status>=500) {setUncertain(request);setError('요청 결과를 확인하지 못했습니다. 작성한 내용은 유지됩니다. 같은 요청을 다시 확인해 주세요.');}
      else {setUncertain(null);setError(e.message);await load(true);}
    } finally {inFlight.current=false;setBusy(null);}
  }
  function mutate(action:Mutation['action']) {
    if(!latest.current || uncertain || inFlight.current) return;
    const mutation:Mutation={requestId:randomBrowserId(),version:latest.current.version,action};
    if(action!=='retry') mutation.document=structuredClone(documentRef.current);
    if(action==='answer') {if(!draftRef.current.trim()) return;mutation.text=draftRef.current.trim();}
    void send({mutation,edit:editCount.current});
  }

  if(auth) return <Shell><AuthNotice />{dirty && <p className="muted">현재 화면의 작성 내용은 유지되어 있습니다.</p>}</Shell>;
  if(missing) return <Shell><div className="empty-state"><h1>이 면접을 찾을 수 없습니다.</h1><p>삭제되었거나 접근할 수 없는 기록입니다.</p><a className="button button-primary" href="/history">내 기록으로 돌아가기</a></div></Shell>;
  const availableSessionModel = modelState.kind==='hosted' || modelState.kind==='ready' && !!session && modelState.catalog.providers.some(provider=>provider.connected && provider.id===session.model?.provider && provider.models.some(model=>model.id===session.model?.id));
  const blockedByCatalog = !!session && session.status!=='COMPLETED' && modelState.kind==='ready' && !availableSessionModel;
  if(providerBlocked || blockedByCatalog) return <Shell wide dirty={dirty || !!draft}><ProviderRequired modelState={modelState} model={session?.model} message={providerBlockMessage} refresh={async()=>{await refreshModels();setProviderBlocked(false);setProviderBlockMessage('');await load();}} /></Shell>;
  if(!session) return <Shell>{error ? <div className="empty-state"><CircleAlert size={28} /><p role="alert">{error}</p><button className="button" onClick={()=>load()}><RotateCcw size={16} /> 다시 시도</button></div> : <Loading text="면접 공간을 준비하고 있습니다" />}</Shell>;
  if(session.status==='COMPLETED' && session.report) return <Shell><InterviewReport session={session} /></Shell>;

  const elapsed=session.elapsedMs+(session.activeSince===null ? 0 : Math.max(0,now+serverOffset-session.activeSince));
  const timeLimited=session.timeMode!=='unlimited';
  const remaining=timeLimited ? Math.max(0,(problem?.duration_minutes || 60)*60*1000-elapsed) : null;
  const clockValue=remaining ?? elapsed;
  const active=session.status==='ACTIVE';
  const phaseNames=phaseNamesForPrompt(session.promptVersion);
  const frozen=!active || busy==='finish';
  const failed=session.job?.status==='failed' || session.status==='EVALUATION_FAILED';
  const canAnswer=active && !generating && !busy && !uncertain && !failed && !voice.listening && (!timeLimited || (remaining ?? 0)>0);
  const lastTurn=session.turns.at(-1);
  const phaseFeedbackReady=!!lastTurn && lastTurn.role==='assistant' && lastTurn.kind==='phase_feedback' && lastTurn.phase===session.phase && lastTurn.revision===session.revisions.at(-1)?.id && !dirty && !draft.trim();
  const canReview=active && !generating && !busy && !uncertain && !failed && !voice.listening && !draft.trim();
  const canAdvance=active && !generating && !busy && !uncertain && !failed && !voice.listening && (!timeLimited || (remaining ?? 0)>0) && !draft.trim() && session.phase<phaseNames.length-1;
  const canFinish=active && !busy && !uncertain && !voice.listening;
  const reviewedThisPhase=session.turns.some(turn=>turn.kind==='phase_feedback' && turn.phase===session.phase);
  const hasSubsteps=isIterativePhase(session.promptVersion,session.phase);
  const substepName=substepNameForPhase(session.promptVersion,session.phase);
  const canAdvanceSubstep=hasSubsteps && canReview && (!timeLimited || (remaining ?? 0)>0);
  const feedbackLabel=hasSubsteps ? `현재 ${substepName} 피드백 받기` : reviewedThisPhase ? '보완한 내용 다시 피드백 받기' : `${phaseNames[session.phase]} 피드백 받기`;
  const flowGuidance=hasSubsteps
    ? `${substepName==='기능' ? '기능별 요청 경로' : '비기능 목표'}를 하나씩 검토하세요. 이미 설계했다면 이전 단계 기록과 스케치북을 기준으로 평가받고, 보완 후 재검토하거나 다음 항목으로 이동할 수 있습니다.`
    : session.promptVersion===PROMPT_VERSION && session.phase===0
      ? '기능 요구사항과 우선순위, 비기능 목표, 미정 조건을 설계 캔버스에 직접 적으세요. T 텍스트 도구로 작성한 뒤 피드백을 요청하세요.'
      : session.promptVersion===PROMPT_VERSION && session.phase===2
        ? 'Core Entities 탭에서 핵심 엔티티와 관계, 주요 불변식을 직접 정리한 뒤 피드백을 요청하세요.'
        : session.promptVersion===PROMPT_VERSION && session.phase===3
          ? 'API 설계 탭에서 주요 엔드포인트와 요청·응답, 오류 동작을 기능 요구사항과 연결해 적으세요.'
          : '피드백을 읽고 답변·설계를 보완해 다시 검토받거나, 피드백을 건너뛰고 진행할 수 있습니다.';
  const waitingForReport=!active;
  const lastQuestion=[...session.turns].reverse().find(t=>t.role==='assistant');
  return <Shell wide dirty={dirty || !!draft}><div className="room-topline"><a className="back-link" href="/history" onClick={event=>{if((dirty||draft) && !window.confirm('저장하지 않은 내용이 있습니다. 기록 화면으로 이동할까요?')) event.preventDefault();}}><ArrowLeft size={15} /> 내 면접</a><span className="session-state">{statusLabels[session.status]}</span><span className="room-id">{problem?.title || '시스템 디자인 면접'}</span></div>
    <div className="room-heading"><div><h1>{problem?.title || '시스템 디자인 면접'}</h1><p>그림으로 구조를 정리하고, 대화로 선택의 이유를 설명하세요.</p><p className="interview-model-label">면접 모델 · {modelLabel(session.model)}</p></div><div className={`interview-clock ${timeLimited && remaining!==null && remaining<300000 ? 'time-low' : ''}`}><div><Clock3 size={18} /><strong>{clockText(clockValue)}</strong></div><span>{session.activeSince===null ? <><Pause size={11} /> {generating ? '응답 준비 중 · 시간 일시정지' : '시간 일시정지'}</> : timeLimited ? '남은 면접 시간' : '진행 시간'}</span></div></div>
    <ol className={`interview-phases interview-phases-${phaseNames.length}`} aria-label="면접 진행 단계">{phaseNames.map((phase,index)=><li key={phase} className={index===session.phase ? 'current' : index<session.phase ? 'done' : ''}><span>{index<session.phase ? <Check size={13} /> : String(index+1).padStart(2,'0')}</span><span>{phase}</span>{index===session.phase && <small>현재 단계</small>}</li>)}</ol>
    {error && <div className="notice error-notice" role="alert"><CircleAlert size={18} /><span>{error}</span>{uncertain && <button className="button button-small" disabled={!!busy} onClick={()=>send(uncertain)}><RotateCcw size={14} /> 같은 요청 다시 확인</button>}</div>}
    {pollError && <div className="notice" role="status"><CircleAlert size={17} /><span>연결을 다시 확인하고 있습니다. 마지막으로 받은 대화와 작성 내용은 유지됩니다.</span><button className="button button-small" onClick={()=>load(true)}>지금 확인</button></div>}
    {failed && <div className="notice error-notice" role="alert"><CircleAlert size={18} /><div><strong>{session.job?.kind==='evaluation' || !active ? '피드백 작성을 완료하지 못했습니다.' : session.job?.reviewPhase!==undefined ? '단계 피드백을 완료하지 못했습니다.' : '면접관의 응답을 완료하지 못했습니다.'}</strong><p>{session.job?.error || '대화와 설계는 보관되어 있습니다. 다시 시도해 이어갈 수 있습니다.'}</p><PlanUsageRecovery error={session.job?.error} provider={session.model?.provider} /></div><button className="button button-small" disabled={!!busy || !!uncertain} onClick={()=>mutate('retry')}><RotateCcw size={15} /> 다시 시도</button></div>}
    {waitingForReport ? <section className="evaluation-state"><span className="evaluation-icon">{failed ? <CircleAlert size={32} /> : <LoaderCircle size={32} className="spin" />}</span><div className="eyebrow">REFLECT ON YOUR DESIGN</div><h2>{failed ? '설계 기록은 안전하게 보관되어 있어요.' : session.status==='FINISHING' ? '마지막 대화를 정리하고 있어요.' : '선택의 이유를 하나씩 돌아보고 있어요.'}</h2><p>{failed ? '위의 다시 시도 버튼으로 피드백 작성을 이어가세요.' : '실제 답변과 당시 설계를 검토해 근거가 있는 피드백을 작성합니다.'}</p><div className="evaluation-check"><ShieldCheck size={17} /> 면접 종료 시 저장된 설계를 기준으로 평가합니다.</div><a href="/history" className="button">내 기록에서 나중에 확인 <ArrowRight size={16} /></a></section> : <>
      {reportOnly && <div className="notice"><FileText size={17} /><span>아직 진행 중인 면접입니다. 면접을 종료하면 이 주소에서 피드백을 볼 수 있습니다.</span></div>}
      {timeLimited && remaining===0 && <div className="notice"><Flag size={18} /><span>60분이 지났습니다. 현재 설계를 저장하고 면접을 종료해 피드백을 받아보세요.</span></div>}
      <div className="interview-workspace">
        <section className="workspace-pane"><div className="pane-heading"><h2>내 설계</h2><div className="save-controls"><span className={dirty ? 'save-dirty' : 'save-clean'} aria-live="polite">{busy==='save' ? '저장 중…' : dirty ? '저장하지 않은 변경' : <><Check size={12} /> 저장됨</>}</span><button className="button button-small" disabled={!dirty || !!busy || !!uncertain || frozen} onClick={()=>mutate('save')}><Save size={14} /> 저장</button></div></div><div className="workspace-tabs" role="tablist" aria-label="설계 편집 영역">{tabs.map(t=><button id={`workspace-tab-${t.id}`} key={t.id} role="tab" aria-selected={tab===t.id} aria-controls="workspace-panel" className={tab===t.id ? 'active' : ''} onClick={()=>setTab(t.id)}><t.icon size={14} />{t.label}</button>)}</div><div id="workspace-panel" role="tabpanel" aria-labelledby={`workspace-tab-${tab}`} className="workspace-tab-content">{tab==='diagram' ? <DiagramEditor document={document} onChange={changeDocument} readOnly={frozen} phase={session.phase} /> : <div className="document-editor"><label htmlFor="workspace-text">{{notes:'가정, 요구사항, 선택의 이유',api:'요청과 응답, 오류 처리',data:'필드, 키, 관계와 불변식'}[tab]}</label><textarea id="workspace-text" spellCheck={false} disabled={frozen} maxLength={12000} value={document[tab]} onChange={e=>changeDocument({...document,[tab]:e.target.value})} placeholder={{notes:'확인한 요구사항과 설계 가정을 자유롭게 정리하세요.\n\n예: 생성보다 조회가 많은 서비스이므로…',api:'POST /v1/…\n\n요청:\n응답:\n오류와 중복 요청 처리:',data:'데이터 모델\n\n주요 필드:\n기본 키와 인덱스:\n정합성 규칙:'}[tab]} /><p>답변을 보내거나 면접을 종료할 때 현재 설계도 함께 저장됩니다.</p></div>}</div></section>
        <section className="conversation-pane"><div className="pane-heading"><h2>면접 대화</h2><span className="conversation-live"><span className="status-dot" /> AI 면접관</span></div>{session.context && session.context.compactions>0 && !session.job?.compacting && <div className="room-guidance" role="status" style={{fontSize:'0.875rem'}}><p>이전 대화 {session.context.summarizedTurns}개를 요약해 이어가고 있어요.<br />원문은 보관하며 최종 평가에 그대로 사용합니다.</p></div>}<div className="conversation-messages" aria-live="polite" aria-relevant="additions text">{session.turns.map((turn,index)=><article className={`chat-message chat-${turn.role}${turn.kind==='phase_feedback' ? ' chat-phase-feedback' : ''}`} key={turn.id}><div className="chat-message-label">{turn.role==='assistant' ? <><span className="interviewer-avatar"><Network size={13} /></span> 면접관</> : '나'}{turn.kind==='phase_feedback' && <small>{isIterativePhase(session.promptVersion,turn.phase) ? substepNameForPhase(session.promptVersion,turn.phase) : phaseNamesForPrompt(session.promptVersion)[turn.phase]} 피드백</small>}{index===0 && <small>면접 안내</small>}</div><p>{turn.text}</p></article>)}{generating && !session.job?.compacting && !session.job?.reviewPhase && session.job?.partial && <article className="chat-message chat-assistant"><div className="chat-message-label">면접관 · 작성 중</div><p>{session.job.partial}</p></article>}{generating && <div className="thinking" role="status"><span className="thinking-dots"><i /><i /><i /></span><span>{session.job?.reviewPhase!==undefined ? session.job.reviewExisting ? '이전 단계의 대화와 스케치북을 확인하고 있어요.' : `${phaseNamesForPrompt(session.promptVersion)[session.job.reviewPhase]} 단계 피드백을 정리하고 있어요.` : session.job?.compacting ? '이전 대화를 정리해 다음 질문을 준비하고 있어요.' : session.job?.advanceSubstep ? `다음 ${substepNameForPhase(session.promptVersion,session.job.phase)} 항목을 준비하고 있어요.` : '답변과 설계를 살펴보고 있어요.'}</span></div>}<div ref={chatEnd} /></div><form className="chat-composer" onSubmit={event=>{event.preventDefault();if(canAnswer) mutate('answer');}}><label className="sr-only" htmlFor="answer-draft">면접관에게 답변 또는 질문</label><textarea id="answer-draft" rows={4} maxLength={8000} disabled={!active || frozen} value={draft} placeholder={generating ? '다음 생각을 메모해 두세요. 응답 후 전송할 수 있어요.' : lastTurn?.kind==='phase_feedback' && lastTurn.phase===session.phase ? '피드백을 반영해 답변을 보완하거나 추가 설명을 적어 주세요…' : '설명하거나, 필요한 조건을 질문하세요…'} onChange={e=>{setDraft(e.target.value);draftRef.current=e.target.value;}} onKeyDown={event=>{if(event.key==='Enter' && (event.metaKey||event.ctrlKey) && !event.nativeEvent.isComposing && canAnswer) {event.preventDefault();mutate('answer');}}} />{voice.supported && <div className="voice-controls"><button className={`button button-small${voice.listening ? ' voice-recording' : ''}`} type="button" disabled={!active || frozen} aria-pressed={voice.listening} onClick={()=>voice.listening ? voice.stop() : voice.start()}>{voice.listening ? <><MicOff size={14} /> 말하기 마침</> : <><Mic size={14} /> 음성으로 답변</>}</button><span>{voice.listening ? '말씀하신 내용이 입력창에 받아 적힙니다. 마치면 내용을 확인하고 전송하세요.' : '브라우저가 음성을 텍스트로 바꾸고, 전송 전에 수정할 수 있습니다.'}</span></div>}{voice.error && <p className="voice-error" role="alert">{voice.error}</p>}{!voice.supported && <p className="voice-unavailable" role="status">이 브라우저에서는 음성 입력을 지원하지 않습니다.</p>}<div><span>⌘ / Ctrl + Enter로 전송</span><button className="button button-primary button-small" type="submit" disabled={!canAnswer || !draft.trim()}>{busy==='answer' ? <LoaderCircle size={15} className="spin" /> : <Send size={15} />} 보내기</button></div></form></section>
      </div>
      <div className="room-bottom"><span><ShieldCheck size={15} /> {flowGuidance}{draft.trim() && ' 보내지 않은 답변은 다음 단계에 포함되지 않습니다.'}</span><div>{!phaseFeedbackReady && <button className="button button-primary" disabled={!canReview} onClick={()=>mutate('phase_review')}>{busy==='phase_review' ? <LoaderCircle size={15} className="spin" /> : <MessageSquare size={15} />} {feedbackLabel}</button>}{hasSubsteps && <button className="button" disabled={!canReview} onClick={()=>mutate('implemented_review')}>{busy==='implemented_review' ? <LoaderCircle size={15} className="spin" /> : <Check size={15} />} 이미 구현한 설계 평가</button>}{hasSubsteps && <button className="button" disabled={!canAdvanceSubstep} onClick={()=>mutate('substep')}>{phaseFeedbackReady ? `다음 ${substepName}으로` : `피드백 없이 다음 ${substepName}으로`} <ArrowRight size={15} /></button>}{session.phase<phaseNames.length-1 && <button className="button" disabled={!canAdvance} onClick={()=>mutate('phase')}>{phaseFeedbackReady ? '다음 단계로' : '피드백 무시하고 다음 단계로'} <ArrowRight size={15} /></button>}<button className="button button-dark" disabled={!canFinish} onClick={()=>setConfirmFinish(true)}><Flag size={16} /> {phaseFeedbackReady ? '면접 종료' : '피드백 없이 종료'}</button></div></div>
      {confirmFinish && <section className="finish-confirm" role="region" aria-label="면접 종료 확인"><div><h2>여기까지의 설계로 면접을 마칠까요?</h2><p>{phaseFeedbackReady ? '현재 단계의 피드백을 확인했습니다. ' : '현재 단계의 피드백은 건너뛰고 종료합니다. '}{draft.trim() && '보내지 않은 답변은 최종 평가에 포함되지 않습니다. '}현재 설계를 저장하고 최종 평가를 작성합니다. 종료한 면접에는 새 답변을 추가할 수 없습니다.{generating && ' 준비 중인 응답은 처리한 뒤 평가합니다.'}</p></div><div><button className="button" onClick={()=>setConfirmFinish(false)} disabled={!!busy}>계속 연습하기</button><button className="button button-primary" disabled={!canFinish || !!busy || !!uncertain} onClick={()=>mutate('finish')}>{busy==='finish' ? <LoaderCircle size={16} className="spin" /> : <Check size={16} />} 저장하고 종료</button></div></section>}
      {lastQuestion && <p className="room-footnote">정답을 맞히기보다, 판단의 근거를 설명하는 연습입니다.</p>}
    </>}
  </Shell>;
}

function ProviderRequired({modelState,model,message,refresh}:{modelState:ReturnType<typeof useServerModels>['state'];model:SessionView['model'];message:string;refresh:()=>Promise<void>}) {
  const available=modelState.kind==='ready' ? modelState.catalog.providers.some(provider=>provider.connected && provider.models.length>0) : modelState.kind==='hosted';
  const canManage=modelState.kind==='ready' && modelState.catalog.canManage;
  function openSettings() {
    const settings=document.getElementById('server-model-connections');
    if(settings instanceof HTMLDetailsElement) settings.open=true;
    settings?.scrollIntoView({behavior:'smooth',block:'start'});
  }
  return <div className="empty-state provider-required" role="alert">
    <CircleAlert size={30} />
    <h1>{available ? '이 면접에 선택한 모델을 사용할 수 없어요.' : '면접 모델 연결이 필요해요.'}</h1>
    <p>{available ? `${modelLabel(model)} 연결 상태를 확인한 뒤 다시 접속해 주세요.` : canManage ? '연결된 모델 제공자가 없어 면접을 열 수 없습니다. 위의 서버 모델 연결에서 제공자를 연결한 뒤 다시 확인해 주세요.' : '연결된 모델 제공자가 없어 면접을 열 수 없습니다. 서버 관리자에게 면접 모델 연결을 요청해 주세요.'}</p>
    {message && <p className="muted">{message}</p>}
    <div className="provider-required-actions">
      {canManage && <button className="button button-primary" type="button" onClick={openSettings}>서버 모델 연결 열기</button>}
      <button className="button" type="button" onClick={()=>void refresh()}>연결 상태 다시 확인</button>
      <a className="button" href="/history">내 면접 기록</a>
    </div>
  </div>;
}
