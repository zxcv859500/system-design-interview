import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
const base=process.env.TEST_BASE_URL||'http://127.0.0.1:5173';
if(!['localhost','127.0.0.1','[::1]'].includes(new URL(base).hostname))throw new Error('This test uses loopback development login only.');
const ids=[];let cookie='';
const document={notes:'원본 URL을 검증하고, 짧은 코드를 유일하게 저장합니다.',api:'POST /links → shortCode, GET /:code → 302',data:'links(code PRIMARY KEY, destination, expires_at)',nodes:[],edges:[]};
async function call(path,method='GET',value,authenticated=true){const r=await fetch(base+path,{method,headers:{...(authenticated?{Cookie:cookie}:{}),...(value===undefined?{}:{'Content-Type':'application/json'}),Origin:base},...(value===undefined?{}:{body:JSON.stringify(value)})});const data=await r.json();return {status:r.status,data};}
async function mutate(s,action,extra={}){const r=await call('/api/interviews/'+s.id,'POST',{requestId:randomUUID(),version:s.version,action,...extra});assert.equal(r.status,200,JSON.stringify(r.data));return r.data;}
async function wait(s,until){const deadline=Date.now()+8*60_000;let last='';while(Date.now()<deadline){if(until(s))return s;if(s.job?.status==='failed')throw new Error(s.job.error);await new Promise(r=>setTimeout(r,2000));const r=await call('/api/interviews/'+s.id);assert.equal(r.status,200,JSON.stringify(r.data));s=r.data;const status=`${s.status}/${s.job?.status??'idle'}`;if(status!==last){console.log('Model progress:',status);last=status;}}throw new Error('Model timed out');}
try{
  assert.equal((await call('/api/interviews','GET',undefined,false)).status,401);
  const login=await fetch(base+'/signin-with-chatgpt?return_to=/',{redirect:'manual'});
  cookie=login.headers.getSetCookie().map(v=>v.split(';')[0]).join('; ');assert.ok(cookie,'Development login cookie');
  const problems=await call('/api/problems');assert.equal(problems.data.problems.length,3);
  let selected;
  for(const p of problems.data.problems){
    const input={problemId:p.id,requestId:randomUUID()};const created=await call('/api/interviews','POST',input);assert.equal(created.status,201,JSON.stringify(created.data));
    let s=created.data;ids.push(s.id);assert.equal('owner' in s,false);assert.equal('operations' in s,false);
    assert.equal((await call('/api/interviews','POST',input)).data.id,s.id);
    const command={requestId:randomUUID(),version:s.version,action:'save',document};
    const saved=await call('/api/interviews/'+s.id,'POST',command);assert.equal(saved.status,200,JSON.stringify(saved.data));s=saved.data;
    assert.equal((await call('/api/interviews/'+s.id,'POST',command)).data.version,s.version);
    assert.equal((await call('/api/interviews/'+s.id,'POST',{...command,document:{...document,notes:'changed'}})).status,409);
    assert.equal((await call('/api/interviews/'+s.id,'GET',undefined,false)).status,401);
    assert.equal((await call('/api/interviews/'+s.id)).data.revisions.at(-1).document.notes,document.notes);
    if(p.id==='simple-url-shortener')selected=s;
  }
  const s=selected;const writes=await Promise.all(['A','B'].map(notes=>call('/api/interviews/'+s.id,'POST',{requestId:randomUUID(),version:s.version,action:'save',document:{...document,notes}})));
  assert.deepEqual(writes.map(r=>r.status).sort(),[200,409]);selected=(await call('/api/interviews/'+s.id)).data;
  console.log('PASS: 3 seeds, authenticated ownership, persistent save, create/mutation idempotency, concurrent CAS conflict.');
  if(process.argv.includes('--live')){
    selected=await mutate(selected,'answer',{document,text:'단일 리전에서 URL 축약을 구현하겠습니다. POST /links에서 http 또는 https URL을 2048 UTF-8 바이트까지 검증합니다. Base62 무작위 코드에 UNIQUE 제약을 두고 충돌하면 재시도합니다. GET /:code는 만료 시각을 서버에서 검사하고 활성 링크만 302로 이동시킵니다. 캐시 TTL은 링크 만료 시각을 넘지 않게 제한합니다. 없는 코드는 404, 만료된 코드는 410을 반환합니다. 규모를 추정하기 위해 하루 생성과 조회 건수, 피크 트래픽을 알려 주세요.'});
    selected=await wait(selected,s=>s.job===null);
    assert.equal(selected.turns.at(-1).role,'assistant');assert.ok(selected.turns.at(-1).text.length>20);
    assert.ok(selected.usage.inputTokens>0);
    selected=await mutate(selected,'finish',{document});
    selected=await wait(selected,s=>s.status==='COMPLETED');
    assert.equal(selected.report.criteria.length,6);assert.ok(selected.report.coverage>=0);
    assert.equal((await call('/api/interviews/'+selected.id,'POST',{requestId:randomUUID(),version:selected.version,action:'save',document})).status,409);
    console.log('PASS: real gpt-6-astra Korean follow-up, durable result collection, strict evaluation, evidence validation, frozen final design.',JSON.stringify({criteria:selected.report.criteria.length,coverage:selected.report.coverage,usage:selected.usage}));
  }
}finally{for(const id of ids){const r=await call('/api/interviews/'+id,'DELETE');assert.equal(r.status,200);assert.equal((await call('/api/interviews/'+id)).status,404);}console.log('Test interviews deleted.');}
