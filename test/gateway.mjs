import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {createGateway,UPSTREAM_STATE} from '../src/gateway/gateway.mjs';
import {Ledger} from '../src/gateway/ledger.mjs';
import {loadRegistry,RegistryError} from '../src/gateway/registry.mjs';
import {effectiveScope,signToken,verifyToken} from '../src/gateway/token.mjs';
import {authorizeOidc,verifyGithubOidc,GITHUB_ISSUER} from '../src/gateway/oidc.mjs';
import {logEvent,sanitize} from '../src/gateway/log.mjs';

const read=f=>JSON.parse(readFileSync(new URL(`../config/${f}`,import.meta.url),'utf8'));
const SCHEMA=read('gateway-callers.schema.json'),MODELS=read('gateway-models.json'),REAL=read('gateway-callers.json');
const clone=o=>structuredClone(o);
const T0=Date.UTC(2026,11,15,12,0,0);
const KEYS={k1:'secret-one-secret-one-secret-one!!',k2:'secret-two-secret-two-secret-two!!'};
const ENV={GATEWAY_SIGNING_KEYS:JSON.stringify(KEYS),GATEWAY_ACTIVE_KID:'k1',GATEWAY_ANTHROPIC_API_KEY:'sk-ant-FAKEKEY',GATEWAY_GEMINI_API_KEY:'gm-FAKEKEY',GATEWAY_OPENAI_API_KEY:'oa-FAKE'};
const memStorage=()=>{const m=new Map();return {get:async k=>{await Promise.resolve();return m.get(k);},put:async(k,v)=>{await Promise.resolve();m.set(k,structuredClone(v));}};};

const WORKFLOW='Org/repo/.github/workflows/fix.yml@refs/heads/main';
function registryWith(extra=[]){
  const r=clone(REAL);
  r.callers.push({id:'weekly-fixer',managed:true,purpose:'weekly AI fixer (test)',owner:'owner',enabled:true,
    auth:{type:'github_oidc',repository_id:42,ref:'refs/heads/main',workflow_claim:'workflow_ref',workflow:WORKFLOW},scenarios:['review','flagship_audit'],
    limits:{daily_requests:5,monthly_cost_usd:1,max_tokens:512}},...extra);
  return r;
}
function harness({registryJson=registryWith(),models=MODELS,fetchImpl,jwks,now=()=>T0}={}){
  const ledgers=new Map(),logs=[];
  const ledgerFor=n=>{if(!ledgers.has(n))ledgers.set(n,new Ledger(memStorage()));return ledgers.get(n);};
  const calls=[];
  const gw=createGateway({registryJson,schema:SCHEMA,models,ledgerFor,getJwks:async()=>jwks,now,logSink:l=>logs.push(l),
    fetchImpl:async(url,init)=>{calls.push({url,init});return fetchImpl(url,init);}});
  return {gw,ledgers,ledgerFor,logs,calls};
}
const ok=(usage={prompt_tokens:10,completion_tokens:5})=>new Response(JSON.stringify({id:'x',choices:[{index:0,message:{role:'assistant',content:'hi'}}],usage}),{status:200});
const chatReq=(body,token)=>new Request('https://gw.test/v1/chat/completions',{method:'POST',headers:token?{authorization:`Bearer ${token}`}:{},body:JSON.stringify(body)});
const BINDING={binding:'QSL_TELEGRAM_ASSISTANT'};
const msg={model:'cheap_text',messages:[{role:'user',content:'hello'}],max_tokens:100};

// ---- OIDC fixtures
const b64u=b=>Buffer.from(b).toString('base64url');
async function oidcFixture(){
  const kp=await crypto.subtle.generateKey({name:'RSASSA-PKCS1-v1_5',modulusLength:2048,publicExponent:new Uint8Array([1,0,1]),hash:'SHA-256'},true,['sign','verify']);
  const jwk=await crypto.subtle.exportKey('jwk',kp.publicKey);
  const jwks={keys:[{...jwk,kid:'g1'}]};
  const mint=async(over={},drop=[],kid='g1')=>{
    const claims={iss:GITHUB_ISSUER,aud:'ai-gateway',exp:Math.floor(T0/1000)+300,repository_id:'42',ref:'refs/heads/main',workflow_ref:WORKFLOW,event_name:'schedule',...over};
    for(const d of drop)delete claims[d];
    const body=`${b64u(JSON.stringify({alg:'RS256',kid}))}.${b64u(JSON.stringify(claims))}`;
    const sig=await crypto.subtle.sign('RSASSA-PKCS1-v1_5',kp.privateKey,new TextEncoder().encode(body));
    return `${body}.${b64u(sig)}`;
  };
  return {jwks,mint};
}

test('registry: shipped config loads; managed:false entry has no gateway access',async()=>{
  const reg=await loadRegistry({registry:REAL,schema:SCHEMA,models:MODELS});
  assert.equal(reg.callers.get('gdei-assistant').managed,false);
  const {gw}=harness();
  const res=await gw.fetch(chatReq(msg),ENV,{binding:'GDEI'});
  assert.equal(res.status,403);
});
test('registry: fails closed on invalid input',async()=>{
  const bads=[
    r=>{r.callers[0].extra=1;},
    r=>{r.callers[0].scenarios=['nope'];},
    r=>{r.callers.push({...clone(r.callers[0])});},
    r=>{r.callers[0].scenarios.push('flagship_audit');},// flagship needs github_oidc
    r=>{r.callers[0].auth={type:'github_oidc',repository_id:1,ref:'refs/heads/dev',workflow_claim:'workflow_ref',workflow:'x/y/.github/workflows/a.yml@refs/heads/main'};},
    r=>{r.callers[1]={id:'gdei-assistant',managed:false};},// reason required
    r=>{delete r.temporary_legacy_keys;},
  ];
  for(const mut of bads){
    const r=clone(REAL);mut(r);
    await assert.rejects(loadRegistry({registry:r,schema:SCHEMA,models:MODELS}),RegistryError);
  }
  const m=clone(MODELS);m.scenarios.cheap_text.fallback.vendor='opencode_go';
  await assert.rejects(loadRegistry({registry:REAL,schema:SCHEMA,models:m}),RegistryError);
  const {gw}=harness({registryJson:{version:2,callers:[]}});
  const res=await gw.fetch(chatReq(msg),ENV,BINDING);
  assert.equal(res.status,503);
});

