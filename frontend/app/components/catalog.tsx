'use client';

import { useState } from 'react';
import { ArrowRight, Bell, Boxes, Check, Clock3, CreditCard, Database, Files, Gauge, Globe2, Layers3, Link2, MessageSquare, MessagesSquare, Newspaper, RotateCcw, Server, Sparkles, Timer, type LucideIcon } from 'lucide-react';
import { Shell, levels } from './shared';
import { ProblemCatalogStatus, useProblemCatalog } from './problem-catalog';

const icons: Record<string, LucideIcon> = {
  'payment-system': CreditCard, 'inventory-system': Boxes, 'simple-url-shortener': Link2,
  'rate-limiter': Gauge, 'notification-system': Bell, 'chat-system': MessagesSquare,
  'news-feed': Newspaper, 'file-storage': Files, 'job-scheduler': Timer,
};
const descriptions: Record<string, string> = {
  'payment-system': '실패해도, 두 번 결제되지 않도록.',
  'inventory-system': '마지막 하나의 재고를 지키는 방법.',
  'simple-url-shortener': '작은 링크에서 시작하는 큰 설계.',
  'rate-limiter': '한 번의 폭주가 전체를 멈추지 않도록.',
  'notification-system': '필요한 소식을, 필요한 순간에.',
  'chat-system': '잠깐 끊겨도 이어지는 대화.',
  'news-feed': '수많은 소식 중, 나에게 오는 흐름.',
  'file-storage': '큰 파일도, 중단 없이 안전하게.',
  'job-scheduler': '예정된 작업이 끝날 때까지.',
};
const difficultyOrder = { beginner: 0, intermediate: 1, advanced: 2 };
const difficultyOptions = [['all', '전체 난이도'], ['beginner', '입문'], ['intermediate', '중급'], ['advanced', '고급']];

