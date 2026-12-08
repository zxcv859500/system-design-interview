import {body,json,owner,route} from '../../../lib/http';
import {createSession,DomainError} from '../../../lib/domain';
import {createSessionSchema} from '../../../lib/validation';
import {findSession,insertSession,listSessions} from '../../../lib/store';
import {view} from '../../../lib/jobs';
export const dynamic='force-dynamic';
export function GET(){return route(async()=>json({sessions:(await listSessions(await owner())).map(view)}));}
export function POST(request:Request){return route(async()=>{
  const user=await owner();const input=createSessionSchema.parse(await body(request));
  const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(`${user}:${input.requestId}`));
  const id=Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0')).join('').slice(0,32);
  const existing=await findSession(id,user);
  if(existing){if(existing.problemId!==input.problemId)throw new DomainError(409,'같은 요청 ID의 문제를 변경할 수 없습니다.');return json(view(existing));}
  const session=createSession(id,user,input.problemId,Date.now());const inserted=await insertSession(session);
  const stored=await findSession(id,user);
  if(!stored){
    if(!inserted)throw new DomainError(429,'오늘의 면접 시작 한도 10회에 도달했습니다. UTC 자정에 초기화됩니다.');
    throw new DomainError(404,'면접 기록이 삭제되었습니다.');
  }
  if(stored.problemId!==input.problemId)throw new DomainError(409,'같은 요청 ID의 문제를 변경할 수 없습니다.');
  return json(view(stored),inserted?201:200);
});}
