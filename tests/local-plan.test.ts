import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLocalPlanMiddleware, isLoopbackRequest } from '../scripts/local/plan-plugin.mjs';

const origin = 'http://127.0.0.1:5173';
function request(url: string, extras: Record<string, unknown> = {}) {
  return { url, method: 'GET', socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1:5173' }, rawHeaders: [], ...extras };
}
function response() {
  const headers: Record<string,string> = {};
  return { status: 0, headers, data: '', headersSent: false,
    setHeader(name: string, value: string) {headers[name.toLowerCase()] = value;},
    writeHead(status: number, values: Record<string,string>) {this.status=status;this.headersSent=true;for(const [k,v] of Object.entries(values))headers[k.toLowerCase()]=v;},
    end(value='') {this.data=value;},
  };
}
function fixture(user: {id:string;role:string}|null = {id:'test-admin',role:'admin'}) {
  let begins=0;let completions=0;let disconnects=0;let cancels=0;
  const middleware=createLocalPlanMiddleware({origin, lanProxySecret:'trusted-lan-marker', authorizePlan: async () => user, auth:{
    status:async()=>({connected:false,planEnabled:false}),begin:async()=>{begins++;return 'https://auth.openai.com/api/accounts/authorize?state=test&secret=DO_NOT_EXPOSE';},
    complete:async()=>{completions++;},disconnect:async()=>{disconnects++;return {revoked:true};},
  },bridge:{handle:async()=>false,cancelAll:async()=>{cancels++;}}});
  return {middleware,counts:()=>({begins,completions,disconnects,cancels})};
}
async function browser(middleware: ReturnType<typeof fixture>['middleware']) {
  const home=response();await middleware(request('/'),home,()=>{});
  const cookie=home.headers['set-cookie'].split(';')[0];
  const status=response();await middleware(request('/__plan/status',{headers:{host:'127.0.0.1:5173',cookie}}),status,()=>{});
  const csrf=JSON.parse(status.data).csrfToken;
  return {cookie,csrf,headers:{host:'127.0.0.1:5173',cookie,origin,'x-local-csrf':csrf}};
}
test('local runtime rejects network peers, rebinding hosts and absolute foreign targets',()=>{
  assert.equal(isLoopbackRequest(request('/'),origin),true);
  assert.equal(isLoopbackRequest(request('/',{socket:{remoteAddress:'192.168.1.2'}}),origin),false);
  assert.equal(isLoopbackRequest(request('/',{headers:{host:'attacker.example'}}),origin),false);
  assert.equal(isLoopbackRequest(request('https://attacker.example/'),origin),false);
});
test('ChatGPT controls require an app administrator and LAN provenance cannot become local admin',async()=>{
  for(const user of [null,{id:'member',role:'user'}]){
    const f=fixture(user);const home=response();await f.middleware(request('/'),home,()=>{});
    const cookie=home.headers['set-cookie'].split(';')[0];const status=response();
    await f.middleware(request('/__plan/status',{headers:{host:'127.0.0.1:5173',cookie}}),status,()=>{});
    assert.equal(status.status,user ? 403 : 401);
  }
  const f=fixture();const b=await browser(f.middleware);
  const remoteReq=request('/api/models',{headers:{...b.headers,'x-seolgye-lan-proxy':'trusted-lan-marker','x-seolgye-admin':'1'}});
  await f.middleware(remoteReq,response(),()=>{});
  assert.equal((remoteReq as any).seolgyeCanManage,false);
  assert.equal((remoteReq.headers as any)['x-seolgye-admin'],undefined);
  const connect=response();
  await f.middleware(request('/__plan/connect',{method:'POST',headers:{...b.headers,'x-seolgye-lan-proxy':'trusted-lan-marker'}}),connect,()=>{});
  assert.equal(connect.status,403);assert.equal(f.counts().begins,0);
});
test('plan consent needs an existing browser session, exact origin and CSRF',async()=>{
  const f=fixture();const b=await browser(f.middleware);
  for(const headers of [{host:'127.0.0.1:5173',origin}, {...b.headers,origin:'https://attacker.example'}, {...b.headers,'x-local-csrf':'wrong'}, {...b.headers,'sec-fetch-site':'cross-site'}]){
    const res=response();await f.middleware(request('/__plan/connect',{method:'POST',headers}),res,()=>{});assert.ok([401,403].includes(res.status));
  }
  assert.equal(f.counts().begins,0);
  const res=response();await f.middleware(request('/__plan/connect',{method:'POST',headers:b.headers}),res,()=>{});
  assert.equal(res.status,200);assert.equal(f.counts().begins,1);assert.ok(!res.data.includes('DO_NOT_EXPOSE'));
  assert.match(JSON.parse(res.data).url,/^\/__plan\/authorize\?ticket=/);
});
test('authorization ticket is single-use and callback is bound to the initiating browser',async()=>{
  const f=fixture();const a=await browser(f.middleware);const b=await browser(f.middleware);
  const begin=response();await f.middleware(request('/__plan/connect',{method:'POST',headers:a.headers}),begin,()=>{});
  const path=JSON.parse(begin.data).url;
  const other=response();await f.middleware(request(path,{headers:b.headers}),other,()=>{});assert.equal(other.status,400);
  const first=response();await f.middleware(request(path,{headers:a.headers}),first,()=>{});assert.equal(first.status,303);
  assert.match(first.headers.location,/^https:\/\/auth.openai.com\//);
  const again=response();await f.middleware(request(path,{headers:a.headers}),again,()=>{});assert.equal(again.status,400);
  const badCallback=response();await f.middleware(request('/auth/callback?state=test',{headers:b.headers}),badCallback,()=>{});assert.equal(badCallback.status,400);assert.equal(f.counts().completions,0);
  const badState=response();await f.middleware(request('/auth/callback?state=wrong',{headers:a.headers}),badState,()=>{});assert.equal(badState.status,400);assert.equal(f.counts().completions,0);
  const goodCallback=response();await f.middleware(request('/auth/callback?state=test',{headers:{...a.headers,'sec-fetch-site':'cross-site'}}),goodCallback,()=>{});assert.equal(goodCallback.status,303);assert.equal(f.counts().completions,1);
});
test('private local records require a browser session and ignore spoofed owner headers',async()=>{
  const f=fixture();const noSession=response();let next=false;
  await f.middleware(request('/api/interviews',{headers:{host:'127.0.0.1:5173','oai-authenticated-user-id':'victim'}}),noSession,()=>{next=true;});
  assert.equal(noSession.status,401);assert.equal(next,false);
  const b=await browser(f.middleware);const req=request('/api/interviews',{headers:{...b.headers,'oai-authenticated-user-id':'victim'}});
  await f.middleware(req,response(),()=>{next=true;});assert.equal(next,true);assert.equal(req.headers['oai-authenticated-user-id' as keyof typeof req.headers],'local_seedy');
});
test('encoded API paths and another localhost origin cannot create an authenticated session',async()=>{
  const f=fixture();
  for(const [path,headers] of [['/%61pi/interviews',{host:'127.0.0.1:5173'}],['/api/interviews',{host:'127.0.0.1:5173',origin:'http://127.0.0.1:9999'}]] as const) {
    const res=response();let forwarded=false;
    await f.middleware(request(path,{headers}),res,()=>{forwarded=true;});
    assert.ok([401,403].includes(res.status));assert.equal(forwarded,false);assert.equal(res.headers['set-cookie'],undefined);
  }
});
test('disconnect cancels inference before removing the ChatGPT grant',async()=>{
  const f=fixture();const b=await browser(f.middleware);const res=response();
  await f.middleware(request('/__plan/disconnect',{method:'POST',headers:b.headers}),res,()=>{});
  assert.equal(res.status,200);assert.equal(f.counts().cancels,1);assert.equal(f.counts().disconnects,1);
});
test('private auth and database stores cannot be served through Vite asset paths',async()=>{
  const f=fixture();const b=await browser(f.middleware);
  for(const path of ['/.local-chatgpt/auth.json','/%2elocal-chatgpt%2fauth.json','/@fs/tmp/.local-chatgpt/auth.json?raw','/.wrangler/state/v3/d1/db.sqlite','/@fs/tmp/.local-chatgpt%5cauth.json','/.local-backend/interviews.sqlite3','/.venv/pyvenv.cfg','/backend/main.py','/@fs/tmp/backend/main.py?raw']) {
    const res=response();let forwarded=false;
    await f.middleware(request(path,{headers:b.headers}),res,()=>{forwarded=true;});
    assert.equal(res.status,403);assert.equal(forwarded,false);
  }
});
test('FastAPI docs require a local browser session',async()=>{
  const f=fixture();
  for(const path of ['/docs','/docs/oauth2-redirect','/openapi.json']) {
    const res=response();let forwarded=false;
    await f.middleware(request(path),res,()=>{forwarded=true;});
    assert.equal(res.status,401);assert.equal(forwarded,false);
  }
  const b=await browser(f.middleware);let forwarded=false;
  await f.middleware(request('/docs',{headers:b.headers}),response(),()=>{forwarded=true;});
  assert.equal(forwarded,true);
});