test('token: sign/verify, ttl clamp, kid rotation, tamper, expiry',async()=>{
  const {token}=await signToken({sub:'a',scn:['m'],ttl:99999},{keys:KEYS,activeKid:'k1'},T0);
  const c=await verifyToken(token,{keys:KEYS},T0+1000);
  assert.equal(c.exp-c.iat,3600);
  assert.equal(await verifyToken(token,{keys:KEYS},T0+3601*1000),null);
  assert.equal(await verifyToken(token,{keys:{k2:KEYS.k2}},T0),null);// k1 retired
  assert.ok(await verifyToken(token,{keys:KEYS},T0));
  const [h,p,s]=token.split('.');
  const forged=`${h}.${b64u(JSON.stringify({...c,sub:'evil'}))}.${s}`;
  assert.equal(await verifyToken(forged,{keys:KEYS},T0),null);
  assert.equal(await verifyToken('a.b',{keys:KEYS},T0),null);
});
test('token: scope is issued INTERSECT current registry entry',()=>{
  const entry={scenarios:['cheap_text','review']};
  assert.deepEqual(effectiveScope({scn:['cheap_text','quality_text']},entry),['cheap_text']);
  assert.equal(effectiveScope({scn:['quality_text']},entry),null);
  assert.equal(effectiveScope({scn:[]},entry),null);
  assert.equal(effectiveScope({cls:'cheap_text',models:['cheap_text']},entry),null);
});

test('oidc: accepts only exact registered identity; every guard rejects',async()=>{
  const f=await oidcFixture();
  const reg=await loadRegistry({registry:registryWith(),schema:SCHEMA,models:MODELS});
  const go=async(over,drop,opts={})=>{const c=await verifyGithubOidc(await f.mint(over,drop),{jwks:f.jwks,audience:'ai-gateway',now:T0,...opts});return authorizeOidc(c,reg);};
  assert.equal((await go()).id,'weekly-fixer');
  for(const ev of ['schedule','workflow_dispatch','push','repository_dispatch'])assert.equal((await go({event_name:ev})).id,'weekly-fixer');
  for(const ev of ['pull_request','pull_request_target','issue_comment','workflow_run'])await assert.rejects(go({event_name:ev}));
  await assert.rejects(go({ref:'refs/heads/feature'}));
  await assert.rejects(go({ref:'refs/pull/1/merge'}));
  await assert.rejects(go({repository_id:'43'}));
  await assert.rejects(go({workflow_ref:'Org/repo/.github/workflows/other.yml@refs/heads/main'}));
  for(const k of ['repository_id','ref','event_name'])await assert.rejects(go({},[k]),/missing/);
  await assert.rejects(go({},['workflow_ref']));
  await assert.rejects(go({aud:'other'}));
  await assert.rejects(go({iss:'https://evil.test'}));
  await assert.rejects(go({exp:Math.floor(T0/1000)-1}));
  await assert.rejects(go({},[],{now:T0+10*60*1000}));
  await assert.rejects(verifyGithubOidc(await f.mint({},[],'unknown'),{jwks:f.jwks,audience:'ai-gateway',now:T0}));
  const t=await f.mint();const [th,tp,ts]=t.split('.');const tampered=`${th}.${tp}.${(ts[0]==='A'?'B':'A')+ts.slice(1)}`;
  await assert.rejects(verifyGithubOidc(tampered,{jwks:f.jwks,audience:'ai-gateway',now:T0}));
  // disabled caller is not authorized
  const r2=registryWith();r2.callers.find(c=>c.id==='weekly-fixer').enabled=false;
  const reg2=await loadRegistry({registry:r2,schema:SCHEMA,models:MODELS});
  assert.throws(()=>authorizeOidc({repository_id:'42',ref:'refs/heads/main',workflow_ref:WORKFLOW,event_name:'schedule'},reg2));
});

test('gateway: OIDC exchange then chat with the short-lived token; PR context gets no token',async()=>{
  const f=await oidcFixture();
  const h=harness({jwks:f.jwks,fetchImpl:async()=>ok()});
  const tokReq=async over=>h.gw.fetch(new Request('https://gw.test/v1/token',{method:'POST',headers:{authorization:`Bearer ${await f.mint(over)}`}}),ENV);
  const pr=await tokReq({event_name:'pull_request'});
  assert.equal(pr.status,403);
  const res=await tokReq();assert.equal(res.status,200);
  const {token,expires_at}=await res.json();
  assert.ok(Date.parse(expires_at)-T0<=3600*1000);
  const r=await h.gw.fetch(chatReq({model:'flagship_audit',messages:[{role:'user',content:'fix'}],max_tokens:100},token),ENV);
  assert.equal(r.status,200);
  assert.equal(h.calls[0].url,'https://api.openai.com/v1/chat/completions');
  assert.equal(JSON.parse(h.calls[0].init.body).model,'gpt-6-luna');
  const claims=await verifyToken(token,{keys:KEYS},T0);
  assert.deepEqual(claims.scn,['review','flagship_audit']);
  assert.ok(!('cls' in claims)&&!('models' in claims));
  const bad=await h.gw.fetch(chatReq({model:'cheap_text',messages:msg.messages},token),ENV);
  assert.equal(bad.status,403);
  // narrowing the registry takes effect on an already issued token
  const h2=harness({registryJson:(()=>{const r=registryWith();r.callers.find(c=>c.id==='weekly-fixer').enabled=false;return r;})(),jwks:f.jwks,fetchImpl:async()=>ok()});
  assert.equal((await h2.gw.fetch(chatReq({model:'flagship_audit',messages:msg.messages},token),ENV)).status,403);
});

