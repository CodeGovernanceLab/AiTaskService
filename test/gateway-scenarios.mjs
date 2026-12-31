import {failureReason} from '../src/gateway/compat.mjs';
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
  assert.equal(sent(h).model,MODELS.scenarios.vision.primary.model);
  assert.deepEqual(sent(h).messages,messages);
  assert.equal(sent(h,1).model,MODELS.scenarios.vision.fallback.model);
  assert.deepEqual(sent(h,1).messages,parts(textPart('a'),
    {type:'image',source:{type:'base64',media_type:'image/png',data:'aGVsbG8='}},textPart('b'),
    {type:'image',source:{type:'base64',media_type:'image/jpeg',data:'YQ=='}}));
  const logs=h.logs.map(line=>JSON.parse(line));
  assert.ok(logs.every(l=>l.scenario==='vision'));
  assert.equal(logs.at(-1).fallback,true);
  assert.ok(!h.logs.join('').includes('aGVsbG8='));
  const u=await h.gw.exportUsage('2026-12');
  assert.deepEqual(u.callers[0].scenarios.vision,{requests:1,cost_usd:44/1e6});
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
    await h.gw.fetch(chatReq({...body,model:'quality_text'}),ENV,BINDING);// Anthropic, then OpenAI
    await h.gw.fetch(chatReq(body),ENV,BINDING);// Anthropic, then Gemini
    assert.deepEqual(h.calls.map(c=>new URL(c.url).hostname.split('.').at(-2)),['anthropic','openai','anthropic','googleapis']);
    assert.deepEqual(sent(h,1).response_format,response_format);
    assert.deepEqual(sent(h,3).response_format,response_format);
    // The schema and the effort share output_config; neither may drop the other.
    const {format,effort}=sent(h).output_config;
    assert.equal(effort,MODELS.scenarios.quality_text.primary.effort);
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
  const u=await h.gw.exportUsage('2026-12'),hop=MODELS.scenarios.cheap_text.primary;
  const cheap=Math.ceil(7*hop.price_in+3*hop.price_out);
  assert.deepEqual(u.callers[0].scenarios,{cheap_text:{requests:1,cost_usd:cheap/1e6},quality_text:{requests:1,cost_usd:44/1e6}});
  assert.equal(u.total_usd,(cheap+44)/1e6);
});

test('response: names the vendor and model that answered, including after fallback',async()=>{
  const h=harness({fetchImpl:async url=>url.includes('anthropic')?new Response('',{status:500}):ok()});
  const res=await h.gw.fetch(chatReq({...msg,model:'quality_text'}),ENV,BINDING),r=await res.json();
  assert.equal(r.model,'quality_text');
  // AgentOps accepts a second review only with these headers.
  for(const [name,value] of Object.entries(r.gateway))assert.equal(res.headers.get(`x-gateway-${name}`),String(value));
  assert.deepEqual(r.gateway,{vendor:MODELS.scenarios.quality_text.fallback.vendor,model:MODELS.scenarios.quality_text.fallback.model,fallback:true});
});

// Production has no second coding hop; the streaming fallback path is still supported.
const withCodingFallback=()=>{
  const models=clone(MODELS);
  models.scenarios.coding_agent.fallback={vendor:'gemini',model:'gemini-helium',price_in:1.5,price_out:7.5,capabilities:['text','json','tools','stream']};
  return models;
};

test('transcript_index: only its own vendor sees the text, also when it is down',async()=>{
  const registryJson=registryWith();
  registryJson.callers[0].scenarios=['transcript_index'];
  const env={...ENV,SILICONFLOW_API_KEY:'sk-synthetic'};
  const ask=h=>h.gw.fetch(chatReq({...msg,model:'transcript_index',response_format:{type:'json_object'}}),env,BINDING);
  const up=harness({registryJson,fetchImpl:async()=>ok()});
  assert.equal((await ask(up)).status,200);
  assert.equal(up.calls[0].url,'https://api.siliconflow.cn/v1/chat/completions');
  assert.equal(sent(up).model,'Qwen/Qwen2.5-7B-Instruct');
  assert.deepEqual(sent(up).response_format,{type:'json_object'});
  const down=harness({registryJson,fetchImpl:async()=>new Response('',{status:503})});
  assert.ok((await ask(down)).status>=500);
  assert.ok(down.calls.every(c=>new URL(c.url).hostname==='api.siliconflow.cn'));
});

