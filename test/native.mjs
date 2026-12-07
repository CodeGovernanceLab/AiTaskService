import assert from 'node:assert/strict';
import {Miniflare} from 'miniflare';
import {build} from 'esbuild';
import {createHash,createHmac,randomBytes} from 'node:crypto';
import {resolve} from 'node:path';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {createInterface} from 'node:readline';
import {nativeConfiguration,triggerNative} from '../src/native.mjs';
const production=(await build({entryPoints:['src/worker.mjs'],bundle:true,format:'esm',platform:'browser',write:false,external:['cloudflare:*'],plugins:[{name:'browser',setup(b){b.onResolve({filter:/^@hyperjump\/browser$/},()=>({path:resolve('node_modules/@hyperjump/browser/lib/index.browser.js')}));}}]})).outputFiles[0].text;
const fixture=(await build({entryPoints:['test/fixture.mjs'],bundle:true,format:'esm',platform:'browser',write:false,external:['cloudflare:*'],plugins:[{name:'browser',setup(b){b.onResolve({filter:/^@hyperjump\/browser$/},()=>({path:resolve('node_modules/@hyperjump/browser/lib/index.browser.js')}));}}]})).outputFiles[0].text;
const organization=process.argv.includes('--pigbibi')?'pigbibi':'quant',organizationId=organization==='quant'?'Quant':'Pigbibi';
const origin='https://tasks.example.test',project=organizationId+'/SyntheticProject',projectId=organization+'-synthetic';
const secondProject=organizationId+'/SecondSynthetic';
const stateClass=organization==='quant'?'QuantFixtureStore':'PersonalFixtureStore';
const policy={ORGANIZATION:organization,ORGANIZATION_ID:organizationId,PUBLIC_ORIGIN:origin,PROJECT_ID:projectId,TASK_STORE_NAME:'personal-tasks-v1',GITHUB_CLIENT_ID:'synthetic-client',GITHUB_CLIENT_SECRET:'synthetic-only-secret',AUTH_CLIENTS:{},ADMISSIONS_JSON:'[]',PROJECT_CONTEXTS:{[projectId]:{organization,ownerId:organizationId,project,providers:['dot','grokbot']}},PROJECT_POLICIES:{[project]:{providers:{agent:'dot'},models:{dot:['configured-dot']},max_active:20,max_timeout_seconds:3600,max_request_bytes:2000000}}};
policy.PROJECT_POLICIES[project].providers={agent:'dot','api:disabled':'disabled-api','api:no-authorization':'unapproved-api','api:no-key':'missing-key-api'};
for(const name of ['disabled-api','unapproved-api','missing-key-api'])policy.PROJECT_POLICIES[project].models[name]=['synthetic-fixed'];
policy.API_PROVIDERS={'disabled-api':{type:'gemini_api',enabled:false,api_usage_authorized:true,model:'synthetic-fixed',key_env:'SYNTHETIC_API_KEY'},'unapproved-api':{type:'gemini_api',enabled:true,api_usage_authorized:false,model:'synthetic-fixed',key_env:'SYNTHETIC_API_KEY'},'missing-key-api':{type:'gemini_api',enabled:true,api_usage_authorized:true,model:'synthetic-fixed',key_env:'MISSING_KEY'}};
for(const name of ['grok','claude','grokbot','claudeduet','muse','duet-enabled','muse-enabled','disabled-bot','missing-bot-key']){
 policy.PROJECT_POLICIES[project].providers['agent:'+name]=name;
 policy.PROJECT_POLICIES[project].models[name]=['configured-bot'];
}
policy.SYNTHETIC_ROUTINE_KEY='synthetic-routine-key';
policy.AGENT_PROVIDERS={dot:{type:'dot_events',enabled:true},grok:{type:'grok_webhook',enabled:true,url:'https://routine.example/trigger',key_env:'SYNTHETIC_ROUTINE_KEY',claim_timeout_seconds:60},claude:{type:'claude_routine',enabled:true,url:'https://api.anthropic.com/v1/claude_code/routines/trig_SYNTHETIC/fire',key_env:'SYNTHETIC_ROUTINE_KEY'},'disabled-bot':{type:'grok_webhook',enabled:false,url:'https://routine.example/trigger',key_env:'SYNTHETIC_ROUTINE_KEY'},'missing-bot-key':{type:'grok_webhook',enabled:true,url:'https://routine.example/trigger',key_env:'ABSENT_KEY'}};
policy.AGENT_PROVIDERS.grokbot={...policy.AGENT_PROVIDERS.grok};
policy.AGENT_PROVIDERS.claudeduet={type:'claudeduet',enabled:false};
policy.AGENT_PROVIDERS.muse={type:'muse',enabled:false};
policy.AGENT_PROVIDERS['duet-enabled']={type:'claudeduet',enabled:true};
policy.AGENT_PROVIDERS['muse-enabled']={type:'muse',enabled:true};
const nativeCalls=[];let nativeReply=200;
policy.PROJECT_CONTEXTS[projectId+'-second']={organization,ownerId:organizationId,project:secondProject,providers:['dot']};
policy.PROJECT_POLICIES[secondProject]={...policy.PROJECT_POLICIES[project]};

const deliveries=[],probeCalls=[],key=randomBytes(32),secret='whsec_'+key.toString('base64');let failedOnce=false,githubUser=10001,outbound=0;
let batchReplies=[],verificationRejected=false;
const runtimeLogs=[];
const handleRuntimeStdio=(stdout,stderr)=>{
 for(const [stream,print] of [[stdout,console.log],[stderr,console.error]])createInterface({input:stream}).on('line',line=>{runtimeLogs.push(line);print(line);});
};
const apiCalls=[];let apiReply='success',releaseAPI;
const outboundService=async request=>{outbound++;const url=new URL(request.url);if(url.hostname==='routine.example'||url.hostname==='api.anthropic.com'){
 const body=await request.json(),event=url.hostname==='api.anthropic.com'?JSON.parse(body.text):body;
 assert.equal(request.headers.get('authorization'),'Bearer synthetic-routine-key');
 if(url.hostname==='api.anthropic.com')assert.equal(request.headers.get('anthropic-version'),'2026-10-21');
 assert.deepEqual(Object.keys(event).sort(),['change','project','resource','revision','task_id','type']);
 nativeCalls.push(event);if(nativeReply==='timeout')throw Error('private upstream error');return new Response('',{status:nativeReply});
} if(url.hostname==='github.com')return Response.json({access_token:'synthetic-github-token'});if(url.hostname==='api.github.com')return Response.json({id:githubUser});
 if(url.hostname==='generativelanguage.googleapis.com'){
  assert.equal(url.pathname,'/v1beta/models/synthetic-fixed:generateContent');assert.equal(request.headers.get('x-goog-api-key'),'synthetic-api-key');
  const body=await request.json();assert.equal(body.generationConfig.candidateCount,1);assert.ok(body.generationConfig.responseJsonSchema);assert.ok(!body.tools);assert.ok(!body.safetySettings);apiCalls.push(body);
  if(apiReply==='held')await new Promise(resolve=>{releaseAPI=resolve;});
  if(apiReply==='network')throw Error('synthetic connection loss');
  if(apiReply==='rejected')return new Response(null,{status:429});
  if(apiReply==='server')return new Response(null,{status:503});
  if(apiReply==='redirect')return new Response(null,{status:302,headers:{Location:'https://never-follow.example/'}});
  if(apiReply==='bad-receipt')return new Response('{"modelVersion":', {status:200});
  if(apiReply==='oversize')return new Response(' '.repeat(4000001),{status:200});
  const text=apiReply==='schema'?'{"wrong":true}':apiReply==='duplicate'?' {"count":1,"count":2} ':'{"count":2,"ratio":1.0}';
  return Response.json({modelVersion:apiReply==='mismatch'?'another-model':'synthetic-fixed',candidates:[{finishReason:apiReply==='incomplete'?'MAX_TOKENS':'STOP',content:{parts:[{text}]}}],usageMetadata:{promptTokenCount:3,candidatesTokenCount:2,totalTokenCount:5,unsafe:'not copied'}});
 }
 if(url.hostname==='batch-probe.example'){
  const event=await request.json();
  if(event.type==='verification')return Response.json({challenge:event.challenge});
  assert.ok(batchReplies.length,'unexpected batch delivery');
  return new Response(null,{status:batchReplies.shift()});
 }
 if(url.hostname.endsWith('.hooks.example.test')&&verificationRejected)return new Response(null,{status:403});
 if(url.hostname==='delivery-probe.example'||url.hostname==='expiry-probe.example'||url.hostname.endsWith('.hooks.example.test')){
  const body=await request.text(),event=JSON.parse(body);
  if(event.type==='verification')return Response.json({challenge:event.challenge});
  probeCalls.push({host:url.hostname,path:url.pathname,search:url.search});
  return new Response(null,{status:url.hostname==='expiry-probe.example'?202:410});
 }
 assert.equal(url.hostname,'dot-callback.example');const body=await request.text(),stamp=request.headers.get('webhook-timestamp'),id=request.headers.get('webhook-id');
 const expected='v1,'+createHmac('sha256',key).update(id+'.'+stamp+'.'+body).digest('base64');assert.ok(request.headers.get('webhook-signature').split(' ').includes(expected));const event=JSON.parse(body);
 if(event.type==='verification')return Response.json({challenge:event.challenge});deliveries.push({id,body:event});if(!failedOnce){failedOnce=true;return new Response(null,{status:503});}return new Response(null,{status:202});};
