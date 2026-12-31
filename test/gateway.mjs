import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {createGateway,UPSTREAM_STATE} from '../src/gateway/gateway.mjs';
import {Ledger} from '../src/gateway/ledger.mjs';
import {loadRegistry,RegistryError} from '../src/gateway/registry.mjs';
import {effectiveScope,signToken,verifyToken} from '../src/gateway/token.mjs';
import {authorizeOidc,verifyGithubOidc,GITHUB_ISSUER} from '../src/gateway/oidc.mjs';
import {logEvent,sanitize} from '../src/gateway/log.mjs';

import {BINDING,ENV,KEYS,SCHEMA,T0,WORKFLOW,b64u,chatReq,clone,harness,memStorage,msg,oidcFixture,ok,read,registryWith,MODELS,REAL,TOOLS,toolTurn} from './gateway-fixtures.mjs';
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
  const m=clone(MODELS);m.scenarios.cheap_text.fallback.vendor='unknown_vendor';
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
  const openaiBody=JSON.parse(h.calls[0].init.body);
  assert.equal(openaiBody.model,MODELS.scenarios.flagship_audit.primary.model);
  assert.equal(openaiBody.max_completion_tokens,100+MODELS.scenarios.flagship_audit.primary.thinking_tokens);
  assert.equal(openaiBody.max_tokens,undefined);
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
test('gateway: quota_exhausted is typed and distinct; a fallback attempt is not a second request',async()=>{
  // daily cap 1: primary fails (500), the fallback still answers
  const r=registryWith();r.callers[0].limits.daily_requests=1;
  let n=0;
  const h=harness({registryJson:r,fetchImpl:async()=>(++n===1?new Response('x',{status:500}):ok())});
  const a=await h.gw.fetch(chatReq(msg),ENV,BINDING);assert.equal(a.status,200);
  assert.equal(h.calls.length,2);
  assert.ok(h.calls[0].url.includes('anthropic'));
  assert.equal(JSON.parse(h.calls[1].init.body).model,'gemini-3.5-flash-lite');
  // next request: primary reserve fails -> quota_exhausted, no upstream call
  const b=await h.gw.fetch(chatReq(msg),ENV,BINDING);
  assert.equal(b.status,429);
  assert.deepEqual((await b.json()).error,{type:'quota_exhausted',scope:'daily_requests'});
  assert.equal(h.calls.length,2);
  // the fallback still needs budget: nothing is left for the second hop
  const l=new Ledger(memStorage());
  assert.equal((await l.reserve({id:'a',scenario:'x',cost:9,dailyCap:1,monthlyCapMicro:10,now:T0})).ok,true);
  assert.deepEqual(await l.reserve({id:'b',scenario:'x',cost:9,counted:true,dailyCap:1,monthlyCapMicro:10,now:T0}),{ok:false,scope:'monthly_cost'});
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
  assert.equal(q.daily_requests,199);
  const h3=harness({fetchImpl:async()=>new Response('vendor body',{status:500})});// error response settles to zero
  const failed=await h3.gw.fetch(chatReq(msg),ENV,BINDING);
  // Per-hop status codes only; the vendor body never reaches the caller.
  assert.deepEqual(await failed.json(),{error:{type:'upstream_unavailable',attempts:[
    {vendor:'anthropic',model:'claude-haiku-5-5',kind:'http_error',status:500,reason:'other'},
    {vendor:'gemini',model:'gemini-3.5-flash-lite',kind:'http_error',status:500,reason:'other'}]}});
  assert.equal((await h3.ledgerFor('qsl-telegram-assistant').remaining({dailyCap:200,monthlyCapMicro:3e6,now:T0})).monthly_micro,3e6);
});
test('gateway: anthropic request/response translation and settle on actual usage',async()=>{
  let sent;
  const h=harness({fetchImpl:async(u,init)=>{sent=JSON.parse(init.body);return new Response(JSON.stringify({id:'m1',content:[{type:'text',text:'hello'}],stop_reason:'end_turn',usage:{input_tokens:7,output_tokens:3}}),{status:200});}});
  const res=await h.gw.fetch(chatReq({model:'quality_text',messages:[{role:'system',content:'be brief'},{role:'user',content:'hi'}],max_tokens:50}),ENV,BINDING);
  const j=await res.json();
  assert.equal(j.choices[0].message.content,'hello');assert.equal(j.usage.prompt_tokens,7);
  assert.equal(sent.system,'be brief');assert.equal(sent.model,MODELS.scenarios.quality_text.primary.model);assert.deepEqual(sent.messages,[{role:'user',content:[{type:'text',text:'hi'}]}]);
  assert.equal(h.calls[0].init.headers['x-api-key'],ENV.ANTHROPIC_API_KEY);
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
  for(const secret of [jwt,'PROMPTTEXT','SECRETBODY','sometoken',ENV.ANTHROPIC_API_KEY,ENV.GEMINI_API_KEY,KEYS.k1])assert.ok(!all.includes(secret),secret);
  for(const l of h.logs)for(const k of Object.keys(JSON.parse(l)))assert.ok(['ts','event','caller','scenario','scenarios','vendor','model','tokens_in','tokens_out','cost_usd','status','error_type','reason','latency_ms','fallback','downgraded_from','request_id','month'].includes(k));
});