test('captcha: the free quota first, the paid key after it, also when the monthly budget is used up',async()=>{
  const registryJson=registryWith();
  registryJson.callers[0].scenarios=['captcha'];
  const env={...ENV,GEMINI_FREE_API_KEY:'free-synthetic'},messages=parts(textPart('read it'),png);
  const ask=(h,e=env)=>h.gw.fetch(chatReq({...msg,model:'captcha',messages}),e,BINDING);
  const keys=h=>h.calls.map(c=>c.init.headers.authorization);
  const paid=`Bearer ${ENV.GEMINI_API_KEY}`,free='Bearer free-synthetic';
  const isFree=init=>init.headers.authorization===free;

  const up=harness({registryJson,fetchImpl:async()=>ok()});
  assert.equal((await ask(up)).headers.get('x-gateway-vendor'),'gemini_free');
  assert.deepEqual(keys(up),[free]);

  // Quota used up: this call and the next one use the paid key, and only the first asks the free one.
  const full=harness({registryJson,fetchImpl:async(url,init)=>isFree(init)?new Response('{"error":{"message":"quota"}}',{status:429}):ok()});
  for(let i=0;i<2;i++)assert.equal((await ask(full)).headers.get('x-gateway-vendor'),'gemini');
  assert.deepEqual(keys(full),[free,paid,paid]);

  // Before the free key is stored, the paid one answers.
  const unset=harness({registryJson,fetchImpl:async()=>ok()});
  assert.equal((await ask(unset,ENV)).status,200);
  assert.deepEqual(keys(unset),[paid]);

  const poor=clone(registryJson);poor.callers[0].limits.monthly_cost_usd=0.000001;
  const spent=harness({registryJson:poor,fetchImpl:async()=>ok()});
  assert.equal((await ask(spent)).status,200);
  assert.deepEqual(keys(spent),[free]);
});

test('registry: the free Google key serves captcha only',async()=>{
  const models=clone(MODELS);
  models.scenarios.vision.fallback={...models.scenarios.captcha.primary};
  await assert.rejects(loadRegistry({registry:registryWith(),schema:SCHEMA,models}),RegistryError);
});

test('coding_agent: an exhausted subscription is reported as rate limited and costs nothing elsewhere',async()=>{
  const registryJson=registryWith();
  registryJson.callers[0].scenarios=['coding_agent'];
  let status;
  const h=harness({registryJson,fetchImpl:async()=>new Response('{"error":{"message":"usage limit reached"}}',{status})});
  for(status of [429,429,402]){// the only vendor is still tried during its cooldown, so work resumes by itself
    const res=await h.gw.fetch(chatReq({model:'coding_agent',messages:toolTurn,tools:TOOLS,stream:true,max_tokens:100}),ENV,BINDING);
    assert.equal(res.status,503);
    assert.deepEqual((await res.json()).error,{type:'upstream_rate_limited',
      attempts:[{vendor:'opencode_go',model:'glm-5.3',kind:'rate_limited',status,reason:'quota'}]});
  }
  assert.ok(h.calls.every(c=>c.url.includes('opencode.ai')));
  assert.equal((await h.gw.exportUsage('2026-12')).total_usd,0);
});

function sseResponse(chunks){
  const enc=new TextEncoder();
  return new Response(new ReadableStream({
    start(c){for(const s of chunks)c.enqueue(enc.encode(s));c.close();}
  }),{status:200,headers:{'content-type':'text/event-stream'}});
}