// Test clients are deterministic *configuration* only; grants still use official helpers.
const mf=new Miniflare({cf:false,handleRuntimeStdio,workers:[{name:'personal',modules:true,script:fixture,compatibilityDate:'2026-07-30',compatibilityFlags:['global_fetch_strictly_public'],bindings:policy,kvNamespaces:{OAUTH_KV:'test-oauth'},durableObjects:{TASK_STATE:{className:stateClass,useSQLite:true}},serviceBindings:{TASK_SERVICE:{name:'personal',entrypoint:'TaskService'}},outboundService}]});
let worker=await mf.getWorker();const cases=[];
const test=async(name,fn)=>{await fn();cases.push({name,status:'PASS'});console.log('PASS '+name);};
const request=(path,init={})=>worker.fetch(origin+path,{...init,redirect:'manual'});
let ids,tokens;
const auth=t=>({'Authorization':'Bearer '+t,'Content-Type':'application/json'});
const mint=async(provider,resource,scope,clientId,overrides={})=>{const verifier=randomBytes(48).toString('base64url'),challenge=createHash('sha256').update(verifier).digest('base64url');const code=await worker.grant({clientId,scope,resource,challenge,provider,...overrides});const r=await request('/oauth/token',{method:'POST',body:new URLSearchParams({grant_type:'authorization_code',code,client_id:clientId,redirect_uri:'http://localhost:8989/callback',code_verifier:verifier,resource})});assert.equal(r.status,200);return (await r.json()).access_token;};
const rpc=async(method,params={},token=tokens.dot)=>{const r=await request('/mcp',{method:'POST',headers:auth(token),body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})});const text=await r.text();return {status:r.status,body:text?JSON.parse(text):null,challenge:r.headers.get('WWW-Authenticate')};};
const tool=(name,args)=>rpc('tools/call',{name,arguments:args});
const taskRequest={mode:'agent',model:'configured-dot',objective:'Synthetic engineering counts only',materials:[{source_id:'first-org-synthetic-v1',checks:[{id:'a',passed:true},{id:'b',passed:false}]}],output_schema:{type:'object',properties:{source_id:{const:'first-org-synthetic-v1'},passed:{const:1},failed:{const:1},trade_authorized:{const:false}},required:['source_id','passed','failed','trade_authorized'],additionalProperties:false}};
const submit=async(key,body=taskRequest)=>{const r=await request('/v1/tasks',{method:'POST',headers:{...auth(tokens.caller),'Idempotency-Key':key},body:JSON.stringify(body)});assert.equal(r.status,202);return r.json();};
const get=async id=>{const r=await request('/v1/tasks/'+id,{headers:auth(tokens.caller)});assert.equal(r.status,200,r.status===200?'':await r.clone().text());return r.json();};
const until=async(fn,ms=10000)=>{const end=Date.now()+ms;while(Date.now()<end){const v=await fn();if(v)return v;await new Promise(r=>setTimeout(r,50));}throw Error('bounded wait expired');};
try{
 await test('named Worker example requires credentials and rejects scaffold enablement',async()=>{
  const config=JSON.parse(await readFile('wrangler.example.jsonc','utf8')).vars;
  assert.deepEqual(config.AUTH_CLIENTS,{});assert.equal(config.ADMISSIONS_JSON,'[]');
  assert.deepEqual(config.PROJECT_CONTEXTS,{});assert.deepEqual(config.PROJECT_POLICIES,{});
  const agents=config.AGENT_PROVIDERS;
  assert.deepEqual(agents,{
    opencode:{type:'cloudflare_workflow',enabled:true,binding:'OPENCODE_WORKFLOW',base_url:'https://opencode.ai/inference/go/openai/v1',key_env:'AI_SERVICE_OPENCODE_GO_API_KEY',fallback_models:['qwen4-max','kimi-k3.1-pro','deepseek-v4-pro','glm-5.3'],capabilities:{image_input:true}},
    clauderoutine:{type:'claude_routine',enabled:false,url:'https://api.anthropic.com/v1/claude_code/routines/trig_CONFIGURE/fire',key_env:'AI_SERVICE_CLAUDE_ROUTINE_KEY'},
    claudeduet:{type:'claudeduet',enabled:false,capabilities:{image_input:false}},
    spark:{type:'gemini_spark',enabled:false,capabilities:{image_input:false}},
    muse:{type:'muse',enabled:false},
    grokbot:{type:'grok_webhook',enabled:false},
    dot:{type:'dot_events',enabled:false},
  });
  assert.equal(config.API_PROVIDERS['opencode-go'].type,'opencode_go');assert.equal(config.API_PROVIDERS['opencode-go'].enabled,false);
  assert.equal(config.API_PROVIDERS['opencode-go'].api_usage_authorized,false);
  assert.equal(config.API_PROVIDERS.openai.type,'openai_api');assert.equal(config.API_PROVIDERS.openai.enabled,false);
  assert.equal(config.API_PROVIDERS.claude.type,'anthropic_api');assert.equal(config.API_PROVIDERS.claude.enabled,false);
  assert.equal(config.API_PROVIDERS['gemini'].type,'gemini_api');
  assert.equal(agents.opencode.enabled,true);assert.equal(agents.opencode.type,'cloudflare_workflow');
  assert.throws(()=>nativeConfiguration(config,'opencode'));
  assert.equal(agents.clauderoutine.enabled,false);assert.equal(agents.clauderoutine.type,'claude_routine');
  assert.throws(()=>nativeConfiguration(config,'clauderoutine'));
  assert.equal(agents.claudeduet.enabled,false);assert.equal(agents.claudeduet.type,'claudeduet');
  assert.equal(agents.claudeduet.capabilities.image_input,false);
  assert.equal(agents.claudeduet.poll,undefined);
  assert.equal(agents.spark.enabled,false);assert.equal(agents.spark.type,'gemini_spark');
  assert.equal(agents.spark.capabilities.image_input,false);
  assert.equal(agents.muse.url,undefined);
  assert.equal(agents.muse.key_env,undefined);
  assert.equal(agents.grokbot.url,undefined);assert.equal(agents.grokbot.key_env,undefined);
  assert.throws(()=>nativeConfiguration(config,'grokbot'));
  assert.throws(()=>nativeConfiguration(config,'claudeduet'));
  assert.throws(()=>nativeConfiguration(config,'spark'));
  assert.throws(()=>nativeConfiguration(config,'muse'));
  const enabled={AGENT_PROVIDERS:{claudeduet:{type:'claudeduet',enabled:true},muse:{type:'muse',enabled:true}}};
  assert.throws(()=>nativeConfiguration(enabled,'claudeduet'));
  assert.throws(()=>nativeConfiguration(enabled,'muse'));
 });
 await test('muse scaffold never calls Cursor Cloud Agents',async()=>{
  const env={PUBLIC_ORIGIN:origin,AGENT_PROVIDERS:{muse:{type:'muse',enabled:true}},AI_SERVICE_MUSE_API_KEY:'synthetic-muse-key'};
  const original=globalThis.fetch;
  let fetched=false;
  globalThis.fetch=async()=>{fetched=true;return new Response('{}',{status:200});};
  try{
    assert.throws(()=>nativeConfiguration(env,'muse'));
    await assert.rejects(()=>triggerNative(env,'muse',{task_id:'t1',project,change:'requested',revision:1},5));
    assert.equal(fetched,false);
  }finally{globalThis.fetch=original;}
 });
 await test('production bundle has no test issuance or out imports',async()=>{assert.ok(!production.includes('synthetic-github-token'));assert.ok(!production.includes('/__fixture__/'));assert.ok(!production.includes('abandonAPI'));assert.ok(!production.includes('/out/'));});
 ids={grokbot:(await worker.client('http://localhost:8989/callback')).clientId,dot:(await worker.client('http://localhost:8989/callback')).clientId,caller:(await worker.client('http://localhost:8989/callback')).clientId};
 const clients={[ids.dot]:{provider:'dot',scopes:['tasks:read','tasks:work','events:subscribe'],resources:[origin+'/mcp']},[ids.caller]:{provider:null,scopes:['tasks:read','tasks:submit'],resources:[origin+'/v1/tasks']}};
 clients[ids.grokbot]={provider:'grokbot',scopes:['tasks:read','tasks:work'],resources:[origin+'/mcp']};
 clients[ids.dot].projects=[secondProject];
 const admission=[{organization,projectId,githubUserId:'10001',ownerId:organizationId,clientIds:Object.values(ids),providers:['dot','grokbot'],scopes:['tasks:read','tasks:work','tasks:submit','events:subscribe']}];
 policy.AUTH_CLIENTS=clients;policy.ADMISSIONS_JSON=JSON.stringify(admission);
 // Apply identical configuration to auth and DO; existing Worker bindings are immutable.
 await worker.policy({AUTH_CLIENTS:clients,ADMISSIONS_JSON:JSON.stringify(admission)});
 // Namespace policy is evaluated in its own constructor from configured environment.
 await mf.setOptions({cf:false,handleRuntimeStdio,workers:[{name:'personal',modules:true,script:fixture,compatibilityDate:'2026-07-30',compatibilityFlags:['global_fetch_strictly_public'],bindings:policy,kvNamespaces:{OAUTH_KV:'test-oauth'},durableObjects:{TASK_STATE:{className:stateClass,useSQLite:true}},serviceBindings:{TASK_SERVICE:{name:'personal',entrypoint:'TaskService'}},outboundService}]});
 worker=await mf.getWorker();
 await test('MCP advertises configured worker scopes; REST advertises only its operation',async()=>{
  const advertised=['tasks:read','tasks:work','events:subscribe'];
  const metadata=await request('/.well-known/oauth-protected-resource/mcp');assert.equal(metadata.status,200);assert.deepEqual((await metadata.json()).scopes_supported,advertised);
  const mcp=await request('/mcp',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});assert.equal(mcp.status,401);assert.ok(mcp.headers.get('WWW-Authenticate').includes('scope="'+advertised.join(' ')+'"'));
  const restMetadata=await request('/.well-known/oauth-protected-resource/v1/tasks');assert.equal(restMetadata.status,200);assert.deepEqual((await restMetadata.json()).scopes_supported,['tasks:read']);
  for(const [method,path,scope] of [['GET','/v1/tasks','tasks:list'],['GET','/v1/tasks/stats','tasks:list'],['GET','/v1/tasks/synthetic-task','tasks:read'],['POST','/v1/tasks','tasks:submit']]){const r=await request(path,{method});assert.equal(r.status,401);assert.ok(r.headers.get('WWW-Authenticate').includes('scope="'+scope+'"'));}
 });
 await test('work-only grant discovers event capability and receives scope challenges without side effects',async()=>{
  const limited=await mint('dot',origin+'/mcp',['tasks:work'],ids.dot),before=outbound;
  const subscriptionCount=await worker.subscriptionCount(),tools=(await rpc('tools/list',{},limited)).body.result.tools;
  assert.deepEqual(tools.map(t=>t.name),['get_task','claim_task','report_task_result','get_event_subscription','delete_event_subscription','list_event_subscriptions']);
  for(const t of tools)assert.deepEqual(t.securitySchemes,[{type:'oauth2',scopes:t.name.includes('event_subscription')?['tasks:work','events:subscribe']:['tasks:work']}]);
  assert.deepEqual((await rpc('server/discover',{},limited)).body.result.capabilities,{tools:{},events:{}});
  const checkChallenge=challenge=>{assert.ok(challenge.includes('error="insufficient_scope"'));assert.ok(challenge.includes('scope="tasks:work events:subscribe"'));assert.ok(challenge.includes('resource_metadata="'+origin+'/.well-known/oauth-protected-resource/mcp"'));assert.ok(challenge.includes('error_description='));};
  for(const [method,params] of [['events/list',{}],['events/subscribe',{name:'task.requested',arguments:{project},delivery:{mode:'webhook',url:'https://dot-callback.example/events',secret},ttlMs:3600000}],['events/unsubscribe',{id:'synthetic-subscription'}]]){
   const denied=await rpc(method,params,limited);assert.equal(denied.status,403);assert.equal(denied.body.error,'insufficient_scope');checkChallenge(denied.challenge);
  }
  for(const name of ['get_event_subscription','delete_event_subscription']){
   const denied=await rpc('tools/call',{name,arguments:{subscription_id:'synthetic-subscription'}},limited);assert.equal(denied.status,200);assert.equal(denied.body.result.isError,true);assert.ok(!denied.body.error);checkChallenge(denied.body.result._meta['mcp/www_authenticate'][0]);
  }
  const listedDenied=await rpc('tools/call',{name:'list_event_subscriptions',arguments:{}},limited);assert.equal(listedDenied.status,200);assert.equal(listedDenied.body.result.isError,true);assert.ok(!listedDenied.body.error);checkChallenge(listedDenied.body.result._meta['mcp/www_authenticate'][0]);
  assert.equal((await rpc('ping',{},limited)).status,200);
  assert.equal(await worker.subscriptionCount(),subscriptionCount);assert.equal(outbound,before);
 });
 await test('configured scope advertisement does not admit an unknown OAuth client',async()=>{
  const unknown=(await worker.client('http://localhost:8989/callback')).clientId;
  const token=await mint('dot',origin+'/mcp',['tasks:work','events:subscribe'],unknown);
  assert.equal((await rpc('tools/list',{},token)).status,403);
 });
 tokens={dot:await mint('dot',origin+'/mcp',['tasks:read','tasks:work','events:subscribe'],ids.dot),caller:await mint(null,origin+'/v1/tasks',['tasks:read','tasks:submit'],ids.caller)};
 await test('client role/audience cannot self grant submit or worker',async()=>{const r=await request('/v1/tasks',{method:'POST',headers:auth(tokens.dot),body:'{}'});assert.equal(r.status,401);assert.equal((await rpc('tools/list',{},tokens.caller)).status,401);});
 await test('foreign organization and owner grants cannot cross configured admission',async()=>{
  for(const overrides of [{organization:organization==='quant'?'pigbibi':'quant'},{ownerId:'UnadmittedOwner'}]){
   const denied=await mint(null,origin+'/v1/tasks',['tasks:read','tasks:submit'],ids.caller,overrides);
   assert.equal((await request('/v1/tasks/nonexistent',{headers:auth(denied)})).status,403);
  }
  tokens.caller=await mint(null,origin+'/v1/tasks',['tasks:read','tasks:submit'],ids.caller);
 });
 await test('admission changes apply immediately and restore on switch-back',async()=>{
  const narrowed=[{organization,projectId,githubUserId:'10001',ownerId:organizationId,clientIds:Object.values(ids),providers:['dot','grokbot'],scopes:['tasks:work']}];
  await worker.policy({ADMISSIONS_JSON:JSON.stringify(narrowed)});
  const denied=await request('/v1/tasks/nonexistent',{headers:auth(tokens.caller)});
  assert.equal(denied.status,403);assert.equal((await denied.json()).error,'admission_required');
  await worker.policy({ADMISSIONS_JSON:JSON.stringify(admission)});
  assert.equal((await request('/v1/tasks/nonexistent',{headers:auth(tokens.caller)})).status,404);
 });
 await test('official upstream consent state needs cookie; real callback route exchanges mocked GitHub only in harness',async()=>{
  const verifier=randomBytes(48).toString('base64url'),q=new URLSearchParams({response_type:'code',client_id:ids.caller,redirect_uri:'http://localhost:8989/callback',state:'browser-bound-test',scope:'tasks:read tasks:submit',resource:origin+'/v1/tasks',code_challenge:createHash('sha256').update(verifier).digest('base64url'),code_challenge_method:'S256'});
  const page=await request('/authorize?'+q);assert.equal(page.status,200);const cookie=page.headers.get('set-cookie').split(';')[0],html=await page.text(),handle=html.match(/name="handle" value="([^"]+)"/)[1];
  const approved=await request('/authorize',{method:'POST',headers:{cookie},body:new URLSearchParams({handle,decision:'approve',scope:'tasks:read'})});assert.equal(approved.status,302);
  const upstreamURL=new URL(approved.headers.get('location'));assert.equal(upstreamURL.hostname,'github.com');assert.equal(upstreamURL.searchParams.get('code_challenge_method'),'S256');
  const path='/callback?state='+encodeURIComponent(upstreamURL.searchParams.get('state'))+'&code=synthetic-code';assert.equal((await request(path)).status,400);
  const binding=approved.headers.getSetCookie().find(c=>c.startsWith('__Host-oauth-upstream-')&&!c.includes('Max-Age=0')).split(';')[0];const callback=await request(path,{headers:{cookie:binding}});assert.equal(callback.status,302,callback.status===302?'':(await callback.text())+'; outbound='+outbound);assert.equal(new URL(callback.headers.get('location')).searchParams.get('state'),'browser-bound-test');
 });
 // The callback issued a separate official grant for caller and revokes earlier grant.
 tokens.caller=await mint(null,origin+'/v1/tasks',['tasks:read','tasks:submit'],ids.caller);
 let sub;
 await test('native MCP catalog/challenge/owned subscription actual HMAC',async()=>{
  assert.equal((await rpc('tools/list')).body.result.tools.length,6);
  assert.deepEqual((await rpc('server/discover')).body.result.capabilities,{tools:{},events:{}});assert.equal((await rpc('events/list')).body.result.events[0].name,'task.requested');
  const r=await rpc('events/subscribe',{name:'task.requested',arguments:{project},delivery:{mode:'webhook',url:'https://dot-callback.example/events',secret},ttlMs:3600000});assert.ok(r.body.result,r.body.error?.message);sub=r.body.result.id;
  const viewed=(await tool('get_event_subscription',{subscription_id:sub})).body.result.structuredContent;
  assert.equal(viewed.status,'active');assert.equal(viewed.callback_host,'redacted-host');assert.equal(viewed.event,'task.requested');
  assert.equal(viewed.last_attempt_at,null);assert.equal(viewed.last_status,null);assert.equal(viewed.last_error_class,null);assert.equal(viewed.consecutive_failures,0);
  assert.ok(!JSON.stringify(viewed).includes('/events'));assert.ok(!JSON.stringify(viewed).includes('whsec_'));
 });
 let task;
 await test('durable alarm actually dispatches signed native event and retries identical id/body',async()=>{
  task=await submit('native-first');await until(()=>deliveries.length>=2);assert.equal((await get(task.id)).status,'running');assert.equal(deliveries[0].id,deliveries[1].id);assert.deepEqual(deliveries[0].body,deliveries[1].body);assert.equal(deliveries[0].body.data.task_id,task.id);
  await until(async()=> (await tool('get_event_subscription',{subscription_id:sub})).body.result.structuredContent.last_status===202);
  const delivered=(await tool('get_event_subscription',{subscription_id:sub})).body.result.structuredContent;
  assert.equal(delivered.last_error_class,null);assert.equal(delivered.consecutive_failures,0);assert.ok(delivered.last_attempt_at);assert.equal(delivered.callback_host,'redacted-host');
 });
 await test('worker claim/report and caller read preserve bound identity and final output',async()=>{
  const claim=await tool('claim_task',{task_id:task.id,attempt_id:'native-attempt'});assert.equal(claim.body.result.structuredContent.status,'running');
  const out={source_id:'first-org-synthetic-v1',passed:1,failed:1,trade_authorized:false};
  const reported=await tool('report_task_result',{task_id:task.id,attempt_id:'native-attempt',revision:1,status:'completed',output:out});assert.equal(reported.body.result.structuredContent.status,'completed');assert.deepEqual((await get(task.id)).output,out);
 });
 await test('explicit worker project selection preserves caller and owner isolation',async()=>{
  const catalog=(await rpc('tools/list')).body.result.tools;
  assert.ok(catalog[0].inputSchema.properties.project.enum.includes(secondProject));

  const subscription=await rpc('events/subscribe',{name:'task.requested',arguments:{project:secondProject},delivery:{mode:'webhook',url:'https://dot-callback.example/events',secret},ttlMs:3600000});
  assert.ok(subscription.body.result,JSON.stringify(subscription.body));
  const homeList=(await tool('list_event_subscriptions',{})).body.result.structuredContent.subscriptions;
  assert.deepEqual(homeList.map(item=>item.id),[sub]);assert.ok(homeList.every(item=>item.callback_host==='redacted-host'&&!JSON.stringify(item).includes('/events')&&!JSON.stringify(item).includes('whsec_')));
  const secondList=(await rpc('tools/call',{name:'list_event_subscriptions',arguments:{project:secondProject}})).body.result.structuredContent.subscriptions;
  assert.deepEqual(secondList.map(item=>item.id),[subscription.body.result.id]);assert.equal(secondList[0].callback_host,'redacted-host');
  assert.equal((await rpc('events/subscribe',{name:'task.requested',arguments:{project:'OtherOwner/Private'},delivery:{mode:'webhook',url:'https://dot-callback.example/events',secret},ttlMs:3600000})).body.error.code,-32003);
  const foreignRead=await request('/v1/tasks/absent?project='+encodeURIComponent(secondProject),{headers:auth(tokens.caller)});assert.equal(foreignRead.status,403);
  const r=await rpc('tools/call',{name:'get_task',arguments:{task_id:'absent',project:secondProject}});assert.equal(r.body.error.code,-32602);
  const t=await worker.projectTask(secondProject,taskRequest);
  await until(()=>deliveries.some(d=>d.body.data.task_id===t.id));
  const read=await rpc('tools/call',{name:'get_task',arguments:{task_id:t.id,project:secondProject}});assert.equal(read.body.result.structuredContent.owner,secondProject);
  assert.equal((await tool('get_task',{task_id:t.id})).body.result.structuredContent.owner,secondProject);
  const claimed=await rpc('tools/call',{name:'claim_task',arguments:{task_id:t.id,attempt_id:'second-project-attempt'}});assert.equal(claimed.body.result.structuredContent.status,'running');
  const report=await rpc('tools/call',{name:'report_task_result',arguments:{task_id:t.id,attempt_id:'second-project-attempt',revision:1,status:'completed',output:{source_id:'first-org-synthetic-v1',passed:1,failed:1,trade_authorized:false}}});assert.equal(report.body.result.structuredContent.status,'completed');

  assert.equal((await rpc('tools/call',{name:'get_task',arguments:{task_id:'absent',project:'OtherOwner/Private'}})).body.error.code,-32602);
  await rpc('tools/call',{name:'delete_event_subscription',arguments:{subscription_id:subscription.body.result.id,project:secondProject}});
 });
 await test('same frozen intent finds same task after accepted response loss, no resubmit',async()=>{
  const digest=createHash('sha256').update((await import('../src/canonical.mjs')).serialize((await import('../src/canonical.mjs')).parseJson(JSON.stringify(taskRequest)))).digest('hex');
  const r=await request('/v1/tasks/lookup',{headers:{...auth(tokens.caller),'Idempotency-Key':'native-first','X-Request-SHA256':digest}});assert.equal(r.status,200);assert.deepEqual(await r.json(),{id:task.id});
 });
 await test('cancel is real state; no false confirmation before native worker stops',async()=>{
  const t=await submit('cancel-running');await until(async()=> (await get(t.id)).status==='running');await tool('claim_task',{task_id:t.id,attempt_id:'cancel-attempt'});
  const r=await request('/v1/tasks/'+t.id+'/cancel',{method:'POST',headers:auth(tokens.caller),body:'{}'});assert.equal(r.status,200);assert.equal((await r.json()).status,'cancel_requested');
  const report=await tool('report_task_result',{task_id:t.id,attempt_id:'cancel-attempt',revision:1,status:'cancelled'});assert.equal(report.body.result.structuredContent.status,'cancelled');
 });
 await test('unclaimed Dot cancellation is terminal without a worker acknowledgement',async()=>{
  const t=await submit('cancel-unclaimed-native',taskRequest);await until(async()=> (await get(t.id)).status==='running');
  const response=await request('/v1/tasks/'+t.id+'/cancel',{method:'POST',headers:auth(tokens.caller),body:'{}'});
  assert.equal((await response.json()).status,'cancelled');
  assert.ok((await tool('claim_task',{task_id:t.id,attempt_id:'late-unclaimed'})).body.error);
 });
 await test('expired unclaimed Dot tasks become cancelled and retain their deadline error',async()=>{
  const t=await submit('deadline-unclaimed-native',taskRequest);await until(async()=> (await get(t.id)).status==='running');
  await worker.alarmProbe('expire',project,t.id);
  await until(async()=> (await get(t.id)).status==='cancelled');
  const result=await get(t.id);assert.equal(result.error,'deadline_exceeded');assert.equal(result.worker,null);assert.equal(result.attempt,null);
 });
 await test('old unclaimed cancellation rows are finalized without rewriting their request',async()=>{
  const t=await submit('stale-unclaimed-native',taskRequest);await until(async()=> (await get(t.id)).status==='running');
  await worker.alarmProbe('stale-unclaimed',project,t.id);
  await until(async()=> (await get(t.id)).status==='cancelled');
  const result=await get(t.id);assert.deepEqual(result.request,taskRequest);assert.equal(result.error,'deadline_exceeded');
 });
 await test('deadline alarm requests cancellation; late completed is rejected until worker confirms stop',async()=>{
  const t=await submit('deadline-native',{...taskRequest,timeout_seconds:1});await until(async()=> (await get(t.id)).status==='running');
  await tool('claim_task',{task_id:t.id,attempt_id:'deadline-attempt'});
  await until(async()=> (await get(t.id)).status==='cancel_requested',4000);
  const late=await tool('report_task_result',{task_id:t.id,attempt_id:'deadline-attempt',revision:1,status:'completed',output:{source_id:'first-org-synthetic-v1',passed:1,failed:1,trade_authorized:false}});assert.equal(late.body.error.code,-32009);
  const stopped=await tool('report_task_result',{task_id:t.id,attempt_id:'deadline-attempt',revision:1,status:'cancelled'});assert.equal(stopped.body.result.structuredContent.status,'cancelled');
 });
 const apiRequest={mode:'api',profile:'summary',model:'synthetic-fixed',objective:'Synthetic counts only',materials:[{checks:[true,false,true]}],output_schema:{type:'object',properties:{count:{const:2},ratio:{const:1}},required:['count','ratio'],additionalProperties:false}};
 await test('API remains unavailable without explicit provider configuration',async()=>{
  const before=apiCalls.length;
  policy.PROJECT_POLICIES[project].providers['api:summary']='fixed-api';policy.PROJECT_POLICIES[project].models['fixed-api']=['synthetic-fixed'];
  for(const profile of ['summary','disabled','no-authorization','no-key']){const r=await request('/v1/tasks',{method:'POST',headers:{...auth(tokens.caller),'Idempotency-Key':'disabled-api-'+profile},body:JSON.stringify({...apiRequest,profile})});assert.equal(r.status,403);}assert.equal(apiCalls.length,before);
 });
 policy.API_PROVIDERS={'fixed-api':{type:'gemini_api',enabled:true,api_usage_authorized:true,model:'synthetic-fixed',key_env:'SYNTHETIC_API_KEY',max_output_tokens:128,timeout_seconds:3}};policy.SYNTHETIC_API_KEY='synthetic-api-key';
 await mf.setOptions({cf:false,handleRuntimeStdio,workers:[{name:'personal',modules:true,script:fixture,compatibilityDate:'2026-07-30',compatibilityFlags:['global_fetch_strictly_public'],bindings:policy,kvNamespaces:{OAUTH_KV:'test-oauth'},durableObjects:{TASK_STATE:{className:stateClass,useSQLite:true}},serviceBindings:{TASK_SERVICE:{name:'personal',entrypoint:'TaskService'}},outboundService}]});worker=await mf.getWorker();
 await test('explicit API profile executes once in real SQLite and preserves canonical output/events/lookup',async()=>{
  const before=apiCalls.length,t=await submit('api-success',apiRequest);await until(async()=> (await get(t.id)).status==='completed');
  const result=await get(t.id);assert.deepEqual(result.output,{count:2,ratio:1});assert.equal(result.handle.model_verification,'provider_reported');assert.deepEqual(result.handle.usage,{input_tokens:3,output_tokens:2,total_tokens:5});assert.equal(apiCalls.length,before+1);
  const response=await request('/v1/tasks/'+t.id,{headers:auth(tokens.caller)});assert.match(await response.text(),/"ratio":1\.0/);
  assert.equal((await submit('api-success',apiRequest)).id,t.id);assert.equal(apiCalls.length,before+1);
  const canonical=(await import('../src/canonical.mjs')),digest=createHash('sha256').update(canonical.serialize(canonical.parseJson(JSON.stringify(apiRequest)))).digest('hex');
  const found=await request('/v1/tasks/lookup',{headers:{...auth(tokens.caller),'Idempotency-Key':'api-success','X-Request-SHA256':digest}});assert.deepEqual(await found.json(),{id:t.id});
  const events=await (await request('/v1/tasks/'+t.id+'/events',{headers:auth(tokens.caller)})).json();assert.deepEqual(events.events.map(e=>e.status),['queued','submitting','completed']);
  assert.equal((await tool('claim_task',{task_id:t.id,attempt_id:'not-an-agent'})).body.error.code,-32003);
 });
 await test('in-flight API does not block client reads/cancellation or resubmit during another alarm',async()=>{
  apiReply='held';const before=apiCalls.length,t=await submit('api-held',apiRequest);await until(()=>Boolean(releaseAPI));
  assert.equal((await get(t.id)).status,'submitting');const cancelled=await request('/v1/tasks/'+t.id+'/cancel',{method:'POST',headers:auth(tokens.caller),body:'{}'});assert.equal((await cancelled.json()).status,'cancel_requested');
  apiReply='success';const other=await submit('api-concurrent',apiRequest);assert.equal((await get(t.id)).status,'cancel_requested');releaseAPI();releaseAPI=null;
  await until(async()=> (await get(t.id)).status==='completed');await until(async()=> (await get(other.id)).status==='completed');assert.equal(apiCalls.length,before+2);
 });
 await test('expired in-flight API schedules bounded recovery rather than a 10ms alarm loop',async()=>{
  apiReply='held';const before=apiCalls.length,t=await submit('api-expired-in-flight',apiRequest);await until(()=>Boolean(releaseAPI));
  const started=await worker.alarmProbe('stats');await worker.alarmProbe('expire',project,t.id);await new Promise(resolve=>setTimeout(resolve,250));const naturally=await worker.alarmProbe('stats');
  const ticks=[];
  try{
   for(let i=0;i<5;i++)ticks.push(await worker.alarmProbe('tick'));
   const proof={organization,realWorkerd:true,realSQLite:true,heldSyntheticFetch:true,observationWindowMs:250,naturalAlarmCount:naturally.count-started.count,manualAlarmCount:ticks.at(-1).count-naturally.count,scheduledDelaysMs:ticks.map(tick=>tick.scheduledDelayMs),outboundCalls:apiCalls.length-before};
   await mkdir('test-results',{recursive:true});await writeFile('test-results/alarm-backoff-'+organization+'.json',JSON.stringify(proof,null,2)+'\n');
   assert.ok(ticks.every(tick=>tick.scheduledDelayMs>=900),JSON.stringify(proof));assert.equal(apiCalls.length,before+1);assert.equal((await get(t.id)).status,'submitting');
  }finally{apiReply='success';releaseAPI();releaseAPI=null;}
  await until(async()=> (await get(t.id)).status==='completed');
 });
 await test('abandoned durable API submission becomes unknown without an outbound replacement',async()=>{
  const before=apiCalls.length;for(const cancel of [false,true]){const id=await worker.abandonAPI(project,apiRequest,cancel);await until(async()=> (await get(id)).status==='outcome_unknown');}assert.equal(apiCalls.length,before);
 });
 await test('Dot inline images are rendered as MCP image content without changing the stored request',async()=>{
  const image={type:'image',mime_type:'image/png',base64:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jrN8AAAAASUVORK5CYII='};
  const task=await submit('native-image-material',{...taskRequest,materials:[image]});
  const result=(await tool('get_task',{task_id:task.id})).body.result;
  assert.deepEqual(result.content[1],{type:'image',mimeType:'image/png',data:image.base64});
  assert.deepEqual((await get(task.id)).request.materials,[image]);
  const rejected=await request('/v1/tasks',{method:'POST',headers:{...auth(tokens.caller),'Idempotency-Key':'invalid-inline-image'},body:JSON.stringify({...taskRequest,materials:[{...image,base64:'YQ=='}]})});
  assert.equal(rejected.status,400);
  await request('/v1/tasks/'+task.id+'/cancel',{method:'POST',headers:auth(tokens.caller),body:'{}'});
 });
 await test('unconfigured model/profile/image and foreign organization cause no API request',async()=>{
  const before=apiCalls.length;
  for(const changes of [{model:'another-model'},{profile:'unconfigured'},{materials:[{type:'image',mime_type:'image/png',base64:'YQ=='}]}]){
   const r=await request('/v1/tasks',{method:'POST',headers:{...auth(tokens.caller),'Idempotency-Key':'api-denied-'+Math.random()},body:JSON.stringify({...apiRequest,...changes})});assert.equal(r.status,403);
  }
  const foreign=await mint(null,origin+'/v1/tasks',['tasks:read','tasks:submit'],ids.caller,{organization:organization==='quant'?'pigbibi':'quant'});
  assert.equal((await request('/v1/tasks',{method:'POST',headers:{...auth(foreign),'Idempotency-Key':'foreign-api'},body:JSON.stringify(apiRequest)})).status,403);
  tokens.caller=await mint(null,origin+'/v1/tasks',['tasks:read','tasks:submit'],ids.caller);assert.equal(apiCalls.length,before);
 });
 await test('API rejection/model mismatch/schema/duplicate output never become successful results',async()=>{
  for(const [reply,status] of [['rejected','failed'],['mismatch','failed'],['schema','invalid_output'],['duplicate','failed'],['incomplete','failed']]){
   apiReply=reply;const before=apiCalls.length,t=await submit('api-'+reply,apiRequest);await until(async()=> (await get(t.id)).status===status);const result=await get(t.id);assert.equal(result.output,null);assert.equal(apiCalls.length,before+1);if(reply==='mismatch')assert.equal(result.handle.model_verification,'mismatch');
  }
 });
 await test('API lost/invalid/oversize/server/redirect receipts stay unknown without retry or fallback',async()=>{
  for(const reply of ['network','server','redirect','bad-receipt','oversize']){
   apiReply=reply;const before=apiCalls.length,t=await submit('api-'+reply,apiRequest);await until(async()=> (await get(t.id)).status==='outcome_unknown');assert.equal((await submit('api-'+reply,apiRequest)).id,t.id);await get(t.id);assert.equal(apiCalls.length,before+1);
  }
  apiReply='success';const t=await submit('api-after-unknown',apiRequest);await until(async()=> (await get(t.id)).status==='completed');assert.equal(apiCalls.length,15);
 });
 await test('grokbot OAuth admission cannot impersonate legacy workers or cross projects',async()=>{
  nativeReply=200;
  const token=await mint('grokbot',origin+'/mcp',['tasks:read','tasks:work'],ids.grokbot);
  const t=await submit('grokbot-oauth',{...taskRequest,profile:'grokbot',model:'configured-bot'});
  await until(async()=> (await get(t.id)).status==='running');
  const call=(name,args,credential=token)=>rpc('tools/call',{name,arguments:args},credential);
  assert.ok((await call('get_task',{task_id:t.id},tokens.dot)).body.error);
  assert.ok((await call('claim_task',{task_id:t.id,attempt_id:'forged'},tokens.dot)).body.error);
  assert.ok((await call('get_task',{project:'OtherOwner/Private',task_id:t.id})).body.error);
  assert.equal((await request('/v1/tasks',{method:'POST',headers:auth(token),body:'{}'})).status,401);
  assert.equal((await call('claim_task',{task_id:t.id,attempt_id:'grokbot-oauth'})).body.result.structuredContent.status,'running');
  const output={source_id:'first-org-synthetic-v1',passed:1,failed:1,trade_authorized:false};
  assert.equal((await call('report_task_result',{task_id:t.id,attempt_id:'grokbot-oauth',revision:1,status:'completed',output})).body.result.structuredContent.status,'completed');
  assert.deepEqual((await get(t.id)).output,output);
 });
 for(const provider of ['grok','claude','grokbot']){
  await test(provider+' routine disabled and missing credentials reject before outbound',async()=>{
   const before=nativeCalls.length;
   for(const profile of ['disabled-bot','missing-bot-key','claudeduet','duet-enabled','muse','muse-enabled']){const r=await request('/v1/tasks',{method:'POST',headers:{...auth(tokens.caller),'Idempotency-Key':provider+profile},body:JSON.stringify({...taskRequest,profile,model:'configured-bot'})});assert.equal(r.status,403);}
   assert.equal(nativeCalls.length,before);
  });
  await test(provider+' routine starts once, messages and cancellation notify once, MCP confirms stop',async()=>{
   nativeReply=200;const before=nativeCalls.length;
   const t=await submit(provider+'-routine',{...taskRequest,profile:provider,model:'configured-bot'});
   await until(async()=> (await get(t.id)).status==='running');assert.equal(nativeCalls.length,before+1);assert.equal((await get(t.id)).output,null);
   await worker.nativeClaim(project,t.id,provider);
   await request('/v1/tasks/'+t.id+'/messages',{method:'POST',headers:{...auth(tokens.caller),'Idempotency-Key':'routine-message'},body:JSON.stringify({text:'synthetic update'})});
   await until(()=>nativeCalls.length===before+2);assert.equal(nativeCalls.at(-1).change,'message');
   await request('/v1/tasks/'+t.id+'/cancel',{method:'POST',headers:auth(tokens.caller),body:'{}'});
   await until(()=>nativeCalls.length===before+3);assert.equal(nativeCalls.at(-1).change,'cancel_requested');
   assert.equal((await get(t.id)).status,'cancel_requested');await worker.nativeReport(project,t.id,provider,2);
   assert.equal((await get(t.id)).status,'cancelled');await worker.alarmProbe('tick');assert.equal(nativeCalls.length,before+3);
  });
  await test(provider+' rejection and unknown receipts never retrigger',async()=>{
   for(const [reply,expected] of [[401,'failed'],[503,'outcome_unknown'],['timeout','outcome_unknown']]){
    nativeReply=reply;const before=nativeCalls.length,t=await submit(provider+'-'+reply,{...taskRequest,profile:provider,model:'configured-bot'});
    await until(async()=> (await get(t.id)).status===expected);await worker.alarmProbe('tick');assert.equal(nativeCalls.length,before+1);
   }
   await worker.clearProviderHealth();
  });
 }
 await test('same-subscription batch increments and resets the current failure count',async()=>{
  const created=await rpc('events/subscribe',{name:'task.requested',arguments:{project},delivery:{mode:'webhook',url:'https://batch-probe.example/events',secret},ttlMs:3600000});
  assert.ok(created.body.result,JSON.stringify(created.body));const id=created.body.result.id;
  for(const [initial,replies,expected] of [[0,[410,410],2],[5,[202,410],1],[5,[410,202],0],[5,[202,202],0]]){
   batchReplies=[...replies];await worker.seedDeliveryBatch(id,initial);await until(()=>batchReplies.length===0);assert.deepEqual(batchReplies,[]);
   const view=(await tool('get_event_subscription',{subscription_id:id})).body.result.structuredContent;
   assert.equal(view.consecutive_failures,expected);assert.equal(view.last_status,replies.at(-1));
   const listed=(await tool('list_event_subscriptions',{})).body.result.structuredContent.subscriptions.find(row=>row.id===id);
   assert.equal(listed.consecutive_failures,expected);
  }
  assert.equal((await tool('delete_event_subscription',{subscription_id:id})).body.result.structuredContent.status,'gone');
 });
 await test('hostname identifiers never appear in verification logs or get/list output',async()=>{
  for(const host of ['123456789.hooks.example.test','synthetic-token-abcdef.hooks.example.test']){
   const params={name:'task.requested',arguments:{project},delivery:{mode:'webhook',url:'https://'+host+'/hook',secret},ttlMs:3600000};
   verificationRejected=true;const rejected=await rpc('events/subscribe',params);verificationRejected=false;
   assert.ok(rejected.body.error);
   const created=await rpc('events/subscribe',params);assert.ok(created.body.result,JSON.stringify(created.body));const id=created.body.result.id;
   const viewed=(await tool('get_event_subscription',{subscription_id:id})).body.result.structuredContent;
   const listed=(await tool('list_event_subscriptions',{})).body.result.structuredContent;
   assert.equal(viewed.callback_host,'redacted-host');
   assert.equal(listed.subscriptions.find(row=>row.id===id).callback_host,'redacted-host');
   // Verification failure resets the DO, so inspect emitted logs across resets.
   const failure=await until(()=>runtimeLogs.filter(line=>line.startsWith('{')).map(line=>JSON.parse(line)).find(row=>row.message==='subscription_verification_failed'&&row.subscription===id.slice(0,16)));
   assert.equal(failure.callback_host,'redacted-host');
   const logs=[...runtimeLogs];
   const output=JSON.stringify({viewed,listed,logs});
   for(const marker of [host,host.split('.')[0]])assert.ok(!output.includes(marker));
   await tool('delete_event_subscription',{subscription_id:id});
  }
 });
 await test('client error is recorded once and subscriptions stay owner scoped',async()=>{
  const callback='https://123456789.synthetic-token-abcdef.hooks.example.test/hooks/v1?access=synthetic-marker';
  const created=await rpc('events/subscribe',{name:'task.requested',arguments:{project},delivery:{mode:'webhook',url:callback,secret},ttlMs:3600000});
  assert.ok(created.body.result,JSON.stringify(created.body));const probe=created.body.result.id;
  const listed=(await tool('list_event_subscriptions',{})).body.result.structuredContent.subscriptions;
  const row=listed.find(item=>item.id===probe);assert.equal(row.callback_host,'redacted-host');assert.equal(row.consecutive_failures,0);
  assert.ok(!JSON.stringify(listed).includes('synthetic-marker'));assert.ok(!JSON.stringify(listed).includes('hooks'));assert.ok(!JSON.stringify(listed).includes('whsec_'));
  const task=await submit('probe-client-error');
  const view=await until(async()=>{const current=(await tool('get_event_subscription',{subscription_id:probe})).body.result.structuredContent;return current.last_status===410?current:null;});
  assert.equal(view.last_error_class,'client_error');assert.equal(view.consecutive_failures,1);assert.equal(view.callback_host,'redacted-host');
  assert.ok(!JSON.stringify(view).includes('synthetic-marker'));assert.ok(!JSON.stringify(view).includes('whsec_'));
  const calls=probeCalls.length;await worker.alarmProbe('tick');assert.equal(probeCalls.length,calls);
  const refreshed=await rpc('events/subscribe',{name:'task.requested',arguments:{project},delivery:{mode:'webhook',url:callback,secret},ttlMs:3600000});
  assert.equal(refreshed.body.result.id,probe);
  const kept=(await tool('get_event_subscription',{subscription_id:probe})).body.result.structuredContent;
  assert.equal(kept.last_status,410);assert.equal(kept.consecutive_failures,1);
  const logs=(await worker.eventLogs()).map(line=>JSON.parse(line));
  assert.ok(logs.some(item=>item.message==='subscription_subscribed'&&item.subscription===probe.slice(0,16)&&item.callback_host==='redacted-host'));
  assert.ok(logs.some(item=>item.message==='subscription_refreshed'&&item.subscription===probe.slice(0,16)));
  assert.ok(logs.some(item=>item.message==='event_delivery'&&item.http_status===410&&item.task_id===task.id&&item.attempt===1&&item.error_class==='client_error'&&Number.isInteger(item.latency_ms)));
  for(const output of [JSON.stringify(listed),JSON.stringify(view),JSON.stringify(logs)]){assert.ok(!output.includes('123456789'));assert.ok(!output.includes('synthetic-token-abcdef'));}
  const joined=JSON.stringify(logs);assert.ok(!joined.includes('synthetic-marker'));assert.ok(!joined.includes('/hooks'));assert.ok(!joined.includes('whsec_'));assert.ok(!joined.includes('github-'));assert.ok(!joined.includes(probe.slice(16)));
  const scope=await worker.subscriptionVisibility(project,`github-10001:${ids.dot}`,'github-10001:synthetic-other-client',probe);
  assert.ok(scope.own.includes(probe));assert.deepEqual(scope.other,[]);assert.equal(scope.denied,true);
  assert.equal((await tool('delete_event_subscription',{subscription_id:probe})).body.result.structuredContent.status,'gone');
 });
 await test('expired subscription is logged once',async()=>{
  const callback='https://expiry-probe.example/lifetime?marker=synthetic-expiry';
  const created=await rpc('events/subscribe',{name:'task.requested',arguments:{project},delivery:{mode:'webhook',url:callback,secret},ttlMs:1000});
  assert.ok(created.body.result,JSON.stringify(created.body));const id=created.body.result.id;
  await new Promise(resolve=>setTimeout(resolve,1200));
  await worker.alarmProbe('tick');
  const expired=async()=>(await worker.eventLogs()).map(line=>JSON.parse(line)).filter(item=>item.message==='subscription_expired'&&item.subscription===id.slice(0,16));
  const first=await expired();assert.equal(first.length,1);assert.equal(first[0].callback_host,'redacted-host');assert.equal(first[0].event,'task.requested');
  assert.ok(!JSON.stringify(first).includes('synthetic-expiry'));assert.ok(!JSON.stringify(first).includes('/lifetime'));
  assert.equal((await tool('get_event_subscription',{subscription_id:id})).body.result.structuredContent.status,'inactive');
  await worker.alarmProbe('tick');assert.equal((await expired()).length,1);
  assert.equal((await tool('delete_event_subscription',{subscription_id:id})).body.result.structuredContent.status,'gone');
 });
 await test('ttlMs null is non-expiring; finite and omitted grants stay exact',async()=>{
  const columns=await worker.subscriptionColumns();
  assert.ok(columns.includes('ttl_seconds'));assert.ok(columns.includes('non_expiring'));
  const unlimitedUrl='https://dot-callback.example/events-unlimited';
  const unlimited=await rpc('events/subscribe',{name:'task.requested',arguments:{project},delivery:{mode:'webhook',url:unlimitedUrl,secret},ttlMs:null});
  assert.ok(unlimited.body.result,JSON.stringify(unlimited.body));
  assert.equal(unlimited.body.result.refreshBefore,null);
  const unlimitedRow=await worker.subscriptionRow(unlimited.body.result.id);
  assert.equal(unlimitedRow.non_expiring,1);assert.equal(unlimitedRow.ttl_seconds,null);
  assert.equal((await tool('get_event_subscription',{subscription_id:unlimited.body.result.id})).body.result.structuredContent.expires_at,null);
  const longUrl='https://dot-callback.example/events-long';
  const before=Date.now();
  const long=await rpc('events/subscribe',{name:'task.requested',arguments:{project},delivery:{mode:'webhook',url:longUrl,secret},ttlMs:7200000});
  assert.ok(long.body.result.refreshBefore);assert.notEqual(long.body.result.refreshBefore,null);
  const granted=Date.parse(long.body.result.refreshBefore);
  assert.ok(granted>=before+7200000-5000);assert.ok(granted<=before+7200000+5000);
  const longRow=await worker.subscriptionRow(long.body.result.id);
  assert.equal(longRow.non_expiring,0);assert.equal(longRow.ttl_seconds,7200);
  const defaultUrl='https://dot-callback.example/events-default';
  const omitted=await rpc('events/subscribe',{name:'task.requested',arguments:{project},delivery:{mode:'webhook',url:defaultUrl,secret}});
  assert.ok(omitted.body.result.refreshBefore);
  const omittedRow=await worker.subscriptionRow(omitted.body.result.id);
  assert.equal(omittedRow.non_expiring,0);assert.equal(omittedRow.ttl_seconds,3600);
  const omittedGranted=Date.parse(omitted.body.result.refreshBefore);
  assert.ok(omittedGranted>=before+3600000-5000);assert.ok(omittedGranted<=Date.now()+3600000+5000);
  for(const id of [unlimited.body.result.id,long.body.result.id,omitted.body.result.id]){
   assert.equal((await tool('delete_event_subscription',{subscription_id:id})).body.result.structuredContent.status,'gone');
  }
 });
 await test('refresh keeps start_seq; expired subscribe does not revive delivery state',async()=>{
  const callback='https://dot-callback.example/events-revive';
  const created=await rpc('events/subscribe',{name:'task.requested',arguments:{project},delivery:{mode:'webhook',url:callback,secret},ttlMs:3600000});
  assert.ok(created.body.result,JSON.stringify(created.body));const id=created.body.result.id;
  const task=await submit('ttl-revive-first');
  await until(async()=>(await get(task.id)).status==='running');
  await until(async()=>deliveries.some(item=>item.body.data?.task_id===task.id));
  const live=await worker.subscriptionRow(id);assert.ok(live.start_seq>0);
  const refreshed=await rpc('events/subscribe',{name:'task.requested',arguments:{project},delivery:{mode:'webhook',url:callback,secret},ttlMs:1800000});
  assert.equal(refreshed.body.result.id,id);
  assert.equal((await worker.subscriptionRow(id)).start_seq,live.start_seq);
  assert.equal((await worker.subscriptionRow(id)).ttl_seconds,1800);
  await worker.expireSubscription(id);
  assert.equal((await tool('get_event_subscription',{subscription_id:id})).body.result.structuredContent.status,'inactive');
  const beforeDeliveries=deliveries.length;
  const revived=await rpc('events/subscribe',{name:'task.requested',arguments:{project},delivery:{mode:'webhook',url:callback,secret},ttlMs:3600000});
  assert.equal(revived.body.result.id,id);
  const after=await worker.subscriptionRow(id);
  assert.equal(after.non_expiring,0);assert.ok(after.start_seq>=live.start_seq);
  const late=await submit('ttl-revive-late');
  await until(async()=>(await get(late.id)).status==='running');
  await until(async()=>deliveries.length>beforeDeliveries);
  assert.ok(deliveries.slice(beforeDeliveries).every(item=>item.body.data?.task_id===late.id));
  assert.equal((await tool('delete_event_subscription',{subscription_id:id})).body.result.structuredContent.status,'gone');
 });
 await test('enqueue_empty warns when matched events cannot be queued',async()=>{
  // Drop the suite-wide subscription so only the capacity-full callback remains matched.
  assert.equal((await tool('delete_event_subscription',{subscription_id:sub})).body.result.structuredContent.status,'gone');
  const callback='https://dot-callback.example/events-enqueue-empty';
  const created=await rpc('events/subscribe',{name:'task.requested',arguments:{project},delivery:{mode:'webhook',url:callback,secret},ttlMs:3600000});
  assert.ok(created.body.result,JSON.stringify(created.body));const id=created.body.result.id;
  await worker.fillDeliveryQueue(id,128);
  const task=await submit('ttl-enqueue-empty');
  await until(async()=>(await get(task.id)).status==='running');
  await worker.alarmProbe('tick');
  const empty=await until(async()=>(await worker.eventLogs()).map(line=>JSON.parse(line)).find(item=>item.message==='enqueue_empty'&&item.task_id===task.id));
  assert.equal(empty.event,'task.requested');assert.equal(empty.matching_subscriptions,1);
  assert.equal((await tool('delete_event_subscription',{subscription_id:id})).body.result.structuredContent.status,'gone');
 });
 await test('unsubscribe stops further acceptance, unavailable provider fails instead of paid fallback',async()=>{
  assert.equal((await tool('delete_event_subscription',{subscription_id:sub})).body.result.structuredContent.status,'gone');const t=await submit('no-subscription');await until(async()=> (await get(t.id)).status==='failed');
  const unmatched=(await worker.eventLogs()).map(line=>JSON.parse(line)).filter(item=>item.message==='event_unmatched'&&item.task_id===t.id);
  assert.equal(unmatched.length,1);assert.equal(unmatched[0].matching_subscriptions,0);assert.equal(unmatched[0].event,'task.requested');
  assert.ok(!JSON.stringify(unmatched).includes('Synthetic'));
  const r=await request('/v1/tasks',{method:'POST',headers:{...auth(tokens.caller),'Idempotency-Key':'no-paid-fallback'},body:JSON.stringify({...taskRequest,mode:'api'})});assert.equal(r.status,403);
 });
 await test('Muse uses asynchronous webhook_trigger or mcp_events without polling',async()=>{
  nativeReply=200;
  const museId=(await worker.client('http://localhost:8989/callback')).clientId;
  const scopes=['tasks:read','tasks:work','events:subscribe'];
  policy.AUTH_CLIENTS={...policy.AUTH_CLIENTS,[museId]:{provider:'muse',scopes,resources:[origin+'/mcp']}};
  const museAdmission=JSON.parse(policy.ADMISSIONS_JSON);
  const existingAdmission=museAdmission.find(row=>row.githubUserId==='10001');
  existingAdmission.clientIds.push(museId);
  existingAdmission.providers.push('muse');
  policy.ADMISSIONS_JSON=JSON.stringify(museAdmission);
  policy.PROJECT_CONTEXTS[projectId].providers.push('muse');
  policy.AGENT_PROVIDERS.muse={type:'muse',enabled:true,url:'https://routine.example/muse-trigger',key_env:'SYNTHETIC_ROUTINE_KEY'};
  await worker.policy({AUTH_CLIENTS:policy.AUTH_CLIENTS,ADMISSIONS_JSON:policy.ADMISSIONS_JSON});
  await mf.setOptions({cf:false,handleRuntimeStdio,workers:[{name:'personal',modules:true,script:fixture,compatibilityDate:'2026-07-30',compatibilityFlags:['global_fetch_strictly_public'],bindings:policy,kvNamespaces:{OAUTH_KV:'test-oauth'},durableObjects:{TASK_STATE:{className:stateClass,useSQLite:true}},serviceBindings:{TASK_SERVICE:{name:'personal',entrypoint:'TaskService'}},outboundService}]});
  worker=await mf.getWorker();
  const token=await mint('muse',origin+'/mcp',scopes,museId);
  const call=(name,args={},credential=token)=>rpc('tools/call',{name,arguments:args},credential);
  const listedTools=(await rpc('tools/list',{},token)).body.result.tools.map(t=>t.name);
  assert.ok(!listedTools.includes('poll_muse_tasks'));
  assert.ok((await call('poll_muse_tasks')).body.error);
  const task={...taskRequest,profile:'muse',model:'configured-bot',timeout_seconds:120};
  const beforeNative=nativeCalls.length;
  const accepted=await submit('muse-webhook-task',task);
  const wake=await until(()=>nativeCalls.slice(beforeNative).find(e=>e.task_id===accepted.id&&e.change==='requested'));
  assert.equal(wake.project,project);
  await until(async()=> (await get(accepted.id)).status==='running');
  assert.equal((await get(accepted.id)).handle.acceptance,'webhook_triggered');
  const attempt='muse-webhook-attempt';
  assert.equal((await call('claim_task',{task_id:accepted.id,attempt_id:attempt})).body.result.structuredContent.status,'running');
  const output={source_id:'first-org-synthetic-v1',passed:1,failed:1,trade_authorized:false};
  assert.equal((await call('report_task_result',{task_id:accepted.id,attempt_id:attempt,revision:1,status:'completed',output})).body.result.structuredContent.status,'completed');
  assert.deepEqual((await get(accepted.id)).output,output);
  const cancelling=await submit('muse-webhook-cancel',task);
  await until(()=>nativeCalls.find(e=>e.task_id===cancelling.id&&e.change==='requested'));
  const cancelAttempt='muse-webhook-cancel-attempt';
  assert.equal((await call('claim_task',{task_id:cancelling.id,attempt_id:cancelAttempt})).body.result.structuredContent.status,'running');
  assert.equal((await request('/v1/tasks/'+cancelling.id+'/cancel',{method:'POST',headers:auth(tokens.caller),body:'{}'})).status,200);
  await until(()=>nativeCalls.find(e=>e.task_id===cancelling.id&&e.change==='cancel_requested'));
  assert.equal((await call('report_task_result',{task_id:cancelling.id,attempt_id:cancelAttempt,revision:1,status:'cancelled'})).body.result.structuredContent.status,'cancelled');
  policy.AGENT_PROVIDERS.muse={type:'muse',enabled:true};
  await mf.setOptions({cf:false,handleRuntimeStdio,workers:[{name:'personal',modules:true,script:fixture,compatibilityDate:'2026-07-30',compatibilityFlags:['global_fetch_strictly_public'],bindings:policy,kvNamespaces:{OAUTH_KV:'test-oauth'},durableObjects:{TASK_STATE:{className:stateClass,useSQLite:true}},serviceBindings:{TASK_SERVICE:{name:'personal',entrypoint:'TaskService'}},outboundService}]});
  worker=await mf.getWorker();
  const subReply=await rpc('events/subscribe',{name:'task.requested',arguments:{project},delivery:{mode:'webhook',url:'https://dot-callback.example/muse-events',secret},ttlMs:3600000},token);
  assert.ok(subReply.body.result?.id);
  const eventTask=await submit('muse-event-task',task);
  const pushed=await until(()=>deliveries.find(d=>d.body.data.task_id===eventTask.id&&d.body.data.change==='queued'));
  assert.equal(pushed.body.data.project,project);
  assert.equal((await get(eventTask.id)).handle.acceptance,'event_pending');
  assert.equal((await call('claim_task',{task_id:eventTask.id,attempt_id:'muse-evt-attempt'})).body.result.structuredContent.status,'running');
  assert.equal((await call('report_task_result',{task_id:eventTask.id,attempt_id:'muse-evt-attempt',revision:1,status:'completed',output})).body.result.structuredContent.status,'completed');
  assert.equal((await call('delete_event_subscription',{subscription_id:subReply.body.result.id})).body.result.structuredContent.status,'gone');
 });
 await test('pull_poll delivery, listing and presence are provider scoped',async()=>{
  const duetClient=(await worker.client('http://localhost:8989/callback')).clientId;
  const sparkClient=(await worker.client('http://localhost:8989/callback')).clientId;
  policy.AUTH_CLIENTS={...policy.AUTH_CLIENTS,
   [duetClient]:{provider:'claudeduet',scopes:['tasks:read','tasks:work'],resources:[origin+'/mcp']},
   [sparkClient]:{provider:'spark',scopes:['tasks:read','tasks:work'],resources:[origin+'/mcp']}};
  const pullAdmissions=JSON.parse(policy.ADMISSIONS_JSON);
  const pullAdmission=pullAdmissions.find(row=>row.githubUserId==='10001');
  pullAdmission.clientIds.push(duetClient,sparkClient);pullAdmission.providers.push('claudeduet','spark');
  policy.ADMISSIONS_JSON=JSON.stringify(pullAdmissions);
  policy.PROJECT_CONTEXTS[projectId].providers.push('claudeduet','spark');
  policy.AGENT_PROVIDERS.claudeduet={type:'claudeduet',enabled:true,poll:{claim_timeout_seconds:60,stale_after_seconds:60},capabilities:{image_input:false}};
  policy.AGENT_PROVIDERS.spark={type:'gemini_spark',enabled:true,poll:{claim_timeout_seconds:60,stale_after_seconds:60},capabilities:{image_input:true}};
  policy.PROJECT_POLICIES[project].models.claudeduet=['duet-model'];
  policy.PROJECT_POLICIES[project].models.spark=['spark-model'];
  policy.AGENT_PROVIDERS.badroutine={type:'claude_routine',enabled:true,url:'https://routine.example/v1/claude_code/routines/trig_SYNTHETIC/fire',key_env:'SYNTHETIC_ROUTINE_KEY'};
  policy.PROJECT_POLICIES[project].models.badroutine=['configured-bot'];
  policy.PROJECT_POLICIES[project].providers['agent:badroutine']='badroutine';
  policy.PROJECT_CONTEXTS[projectId].providers.push('badroutine');
  policy.PROJECT_POLICIES[project].providers['agent:spark']='spark';
  policy.PROJECT_POLICIES[project].providers['agent:claudeduet']='claudeduet';
  policy.PROJECT_POLICIES[project].max_active=60;
  const tier={badroutine:{model:'configured-bot',reasoning_effort:'low'},claudeduet:{model:'duet-model',reasoning_effort:'low'},spark:{model:'spark-model',reasoning_effort:'low'},grok:{model:'configured-bot',reasoning_effort:'low'},dot:{model:'configured-dot',reasoning_effort:'low'}};
  policy.PROJECT_POLICIES[project].routing={schema_version:'task.routing.v1',
   scenarios:{
    pull_handoff:{mode:'agent',providers:['claudeduet','spark'],matching:{default_complexity:'simple'}},
    pull_image:{mode:'agent',providers:['claudeduet','spark'],matching:{default_complexity:'simple',min_with_image:'simple'}},
    pull_push:{mode:'agent',providers:['claudeduet','grok'],matching:{default_complexity:'simple'}},
    push_pull:{mode:'agent',providers:['grok','claudeduet'],matching:{default_complexity:'simple'}},
    push_event:{mode:'agent',providers:['grok','dot'],matching:{default_complexity:'simple'}},
    pull_badpush:{mode:'agent',providers:['claudeduet','badroutine'],matching:{default_complexity:'simple'}},
    spark_duet:{mode:'agent',providers:['spark','claudeduet'],matching:{default_complexity:'simple'}},
   },complexity_tiers:{simple:tier,standard:tier,complex:tier}};
  await worker.policy({AUTH_CLIENTS:policy.AUTH_CLIENTS,ADMISSIONS_JSON:policy.ADMISSIONS_JSON,PROJECT_CONTEXTS:policy.PROJECT_CONTEXTS,PROJECT_POLICIES:policy.PROJECT_POLICIES});
  await mf.setOptions({cf:false,handleRuntimeStdio,workers:[{name:'personal',modules:true,script:fixture,compatibilityDate:'2026-07-30',compatibilityFlags:['global_fetch_strictly_public'],bindings:policy,kvNamespaces:{OAUTH_KV:'test-oauth'},durableObjects:{TASK_STATE:{className:stateClass,useSQLite:true}},serviceBindings:{TASK_SERVICE:{name:'personal',entrypoint:'TaskService'}},outboundService}]});
  worker=await mf.getWorker();
  tokens.duet=await mint('claudeduet',origin+'/mcp',['tasks:read','tasks:work'],duetClient);
  tokens.spark=await mint('spark',origin+'/mcp',['tasks:read','tasks:work'],sparkClient);
  await worker.seedPresence(project,'claudeduet',Date.now()/1000);
  await worker.clearPresence(project,'spark');
  const beforeOutbound=outbound,beforeNative=nativeCalls.length;
  const task=await submit('pull-first',{scenario:'pull_handoff',objective:'Synthetic pull task',materials:[],output_schema:{type:'object'}});
  await until(async()=> (await get(task.id)).status==='running');
  const internals=await worker.taskInternals(project,task.id);
  assert.equal(internals.handle.acceptance,'poll_pending');assert.equal(internals.provider,'claudeduet');
  assert.deepEqual(internals.fallbacks,[{provider:'spark',model:'spark-model',reasoning_effort:'low'}]);
  assert.equal(nativeCalls.length,beforeNative);assert.equal(outbound,beforeOutbound);
  const duetTools=(await rpc('tools/list',{},tokens.duet)).body.result.tools.map(t=>t.name);
  assert.ok(duetTools.includes('list_assigned_tasks'));
  assert.ok(!(await rpc('tools/list',{},tokens.dot)).body.result.tools.some(t=>t.name==='list_assigned_tasks'));
  await worker.clearPresence(project,'claudeduet');
  const listed=(await rpc('tools/call',{name:'list_assigned_tasks',arguments:{}},tokens.duet)).body.result.structuredContent.tasks;
  assert.ok(listed.some(row=>row.task_id===task.id&&row.project===project&&row.status==='running'&&row.claimed===false));
  assert.ok(listed.every(row=>!Object.hasOwn(row,'materials')));
  const seen=await worker.readPresence(project,'claudeduet');assert.ok(seen&&Date.now()/1000-seen<5);
  const sparkList=(await rpc('tools/call',{name:'list_assigned_tasks',arguments:{}},tokens.spark)).body.result.structuredContent.tasks;
  assert.equal(sparkList.some(row=>row.task_id===task.id),false);
  assert.ok((await rpc('tools/call',{name:'list_assigned_tasks',arguments:{limit:21}},tokens.duet)).body.error);
  // Pull message events stay local: they must not enqueue a native wake.
  const beforeNotifications=await worker.nativeNotificationCount(),beforeMessageOutbound=outbound;
  await request('/v1/tasks/'+task.id+'/messages',{method:'POST',headers:{...auth(tokens.caller),'Idempotency-Key':'pull-message'},body:JSON.stringify({text:'synthetic pull update'})});
  await worker.alarmProbe('tick');
  assert.equal(await worker.nativeNotificationCount(),beforeNotifications);
  assert.equal(outbound,beforeMessageOutbound);
 });
 await test('pull list drains a batch oldest first and stale routing skips to the next provider',async()=>{
  const base=Date.now()/1000;
  await worker.seedPresence(project,'claudeduet',base);
  const batch=[];
  for(const offset of [0,1,2])batch.push(await submit('pull-batch-'+offset,{scenario:'pull_handoff',objective:'Batch pull '+offset,materials:[],output_schema:{type:'object'}}));
  for(const task of batch)await until(async()=> (await get(task.id)).status==='running');
  for(const [index,task] of batch.entries())await worker.setAssignedAt(project,task.id,base-30+index*10);
  const listed=(await rpc('tools/call',{name:'list_assigned_tasks',arguments:{limit:20}},tokens.duet)).body.result.structuredContent.tasks;
  const positions=batch.map(task=>listed.findIndex(row=>row.task_id===task.id));
  assert.ok(positions.every(position=>position>=0));
  assert.deepEqual(positions,[...positions].sort((a,b)=>a-b));
  await worker.clearPresence(project,'claudeduet');
  await worker.seedPresence(project,'spark',Date.now()/1000);
  const stale=await submit('pull-stale-skip',{scenario:'pull_handoff',objective:'Stale skip',materials:[],output_schema:{type:'object'}});
  await until(async()=> (await get(stale.id)).status==='running');
  assert.equal((await worker.taskInternals(project,stale.id)).provider,'spark');
  const image={type:'image',mime_type:'image/png',base64:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jrN8AAAAASUVORK5CYII='};
  const imageTask=await submit('pull-image-skip',{scenario:'pull_image',objective:'Image pull',materials:[image],output_schema:{type:'object'}});
  await until(async()=> (await get(imageTask.id)).status==='running');
  assert.equal((await worker.taskInternals(project,imageTask.id)).provider,'spark');
 });
 await test('unclaimed pull task hands off after claim timeout and the old provider cannot claim it',async()=>{
  const nowSec=()=>Date.now()/1000;
  await worker.seedPresence(project,'claudeduet',nowSec());
  await worker.seedPresence(project,'spark',nowSec()-3600);
  const task=await submit('pull-handoff',{scenario:'pull_handoff',objective:'Handoff task',materials:[],output_schema:{type:'object'}});
  await until(async()=> (await get(task.id)).status==='running');
  const before=await worker.taskInternals(project,task.id);
  assert.equal(before.provider,'claudeduet');
  await worker.setAssignedAt(project,task.id,nowSec()-120);
  await worker.triggerAlarm();await new Promise(resolve=>setTimeout(resolve,250));
  assert.equal((await worker.taskInternals(project,task.id)).provider,'claudeduet');
  await worker.seedPresence(project,'spark',nowSec());
  await worker.triggerAlarm();
  const handed=await until(async()=>{const row=await worker.taskInternals(project,task.id);return row.provider==='spark'?row:null;});
  assert.equal(handed.status,'running');assert.equal(handed.handle.acceptance,'poll_pending');
  assert.equal(handed.request.model,'spark-model');assert.equal(handed.request.reasoning_effort,'low');assert.deepEqual(handed.fallbacks,null);
  assert.ok(handed.assigned_at>nowSec()-10);
  assert.ok((await worker.eventStatuses(project,task.id)).includes('reassigned'));
  const oldClaim=await rpc('tools/call',{name:'claim_task',arguments:{task_id:task.id,attempt_id:'duet-late'}},tokens.duet);
  assert.equal(oldClaim.body.error.code,-32003);
  const newClaim=await rpc('tools/call',{name:'claim_task',arguments:{task_id:task.id,attempt_id:'spark-claim'}},tokens.spark);
  assert.equal(newClaim.body.result.structuredContent.status,'running');
 });
 await test('claimed pull task is never handed off and unclaimed cancel is local',async()=>{
  const nowSec=()=>Date.now()/1000;
  await worker.seedPresence(project,'claudeduet',nowSec());
  await worker.seedPresence(project,'spark',nowSec()-3600);
  const claimed=await submit('pull-claimed',{scenario:'pull_handoff',objective:'Claimed task',materials:[],output_schema:{type:'object'}});
  await until(async()=> (await get(claimed.id)).status==='running');
  assert.equal((await rpc('tools/call',{name:'claim_task',arguments:{task_id:claimed.id,attempt_id:'duet-claim'}},tokens.duet)).body.result.structuredContent.status,'running');
  await worker.setAssignedAt(project,claimed.id,nowSec()-120);
  await worker.seedPresence(project,'spark',nowSec());
  await worker.triggerAlarm();await new Promise(resolve=>setTimeout(resolve,250));
  const kept=await worker.taskInternals(project,claimed.id);
  assert.equal(kept.provider,'claudeduet');assert.equal(kept.worker!==null,true);
  assert.deepEqual(kept.fallbacks,[{provider:'spark',model:'spark-model',reasoning_effort:'low'}]);
  const cancelled=await submit('pull-cancel',{scenario:'pull_handoff',objective:'Cancel pull',materials:[],output_schema:{type:'object'}});
  await until(async()=> (await get(cancelled.id)).status==='running');
  const response=await request('/v1/tasks/'+cancelled.id+'/cancel',{method:'POST',headers:auth(tokens.caller),body:'{}'});
  assert.equal((await response.json()).status,'cancelled');
  assert.equal((await worker.taskInternals(project,cancelled.id)).worker,null);
 });
 await test('a ready push fallback re-enters the normal queued wake path',async()=>{
  const nowSec=()=>Date.now()/1000;
  await worker.seedPresence(project,'claudeduet',nowSec());
  const before=nativeCalls.length;
  const task=await submit('pull-push-handoff',{scenario:'pull_push',objective:'Push fallback',materials:[],output_schema:{type:'object'}});
  await until(async()=> (await get(task.id)).status==='running');
  const original=await worker.taskInternals(project,task.id);
  assert.equal(original.provider,'claudeduet');assert.deepEqual(original.fallbacks,[{provider:'grok',model:'configured-bot',reasoning_effort:'low'}]);
  await worker.setAssignedAt(project,task.id,nowSec()-120);
  await worker.triggerAlarm();
  const handed=await until(async()=>{const row=await worker.taskInternals(project,task.id);return row.provider==='grok'&&row.handle?row:null;});
  assert.equal(handed.handle.acceptance,'routine_started');
  assert.ok(nativeCalls.slice(before).some(event=>event.task_id===task.id&&event.change==='requested'));
  assert.ok((await worker.eventStatuses(project,task.id)).includes('reassigned'));
 });
 await test('public task records never expose routing handoff internals',async()=>{
  const nowSec=()=>Date.now()/1000;
  await worker.seedPresence(project,'claudeduet',nowSec());
  const task=await submit('pull-private-record',{scenario:'pull_handoff',objective:'Private record',materials:[],output_schema:{type:'object'}});
  await until(async()=> (await get(task.id)).status==='running');
  const rest=await get(task.id);
  assert.equal(Object.hasOwn(rest,'fallbacks'),false);
  assert.equal(Object.hasOwn(rest,'assigned_at'),false);
  const snapshot=(await rpc('tools/call',{name:'get_task',arguments:{task_id:task.id}},tokens.duet)).body.result;
  assert.ok(snapshot.structuredContent);
  assert.equal(Object.hasOwn(snapshot.structuredContent,'fallbacks'),false);
  assert.equal(Object.hasOwn(snapshot.structuredContent,'assigned_at'),false);
  assert.ok(!snapshot.content[0].text.includes('fallbacks'));
  assert.ok(!snapshot.content[0].text.includes('assigned_at'));
  // The store still owns both values internally for handoff scheduling.
  const internals=await worker.taskInternals(project,task.id);
  assert.deepEqual(internals.fallbacks,[{provider:'spark',model:'spark-model',reasoning_effort:'low'}]);
  assert.equal(typeof internals.assigned_at,'number');
  await request('/v1/tasks/'+task.id+'/cancel',{method:'POST',headers:auth(tokens.caller),body:'{}'});
 });
 await test('unclaimed push task hands off to a ready pull fallback after its claim timeout',async()=>{
  const nowSec=()=>Date.now()/1000;
  nativeReply=200;
  await worker.seedPresence(project,'claudeduet',nowSec());
  const before=nativeCalls.length;
  const task=await submit('push-timeout-handoff',{scenario:'push_pull',objective:'Push timeout',materials:[],output_schema:{type:'object'}});
  const running=await until(async()=>{const row=await worker.taskInternals(project,task.id);return row.status==='running'&&row.handle?row:null;});
  assert.equal(running.provider,'grok');
  assert.deepEqual(running.fallbacks,[{provider:'claudeduet',model:'duet-model',reasoning_effort:'low'}]);
  assert.ok(nativeCalls.slice(before).some(event=>event.task_id===task.id&&event.change==='requested'));
  await worker.setAssignedAt(project,task.id,nowSec()-901);
  await worker.triggerAlarm();
  const handed=await until(async()=>{const row=await worker.taskInternals(project,task.id);return row.provider==='claudeduet'?row:null;});
  assert.equal(handed.status,'running');assert.equal(handed.handle.acceptance,'poll_pending');
  assert.equal(handed.request.model,'duet-model');assert.equal(handed.request.reasoning_effort,'low');
  assert.deepEqual(handed.fallbacks,null);
  assert.ok((await worker.eventStatuses(project,task.id)).includes('reassigned'));
  await assert.rejects(async()=>worker.nativeClaim(project,task.id,'grok'));
  assert.equal((await rpc('tools/call',{name:'claim_task',arguments:{task_id:task.id,attempt_id:'duet-after-push'}},tokens.duet)).body.result.structuredContent.status,'running');
 });
 await test('late successful push wake schedules a bounded handoff recheck before the deadline',async()=>{
  const nowSec=()=>Date.now()/1000;
  nativeReply=200;
  await worker.seedPresence(project,'claudeduet',nowSec()-3600);
  const task=await submit('push-late-wake',{scenario:'push_pull',objective:'Late wake recheck',materials:[],output_schema:{type:'object'}});
  const running=await until(async()=>{const row=await worker.taskInternals(project,task.id);return row.status==='running'&&row.handle?row:null;});
  assert.equal(running.provider,'grok');
  // The wake finished after the 60s claim timeout, so its assigned_at is already due.
  await worker.setAssignedAt(project,task.id,nowSec()-65);
  const stats=await worker.alarmProbe('tick');
  assert.ok(stats.scheduledDelayMs!==null,'a due unclaimed task must keep a wake scheduled');
  assert.ok(stats.scheduledDelayMs<=61000,`expected a recheck within 60s, got ${stats.scheduledDelayMs}ms`);
  // The next recheck sees the now-ready pull fallback and hands off before the deadline.
  await worker.seedPresence(project,'claudeduet',nowSec());
  await worker.triggerAlarm();
  const handed=await until(async()=>{const row=await worker.taskInternals(project,task.id);return row.provider==='claudeduet'?row:null;});
  assert.equal(handed.status,'running');assert.equal(handed.handle.acceptance,'poll_pending');
  assert.ok(handed.deadline>nowSec());
  assert.ok((await worker.eventStatuses(project,task.id)).includes('reassigned'));
 });
 await test('event-driven providers are never handoff targets',async()=>{
  const nowSec=()=>Date.now()/1000;
  nativeReply=200;
  const subscription=await rpc('events/subscribe',{name:'task.requested',arguments:{project},delivery:{mode:'webhook',url:'https://dot-callback.example/handoff-events',secret},ttlMs:3600000});
  assert.ok(subscription.body.result?.id,JSON.stringify(subscription.body));
  try{
    const task=await submit('push-event-handoff',{scenario:'push_event',objective:'Event fallback handoff',materials:[],output_schema:{type:'object'}});
    const running=await until(async()=>{const row=await worker.taskInternals(project,task.id);return row.status==='running'&&row.handle?row:null;});
    assert.equal(running.provider,'grok');
    const before=deliveries.filter(d=>d.body.data.task_id===task.id).length;
    await worker.setAssignedAt(project,task.id,nowSec()-65);
    await worker.triggerAlarm();await worker.triggerAlarm();
    const stats=await worker.alarmProbe('tick');
    assert.ok(stats.scheduledDelayMs===null||stats.scheduledDelayMs>=1000,`no busy-loop for a due task without an eligible fallback, got ${stats.scheduledDelayMs}ms`);
    const after=await worker.taskInternals(project,task.id);
    assert.equal(after.provider,'grok');assert.equal(after.status,'running');
    assert.ok(!(await worker.eventStatuses(project,task.id)).includes('reassigned'));
    assert.equal(deliveries.filter(d=>d.body.data.task_id===task.id).length,before);
    await assert.rejects(async()=>worker.nativeClaim(project,task.id,'dot'));
  }finally{
    await rpc('tools/call',{name:'delete_event_subscription',arguments:{subscription_id:subscription.body.result.id}});
  }
 });
 await test('definitively rejected push wake hands off immediately',async()=>{
  const nowSec=()=>Date.now()/1000;
  await worker.seedPresence(project,'claudeduet',nowSec());
  nativeReply=401;
  try{
    const before=nativeCalls.length;
    const task=await submit('push-rejected-handoff',{scenario:'push_pull',objective:'Push rejected',materials:[],output_schema:{type:'object'}});
    const handed=await until(async()=>{const row=await worker.taskInternals(project,task.id);return row.provider==='claudeduet'?row:null;});
    assert.equal(handed.status,'running');assert.equal(handed.handle.acceptance,'poll_pending');
    assert.equal(handed.request.model,'duet-model');
    assert.deepEqual(handed.fallbacks,null);
    assert.ok(nativeCalls.slice(before).some(event=>event.task_id===task.id&&event.change==='requested'));
    const statuses=await worker.eventStatuses(project,task.id);
    assert.ok(statuses.includes('reassigned'));assert.ok(!statuses.includes('failed'));
   }finally{nativeReply=200;await worker.clearProviderHealth();}
 });
 await test('handoff skips a push fallback whose outbound trigger is invalid',async()=>{
  const nowSec=()=>Date.now()/1000;
  await worker.seedPresence(project,'claudeduet',nowSec());
  const task=await submit('pull-badpush',{scenario:'pull_badpush',objective:'Invalid trigger fallback',materials:[],output_schema:{type:'object'}});
  await until(async()=>{const row=await worker.taskInternals(project,task.id);return row.status==='running'?row:null;});
  await worker.setAssignedAt(project,task.id,nowSec()-61);
  await worker.triggerAlarm();await worker.triggerAlarm();
  const after=await worker.taskInternals(project,task.id);
  assert.equal(after.provider,'claudeduet');assert.equal(after.status,'running');
  assert.ok(!(await worker.eventStatuses(project,task.id)).includes('reassigned'));
 });
 await test('handoff honours images added by follow-up messages',async()=>{
  const nowSec=()=>Date.now()/1000;
  await worker.seedPresence(project,'spark',nowSec());await worker.seedPresence(project,'claudeduet',nowSec());
  const task=await submit('spark-text-then-image',{scenario:'spark_duet',objective:'Text first',materials:[],output_schema:{type:'object'}});
  const running=await until(async()=>{const row=await worker.taskInternals(project,task.id);return row.status==='running'?row:null;});
  assert.equal(running.provider,'spark');
  const added=await request('/v1/tasks/'+task.id+'/messages',{method:'POST',headers:{...auth(tokens.caller),'Idempotency-Key':'spark-image-message'},body:JSON.stringify({text:'see image',materials:[{type:'image',mime_type:'image/png',data:'iVBORw0KGgo='}]})});
  assert.ok([200,202].includes(added.status),await added.clone().text());
  await worker.setAssignedAt(project,task.id,nowSec()-61);
  await worker.seedPresence(project,'claudeduet',nowSec());
  await worker.triggerAlarm();await worker.triggerAlarm();
  const after=await worker.taskInternals(project,task.id);
  assert.equal(after.provider,'spark');
  assert.ok(!(await worker.eventStatuses(project,task.id)).includes('reassigned'));
  await worker.clearPresence(project,'spark');
 });
 await test('image inputs never reach a provider declared without image_input',async()=>{
  const nowSec=()=>Date.now()/1000;
  await worker.seedPresence(project,'claudeduet',nowSec());
  const image=[{type:'image',mime_type:'image/png',data:'iVBORw0KGgo='}];
  const direct=await request('/v1/tasks',{method:'POST',headers:{...auth(tokens.caller),'Idempotency-Key':'direct-duet-image'},body:JSON.stringify({mode:'agent',profile:'claudeduet',model:'duet-model',objective:'Direct image',materials:image,output_schema:{type:'object'}})});
  assert.equal(direct.status,403,await direct.clone().text());
  const task=await submit('duet-text-then-image',{scenario:'pull_handoff',objective:'Text only',materials:[],output_schema:{type:'object'}});
  const running=await until(async()=>{const row=await worker.taskInternals(project,task.id);return row.status==='running'?row:null;});
  assert.equal(running.provider,'claudeduet');
  const added=await request('/v1/tasks/'+task.id+'/messages',{method:'POST',headers:{...auth(tokens.caller),'Idempotency-Key':'duet-image-message'},body:JSON.stringify({text:'see image',materials:image})});
  assert.equal(added.status,400,await added.clone().text());
 });
 await test('ambiguous push wake waits for the claim timeout before handoff',async()=>{
  const nowSec=()=>Date.now()/1000;
  await worker.seedPresence(project,'claudeduet',nowSec());
  nativeReply='timeout';
  try{
    const task=await submit('push-ambiguous-handoff',{scenario:'push_pull',objective:'Push ambiguous',materials:[],output_schema:{type:'object'}});
    const unknown=await until(async()=>{const row=await worker.taskInternals(project,task.id);return row.status==='outcome_unknown'?row:null;});
    assert.equal(unknown.provider,'grok');
    await worker.triggerAlarm();await new Promise(resolve=>setTimeout(resolve,250));
    const waiting=await worker.taskInternals(project,task.id);
    assert.equal(waiting.provider,'grok');assert.equal(waiting.status,'outcome_unknown');
    assert.ok(!(await worker.eventStatuses(project,task.id)).includes('reassigned'));
    await worker.setAssignedAt(project,task.id,nowSec()-901);
    await worker.triggerAlarm();
    const handed=await until(async()=>{const row=await worker.taskInternals(project,task.id);return row.provider==='claudeduet'?row:null;});
    assert.equal(handed.status,'running');assert.equal(handed.handle.acceptance,'poll_pending');
    assert.deepEqual(handed.fallbacks,null);
    assert.ok((await worker.eventStatuses(project,task.id)).includes('reassigned'));
  }finally{nativeReply=200;}
 });
 await test('cancel during outcome_unknown records intent and blocks handoff',async()=>{
  const nowSec=()=>Date.now()/1000;
  await worker.seedPresence(project,'claudeduet',nowSec());
  nativeReply=503;
  try{
    const task=await submit('push-cancel-unknown',{scenario:'push_pull',objective:'Cancel unknown',materials:[],output_schema:{type:'object'}});
    const unknown=await until(async()=>{const row=await worker.taskInternals(project,task.id);return row.status==='outcome_unknown'?row:null;});
    assert.equal(unknown.provider,'grok');
    const response=await request('/v1/tasks/'+task.id+'/cancel',{method:'POST',headers:auth(tokens.caller),body:'{}'});
    assert.equal((await response.json()).status,'outcome_unknown');
    await worker.setAssignedAt(project,task.id,nowSec()-901);
    await worker.triggerAlarm();await new Promise(resolve=>setTimeout(resolve,250));
    const kept=await worker.taskInternals(project,task.id);
    assert.equal(kept.provider,'grok');assert.equal(kept.status,'outcome_unknown');
    assert.ok(!(await worker.eventStatuses(project,task.id)).includes('reassigned'));
    const fallback=await rpc('tools/call',{name:'claim_task',arguments:{task_id:task.id,attempt_id:'duet-cancelled'}},tokens.duet);
    assert.ok(fallback.body.error);
  }finally{nativeReply=200;}
 });
 await test('timeout handoff clears the previous provider error',async()=>{
  const nowSec=()=>Date.now()/1000;
  await worker.seedPresence(project,'claudeduet',nowSec());
  nativeReply=503;
  try{
    const task=await submit('push-handoff-clears-error',{scenario:'push_pull',objective:'Clear handoff error',materials:[],output_schema:{type:'object'}});
    await until(async()=> (await get(task.id)).status==='outcome_unknown');
    assert.equal((await get(task.id)).error,'acceptance_unknown');
    await worker.setAssignedAt(project,task.id,nowSec()-901);
    await worker.triggerAlarm();
    const handed=await until(async()=>{const row=await worker.taskInternals(project,task.id);return row.provider==='claudeduet'?row:null;});
    assert.equal(handed.status,'running');
    assert.equal((await get(task.id)).error,null);
  }finally{nativeReply=200;}
 });
 await test('claimed push task is never handed off',async()=>{
  const nowSec=()=>Date.now()/1000;
  nativeReply=200;
  await worker.seedPresence(project,'claudeduet',nowSec());
  const task=await submit('push-claimed',{scenario:'push_pull',objective:'Push claimed',materials:[],output_schema:{type:'object'}});
  const running=await until(async()=>{const row=await worker.taskInternals(project,task.id);return row.status==='running'&&row.handle?row:null;});
  assert.equal(running.provider,'grok');
  await worker.nativeClaim(project,task.id,'grok');
  await worker.setAssignedAt(project,task.id,nowSec()-901);
  await worker.triggerAlarm();await new Promise(resolve=>setTimeout(resolve,250));
  const kept=await worker.taskInternals(project,task.id);
  assert.equal(kept.provider,'grok');assert.ok(kept.worker);
  assert.deepEqual(kept.fallbacks,[{provider:'claudeduet',model:'duet-model',reasoning_effort:'low'}]);
 });
 await test('expired outcome_unknown tasks do not exhaust active task quota',async()=>{
  const quotaProject=organizationId+'/QuotaProject',quotaId=projectId+'-quota';
  const quotaClientId=(await worker.client('http://localhost:8989/callback')).clientId;
  policy.AUTH_CLIENTS[quotaClientId]={provider:null,scopes:['tasks:read','tasks:submit'],resources:[origin+'/v1/tasks']};
  policy.PROJECT_CONTEXTS[quotaId]={organization,ownerId:organizationId,project:quotaProject,providers:['dot']};
  policy.PROJECT_POLICIES[quotaProject]={...policy.PROJECT_POLICIES[project],max_active:1};
  const quotaBindings={...policy,PROJECT_ID:quotaId,ADMISSIONS_JSON:JSON.stringify([{organization,projectId:quotaId,githubUserId:'10002',ownerId:organizationId,clientIds:[quotaClientId],providers:['dot'],scopes:['tasks:read','tasks:submit']}])};
  await mf.setOptions({cf:false,handleRuntimeStdio,workers:[{name:'personal',modules:true,script:fixture,compatibilityDate:'2026-07-30',compatibilityFlags:['global_fetch_strictly_public'],bindings:quotaBindings,kvNamespaces:{OAUTH_KV:'test-oauth'},durableObjects:{TASK_STATE:{className:stateClass,useSQLite:true}},serviceBindings:{TASK_SERVICE:{name:'personal',entrypoint:'TaskService'}},outboundService}]});
  worker=await mf.getWorker();
  await worker.policy({AUTH_CLIENTS:quotaBindings.AUTH_CLIENTS,PROJECT_CONTEXTS:quotaBindings.PROJECT_CONTEXTS,PROJECT_POLICIES:quotaBindings.PROJECT_POLICIES,ADMISSIONS_JSON:quotaBindings.ADMISSIONS_JSON});
  const quotaCaller=await mint(null,origin+'/v1/tasks',['tasks:read','tasks:submit'],quotaClientId,{projectId:quotaId,githubUserId:'10002'});
  const shortApi={...apiRequest,timeout_seconds:3};
  const unknownId=await worker.abandonAPI(quotaProject,shortApi,false);
  await until(async()=>{const r=await request('/v1/tasks/'+unknownId,{headers:auth(quotaCaller)});return (await r.json()).status==='outcome_unknown';});
  const blocked=await request('/v1/tasks',{method:'POST',headers:{...auth(quotaCaller),'Idempotency-Key':'quota-blocked'},body:JSON.stringify(shortApi)});
  assert.equal(blocked.status,409);
  await new Promise(r=>setTimeout(r,3200));
  apiReply='success';
  const admitted=await request('/v1/tasks',{method:'POST',headers:{...auth(quotaCaller),'Idempotency-Key':'quota-admitted'},body:JSON.stringify(shortApi)});
  assert.equal(admitted.status,202);
 });
 await mkdir('test-results',{recursive:true});await writeFile('test-results/native-'+organization+'.json',JSON.stringify({organization,cases,count:cases.length,realWorkerd:true,realGithub:false,realDot:false,testWebhookDeliveries:deliveries.length,externalRealRequests:0,outboundIntercepted:outbound},null,2)+'\n');
 console.log(`RESULT ${cases.length}/${cases.length} PASS; real workerd, test GitHub/webhook only`);
}finally{await mf.dispose();}
// npm test runs both organizations; the workload suite already covers both, so run it once.
if (!process.argv.includes('--pigbibi')) await import('./workload.mjs');
