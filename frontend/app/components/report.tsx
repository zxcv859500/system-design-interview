'use client';

import { modelLabel } from './server-models';

import { useMemo, useState } from 'react';
import { ArrowLeft, ArrowRight, Check, ChevronDown, FileText, MessageSquareQuote, Target, X } from 'lucide-react';
import { CRITERIA, WEIGHTS, phaseNamesForPrompt, isIterativePhase, substepNameForPhase, type Evidence, type SessionView, type Workspace } from '@/lib/types';
import { formatDate } from './shared';
import { useSessionProblem } from './problem-catalog';

const criterionNames = { requirements:'요구사항 정의', capacity:'규모 추정', architecture:'아키텍처', data_consistency:'데이터 정합성', reliability:'신뢰성과 장애 대응', tradeoffs:'트레이드오프' };
const drawingTypeNames:Record<string,string> = {rectangle:'사각형',diamond:'마름모',ellipse:'타원',arrow:'화살표',line:'선',freedraw:'자유 그리기',text:'텍스트',image:'이미지',frame:'프레임',embeddable:'삽입 요소'};

type DrawingElement = {id?:string;containerId?:string;type?:string;text?:string;isDeleted?:boolean};
function readDrawingElements(document?:Workspace):DrawingElement[] {
  if(!document?.drawing) return [];
  try {
    const parsed:unknown=JSON.parse(document.drawing);
    if(!parsed || typeof parsed!=='object' || !('elements' in parsed) || !Array.isArray(parsed.elements)) return [];
    return parsed.elements.filter((element):element is DrawingElement=>!!element && typeof element==='object' && !('isDeleted' in element && element.isDeleted===true));
  } catch {return [];}
}