test('gateway: service binding needs no bearer; bearer-less non-binding call is 401; unknown binding 403',async()=>{
  const h=harness({fetchImpl:async()=>ok()});
  assert.equal((await h.gw.fetch(chatReq(msg),ENV,BINDING)).status,200);
  assert.equal((await h.gw.fetch(chatReq(msg),ENV)).status,401);
  assert.equal((await h.gw.fetch(chatReq(msg),ENV,{binding:'UNKNOWN_THING'})).status,403);
  assert.equal((await h.gw.fetch(chatReq(msg,'not.a.token'),ENV)).status,401);
  assert.equal((await h.gw.fetch(new Request('https://gw.test/v1/token',{method:'POST'}),ENV,BINDING)).status,405);
  // scenario outside the entry, oversize max_tokens, stream
  assert.equal((await h.gw.fetch(chatReq({...msg,model:'flagship_audit'}),ENV,BINDING)).status,403);
  assert.equal((await h.gw.fetch(chatReq({...msg,max_tokens:99999}),ENV,BINDING)).status,403);
  assert.equal((await h.gw.fetch(chatReq({...msg,stream:true}),ENV,BINDING)).status,400);
});

test('quota: concurrent reservations cannot exceed the daily cap',async()=>{
  const l=new Ledger(memStorage());
  const rs=await Promise.all(Array.from({length:10},(_,i)=>l.reserve({scenario:'review',id:`r${i}`,cost:10,dailyCap:3,monthlyCapMicro:1e9,now:T0})));
  assert.equal(rs.filter(r=>r.ok).length,3);
  assert.equal(rs.find(r=>!r.ok).scope,'daily_requests');
});
test('quota: monthly cost cap reserves max cost, settles to actual, unknown usage stays charged',async()=>{
  const l=new Ledger(memStorage());
  assert.ok((await l.reserve({scenario:'review',id:'a',cost:600,dailyCap:9,monthlyCapMicro:1000,now:T0})).ok);
  assert.equal((await l.reserve({scenario:'review',id:'b',cost:600,dailyCap:9,monthlyCapMicro:1000,now:T0})).scope,'monthly_cost');
  await l.settle({id:'a',actual:100,now:T0});
  assert.ok((await l.reserve({scenario:'review',id:'c',cost:600,dailyCap:9,monthlyCapMicro:1000,now:T0})).ok);
  await l.settle({id:'c',actual:null,now:T0});// unknown usage: reservation stays
  assert.equal((await l.remaining({dailyCap:9,monthlyCapMicro:1000,now:T0})).monthly_micro,300);
  // rollover: new day resets requests, new month resets cost and keeps history
  const next=Date.UTC(2027,0,1,0,0,0);
  assert.equal((await l.remaining({dailyCap:9,monthlyCapMicro:1000,now:next})).monthly_micro,1000);
  const past=await l.exportMonth('2026-12',next);
  assert.equal(past.cost_usd,0.0007);
  assert.deepEqual(past.scenarios,{review:{requests:2,cost_usd:0.0007}});
});
test('gateway: quota_exhausted is typed and distinct; fallback attempt reserves again',async()=>{
  // daily cap 2: primary fails (500), fallback reserves the 2nd request and succeeds
  const r=registryWith();r.callers[0].limits.daily_requests=2;
  let n=0;
  const h=harness({registryJson:r,fetchImpl:async()=>(++n===1?new Response('x',{status:500}):ok())});
  const a=await h.gw.fetch(chatReq(msg),ENV,BINDING);assert.equal(a.status,200);
  assert.equal(h.calls.length,2);
  assert.ok(h.calls[1].url.includes('anthropic'));
  assert.equal(JSON.parse(h.calls[1].init.body).model,'claude-haiku-5-5');
  // next request: primary reserve fails -> quota_exhausted, no upstream call
  const b=await h.gw.fetch(chatReq(msg),ENV,BINDING);
  assert.equal(b.status,429);
  assert.deepEqual((await b.json()).error,{type:'quota_exhausted',scope:'daily_requests'});
  assert.equal(h.calls.length,2);
  // cap 1: primary 500, fallback blocked by quota -> quota_exhausted (not upstream error)
  const r1=registryWith();r1.callers[0].limits.daily_requests=1;
  const h1=harness({registryJson:r1,fetchImpl:async()=>new Response('x',{status:500})});
  const c=await h1.gw.fetch(chatReq(msg),ENV,BINDING);
  assert.equal(c.status,429);assert.equal(h1.calls.length,1);
});
test('gateway: monthly cap blocks before any upstream call',async()=>{
  const r=registryWith();r.callers[0].limits.monthly_cost_usd=0.000001;
  const h=harness({registryJson:r,fetchImpl:async()=>ok()});
  const res=await h.gw.fetch(chatReq(msg),ENV,BINDING);
  assert.equal(res.status,429);assert.equal((await res.json()).error.scope,'monthly_cost');
  assert.equal(h.calls.length,0);
});
test('gateway: upstream errors are not quota errors; usage-unknown timeout charges the reservation',async()=>{
  const h=harness({fetchImpl:async()=>new Response('{}',{status:429})});
  const res=await h.gw.fetch(chatReq(msg),ENV,BINDING);
  assert.equal(res.status,503);assert.equal((await res.json()).error.type,'upstream_rate_limited');
  const h2=harness({fetchImpl:async()=>{throw new Error('timeout');}});
  const res2=await h2.gw.fetch(chatReq(msg),ENV,BINDING);
  assert.equal(res2.status,502);assert.equal((await res2.json()).error.type,'upstream_unavailable');
  const q=await h2.ledgerFor('qsl-telegram-assistant').remaining({dailyCap:200,monthlyCapMicro:3e6,now:T0});
  assert.ok(q.monthly_micro<3e6);// reservation stayed charged for both attempts
  assert.equal(q.daily_requests,198);
  const h3=harness({fetchImpl:async()=>new Response('vendor body',{status:500})});// error response settles to zero
  const failed=await h3.gw.fetch(chatReq(msg),ENV,BINDING);
  assert.deepEqual(await failed.json(),{error:{type:'upstream_unavailable'}});
  assert.equal((await h3.ledgerFor('qsl-telegram-assistant').remaining({dailyCap:200,monthlyCapMicro:3e6,now:T0})).monthly_micro,3e6);
});
test('gateway: anthropic request/response translation and settle on actual usage',async()=>{
  let sent;
  const h=harness({fetchImpl:async(u,init)=>{sent=JSON.parse(init.body);return new Response(JSON.stringify({id:'m1',content:[{type:'text',text:'hello'}],stop_reason:'end_turn',usage:{input_tokens:7,output_tokens:3}}),{status:200});}});
  const res=await h.gw.fetch(chatReq({model:'quality_text',messages:[{role:'system',content:'be brief'},{role:'user',content:'hi'}],max_tokens:50}),ENV,BINDING);
  const j=await res.json();
  assert.equal(j.choices[0].message.content,'hello');assert.equal(j.usage.prompt_tokens,7);
  assert.equal(sent.system,'be brief');assert.equal(sent.model,'claude-sonnet-5-5');assert.deepEqual(sent.messages,[{role:'user',content:[{type:'text',text:'hi'}]}]);
  assert.equal(h.calls[0].init.headers['x-api-key'],ENV.GATEWAY_ANTHROPIC_API_KEY);
  const rem=await h.ledgerFor('qsl-telegram-assistant').remaining({dailyCap:200,monthlyCapMicro:3e6,now:T0});
  assert.equal(rem.monthly_micro,3e6-Math.ceil(7*2+3*10));
});

