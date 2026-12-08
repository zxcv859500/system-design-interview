import { env } from 'cloudflare:workers';
import { compareAndSwap, findSession } from './store';
import { submitResponse, retrieveResponse, deleteResponse, cancelResponse } from './ai';
import { DomainError } from './domain';
import { consume, fail } from './lifecycle';
import type { Session, SessionView } from './types';

export function view(session:Session):SessionView {
  const {owner:_owner,operations:_operations,job,...rest}=session;
  if(!job) return {...rest,job:null,serverNow:Date.now()};
  const {responseId:_responseId,leaseUntil:_leaseUntil,...safeJob}=job;
  return {...rest,job:safeJob,serverNow:Date.now()};
}
export function providerBaseURL():string|undefined { return env.LOCAL_AI_BASE_URL || undefined; }
export function apiKey():string {
  if(env.LOCAL_AI_BASE_URL) {
    if(!env.LOCAL_AI_BRIDGE_SECRET)throw new Error('로컬 ChatGPT 연결 서버를 다시 시작해 주세요.');
    return env.LOCAL_AI_BRIDGE_SECRET;
  }
  const key=env.OPENAI_API_KEY;if(!key)throw new Error('OPENAI_API_KEY가 서버에 설정되지 않았습니다.');return key;
}
async function cleanupResponse(id:string) {
  try {await cancelResponse(id,apiKey(),providerBaseURL());}catch{/* Terminal responses cannot be cancelled. */}
  try {await deleteResponse(id,apiKey(),providerBaseURL());}catch{/* Provider retention remains the fallback. */}
}

// Completion merges against the latest document, while the job's immutable input stays pinned.
async function updateJob(id:string,owner:string,jobId:string,change:(s:Session)=>void):Promise<Session|null> {
  for(let attempt=0;attempt<6;attempt++) {
    const previous=await findSession(id,owner);
    if(!previous || previous.job?.id!==jobId) return previous;
    const next=structuredClone(previous); change(next);next.version++;next.updatedAt=Date.now();
    if(await compareAndSwap(previous,next)) return next;
  }
  return findSession(id,owner);
}
export async function advanceJob(session:Session):Promise<Session> {
  const job=session.job;if(!job||job.status==='failed') return session;
  if(job.status==='running'&&!job.responseId) {
    if(job.leaseUntil>Date.now()) return session;
    return await updateJob(session.id,session.owner,job.id,s=>fail(s,'요청 접수 결과를 확인하지 못했습니다. 다시 시도하면 연결한 계정의 사용량이 추가로 차감될 수 있습니다.'))??session;
  }
  if(job.responseId) {
    try {
      const result=await retrieveResponse(job.responseId,apiKey(),job.kind,providerBaseURL());
      if((result.status==='queued'||result.status==='in_progress') && Date.now()-job.createdAt>10*60_000) return await updateJob(session.id,session.owner,job.id,s=>fail(s,'AI 처리 제한 시간 10분을 초과했습니다. 다시 시도해 주세요.'))??session;
      if((result.status==='queued'||result.status==='in_progress')&&result.text===job.partial) return session;
      const updated=await updateJob(session.id,session.owner,job.id,s=>consume(s,result));
      if(updated && result.status!=='queued' && result.status!=='in_progress' && (updated.job?.id!==job.id || updated.job.status==='failed')) {
        try {await deleteResponse(result.id,apiKey(),providerBaseURL());} catch { /* Provider retention remains the fallback if cleanup is unavailable. */ }
      }
      return updated??session;
    } catch(error) {
      // Read-only network failures are recoverable by the next poll, with a finite job deadline.
      if(Date.now()-job.createdAt>10*60_000) return await updateJob(session.id,session.owner,job.id,s=>fail(s,error instanceof Error?error.message:'AI 결과 조회에 실패했습니다.'))??session;
      return session;
    }
  }
  const claimed=structuredClone(session);claimed.version++;claimed.updatedAt=Date.now();
  claimed.job!.status='running';claimed.job!.leaseUntil=Date.now()+30_000;claimed.job!.attempt++;claimed.usage.calls++;
  if(!await compareAndSwap(session,claimed)) return await findSession(session.id,session.owner)??session;
  try {
    const result=await submitResponse(claimed,apiKey(),providerBaseURL());
    const updated=await updateJob(session.id,session.owner,job.id,s=>consume(s,result));
    if(!updated || updated.job?.id!==job.id)await cleanupResponse(result.id);
    if(!updated)throw new DomainError(404,'삭제된 면접입니다.');
    return updated;
  } catch(error) {
    if(error instanceof DomainError)throw error;
    const updated=await updateJob(session.id,session.owner,job.id,s=>fail(s,error instanceof Error?error.message:'AI 요청에 실패했습니다.'));
    if(!updated)throw new DomainError(404,'삭제된 면접입니다.');
    return updated;
  }
}