export default function InterviewReport({session}:{session:SessionView}) {
  const problem=useSessionProblem(session);
  const [selected,setSelected]=useState<Evidence|null>(null);
  const report=session.report;
  const turn=selected?.turnId ? session.turns.find(t=>t.id===selected.turnId) : null;
  const revision=selected?.revision != null ? session.revisions.find(r=>r.id===selected.revision) : null;
  const node=selected?.elementId && revision ? revision.document.nodes.find(n=>n.id===selected.elementId) : null;
  const edge=selected?.elementId && revision ? revision.document.edges.find(e=>e.id===selected.elementId) : null;
  const drawingElements=useMemo(()=>readDrawingElements(revision?.document),[revision]);
  const drawingTexts=drawingElements.filter(element=>typeof element.text==='string');
  const drawingElementId=selected?.elementId;
  const drawingElement=drawingElementId ? drawingElements.find(element=>element.id===drawingElementId) : null;
  const drawingText=drawingElement?.type==='text' ? drawingElement.text : drawingTexts.find(element=>element.containerId===(drawingElement?.id || drawingElementId))?.text;
  if(!report) return null;
  function showEvidence(evidence:Evidence) { setSelected(evidence); requestAnimationFrame(()=>window.document.getElementById('report-evidence')?.scrollIntoView({behavior:'smooth',block:'center'})); }
  return <div className="report-page"><a href="/history" className="back-link"><ArrowLeft size={16} /> 내 기록</a><div className="report-heading"><div><div className="eyebrow">YOUR DESIGN, REVIEWED</div><h1>선택의 이유를 돌아보는 시간.</h1><p>{problem?.title || '시스템 디자인 면접'} <span>·</span> {formatDate(session.createdAt)}</p><p className="interview-model-label">면접 모델 · {modelLabel(session.model)}</p></div><span className="completion-badge"><Check size={16} /> 면접 완료</span></div>
    <section className="report-overview"><div className="report-score"><span>종합 피드백 점수</span><div>{report.overall === null ? '—' : Math.round(report.overall)}<small>/ 100</small></div><p>{report.overall === null ? '미관찰 항목이 있어 종합점수 미산출' : '전체 6개 항목의 가중 점수'}</p></div><div className="report-summary"><h2>이번 면접에서는</h2><p>{report.summary}</p><div className="coverage"><span>평가 근거 확인 비율</span><strong>{Math.round(report.coverage)}%</strong><div className="coverage-track"><i style={{width:`${Math.max(0,Math.min(100,report.coverage))}%`}} /></div></div></div></section>
    <div className="report-columns"><section className="report-points"><h2><Check size={19} /> 잘한 점</h2>{report.strengths.length ? <ul>{report.strengths.map((s,i)=><li key={i}>{s}</li>)}</ul> : <p className="muted">관찰된 근거가 충분하지 않습니다.</p>}</section><section className="report-points"><h2><Target size={19} /> 다음에 더해 볼 것</h2>{report.improvements.length ? <ul>{report.improvements.map((s,i)=><li key={i}>{s}</li>)}</ul> : <p className="muted">추가 개선 제안이 없습니다.</p>}</section></div>
    <section className="assessment-section"><div className="section-heading"><div><h2>항목별 피드백</h2><p>근거를 누르면 당시의 발언과 설계 기록으로 연결됩니다.</p></div><span className="muted">각 항목 5점 기준</span></div><div className="assessment-grid">{CRITERIA.map(key=>{const item=report.criteria.find(c=>c.criterion===key); return <article className="assessment-card" key={key}><div className="assessment-top"><h3>{criterionNames[key]}</h3><span className={item?.status==='observed' ? 'criterion-score' : 'unobserved'}>{item?.status==='observed' && item.score !== null ? `${item.score} / 5` : '관찰 안 됨'}</span></div><span className="weight-label">가중치 {WEIGHTS[key]}%</span><p>{item?.reason || '평가할 수 있는 근거가 충분하지 않습니다.'}</p>{item?.evidence.length ? <div className="evidence-buttons">{item.evidence.map((e,index)=><button key={index} className="evidence-button" onClick={()=>showEvidence(e)}><MessageSquareQuote size={14} /><span>근거 {index+1}</span><ArrowRight size={13} /></button>)}</div> : <span className="evidence-none">관찰되지 않은 내용은 점수로 추정하지 않습니다.</span>}</article>;})}</div></section>
    {selected && <section id="report-evidence" className="evidence-panel" aria-label="선택한 평가 근거"><div className="evidence-panel-header"><h2><MessageSquareQuote size={19} /> 평가에 사용된 근거</h2><button className="icon-button" onClick={()=>setSelected(null)} aria-label="근거 닫기"><X size={18} /></button></div><blockquote>{selected.quote}</blockquote>{turn && <div className="evidence-source"><h3>{turn.role==='user' ? '내 답변' : '면접관 질문'} · {formatDate(turn.at)}</h3><p className="preserve-text">{turn.text}</p></div>}{revision && <div className="evidence-source"><h3>당시 설계 기록 · {formatDate(revision.at)}</h3>{node ? <div className="evidence-node"><strong>{node.data.label}</strong><p>{node.data.description || '별도 설명 없음'}</p></div> : edge ? <div className="evidence-node"><strong>{revision.document.nodes.find(n=>n.id===edge.source)?.data.label || '컴포넌트'} → {revision.document.nodes.find(n=>n.id===edge.target)?.data.label || '컴포넌트'}</strong><p>{edge.label || '연결 설명 없음'}</p></div> : drawingElement ? <div className="evidence-node"><strong>스케치북 · {drawingTypeNames[drawingElement.type || ''] || '그림 요소'}</strong><p>{drawingText || selected.quote}</p></div> : <div className="revision-content">{(['notes','api','data'] as const).map(key=>revision.document[key] && <details key={key} open><summary>{{notes:'설계 메모',api:'API',data:'데이터 모델'}[key]}</summary><pre>{revision.document[key]}</pre></details>)}{revision.document.nodes.length>0 && <details open><summary>아키텍처</summary>{revision.document.nodes.map(n=><p key={n.id}><strong>{n.data.label}</strong>{n.data.description && ` — ${n.data.description}`}</p>)}</details>}{drawingTexts.length>0 && <details open><summary>스케치북 텍스트</summary>{drawingTexts.map((element,index)=><p key={element.id || index}>{element.text}</p>)}</details>}</div>}</div>}{!turn && !revision && <p className="muted">인용된 근거를 확인해 주세요.</p>}</section>}
    <details className="transcript"><summary><FileText size={18} /> 전체 대화 돌아보기 <ChevronDown size={17} /></summary><div>{session.turns.map(t=><article key={t.id} id={`turn-${t.id}`} className={`transcript-turn transcript-${t.role}`}><strong>{t.role==='user' ? '나' : t.kind==='phase_feedback' ? `${isIterativePhase(session.promptVersion,t.phase) ? substepNameForPhase(session.promptVersion,t.phase) : phaseNamesForPrompt(session.promptVersion)[t.phase]} 피드백` : '면접관'}</strong><p className="preserve-text">{t.text}</p></article>)}</div></details><div className="report-bottom"><p>AI 피드백은 연습을 돕는 참고 자료입니다. 원문 근거와 함께 검토하세요.</p><a href={`/problems/${session.problemId}`} className="button button-primary">한 번 더 연습하기 <ArrowRight size={16} /></a></div>
  </div>;
}