test('GET /v1/quota: preflight with no model call; reports remaining and upstream state',async()=>{
  const h=harness({fetchImpl:async()=>ok()});
  const get=(tok)=>h.gw.fetch(new Request('https://gw.test/v1/quota',{headers:tok?{authorization:`Bearer ${tok}`}:{}}),ENV,tok?null:BINDING);
  let q=await (await get()).json();
  assert.equal(q.daily_requests_remaining,200);assert.equal(q.monthly_budget_remaining_usd,3);
  assert.equal(q.upstream.usable,true);assert.equal(q.sufficient,true);
  assert.equal(h.calls.length,0);
  // after real traffic the numbers drop
  await h.gw.fetch(chatReq(msg),ENV,BINDING);
  q=await (await get()).json();assert.equal(q.daily_requests_remaining,199);assert.ok(q.monthly_budget_remaining_usd<3);
  // one vendor rate-limited: still usable through the other; both limited: insufficient
  const state=h.ledgerFor(UPSTREAM_STATE);
  await state.noteUpstream({vendor:'anthropic',status:429,now:T0});
  q=await (await get()).json();assert.equal(q.sufficient,true);assert.deepEqual(q.upstream.degraded_vendors,['anthropic']);
  await state.noteUpstream({vendor:'gemini',status:402,now:T0});
  await state.noteUpstream({vendor:'openai',status:429,now:T0});// every vendor in scope is down
  q=await (await get()).json();assert.equal(q.upstream.usable,false);assert.equal(q.sufficient,false);
  // cooldown expiry
  assert.deepEqual(await state.upstream({now:T0+16*60*1000}),{});
  // a success clears the mark
  await state.noteUpstream({vendor:'anthropic',ok:true,now:T0});
  q=await (await get()).json();assert.equal(q.sufficient,true);
  // auth required; cap exhaustion shows as insufficient; wrong method
  assert.equal((await h.gw.fetch(new Request('https://gw.test/v1/quota'),ENV)).status,401);
  assert.equal((await h.gw.fetch(new Request('https://gw.test/v1/quota',{method:'POST'}),ENV,BINDING)).status,405);
  const r=registryWith();r.callers[0].limits.daily_requests=1;
  const h2=harness({registryJson:r,fetchImpl:async()=>ok()});
  await h2.gw.fetch(chatReq(msg),ENV,BINDING);
  const q2=await (await h2.gw.fetch(new Request('https://gw.test/v1/quota'),ENV,BINDING)).json();
  assert.equal(q2.daily_requests_remaining,0);assert.equal(q2.sufficient,false);
});
test('GET /v1/quota: a vendor 429 seen by chat is cached and shows in preflight',async()=>{
  const h=harness({fetchImpl:async()=>new Response('{}',{status:429})});
  await h.gw.fetch(chatReq(msg),ENV,BINDING);
  const q=await (await h.gw.fetch(new Request('https://gw.test/v1/quota'),ENV,BINDING)).json();
  assert.deepEqual(q.upstream.degraded_vendors.sort(),['anthropic','gemini']);
  assert.equal(q.sufficient,true);
  assert.deepEqual(q.upstream.by_scenario,{cheap_text:false,quality_text:true});
  assert.equal(h.calls.length,2);// preflight itself made no vendor call
});
test('GET /v1/quota works with an OIDC-issued token for an OIDC caller',async()=>{
  const f=await oidcFixture();
  const h=harness({jwks:f.jwks,fetchImpl:async()=>ok()});
  const {token}=await (await h.gw.fetch(new Request('https://gw.test/v1/token',{method:'POST',headers:{authorization:`Bearer ${await f.mint()}`}}),ENV)).json();
  const q=await (await h.gw.fetch(new Request('https://gw.test/v1/quota',{headers:{authorization:`Bearer ${token}`}}),ENV)).json();
  assert.equal(q.caller,'weekly-fixer');assert.equal(q.daily_requests_remaining,5);assert.equal(q.sufficient,true);
});

