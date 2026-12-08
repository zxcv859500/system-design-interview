import type { Session, Job } from './types.ts';
import type { ProviderResponse } from './ai.ts';
import { validateReport } from './report.ts';

function evaluationJob(s:Session):Job {return {id:crypto.randomUUID(),kind:'evaluation',status:'queued',createdAt:Date.now(),leaseUntil:0,attempt:0,revision:s.frozenRevision??s.revisions.at(-1)!.id,phase:s.phase};}
export function fail(s:Session,message:string) {
  if(!s.job) return;
  if(s.job.kind==='interview' && s.status==='FINISHING') {s.status='EVALUATING';s.job=evaluationJob(s);return;}
  s.job.status='failed';s.job.error=message;s.job.leaseUntil=0;
  if(s.job.kind==='evaluation') s.status='EVALUATION_FAILED';
  else s.activeSince=Date.now();
}
export function consume(s:Session,result:ProviderResponse) {
  if(!s.job) return;
  const job=s.job;
  if(result.status==='queued'||result.status==='in_progress') {job.responseId=result.id;job.status='running';job.leaseUntil=0;job.partial=result.text;return;}
  s.usage.inputTokens+=result.usage.inputTokens;s.usage.outputTokens+=result.usage.outputTokens;
  if(result.status!=='completed') {fail(s,result.error || 'AI 응답을 완료하지 못했습니다. 저장된 답변으로 다시 시도할 수 있습니다.');return;}
  if(job.kind==='evaluation') {
    try {s.report=validateReport(JSON.parse(result.text),s);s.status='COMPLETED';s.job=null;}
    catch {fail(s,'평가 근거 검증에 실패했습니다. 같은 면접 기록으로 평가를 다시 시도해 주세요.');}
  } else {
    if(!result.text.trim()) {fail(s,'AI가 빈 응답을 반환했습니다. 다시 시도해 주세요.');return;}
    s.turns.push({id:job.id,role:'assistant',text:result.text,at:result.completedAt??Date.now(),revision:job.revision,phase:job.phase});
    s.job=null;
    if(s.status==='FINISHING') {s.status='EVALUATING';s.job=evaluationJob(s);}
    else s.activeSince=Math.min(Date.now(),result.completedAt??Date.now());
  }
}