test('usage export: per-caller monthly record from the ledger',async()=>{
  const h=harness({fetchImpl:async url=>url.includes('anthropic')?new Response('',{status:500}):ok({prompt_tokens:1000,completion_tokens:1000})});
  await h.gw.fetch(chatReq(msg),ENV,BINDING);
  const u=await h.gw.exportUsage('2026-12');
  const row=u.callers.find(c=>c.caller==='qsl-telegram-assistant'),{price_in,price_out}=MODELS.scenarios.cheap_text.fallback;
  assert.equal(row.requests,1);assert.equal(row.cost_usd,(1000*price_in+1000*price_out)/1e6);
  assert.deepEqual(row.scenarios,{cheap_text:{requests:1,cost_usd:row.cost_usd}});
  assert.ok(!u.callers.some(c=>c.caller==='gdei-assistant'));
});

// ---- Contract for the first caller (QSL Telegram assistant): OpenAI chat-completions with tool calling.
const anthropicToolUse=()=>new Response(JSON.stringify({id:'msg_1',stop_reason:'tool_use',content:[{type:'text',text:'checking'},{type:'tool_use',id:'toolu_9',name:'list_open_prs',input:{org:'QSL'}}],usage:{input_tokens:20,output_tokens:10}}),{status:200});

test('contract: quality_text tool call round trip through Anthropic (service binding, no bearer)',async()=>{
  let sent;
  const h=harness({fetchImpl:async(u,init)=>{sent=JSON.parse(init.body);return anthropicToolUse();}});
  const res=await h.gw.fetch(chatReq({model:'quality_text',messages:toolTurn.slice(0,2),tools:TOOLS,tool_choice:'auto',max_tokens:300}),ENV,BINDING);
  assert.equal(res.status,200);
  assert.equal(sent.model,MODELS.scenarios.quality_text.primary.model);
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
  assert.equal(res.status,200);assert.equal(sent.model,MODELS.scenarios.quality_text.primary.model);
  assert.equal(sent.system,'read-only assistant\nAnswer by calling one of the provided tools.');
  assert.deepEqual(sent.tool_choice,{type:'auto'});// forced tool use is a 400 on this model
  assert.deepEqual(sent.messages[1],{role:'assistant',content:[{type:'tool_use',id:'call_1',name:'list_open_prs',input:{org:'QSL'}}]});
  assert.deepEqual(sent.messages[2],{role:'user',content:[{type:'tool_result',tool_use_id:'call_1',content:'[{"repo":"a#1"}]'}]});
  const j=await res.json();
  assert.equal(j.choices[0].message.content,'a#1 is open');assert.equal(j.choices[0].message.tool_calls,undefined);assert.equal(j.choices[0].finish_reason,'stop');
  // forced function choice
  await h.gw.fetch(chatReq({model:'quality_text',messages:toolTurn.slice(0,2),tools:TOOLS,tool_choice:{type:'function',function:{name:'list_open_prs'}},max_tokens:50}),ENV,BINDING);
  assert.deepEqual(sent.tool_choice,{type:'auto'});
  assert.ok(sent.system.endsWith('Answer by calling the list_open_prs tool.'));
  // tool_choice none drops tools
  await h.gw.fetch(chatReq({model:'quality_text',messages:toolTurn.slice(0,2),tools:TOOLS,tool_choice:'none',max_tokens:50}),ENV,BINDING);
  assert.equal(sent.tools,undefined);
});
test('contract: the OpenAI-compatible cheap_text hop is used after Anthropic and passes tools and tool messages through unchanged',async()=>{
  let sent;
  const h=harness({fetchImpl:async(u,init)=>{if(u.includes('anthropic'))return new Response('',{status:500});sent=JSON.parse(init.body);
    return new Response(JSON.stringify({id:'g',choices:[{index:0,finish_reason:'tool_calls',message:{role:'assistant',content:null,tool_calls:[{id:'c2',type:'function',function:{name:'list_open_prs',arguments:'{}'}}]}}],usage:{prompt_tokens:9,completion_tokens:4}}),{status:200});}});
  const res=await h.gw.fetch(chatReq({model:'cheap_text',messages:toolTurn,tools:TOOLS,max_tokens:100,stream:false,logit_bias:{1:1}}),ENV,BINDING);
  const j=await res.json();
  assert.equal(res.status,200);assert.equal(j.choices[0].message.tool_calls[0].id,'c2');
  assert.ok(h.calls[1].url.startsWith('https://generativelanguage.googleapis.com/'));
  assert.equal(sent.model,'gemini-3.5-flash-lite');
  assert.deepEqual(sent.tools,TOOLS);
  // Gemini needs a signature on replayed calls; everything else passes through unchanged.
  assert.deepEqual(sent.messages[2].tool_calls[0].extra_content,{google:{thought_signature:'skip_thought_signature_validator'}});
  delete sent.messages[2].tool_calls[0].extra_content;assert.deepEqual(sent.messages,toolTurn);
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

test('gateway: Claude hops never receive temperature and take effort and thinking room from the registry',async()=>{
  const sent=[];
  const f=await oidcFixture();
  const h=harness({jwks:f.jwks,fetchImpl:async(u,init)=>{if(!u.includes('anthropic'))return new Response('',{status:500});sent.push(JSON.parse(init.body));return new Response(JSON.stringify({id:'m',content:[{type:'text',text:'ok'}],stop_reason:'end_turn',usage:{input_tokens:5,output_tokens:5}}),{status:200});}});
  const {token}=await signToken({sub:'weekly-fixer',scn:['review']},{keys:KEYS,activeKid:'k1'},T0);
  const review={model:'review',messages:[{role:'user',content:'x'}],max_tokens:400,temperature:0};
  assert.equal((await h.gw.fetch(chatReq(review,token),ENV)).status,200);
  assert.equal((await h.gw.fetch(chatReq({...review,model:'quality_text'}),ENV,BINDING)).status,200);
  const want=[MODELS.scenarios.review.fallback,MODELS.scenarios.quality_text.primary];
  assert.deepEqual(sent.map(b=>[b.model,b.temperature,b.thinking,b.output_config,b.max_tokens]),
    want.map(p=>[p.model,undefined,undefined,{effort:p.effort},400+p.thinking_tokens]));
  for(const change of [{thinking:'disabled'},{timeout_ms:10},{effort:'huge'},{thinking_tokens:-1},{thinking_tokens:99999}]){
    const models=clone(MODELS);Object.assign(models.scenarios.cheap_text.fallback,change);
    await assert.rejects(loadRegistry({registry:REAL,schema:SCHEMA,models}),RegistryError);
  }
});
test('gateway: a vendor out of quota is skipped during the cooldown, then tried again',async()=>{
  let t=T0;
  const h=harness({now:()=>t,fetchImpl:async url=>url.includes('anthropic')?new Response('{}',{status:429}):ok()});
  const hosts=()=>h.calls.map(c=>new URL(c.url).hostname.split('.')[0]);
  for(let i=0;i<2;i++)assert.equal((await h.gw.fetch(chatReq(msg),ENV,BINDING)).status,200);
  assert.deepEqual(hosts(),['api','generativelanguage','generativelanguage']);
  t+=16*60*1000;
  await h.gw.fetch(chatReq(msg),ENV,BINDING);
  assert.deepEqual(hosts().slice(3),['api','generativelanguage']);
});

test('gateway: a vendor that is down is skipped for two minutes; preflight stays sufficient',async()=>{
  for(const status of [502,503,504,529]){
    let t=T0;
    const h=harness({now:()=>t,fetchImpl:async url=>url.includes('anthropic')?new Response('{}',{status}):ok()});
    for(let i=0;i<2;i++)assert.equal((await h.gw.fetch(chatReq(msg),ENV,BINDING)).status,200);
    assert.equal(h.calls.filter(c=>c.url.includes('anthropic')).length,1);
    await h.ledgerFor(UPSTREAM_STATE).noteUpstream({vendor:'gemini',status,now:t});// every vendor of cheap_text is down
    const q=await (await h.gw.fetch(new Request('https://gw.test/v1/quota'),ENV,BINDING)).json();
    assert.equal(q.sufficient,true);assert.deepEqual(q.upstream.degraded_vendors,['anthropic','gemini']);
    t+=2*60*1000;
    await h.gw.fetch(chatReq(msg),ENV,BINDING);
    assert.equal(h.calls.filter(c=>c.url.includes('anthropic')).length,2);
  }
});

test('registry: validate both hops, even on unused scenarios',async()=>{
  assert.deepEqual(Object.keys(MODELS.scenarios).sort(),['captcha','cheap_text','coding_agent','flagship_audit','flagship_second','flagship_third','quality_text','review','summary','transcript_index','vision']);
  assert.deepEqual(REAL.callers[0].scenarios,['cheap_text','quality_text']);
  assert.equal(MODELS.vendors.opencode_go.key_env,'OPENCODE_API_KEY');
  assert.equal(MODELS.vendors.deepseek.key_env,'DEEPSEEK_API_KEY');
  assert.equal(MODELS.vendors.deepseek.base_url,'https://api.deepseek.com/v1');
  // Three independent votes: a fallback would let one vendor vote for another.
  for(const [name,vendor] of [['flagship_audit','openai'],['flagship_second','anthropic'],['flagship_third','gemini']]){
    assert.equal(MODELS.scenarios[name].primary.vendor,vendor);
    assert.equal(MODELS.scenarios[name].fallback,undefined);
  }
  // Codex is the first reviewer, so the second one must not be an OpenAI model.
  for(const slot of ['primary','fallback'])assert.notEqual(MODELS.scenarios.review[slot].vendor,'openai');
  // Only summary may reach DeepSeek.
  assert.deepEqual(Object.entries(MODELS.scenarios).filter(([,r])=>[r.primary,r.fallback].some(h=>h?.vendor==='deepseek')).map(([n])=>n),['summary']);
  assert.equal(MODELS.scenarios.coding_agent.fallback,undefined);
  assert.equal(MODELS.scenarios.transcript_index.fallback,undefined);
  for(const mutate of [
    m=>{delete m.scenarios.vision.primary;},
    m=>{delete m.scenarios.review.fallback.capabilities;},
    m=>{m.scenarios.vision.fallback.capabilities=['text','json'];},
    m=>{m.scenarios.quality_text.primary.capabilities=['text','json','vision'];},
    m=>{m.scenarios.review.primary.capabilities=['text'];},
    m=>{m.scenarios.review.fallback.capabilities=['text'];},
    m=>{delete m.scenarios.cheap_text.fallback.price_out;},
    m=>{m.scenarios.coding_agent.fallback=m.scenarios.review.fallback;}, // anthropic cannot satisfy stream capability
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

test('gateway: machine_secret mints 1h JWT and rejects wrong/short secrets',async()=>{
  const reg=clone(REAL);
  reg.callers.push({
    id:'macmini-host',managed:true,purpose:'Managed local host caller test',owner:'owner',enabled:true,
    auth:{type:'machine_secret',secret_env:'HOST_GW_SECRET'},
    scenarios:['vision','cheap_text'],
    limits:{daily_requests:50,monthly_cost_usd:2,max_tokens:1024}
  });
  const h=harness({registryJson:reg,fetchImpl:async()=>ok()});
  const goodSecret='s'.repeat(40);
  const envWithSecret={...ENV,HOST_GW_SECRET:goodSecret};
  const mintReq=(sec,cid='macmini-host')=>new Request('https://gw.test/v1/token/machine',{
    method:'POST',headers:{authorization:`Bearer ${sec}`,'x-caller-id':cid}
  });
  assert.equal((await h.gw.fetch(mintReq('wrong-secret-012345678901234567890123456'),envWithSecret)).status,401);
  assert.equal((await h.gw.fetch(mintReq(goodSecret,'qsl-telegram-assistant'),envWithSecret)).status,403);
  assert.equal((await h.gw.fetch(mintReq('short'),{...ENV,HOST_GW_SECRET:'short'})).status,401);
  const r=await h.gw.fetch(mintReq(goodSecret),envWithSecret);
  assert.equal(r.status,200);
  const {token}=await r.json();
  const chatRes=await h.gw.fetch(chatReq({...msg,model:'cheap_text'},token),envWithSecret);
  assert.equal(chatRes.status,200);
});

test('gateway: budget soft-downgrades quality_text to cheap_text when <=20% monthly budget remains',async()=>{
  const reg=clone(REAL);
  reg.callers.push({
    id:'budget-caller',managed:true,purpose:'Budget downgrade caller test',owner:'owner',enabled:true,
    auth:{type:'service_binding',binding:'BUDGET_CALLER'},
    scenarios:['quality_text','cheap_text'],
    limits:{daily_requests:50,monthly_cost_usd:1,max_tokens:512}
  });
  const h=harness({registryJson:reg,fetchImpl:async()=>ok()});
  const led=h.ledgerFor('budget-caller');
  await led.reserve({id:'seed',scenario:'quality_text',cost:850_000,dailyCap:50,monthlyCapMicro:1_000_000,now:T0});
  await led.settle({id:'seed',actual:850_000,now:T0});
  const res=await h.gw.fetch(chatReq({...msg,model:'quality_text'}),ENV,{binding:'BUDGET_CALLER'});
  assert.equal(res.status,200);
  const data=await res.json();
  assert.equal(data.model,'cheap_text');
  assert.equal(data.gateway.downgraded_from,'quality_text');
  const chatLog=JSON.parse(h.logs.at(-1));
  assert.equal(chatLog.scenario,'cheap_text');
  assert.equal(chatLog.downgraded_from,'quality_text');
  assert.deepEqual(sanitize({downgraded_from:'quality_text',extra:'drop'}),{downgraded_from:'quality_text'});
});

test('registry: rejects deepseek on any scenario other than summary',async()=>{
  for(const mutate of [
    m=>{m.scenarios.cheap_text.primary={...m.scenarios.summary.primary};},
    m=>{m.scenarios.cheap_text.fallback={...m.scenarios.summary.primary};},
    m=>{m.scenarios.review.fallback={...m.scenarios.summary.primary};},
  ]){
    const models=clone(MODELS);
    mutate(models);
    await assert.rejects(loadRegistry({registry:REAL,schema:SCHEMA,models}),/deepseek is restricted to summary/);
  }
  await loadRegistry({registry:REAL,schema:SCHEMA,models:MODELS});
});

test('gateway: auth 403 logs actual error_type instead of invalid_token',async()=>{
  const h=harness({fetchImpl:async()=>ok()});
  assert.equal((await h.gw.fetch(chatReq(msg),ENV,{binding:'UNKNOWN_BINDING'})).status,403);
  assert.deepEqual(JSON.parse(h.logs.at(-1)).error_type,'caller_not_registered');

  const disabledReg=registryWith();
  disabledReg.callers.find(c=>c.id==='weekly-fixer').enabled=false;
  const hDisabled=harness({registryJson:disabledReg,fetchImpl:async()=>ok()});
  const {token:disabledTok}=await signToken({sub:'weekly-fixer',scn:['review']},{keys:KEYS,activeKid:'k1'},T0);
  assert.equal((await hDisabled.gw.fetch(chatReq({...msg,model:'review'},disabledTok),ENV)).status,403);
  assert.equal(JSON.parse(hDisabled.logs.at(-1)).error_type,'caller_not_registered');

  const {token:revokedTok}=await signToken({sub:'weekly-fixer',scn:['cheap_text']},{keys:KEYS,activeKid:'k1'},T0);
  assert.equal((await h.gw.fetch(chatReq(msg,revokedTok),ENV)).status,403);
  assert.equal(JSON.parse(h.logs.at(-1)).error_type,'policy_denied');

  assert.equal((await h.gw.fetch(chatReq(msg,'bad.token'),ENV)).status,401);
  assert.equal(JSON.parse(h.logs.at(-1)).error_type,'invalid_token');
});

test('gateway: skips conversationId when no scenario hop uses session_header',async()=>{
  const reg=registryWith();
  reg.callers[0].scenarios=['vision'];
  const h=harness({registryJson:reg,fetchImpl:async()=>ok()});
  const envWithoutSigningKeys={...ENV,GATEWAY_SIGNING_KEYS:undefined,GATEWAY_ACTIVE_KID:undefined};
  const visionMessages=[{role:'user',content:[{type:'text',text:'describe'},{type:'image_url',image_url:{url:'data:image/png;base64,aGVsbG8='}}]}];
  const res=await h.gw.fetch(chatReq({...msg,model:'vision',messages:visionMessages}),envWithoutSigningKeys,BINDING);
  assert.equal(res.status,200);
  assert.equal(h.calls[0].init.headers['x-opencode-session'],undefined);
});