test('log: whitelist drops unknown and auth fields on every path',async()=>{
  assert.deepEqual(sanitize({caller:'a',authorization:'Bearer SECRET',api_key:'k',prompt:'p',error_type:'x',status:200,stack:'s'}),{caller:'a',error_type:'x',status:200});
  const lines=[];logEvent(l=>lines.push(l),{event:'x',token:'SECRET',body:'p'});
  assert.ok(!lines[0].includes('SECRET'));
  // end to end: no key, token or prompt text in any log line, including failures
  const f=await oidcFixture();
  const h=harness({jwks:f.jwks,fetchImpl:async()=>new Response('upstream said SECRETBODY',{status:500})});
  const jwt=await f.mint();
  await h.gw.fetch(new Request('https://gw.test/v1/token',{method:'POST',headers:{authorization:`Bearer ${jwt}`}}),ENV);
  await h.gw.fetch(new Request('https://gw.test/v1/token',{method:'POST',headers:{authorization:`Bearer ${await f.mint({event_name:'pull_request'})}`}}),ENV);
  await h.gw.fetch(chatReq({...msg,messages:[{role:'user',content:'PROMPTTEXT'}]}),ENV,BINDING);
  await h.gw.fetch(chatReq(msg,'sometoken.value.here'),ENV);
  const all=h.logs.join('\n');
  assert.ok(h.logs.length>=4);
  for(const secret of [jwt,'PROMPTTEXT','SECRETBODY','sometoken',ENV.GATEWAY_ANTHROPIC_API_KEY,ENV.GATEWAY_GEMINI_API_KEY,KEYS.k1])assert.ok(!all.includes(secret),secret);
  for(const l of h.logs)for(const k of Object.keys(JSON.parse(l)))assert.ok(['ts','event','caller','scenario','scenarios','vendor','model','tokens_in','tokens_out','cost_usd','status','error_type','latency_ms','fallback','request_id','month'].includes(k));
});

test('usage export: per-caller monthly record from the ledger',async()=>{
  const h=harness({fetchImpl:async()=>ok({prompt_tokens:1000,completion_tokens:1000})});
  await h.gw.fetch(chatReq(msg),ENV,BINDING);
  const u=await h.gw.exportUsage('2026-12');
  const row=u.callers.find(c=>c.caller==='qsl-telegram-assistant');
  assert.equal(row.requests,1);assert.equal(row.cost_usd,(1000*0.3+1000*2.5)/1e6);
  assert.deepEqual(row.scenarios,{cheap_text:{requests:1,cost_usd:row.cost_usd}});
  assert.ok(!u.callers.some(c=>c.caller==='gdei-assistant'));
});

// ---- Contract for the first caller (QSL Telegram assistant): OpenAI chat-completions with tool calling.
const TOOLS=[{type:'function',function:{name:'list_open_prs',description:'List open PRs',parameters:{type:'object',properties:{org:{type:'string'}},required:['org']}}}];
const toolTurn=[
  {role:'system',content:'read-only assistant'},
  {role:'user',content:'which PRs are open?'},
  {role:'assistant',content:null,tool_calls:[{id:'call_1',type:'function',function:{name:'list_open_prs',arguments:'{"org":"QSL"}'}}]},
  {role:'tool',tool_call_id:'call_1',content:'[{"repo":"a#1"}]'},
];
const anthropicToolUse=()=>new Response(JSON.stringify({id:'msg_1',stop_reason:'tool_use',content:[{type:'text',text:'checking'},{type:'tool_use',id:'toolu_9',name:'list_open_prs',input:{org:'QSL'}}],usage:{input_tokens:20,output_tokens:10}}),{status:200});

