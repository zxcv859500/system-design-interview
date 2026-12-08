import { getChatGPTUser } from '../app/chatgpt-auth';
import { DomainError } from './domain';
import { ZodError } from 'zod';
export async function owner() {const user=await getChatGPTUser();if(!user) throw new DomainError(401,'로그인이 필요합니다.');return user.userId;}
export async function body(request:Request):Promise<unknown> {
  const origin=request.headers.get('origin');
  if(origin && origin!==new URL(request.url).origin) throw new DomainError(403,'이 사이트에서 보낸 요청만 허용합니다.');
  if(!request.headers.get('content-type')?.includes('application/json')) throw new DomainError(415,'JSON 요청이 필요합니다.');
  const reader=request.body?.getReader();if(!reader) throw new DomainError(400,'요청 본문이 없습니다.');
  const chunks:Uint8Array[]=[];let size=0;
  while(true) {const {value,done}=await reader.read();if(done)break;size+=value.byteLength;if(size>200_000){await reader.cancel();throw new DomainError(413,'입력 크기 제한을 초과했습니다.');}chunks.push(value);}
  const bytes=new Uint8Array(size);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.length;}
  try{return JSON.parse(new TextDecoder().decode(bytes));}catch{throw new DomainError(400,'잘못된 JSON 요청입니다.');}
}
export function json(data:unknown,status=200){return Response.json(data,{status,headers:{'Cache-Control':'no-store'}});}
export async function route(fn:()=>Promise<Response>):Promise<Response>{try{return await fn();}catch(e){if(e instanceof DomainError)return json({error:e.message},e.status);if(e instanceof ZodError)return json({error:'입력 형식 또는 허용 길이를 확인해 주세요.'},400);console.error('Request failed',e instanceof Error?e.name:'Unknown');return json({error:'서버에서 요청을 처리하지 못했습니다. 잠시 후 다시 시도해 주세요.'},500);}}
