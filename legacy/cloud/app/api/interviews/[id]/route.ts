import {body,json,owner,route} from '../../../../lib/http';
import {DomainError,mutateSession} from '../../../../lib/domain';
import {mutationSchema} from '../../../../lib/validation';
import {findSession,compareAndSwap,removeSession} from '../../../../lib/store';
import {advanceJob,view,apiKey,providerBaseURL} from '../../../../lib/jobs';
import {buildResponseRequest,cancelResponse,deleteResponse} from '../../../../lib/ai';
type Context={params:Promise<{id:string}>};
export const dynamic='force-dynamic';
async function get(context:Context){const user=await owner();const {id}=await context.params;const s=await findSession(id,user);if(!s)throw new DomainError(404,'면접 기록을 찾을 수 없습니다.');return s;}
export function GET(_request:Request,context:Context){return route(async()=>json(view(await advanceJob(await get(context)))));}
export function POST(request:Request,context:Context){return route(async()=>{
  const previous=await get(context);const input=mutationSchema.parse(await body(request));
  const next=await mutateSession(previous,input,Date.now());
  if(next.version!==previous.version){
    // Reserve a complete final-evaluation context before accepting any new material.
    const future={...next,status:'EVALUATING' as const,frozenRevision:next.revisions.at(-1)!.id,job:{id:'size-check',kind:'evaluation' as const,status:'queued' as const,createdAt:Date.now(),leaseUntil:0,attempt:0,revision:next.revisions.at(-1)!.id,phase:next.phase}};
    try{
      // Reserve space for the already-accepted interviewer's bounded response.
      if(JSON.stringify(buildResponseRequest(future)).length>160_000)throw new Error('Evaluation reserve');
    }catch{throw new DomainError(413,'면접 기록이 평가 가능한 크기를 초과했습니다. 설계 메모를 줄여 주세요.');}
    if(!await compareAndSwap(previous,next))throw new DomainError(409,'다른 요청이 먼저 저장되었습니다. 최신 기록을 불러온 뒤 다시 시도해 주세요.');
  }
  return json(view(await advanceJob(next)));
});}
export function DELETE(request:Request,context:Context){return route(async()=>{
  const origin=request.headers.get('origin');if(origin&&origin!==new URL(request.url).origin)throw new DomainError(403,'요청 출처가 올바르지 않습니다.');
  const s=await get(context);await removeSession(s.id,s.owner);
  if(s.job?.responseId){
    try{await cancelResponse(s.job.responseId,apiKey(),providerBaseURL());}catch{/* Already-terminal responses cannot be cancelled. */}
    try{await deleteResponse(s.job.responseId,apiKey(),providerBaseURL());}catch{/* Provider retention policy still applies if unavailable. */}
  }
  return json({ok:true});
});}