test('contract: quality_text tool call round trip through Anthropic (service binding, no bearer)',async()=>{
  let sent;
  const h=harness({fetchImpl:async(u,init)=>{sent=JSON.parse(init.body);return anthropicToolUse();}});
  const res=await h.gw.fetch(chatReq({model:'quality_text',messages:toolTurn.slice(0,2),tools:TOOLS,tool_choice:'auto',max_tokens:300}),ENV,BINDING);
  assert.equal(res.status,200);
  assert.equal(sent.model,'claude-sonnet-5-5');
  assert.deepEqual(sent.tools,[{name:'list_open_prs',description:'List open PRs',input_schema:TOOLS[0].function.parameters}]);
  assert.deepEqual(sent.tool_choice,{type:'auto'});
  const j=await res.json(),m=j.choices[0].message;
  assert.equal(j.choices[0].finish_reason,'tool_calls');
  assert.equal(m.content,'checking');
  assert.deepEqual(m.tool_calls,[{id:'toolu_9',type:'function',function:{name:'list_open_prs',arguments:'{"org":"QSL"}'}}]);
});
test('contract: tool results and prior tool calls map to Anthropic blocks; quality_text uses sonnet',async()=>{
  let sent;
  const h=harness({fetchImpl:async(u,init)=>{sent=JSON.parse(init.body);return new Response(JSON.stringify({id:'m',stop_reason:'end_turn',content:[{type:'text',text:'a#1 is open'}],usage:{input_tokens:5,output_tokens:5}}),{status:200});}});
  const res=await h.gw.fetch(chatReq({model:'quality_text',messages:toolTurn,tools:TOOLS,tool_choice:'required',max_tokens:300}),ENV,BINDING);
  assert.equal(res.status,200);assert.equal(sent.model,'claude-sonnet-5-5');
  assert.equal(sent.system,'read-only assistant');
  assert.deepEqual(sent.tool_choice,{type:'any'});
  assert.deepEqual(sent.messages[1],{role:'assistant',content:[{type:'tool_use',id:'call_1',name:'list_open_prs',input:{org:'QSL'}}]});
  assert.deepEqual(sent.messages[2],{role:'user',content:[{type:'tool_result',tool_use_id:'call_1',content:'[{"repo":"a#1"}]'}]});
  const j=await res.json();
  assert.equal(j.choices[0].message.content,'a#1 is open');assert.equal(j.choices[0].message.tool_calls,undefined);assert.equal(j.choices[0].finish_reason,'stop');
  // forced function choice
  await h.gw.fetch(chatReq({model:'quality_text',messages:toolTurn.slice(0,2),tools:TOOLS,tool_choice:{type:'function',function:{name:'list_open_prs'}},max_tokens:50}),ENV,BINDING);
  assert.deepEqual(sent.tool_choice,{type:'tool',name:'list_open_prs'});
  // tool_choice none drops tools
  await h.gw.fetch(chatReq({model:'quality_text',messages:toolTurn.slice(0,2),tools:TOOLS,tool_choice:'none',max_tokens:50}),ENV,BINDING);
  assert.equal(sent.tools,undefined);
});
test('contract: cheap_text primary is OpenAI-compatible and passes tools and tool messages through unchanged',async()=>{
  let sent;
  const h=harness({fetchImpl:async(u,init)=>{sent=JSON.parse(init.body);
    return new Response(JSON.stringify({id:'g',choices:[{index:0,finish_reason:'tool_calls',message:{role:'assistant',content:null,tool_calls:[{id:'c2',type:'function',function:{name:'list_open_prs',arguments:'{}'}}]}}],usage:{prompt_tokens:9,completion_tokens:4}}),{status:200});}});
  const res=await h.gw.fetch(chatReq({model:'cheap_text',messages:toolTurn,tools:TOOLS,max_tokens:100,stream:false,logit_bias:{1:1}}),ENV,BINDING);
  const j=await res.json();
  assert.equal(res.status,200);assert.equal(j.choices[0].message.tool_calls[0].id,'c2');
  assert.ok(h.calls[0].url.startsWith('https://generativelanguage.googleapis.com/'));
  assert.equal(sent.model,'gemini-3.5-flash-lite');
  assert.deepEqual(sent.tools,TOOLS);assert.deepEqual(sent.messages,toolTurn);
  assert.equal(sent.logit_bias,undefined);// unlisted fields are not forwarded
});
test('contract: same call works with a gateway token; malformed tool shapes are rejected before any spend',async()=>{
  const {token}=await signToken({sub:'qsl-telegram-assistant',scn:['cheap_text','quality_text']},{keys:KEYS,activeKid:'k1'},T0);
  const h=harness({fetchImpl:async()=>anthropicToolUse()});
  const ok1=await h.gw.fetch(chatReq({model:'cheap_text',messages:toolTurn.slice(0,2),tools:TOOLS,max_tokens:100},token),ENV);
  assert.equal(ok1.status,200);
  const before=h.calls.length;
  for(const bad of [
    {tools:[{type:'function'}]},{tools:'x'},{tool_choice:'maybe'},
    {messages:[{role:'tool',content:'x'}]},                                   // tool result without tool_call_id
    {messages:[{role:'user',content:'x',tool_calls:[]}]},                     // tool_calls only on assistant
    {messages:[{role:'assistant',tool_calls:[{id:'1',type:'function',function:{name:'f',arguments:'{}'}}]},{role:'tool',tool_call_id:'1',content:{a:1}}]},
  ]){
    const r=await h.gw.fetch(chatReq({model:'cheap_text',messages:toolTurn.slice(0,2),max_tokens:100,...bad},token),ENV);
    assert.equal(r.status,400);
  }
  assert.equal(h.calls.length,before);
  // scope: scenarios outside the caller are refused
  assert.equal((await h.gw.fetch(chatReq({model:'flagship_audit',messages:toolTurn.slice(0,2)},token),ENV)).status,403);
});
test('contract: invalid tool-call arguments in history are a 400, not a spend',async()=>{
  const h=harness({fetchImpl:async()=>anthropicToolUse()});
  const msgs=[{role:'user',content:'x'},{role:'assistant',content:null,tool_calls:[{id:'c',type:'function',function:{name:'f',arguments:'{not json'}}]},{role:'tool',tool_call_id:'c',content:'r'}];
  const r=await h.gw.fetch(chatReq({model:'cheap_text',messages:msgs,max_tokens:100}),ENV,BINDING);
  assert.equal(r.status,400);assert.equal(h.calls.length,0);
});

test('registry: validate both hops, even on unused scenarios',async()=>{
  assert.deepEqual(Object.keys(MODELS.scenarios).sort(),['cheap_text','flagship_audit','quality_text','review','vision']);
  assert.deepEqual(REAL.callers[0].scenarios,['cheap_text','quality_text']);
  assert.equal(MODELS.vendors.opencode_go,undefined);
  assert.equal(MODELS.scenarios.flagship_audit.fallback,undefined);
  for(const mutate of [
    m=>{delete m.scenarios.vision.primary;},
    m=>{delete m.scenarios.review.fallback.capabilities;},
    m=>{m.scenarios.vision.fallback.capabilities=['text','json'];},
    m=>{m.scenarios.quality_text.primary.capabilities=['text','json','vision'];},
    m=>{m.scenarios.review.primary.capabilities=['text'];},
    m=>{m.scenarios.review.fallback.capabilities=['text'];},
    m=>{delete m.scenarios.cheap_text.fallback.price_out;},
    m=>{m.vendors.opencode_go=m.vendors.openai;m.scenarios.review.primary.vendor='opencode_go';},
    m=>{m.scenarios.coding_agent=m.scenarios.review;},
  ]){
    const models=clone(MODELS);
    mutate(models);
    await assert.rejects(loadRegistry({registry:REAL,schema:SCHEMA,models}),RegistryError);
  }
});

