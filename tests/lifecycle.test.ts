import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createSession,mutateSession} from '../legacy/cloud/lib/domain.ts';
import {consume,fail} from '../legacy/cloud/lib/lifecycle.ts';
import {emptyWorkspace} from '../legacy/cloud/lib/types.ts';
import type {ProviderResponse} from '../legacy/cloud/lib/ai.ts';

const completed=(text='다음으로 데이터 모델을 설명해 주세요.'):ProviderResponse=>({id:'resp_test',status:'completed',text,completedAt:2000,usage:{inputTokens:10,outputTokens:20}});
test('finishing an accepted answer waits for it and evaluates frozen latest design',async()=>{
  let s=createSession('id','owner','simple-url-shortener',1000);
  s=await mutateSession(s,{action:'answer',requestId:crypto.randomUUID(),version:s.version,text:'302 응답을 사용합니다.'},1500);
  const answerRevision=s.job!.revision;
  const doc={...emptyWorkspace(),notes:'만료된 링크는 410 응답'};
  s=await mutateSession(s,{action:'finish',requestId:crypto.randomUUID(),version:s.version,document:doc},1600);
  assert.equal(s.status,'FINISHING');const frozen=s.frozenRevision;
  consume(s,completed());
  assert.equal(s.status,'EVALUATING');assert.equal(s.job!.kind,'evaluation');
  assert.equal(s.job!.revision,frozen);assert.equal(s.turns.at(-1)!.revision,answerRevision);
  assert.equal(s.turns.filter(t=>t.role==='user').length,1);
});
test('late polling resumes clock at provider completion rather than poll time',async()=>{
  let s=createSession('id','owner','simple-url-shortener',1000);
  s=await mutateSession(s,{action:'answer',requestId:crypto.randomUUID(),version:0,text:'요구사항을 확인하겠습니다.'},1500);
  consume(s,completed());assert.equal(s.activeSince,2000);assert.equal(s.elapsedMs,500);
});
test('missing provider completion time never charges AI waiting to the candidate',async()=>{
  let s=createSession('id','owner','simple-url-shortener',1000);
  s=await mutateSession(s,{action:'answer',requestId:crypto.randomUUID(),version:0,text:'조건을 확인하겠습니다.'},1500);
  const before=Date.now();consume(s,{...completed(),completedAt:null});
  assert.ok(s.activeSince!>=before);assert.equal(s.elapsedMs,500);
});
test('failed evaluation retains exact frozen design and accepts no fabricated score',async()=>{
  let s=createSession('id','owner','payment-system',1000);
  s=await mutateSession(s,{action:'finish',requestId:crypto.randomUUID(),version:0},1500);
  consume(s,completed('{"score":100}'));
  assert.equal(s.status,'EVALUATION_FAILED');assert.equal(s.report,null);assert.equal(s.frozenRevision,0);
  const before=JSON.stringify(s.revisions);
  s=await mutateSession(s,{action:'retry',requestId:crypto.randomUUID(),version:s.version},1700);
  assert.equal(s.status,'EVALUATING');assert.equal(JSON.stringify(s.revisions),before);
});
test('interview failure during finish does not discard accepted candidate evidence',async()=>{
  let s=createSession('id','owner','inventory-system',1000);
  s=await mutateSession(s,{action:'answer',requestId:crypto.randomUUID(),version:0,text:'예약 TTL은 10분입니다.'},1100);
  s=await mutateSession(s,{action:'finish',requestId:crypto.randomUUID(),version:s.version},1200);
  fail(s,'network');assert.equal(s.status,'EVALUATING');assert.equal(s.turns.filter(t=>t.role==='user').length,1);
});