export default function Catalog() {
  const { state } = useProblemCatalog();
  const [level, setLevel] = useState('all');
  const [setId, setSetId] = useState('all');
  const problems = state.kind === 'ready' ? state.catalog.problems : [];
  const sets = state.kind === 'ready' ? state.catalog.sets : [];
  const selectedSet = sets.find(set => set.id === setId);
  const ordered = selectedSet
    ? selectedSet.problem_ids.flatMap(id => problems.filter(problem => problem.id === id))
    : [...problems].sort((a, b) => difficultyOrder[a.level] - difficultyOrder[b.level]);
  const shown = ordered.filter(problem => level === 'all' || problem.level === level);
  function reset() { setSetId('all'); setLevel('all'); }

  return <Shell>
    <section className="hero">
      <div className="hero-copy">
        <div className="eyebrow"><span className="eyebrow-line" /> 생각을 구조로, 구조를 설득으로</div>
        <h1>설계는 설명할 때,<br /><span>더 단단해집니다.</span></h1>
        <p>정답을 외우는 대신, 선택의 이유를 이야기하세요.<br className="desktop-break" /> 한국어 AI 면접관과 함께하는 시스템 디자인 연습.</p>
        <a href="#problems" className="button button-primary hero-action">나에게 맞는 문제 찾기 <ArrowRight size={18} /></a>
        <div className="hero-small"><Check size={14} /> 실제 대화와 설계를 근거로 한 피드백</div>
      </div>
      <div className="hero-diagram" aria-label="클라이언트에서 서비스와 캐시, 데이터베이스로 이어지는 시스템 설계 예시">
        <div className="diagram-topline"><span><span className="status-dot" /> YOUR NEXT DESIGN</span><span>01 / THINK IN SYSTEMS</span></div>
        <div className="hero-flow"><div className="hero-flow-node"><Globe2 size={23} /><span>Client</span><small>사용자의 첫 요청</small></div><div className="hero-flow-path" /><div className="hero-flow-node hero-flow-active"><Server size={23} /><span>Service</span><small>당신의 설계가 시작되는 곳</small></div><div className="hero-fork"><div className="hero-flow-node"><Layers3 size={23} /><span>Cache</span></div><div className="hero-flow-node"><Database size={23} /><span>Database</span></div></div></div>
        <div className="diagram-bottom"><MessageSquare size={15} /><span>“왜 이 구조를 선택하셨나요?”</span><span className="diagram-cursor" /></div>
      </div>
    </section>

    <section id="problems" className="catalog-section">
      <div className="section-heading">
        <div><div className="eyebrow">PRACTICE COLLECTION</div><h2>오늘의 설계 과제</h2><p>주제로 묶어 연습하고, 서로 다른 설계의 선택을 비교해 보세요.</p></div>
        {state.kind === 'ready' && <span className="collection-count">{problems.length}개의 문제 · {sets.length}개의 세트</span>}
      </div>
      {state.kind !== 'ready' ? <ProblemCatalogStatus /> : <>
        <div className="practice-set-heading"><h3 id="practice-set-label">연습 세트</h3><button type="button" className={!selectedSet ? 'filter active' : 'filter'} onClick={() => setSetId('all')} aria-pressed={!selectedSet}>모든 문제</button></div>
        <div className="practice-set-grid" role="group" aria-labelledby="practice-set-label">
          {sets.map(set => <button type="button" key={set.id} className={`practice-set-card${selectedSet?.id === set.id ? ' active' : ''}`} onClick={() => setSetId(set.id)} aria-pressed={selectedSet?.id === set.id}>
            <span className="practice-set-title"><strong>{set.title}</strong><span>{set.problem_ids.filter(id => problems.some(problem => problem.id === id)).length}문제</span></span>
            <span className="practice-set-description">{set.description}</span>
            <span className="practice-set-action">{selectedSet?.id === set.id ? <><Check size={14} /> 선택한 세트</> : <>이 주제로 연습하기 <ArrowRight size={14} /></>}</span>
          </button>)}
        </div>
        <p className="practice-set-note">세트의 순서대로 연습하거나, 난이도로 문제를 좁혀 보세요.</p>
        <div className="catalog-filters" role="group" aria-label="난이도 필터">
          {difficultyOptions.map(([value, label]) => <button type="button" key={value} className={level === value ? 'filter active' : 'filter'} onClick={() => setLevel(value)} aria-pressed={level === value}>{label}</button>)}
          <span>모든 면접은 한국어로 진행됩니다.</span>
        </div>
        <div className="catalog-results-heading">
          <p role="status">{selectedSet?.title || '모든 문제'} · {level === 'all' ? '전체 난이도' : levels[level]} <strong>{shown.length}문제</strong></p>
          {(selectedSet || level !== 'all') && <button type="button" className="catalog-reset" onClick={reset}><RotateCcw size={13} /> 필터 초기화</button>}
        </div>
        {shown.length ? <div className="problem-grid">
          {shown.map(problem => {
            const Icon = icons[problem.id] || Boxes;
            return <a className="problem-card" href={`/problems/${encodeURIComponent(problem.id)}`} key={problem.id}>
              <div className="problem-card-top"><span className="problem-icon"><Icon size={26} strokeWidth={1.7} /></span><span className={`level-label level-${problem.level}`}>{levels[problem.level]}</span></div>
              <div className="problem-card-body"><p className="problem-kicker">{descriptions[problem.id] || '요구사항에서 시작하는 나만의 설계.'}</p><h3>{problem.title.replace(' 설계', '')}</h3><p className="problem-summary">{problem.summary}</p><div className="tag-list">{problem.tags.slice(0, 3).map(tag => <span key={tag}>{tag}</span>)}</div></div>
              <div className="problem-card-footer"><span><Clock3 size={15} /> {problem.duration_minutes}분</span><span className="card-link">문제 살펴보기 <ArrowRight size={17} /></span></div>
            </a>;
          })}
        </div> : <div className="empty-state catalog-empty"><h3>선택한 조건에 맞는 문제가 없습니다.</h3><p>다른 난이도나 연습 세트를 선택해 보세요.</p><button type="button" className="button button-primary" onClick={reset}><RotateCcw size={15} /> 모든 문제 보기</button></div>}
      </>}
    </section>

    <section className="process-strip" aria-label="연습 과정"><div><span className="process-number">01</span><div><h3>요구사항부터 차근차근</h3><p>질문하고, 가정하고, 범위를 정하세요.</p></div></div><div><span className="process-number">02</span><div><h3>그리면서 설명하는 설계</h3><p>캔버스와 대화를 하나의 면접에서.</p></div></div><div><span className="process-number">03</span><div><h3>다음 연습이 보이는 피드백</h3><p>실제 답변에 연결된 개선점을 확인하세요.</p></div></div></section>
    <div className="catalog-note"><Sparkles size={16} /><p>채용 평가가 아닌 개인 연습을 위한 서비스입니다. AI 피드백을 참고해 자신의 설계를 다시 검토해 보세요.</p></div>
  </Shell>;
}