test('oidc: bind only the registered workflow claim, reject ambiguous or incomplete identities',async()=>{
  const registry=registryWith();
  const caller=registry.callers.at(-1);
  const load=()=>loadRegistry({registry,schema:SCHEMA,models:MODELS});
  const common={repository_id:'42',ref:'refs/heads/main',event_name:'push'};
  const plain=await load();
  assert.throws(()=>authorizeOidc({...common,job_workflow_ref:WORKFLOW},plain));
  assert.throws(()=>authorizeOidc({...common,workflow_ref:'other',job_workflow_ref:WORKFLOW},plain));
  delete caller.auth.workflow_claim;
  await assert.rejects(load(),RegistryError);
  caller.auth.workflow_claim='other';
  await assert.rejects(load(),RegistryError);
  caller.auth.workflow_claim='job_workflow_ref';
  const reusable=await load();
  const claims={...common,workflow_ref:'other',job_workflow_ref:WORKFLOW};
  assert.equal(authorizeOidc(claims,reusable).id,caller.id);
  assert.throws(()=>authorizeOidc({...common,workflow_ref:WORKFLOW},reusable));
  assert.throws(()=>authorizeOidc({...common,workflow_ref:WORKFLOW,job_workflow_ref:'other'},reusable));
  registry.callers.push({...clone(caller),id:'duplicate'});
  await assert.rejects(load(),RegistryError);
  registry.callers.at(-1).auth.workflow_claim='workflow_ref';
  const both=await load();
  assert.throws(()=>authorizeOidc({...claims,workflow_ref:WORKFLOW},both));
});

test('gateway: chat and quota enforce the same scope intersection without widening an old token',async()=>{
  const h=harness({fetchImpl:async()=>anthropicToolUse()});
  const issue=async scn=>(await signToken({sub:'weekly-fixer',scn},{keys:KEYS,activeKid:'k1'},T0)).token;
  const quota=token=>h.gw.fetch(new Request('https://gw.test/v1/quota',{headers:{authorization:`Bearer ${token}`}}),ENV);
  const token=await issue(['review','cheap_text']);
  const q=await (await quota(token)).json();
  assert.deepEqual(q.scenarios,['review']);
  assert.deepEqual(q.upstream.by_scenario,{review:true});
  for(const model of ['cheap_text','flagship_audit']){
    assert.equal((await h.gw.fetch(chatReq({...msg,model},token),ENV)).status,403);
  }
  assert.equal((await h.gw.fetch(chatReq({...msg,model:'review'},token),ENV)).status,200);
  const revoked=await issue(['cheap_text']);
  assert.equal((await quota(revoked)).status,403);
  assert.equal((await h.gw.fetch(chatReq(msg,revoked),ENV)).status,403);
  for(const invalid of [[],null,'review',[12]])assert.equal((await quota(await issue(invalid))).status,401);
  assert.equal(h.calls.length,1);
});

const image=url=>({type:'image_url',image_url:{url}});
const png=image('data:image/png;base64,aGVsbG8=');
const textPart=text=>({type:'text',text});
const parts=(...content)=>[{role:'user',content}];
const anthropicText=text=>Response.json({content:[{type:'text',text}],usage:{input_tokens:7,output_tokens:3}});
const sent=(h,index=0)=>JSON.parse(h.calls[index].init.body);

test('vision: Gemini preserves parts and Anthropic fallback preserves ordered image and text blocks',async()=>{
  const registryJson=registryWith();
  registryJson.callers[0].scenarios=['vision'];
  const h=harness({registryJson,fetchImpl:async url=>url.includes('anthropic')?anthropicText('yes'):new Response('',{status:500})});
  const messages=parts(textPart('a'),png,textPart('b'),image('data:image/jpeg;base64,YQ=='));
  const res=await h.gw.fetch(chatReq({...msg,model:'vision',messages}),ENV,BINDING);
  assert.equal(res.status,200);
  assert.equal((await res.json()).model,'vision');
  assert.equal(sent(h).model,'gemini-3.8-flash');
  assert.deepEqual(sent(h).messages,messages);
  assert.equal(sent(h,1).model,'claude-sonnet-5-5');
  assert.deepEqual(sent(h,1).messages,parts(textPart('a'),
    {type:'image',source:{type:'base64',media_type:'image/png',data:'aGVsbG8='}},textPart('b'),
    {type:'image',source:{type:'base64',media_type:'image/jpeg',data:'YQ=='}}));
  const logs=h.logs.map(line=>JSON.parse(line));
  assert.ok(logs.every(l=>l.scenario==='vision'));
  assert.equal(logs.at(-1).fallback,true);
  assert.ok(!h.logs.join('').includes('aGVsbG8='));
  const u=await h.gw.exportUsage('2026-12');
  assert.deepEqual(u.callers[0].scenarios.vision,{requests:2,cost_usd:44/1e6});
});

test('vision: invalid images and non-vision requests fail before reservation',async()=>{
  const h=harness();
  const go=async(messages,model='quality_text')=>{
    const r=await h.gw.fetch(chatReq({...msg,model,messages}),ENV,BINDING);
    assert.equal(r.status,400);
    assert.equal((await r.json()).error.type,'bad_request');
  };
  await go(parts(png),'cheap_text');
  for(const url of ['https://example.com/x','data:image/png,abc','data:text/plain;base64,YQ==',
    'data:image/png;base64,','data:image/png;base64,###=','data:image/png;base64,Y']){
    await go(parts(image(url)));
  }
  await go(parts({type:'image',source:{type:'base64'}}));
  await go([{role:'assistant',content:[png]}]);
  assert.equal(h.ledgers.size,0);
});

test('vision: charge fixed reservations per image independent of base64 length when usage is absent',async()=>{
  const charge=async(...images)=>{
    const h=harness({fetchImpl:async()=>Response.json({content:[]})});
    const messages=parts(textPart('x'),...images);
    const r=await h.gw.fetch(chatReq({...msg,model:'quality_text',messages}),ENV,BINDING);
    assert.equal(r.status,200);
    return Math.round((await h.gw.exportUsage('2026-12')).total_usd*1e6);
  };
  const one=await charge(png);
  assert.equal(one,await charge(image('data:image/png;base64,'+'a'.repeat(400000))));
  const two=await charge(png,png);
  assert.ok(two-one>=2*4096);
  assert.equal(await charge(png,png,png)-two,two-one);
});

const schemaFormat={type:'json_schema',json_schema:{name:'answer',strict:true,
  schema:{type:'object',properties:{ok:{type:'boolean'}},required:['ok'],additionalProperties:false}}};