test('coding_agent: OpenCode gets a stable session and our own user agent; signatures reach only Gemini',async()=>{
  const registryJson=registryWith();
  registryJson.callers[0].scenarios=['coding_agent'];
  const h=harness({registryJson,models:withCodingFallback(),fetchImpl:async url=>url.includes('opencode.ai')
    ?new Response('{"error":{"type":"MissingSessionID","message":"SECRET PROMPT"}}',{status:400})
    :new Response('{"error":{"message":"Function call is missing a thought_signature. SECRET PROMPT"}}',{status:400})});
  const call={id:'c1',type:'function',function:{name:'f',arguments:'{}'}};
  const signed={...call,id:'c0',extra_content:{google:{thought_signature:'real'}}};
  const talk=(first,n)=>[{role:'user',content:first},{role:'assistant',content:null,tool_calls:[signed]},{role:'tool',tool_call_id:'c0',content:'x'},
    ...Array.from({length:n},()=>[{role:'assistant',content:null,tool_calls:[call,{...call,id:'c2'}]},{role:'tool',tool_call_id:'c1',content:'x'},{role:'tool',tool_call_id:'c2',content:'x'}]).flat()];
  const ask=messages=>h.gw.fetch(chatReq({model:'coding_agent',messages,tools:TOOLS,stream:true,max_tokens:64}),ENV,BINDING);
  const res=await ask(talk('fix PR 1',1));
  const body=await res.json();
  assert.deepEqual(body.error.attempts.map(a=>[a.vendor,a.status,a.reason]),[['opencode_go',400,'session'],['gemini',400,'signature']]);
  assert.ok(![JSON.stringify(body),...h.logs].join().includes('SECRET'));
  await ask(talk('fix PR 1',2));await ask(talk('fix PR 2',1));
  const go=h.calls.filter(c=>c.url.includes('opencode.ai')),gem=h.calls.filter(c=>!c.url.includes('opencode.ai'));
  const ids=go.map(c=>c.init.headers['x-opencode-session']);
  assert.match(ids[0],/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  assert.equal(ids[0],ids[1]);assert.notEqual(ids[0],ids[2]);
  assert.match(go[0].init.headers['user-agent'],/^cgl-ai-gateway\//);
  assert.ok(!go[0].init.body.includes('extra_content'));
  assert.equal(gem[0].init.headers['x-opencode-session'],undefined);
  const steps=JSON.parse(gem[0].init.body).messages.filter(m=>m.tool_calls).map(m=>m.tool_calls.map(c=>c.extra_content?.google.thought_signature));
  assert.deepEqual(steps,[['real'],['skip_thought_signature_validator',undefined]]);
});

test('failure reason: reads a bounded prefix of an error body and never waits for its end',async()=>{
  let cancelled=0,pulls=0;
  const open=first=>new Response(new ReadableStream({
    start(c){if(first)c.enqueue(new TextEncoder().encode(first));},
    pull(){pulls++;return new Promise(()=>{});},cancel(){cancelled++;}}),{status:400});
  const limits={maxBytes:4096,timeoutMs:20};
  assert.equal(await failureReason(open('usage limit reached'),limits),'quota');
  assert.equal(await failureReason(open(''),limits),'other');
  const endless=new Response(new ReadableStream({pull(c){pulls++;c.enqueue(new Uint8Array(1024).fill(120));},cancel(){cancelled++;}}),{status:500});
  pulls=0;
  assert.equal(await failureReason(endless,{maxBytes:4096,timeoutMs:5000}),'other');
  assert.ok(pulls<=8,`${pulls} chunks read`);
  assert.equal(cancelled,3);
  assert.equal(await failureReason(new Response(null,{status:500})),'other');
});

test('stream: coding_agent streams SSE from opencode_go and settles exact usage',async()=>{
  const registryJson=registryWith();
  registryJson.callers[0].scenarios=['coding_agent'];
  const h=harness({registryJson,fetchImpl:async()=>sseResponse([
    'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"hel"}}]}\n\n',
    'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"lo"}}],"usage":{"prompt_tokens":120,"completion_tokens":30}}\n\n',
    'data: [DONE]\n\n',
  ])});
  const res=await h.gw.fetch(chatReq({model:'coding_agent',messages:[{role:'developer',content:'fix'},{role:'user',content:'hi'}],stream:true,max_completion_tokens:256}),ENV,BINDING);
  assert.equal(res.status,200);
  assert.equal(res.headers.get('x-gateway-vendor'),'opencode_go');
  assert.equal(res.headers.get('x-gateway-model'),'glm-5.3');
  assert.equal(res.headers.get('x-gateway-fallback'),'false');
  const text=await res.text();
  assert.ok(text.includes('"content":"hel"')&&text.includes('[DONE]'));
  assert.equal(sent(h).stream,true);
  assert.deepEqual(sent(h).stream_options,{include_usage:true});
  assert.equal(sent(h).max_tokens,256);
  const log=JSON.parse(h.logs.at(-1));
  assert.equal(log.tokens_in,120);assert.equal(log.tokens_out,30);assert.equal(log.cost_usd,0);
});

test('stream: coding_agent fails over to gemini SSE when opencode_go returns 402/429 and settles real cost',async()=>{
  const registryJson=registryWith();
  registryJson.callers[0].scenarios=['coding_agent'];
  const h=harness({registryJson,models:withCodingFallback(),fetchImpl:async url=>url.includes('opencode.ai')
    ?new Response('quota paused',{status:402})
    :sseResponse(['data: {"id":"g1","choices":[{"index":0,"delta":{"content":"ok"}}]}\n\n',
      'data: {"id":"g1","choices":[],"usage":{"prompt_tokens":100,"completion_tokens":20}}\n\n','data: [DONE]\n\n'])});
  const res=await h.gw.fetch(chatReq({model:'coding_agent',messages:toolTurn,tools:TOOLS,stream:true,max_tokens:100}),ENV,BINDING);
  assert.equal(res.status,200);
  assert.equal(res.headers.get('x-gateway-vendor'),'gemini');
  assert.equal(res.headers.get('x-gateway-fallback'),'true');
  const text=await res.text();
  assert.ok(text.includes('"content":"ok"'));
  const u=await h.gw.exportUsage('2026-12');
  const {price_in,price_out}=withCodingFallback().scenarios.coding_agent.fallback;
  assert.deepEqual(u.callers[0].scenarios.coding_agent,{requests:1,cost_usd:(100*price_in+20*price_out)/1e6});
  const down=await h.ledgerFor(UPSTREAM_STATE).upstream({now:T0});
  assert.ok(down.opencode_go);
});

test('stream: non-streaming scenarios reject stream:true before any reservation',async()=>{
  const h=harness({fetchImpl:async()=>ok()});
  const res=await h.gw.fetch(chatReq({...msg,model:'cheap_text',stream:true}),ENV,BINDING);
  assert.equal(res.status,400);
  assert.equal((await res.json()).error.type,'bad_request');
  assert.equal(h.ledgers.size,0);
});

test('stream: cancelled mid-stream retains conservative reserved cost',async()=>{
  const registryJson=registryWith();
  registryJson.callers[0].scenarios=['coding_agent'];
  const h=harness({registryJson,models:withCodingFallback(),fetchImpl:async url=>url.includes('opencode.ai')
    ?new Response('paused',{status:429})
    :new Response(new ReadableStream({
      start(c){c.enqueue(new TextEncoder().encode('data: {"id":"g1","choices":[{"index":0,"delta":{"content":"hi"}}]}\n\n'));}
    }),{status:200})});
  const res=await h.gw.fetch(chatReq({model:'coding_agent',messages:[{role:'user',content:'hi'}],stream:true,max_tokens:100}),ENV,BINDING);
  assert.equal(res.status,200);
  const reader=res.body.getReader();
  const first=await reader.read();
  assert.equal(first.done,false);
  await reader.cancel();
  const u=await h.gw.exportUsage('2026-12');
  assert.ok(u.callers[0].scenarios.coding_agent.cost_usd>0);
});

test('effort: OpenAI-compatible hops get reasoning_effort and thinking room, and no temperature',async()=>{
  const registryJson=registryWith();registryJson.callers[0].scenarios=['vision'];
  const h=harness({registryJson,fetchImpl:async()=>ok()});
  await h.gw.fetch(chatReq({...msg,model:'vision',max_tokens:20,temperature:0}),ENV,BINDING);
  const hop=MODELS.scenarios.vision.primary,body=sent(h);
  assert.deepEqual([body.reasoning_effort,body.max_tokens,body.temperature],[hop.effort,20+hop.thinking_tokens,undefined]);
});

test('summary: DeepSeek answers without thinking and Haiku takes over when it cannot',async()=>{
  const registryJson=registryWith();registryJson.callers[0].scenarios=['summary'];
  let down=false;
  const h=harness({registryJson,fetchImpl:async url=>url.includes('anthropic')?anthropicText('x'):down?new Response('',{status:402}):ok()});
  const ask=async env=>(await (await h.gw.fetch(chatReq({...msg,model:'summary',temperature:0.1}),env,BINDING)).json()).gateway.vendor;
  const env={...ENV,DEEPSEEK_API_KEY:'k'};
  assert.equal(await ask(env),'deepseek');
  assert.deepEqual([sent(h).thinking,sent(h).temperature],[{type:'disabled'},0.1]);
  assert.equal(await ask({...ENV,DEEPSEEK_API_KEY:undefined}),'anthropic');
  down=true;
  assert.equal(await ask(env),'anthropic');
});