test('json: forward both formats to Gemini and OpenAI and translate for Anthropic',async()=>{
  for(const response_format of [schemaFormat,{type:'json_object'}]){
    const body={...msg,response_format};
    const h=harness({fetchImpl:async url=>url.includes('anthropic')?new Response('',{status:500}):ok()});
    await h.gw.fetch(chatReq(body),ENV,BINDING);
    await h.gw.fetch(chatReq({...body,model:'quality_text'}),ENV,BINDING);
    assert.deepEqual(sent(h).response_format,response_format);
    assert.equal(sent(h,2).model,'gpt-6.2-sol');
    assert.deepEqual(sent(h,2).response_format,response_format);
    const format=sent(h,1).output_config.format;
    assert.equal(format.type,'json_schema');
    if(response_format===schemaFormat)assert.deepEqual(format.schema,schemaFormat.json_schema.schema);
    else assert.deepEqual(format.schema.required,['json']);
    const json='{"ok":true}';
    const text=response_format===schemaFormat?json:JSON.stringify({json});
    const a=harness({fetchImpl:async()=>anthropicText(text)});
    const res=await a.gw.fetch(chatReq({...body,model:'quality_text'}),ENV,BINDING);
    assert.equal((await res.json()).choices[0].message.content,json);
  }
});

test('json: a truncated Anthropic reply settles its real usage so the fallback can still reserve',async()=>{
  const calls=[];
  const truncated={content:[{type:'text',text:'{"json":"{'}],stop_reason:'max_tokens',usage:{input_tokens:40,output_tokens:8}};
  const h=harness({fetchImpl:async url=>{calls.push(url);return url.includes('anthropic')?Response.json(truncated):ok();}});
  const res=await h.gw.fetch(chatReq({...msg,model:'quality_text',max_tokens:8,response_format:{type:'json_object'}}),ENV,BINDING);
  assert.equal(calls.length,2);
  assert.equal(res.status,200);
  const hop=MODELS.scenarios.quality_text.primary;
  const usage=await h.gw.exportUsage('2026-12');
  assert.ok(usage.total_usd*1e6>=Math.ceil(40*hop.price_in+8*hop.price_out));
});

test('json: reject unsupported formats, malformed schemas and requests outside declared capabilities',async()=>{
  const h=harness();
  const open={type:'json_schema',json_schema:{name:'x',schema:{type:'object',properties:{a:{type:'object'}},additionalProperties:false}}};
  for(const response_format of [null,{type:'text'},{type:'json_schema'},{type:'json_schema',json_schema:{name:'x',schema:[]}},open]){
    assert.equal((await h.gw.fetch(chatReq({...msg,response_format}),ENV,BINDING)).status,400);
  }
  const models=clone(MODELS);
  models.scenarios.cheap_text.capabilities=['text'];
  const limited=harness({models});
  for(const extra of [{response_format:schemaFormat},{response_format:{type:'json_object'}},{tools:TOOLS},{messages:toolTurn}]){
    assert.equal((await limited.gw.fetch(chatReq({...msg,...extra}),ENV,BINDING)).status,400);
  }
  assert.equal(limited.ledgers.size+h.ledgers.size,0);
});

test('action: OIDC audience, bearer exchange, masking and export only after two HTTP 200 responses',async()=>{
  const action=readFileSync(new URL('../.github/actions/gateway-token/action.yml',import.meta.url),'utf8');
  assert.doesNotMatch(action,/^inputs:/m);
  const script=action.split("<<'NODE'\n")[1].split('\n        NODE')[0];
  const AsyncFunction=(async()=>{}).constructor;
  const run=new AsyncFunction('process','fetch','console','appendFileSync',script.replace(/import .* from 'node:fs';/,''));
  const env={ACTIONS_ID_TOKEN_REQUEST_URL:'https://oidc.test/?job=1',ACTIONS_ID_TOKEN_REQUEST_TOKEN:'job',
    AI_GATEWAY_URL:'https://gw.test/',GITHUB_ENV:'env-file'};
  for(const [first,second] of [[200,200],[201,200],[401,200],[200,302],[200,500]]){
    const events=[],calls=[];
    const fetch=async(url,init)=>{
      calls.push([String(url),init.method,init.headers.Authorization,init.redirect]);
      return calls.length===1?Response.json({value:'identity'},{status:first}):Response.json({token:'gateway'},{status:second});
    };
    const result=run({env},fetch,{log:s=>events.push(s)},(file,line)=>events.push([file,line]));
    if(first===200&&second===200){
      await result;
      assert.deepEqual(calls,[
        ['https://oidc.test/?job=1&audience=ai-gateway','GET','Bearer job','manual'],
        ['https://gw.test/v1/token','POST','Bearer identity','manual']
      ]);
      assert.deepEqual(events,['::add-mask::identity','::add-mask::gateway',['env-file','AI_GATEWAY_TOKEN=gateway\n']]);
    }else{
      await assert.rejects(result,/HTTP/);
      assert.equal(calls.length,first===200?2:1);
      assert.deepEqual(events,first===200?['::add-mask::identity']:[]);
    }
  }
});

test('usage: two scenarios share one caller cap and settle into separate rows',async()=>{
  const registryJson=registryWith();registryJson.callers[0].limits.daily_requests=2;
  const h=harness({registryJson,fetchImpl:async url=>url.includes('anthropic')?anthropicText('x'):ok()});
  for(const model of ['cheap_text','quality_text'])assert.equal((await h.gw.fetch(chatReq({...msg,model}),ENV,BINDING)).status,200);
  assert.equal((await h.gw.fetch(chatReq(msg),ENV,BINDING)).status,429);
  const u=await h.gw.exportUsage('2026-12');
  assert.deepEqual(u.callers[0].scenarios,{cheap_text:{requests:1,cost_usd:16/1e6},quality_text:{requests:1,cost_usd:44/1e6}});
  assert.equal(u.total_usd,60/1e6);
});
