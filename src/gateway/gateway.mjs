import {activeCaller,byBinding,loadRegistry} from './registry.mjs';
import {isOutage} from './ledger.mjs';
import {effectiveScope,signToken,verifyToken} from './token.mjs';
import {authorizeOidc,verifyGithubOidc} from './oidc.mjs';
import {logEvent} from './log.mjs';
import {callVendor,callVendorStream,outputTokens,scanSseUsage,UpstreamError} from './upstream.mjs';
import {conversationId} from './compat.mjs';
import {estimateInput,validRequest} from './request.mjs';

const JSON_HEADERS={'content-type':'application/json'};
const reply=(status,body,headers={})=>new Response(JSON.stringify(body),{status,headers:{...JSON_HEADERS,...headers}});
// Which hop answered. Callers that need two distinct vendors verify it from these headers.
const hopHeaders=(hop,fallback)=>({'x-gateway-vendor':hop.vendor,'x-gateway-model':hop.model,'x-gateway-fallback':String(fallback)});
const err=(status,type,extra={})=>reply(status,{error:{type,...extra}});
const bearer=r=>{const m=/^Bearer (\S+)$/.exec(r.headers.get('authorization')??'');return m?m[1]:null;};
const hopsOf=route=>[route.primary,route.fallback].filter(Boolean);
const micro=(tokensIn,tokensOut,hop)=>Math.ceil(tokensIn*hop.price_in+tokensOut*hop.price_out);
const caps=limits=>({dailyCap:limits.daily_requests,monthlyCapMicro:Math.round(limits.monthly_cost_usd*1e6)});
export const UPSTREAM_STATE='upstream-state';

async function mint(request,env,reg,{getJwks,now,log}){
  const jwt=bearer(request);
  if(!jwt)return err(401,'invalid_token');
  let entry;
  try{
    const claims=await verifyGithubOidc(jwt,{jwks:await getJwks(),audience:env.GATEWAY_AUDIENCE??'ai-gateway',now:now()});
    entry=authorizeOidc(claims,reg);
  }catch(e){
    const status=e.name==='OidcError'?403:502;
    const type=status===403?'caller_not_registered':'upstream_unavailable';
    log({event:'token',status,error_type:type});
    return err(status,type);
  }
  const keys=JSON.parse(env.GATEWAY_SIGNING_KEYS??'{}');
  const t=await signToken({sub:entry.id,scn:entry.scenarios},{keys,activeKid:env.GATEWAY_ACTIVE_KID},now());
  log({event:'token',caller:entry.id,scenarios:entry.scenarios.join(','),status:200});
  return reply(200,t);
}

const encBytes=new TextEncoder();
function secretMatches(provided,expected){
  if(typeof provided!=='string'||typeof expected!=='string'||expected.length<32)return false;
  const a=encBytes.encode(provided),b=encBytes.encode(expected);
  if(a.length!==b.length)return false;
  let diff=0;
  for(let i=0;i<a.length;i++)diff|=a[i]^b[i];
  return diff===0;
}

async function mintMachine(request,env,reg,{now,log}){
  const callerId=String(request.headers.get('x-caller-id')??'').trim();
  const provided=bearer(request);
  if(!callerId||!provided)return err(401,'invalid_token');
  const entry=activeCaller(reg,callerId);
  if(!entry||entry.auth?.type!=='machine_secret'){
    log({event:'token_machine',caller:callerId,status:403,error_type:'caller_not_registered'});
    return err(403,'caller_not_registered');
  }
  const expected=env?.[entry.auth.secret_env];
  if(!secretMatches(provided,expected)){
    log({event:'token_machine',caller:entry.id,status:401,error_type:'invalid_token'});
    return err(401,'invalid_token');
  }
  const keys=JSON.parse(env.GATEWAY_SIGNING_KEYS??'{}');
  const t=await signToken({sub:entry.id,scn:entry.scenarios},{keys,activeKid:env.GATEWAY_ACTIVE_KID},now());
  log({event:'token_machine',caller:entry.id,scenarios:entry.scenarios.join(','),status:200});
  return reply(200,t);
}

async function authenticate(request,env,reg,identity,now){
  if(identity){
    const entry=byBinding(reg,identity.binding);
    return entry?{entry,scope:entry.scenarios}:{error:'caller_not_registered',res:err(403,'caller_not_registered')};
  }
  const tok=bearer(request);
  if(!tok)return {error:'invalid_token',res:err(401,'invalid_token')};
  const claims=await verifyToken(tok,{keys:JSON.parse(env.GATEWAY_SIGNING_KEYS??'{}')},now());
  if(!claims)return {error:'invalid_token',res:err(401,'invalid_token')};
  const entry=activeCaller(reg,claims.sub);
  if(!entry)return {error:'caller_not_registered',res:err(403,'caller_not_registered')};
  const scope=effectiveScope(claims,entry);
  return scope?{entry,scope}:{error:'policy_denied',res:err(403,'policy_denied')};
}

async function quota({entry,scope},{models,ledgerFor,now,log}){
  const rem=await ledgerFor(entry.id).remaining({...caps(entry.limits),now:now()});
  const down=await ledgerFor(UPSTREAM_STATE).upstream({now:now()});
  // A run must not be skipped for an outage of two minutes, so only refusals make a scenario unusable.
  const byScenario={};
  for(const name of scope){
    byScenario[name]=hopsOf(models.scenarios[name]).some(h=>!down[h.vendor]||isOutage(down[h.vendor].status));
  }
  const usable=Object.values(byScenario).some(Boolean);
  log({event:'quota',caller:entry.id,scenarios:scope.join(','),status:200});
  return reply(200,{
    caller:entry.id,scenarios:scope,daily_requests_remaining:rem.daily_requests,
    monthly_budget_remaining_usd:rem.monthly_micro/1e6,
    upstream:{usable,by_scenario:byScenario,degraded_vendors:Object.keys(down)},
    sufficient:rem.daily_requests>0&&rem.monthly_micro>0&&usable
  });
}

// Cost per caller, for the weekly report and the router's allowance warning.
// Only a caller registered with `usage_report` may read it.
async function weeklyUsage({entry},reg,{ledgerFor,now,log}){
  if(entry.usage_report!==true){
    log({event:'usage',caller:entry.id,status:403,error_type:'policy_denied'});
    return err(403,'policy_denied');
  }
  const at=now(),day=i=>new Date(at-i*86400000).toISOString().slice(0,10),callers=[];
  for(const c of reg.all.filter(c=>c.managed)){
    callers.push({caller:c.id,...await ledgerFor(c.id).exportWeek(at),month_limit_usd:c.limits.monthly_cost_usd});
  }
  const total=key=>callers.reduce((sum,c)=>sum+c[key],0);
  log({event:'usage',caller:entry.id,status:200});
  return reply(200,{from:day(7),to:day(1),total_usd:total('cost_usd'),previous_total_usd:total('previous_cost_usd'),callers});
}

async function attempt({id,hop,body,env,ledger,reserved,fields,session},{ledgerFor,models,fetchImpl,log,now}){
  const upstream=ledgerFor(UPSTREAM_STATE);
  let out;
  try{
    out=await callVendor(models.vendors[hop.vendor],hop,body,env,{fetchImpl,session});
  }catch(e){
    const kind=e instanceof UpstreamError?e.kind:'unknown_usage';
    const actual=e?.usage?micro(e.usage.tokens_in,e.usage.tokens_out,hop):kind==='unknown_usage'?null:0;
    await ledger.settle({id,actual,now:now()});
    if([401,402,429].includes(e.status)||isOutage(e.status))await upstream.noteUpstream({vendor:hop.vendor,status:e.status,now:now()});
    const error_type=kind==='rate_limited'?'upstream_rate_limited':'upstream_unavailable';
    const reason=e.reason||undefined;
    log({...fields,status:e.status??0,error_type,reason});
    return {error_type,kind,status:e.status??0,reason};
  }
  const known=out.tokens_in!==null&&out.tokens_out!==null;
  const actual=known?micro(out.tokens_in,out.tokens_out,hop):null;
  await ledger.settle({id,actual,now:now()});
  await upstream.noteUpstream({vendor:hop.vendor,ok:true,now:now()});
  return {out,cost:actual??reserved};
}

async function attemptStream({id,hop,body,env,ledger,reserved,fields,started,session},{ledgerFor,models,fetchImpl,log,now}){
  const upstream=ledgerFor(UPSTREAM_STATE);
  let streamRes;
  try{
    streamRes=await callVendorStream(models.vendors[hop.vendor],hop,body,env,{fetchImpl,session});
  }catch(e){
    const kind=e instanceof UpstreamError?e.kind:'unknown_usage';
    const actual=kind==='unknown_usage'?null:0;
    await ledger.settle({id,actual,now:now()});
    if([401,402,429].includes(e.status)||isOutage(e.status))await upstream.noteUpstream({vendor:hop.vendor,status:e.status,now:now()});
    const error_type=kind==='rate_limited'?'upstream_rate_limited':'upstream_unavailable';
    const reason=e.reason||undefined;
    log({...fields,status:e.status??0,error_type,reason});
    return {error_type,kind,status:e.status??0,reason};
  }
  const reader=streamRes.body.getReader();
  const decoder=new TextDecoder();
  const sse={buf:'',usage:null};
  let settled=false;
  const finish=async(aborted)=>{
    if(settled)return;
    settled=true;
    if(!aborted)scanSseUsage(decoder.decode()+'\n',sse);
    const u=aborted?null:sse.usage;
    const actual=u?micro(u.tokens_in,u.tokens_out,hop):null;
    await ledger.settle({id,actual,now:now()});
    if(!aborted)await upstream.noteUpstream({vendor:hop.vendor,ok:true,now:now()});
    log({...fields,tokens_in:u?.tokens_in??null,tokens_out:u?.tokens_out??null,cost_usd:(actual??reserved)/1e6,status:200,latency_ms:now()-started});
  };
  const readable=new ReadableStream({
    async pull(controller){
      try{
        const {done,value}=await reader.read();
        if(done){await finish(false);controller.close();return;}
        scanSseUsage(decoder.decode(value,{stream:true}),sse);
        controller.enqueue(value);
      }catch(e){
        await finish(true);
        controller.error(e);
      }
    },
    async cancel(){
      try{await reader.cancel();}catch{}
      await finish(true);
    },
  });
  return {response:new Response(readable,{status:200,headers:{
    'content-type':'text/event-stream; charset=utf-8',
    'cache-control':'no-cache',
    ...hopHeaders(hop,fields.fallback),
  }})};
}

async function chat(request,env,{entry,scope},deps){
  const {now,log,models,ledgerFor}=deps;
  const started=now(),rid=crypto.randomUUID();
  const base={event:'chat',caller:entry.id,request_id:rid};
  const fail=(status,type,extra)=>{
    log({...base,status,error_type:type,latency_ms:now()-started});
    return err(status,type,extra);
  };
  let body;
  try{body=await request.json();}catch{return fail(400,'bad_request');}
  if(!scope.includes(body?.model))return fail(403,'policy_denied');
  base.scenario=body.model;
  const route=models.scenarios[body.model];
  if(body.max_tokens===undefined&&body.max_completion_tokens!==undefined)body.max_tokens=body.max_completion_tokens;
  if(body.max_tokens===undefined)body.max_tokens=entry.limits.max_tokens;
  if(!validRequest(body,route.capabilities))return fail(400,'bad_request');
  if(body.max_tokens>entry.limits.max_tokens)return fail(403,'policy_denied');

  const inTokens=estimateInput(body),ledger=ledgerFor(entry.id);
  let effectiveScenario=body.model,downgradedFrom=null;
  if(body.model==='quality_text'&&scope.includes('cheap_text')&&entry.limits.monthly_cost_usd>0){
    const hasImages=body.messages.some(m=>Array.isArray(m.content)&&m.content.some(p=>p?.type==='image_url'));
    if(!hasImages){
      const rem=await ledger.remaining({...caps(entry.limits),now:now()});
      const monthlyCap=Math.round(entry.limits.monthly_cost_usd*1e6);
      if(rem.monthly_micro>0&&rem.monthly_micro<=Math.floor(monthlyCap*0.2)){
        effectiveScenario='cheap_text';
        downgradedFrom='quality_text';
      }
    }
  }
  const effectiveRoute=models.scenarios[effectiveScenario];
  // A vendor that just refused our credential or quota, or was down, is skipped for the cooldown, unless it is the only one left.
  const hops=hopsOf(effectiveRoute),down=await ledgerFor(UPSTREAM_STATE).upstream({now:now()});
  const needsSession=hops.some(h=>Boolean(models.vendors[h.vendor]?.session_header));
  const session=needsSession
    ?await conversationId(JSON.parse(env.GATEWAY_SIGNING_KEYS)[env.GATEWAY_ACTIVE_KID],entry.id,body.messages)
    :null;
  const anyUp=hops.some(h=>!down[h.vendor]),attempts=[];
  let rateLimitedOnly=true,counted=false;
  const failed=({error_type,kind,status,reason},hop)=>{
    if(error_type!=='upstream_rate_limited')rateLimitedOnly=false;
    attempts.push({vendor:hop.vendor,model:hop.model,kind,status,...(reason?{reason}:{})});
  };
  for(const [i,hop] of hops.entries()){
    if(anyUp&&down[hop.vendor]){
      attempts.push({vendor:hop.vendor,model:hop.model,kind:'cooldown',status:down[hop.vendor].status});
      continue;
    }
    const id=`${rid}:${i}`,reserved=micro(inTokens,outputTokens(body,hop),hop);
    const r=await ledger.reserve({id,scenario:effectiveScenario,cost:reserved,counted,...caps(entry.limits),now:now()});
    if(!r.ok)return fail(429,'quota_exhausted',{scope:r.scope});
    counted=true;
    const fields={...base,scenario:effectiveScenario,vendor:hop.vendor,model:hop.model,fallback:i>0,...(downgradedFrom?{downgraded_from:downgradedFrom}:{})};
    if(body.stream){
      const result=await attemptStream({id,hop,body,env,ledger,reserved,fields,started,session},deps);
      if(result.response)return result.response;
      failed(result,hop);
      continue;
    }
    const result=await attempt({id,hop,body,env,ledger,reserved,fields,session},deps),{out,cost}=result;
    if(out){
      log({...fields,tokens_in:out.tokens_in,tokens_out:out.tokens_out,cost_usd:cost/1e6,status:200,latency_ms:now()-started});
      const gwMeta={vendor:hop.vendor,model:hop.model,fallback:i>0,...(downgradedFrom?{downgraded_from:downgradedFrom}:{})};
      return reply(200,{...out.response,model:effectiveScenario,gateway:gwMeta},hopHeaders(hop,i>0));
    }
    failed(result,hop);
  }
  // Status codes only: an upstream message can echo the prompt.
  return rateLimitedOnly?fail(503,'upstream_rate_limited',{attempts}):fail(502,'upstream_unavailable',{attempts});
}

export function createGateway(options){
  const deps={...options,now:options.now??Date.now,log:f=>logEvent(options.logSink,f)};
  let ready;
  const init=()=>ready??=loadRegistry({registry:deps.registryJson,schema:deps.schema,models:deps.models});
  return {
    // Only the dedicated service-binding entrypoint supplies identity.
    async fetch(request,env,identity=null){
      let reg;
      try{reg=await init();}catch{deps.log({event:'init',status:503,error_type:'registry_invalid'});return err(503,'gateway_misconfigured');}
      const {pathname}=new URL(request.url),m=request.method;
      if(pathname==='/v1/token')return m==='POST'&&!identity?mint(request,env,reg,deps):err(405,'method_not_allowed');
      if(pathname==='/v1/token/machine')return m==='POST'&&!identity?mintMachine(request,env,reg,deps):err(405,'method_not_allowed');
      const method={'/v1/quota':'GET','/v1/usage':'GET','/v1/chat/completions':'POST'}[pathname];
      if(!method)return err(404,'not_found');
      if(m!==method)return err(405,'method_not_allowed');
      const auth=await authenticate(request,env,reg,identity,deps.now);
      if(auth.res){deps.log({event:'auth',status:auth.res.status,error_type:auth.error});return auth.res;}
      if(pathname==='/v1/usage')return weeklyUsage(auth,reg,deps);
      return pathname==='/v1/quota'?quota(auth,deps):chat(request,env,auth,deps);
    },
    async exportUsage(month){
      const reg=await init(),rows=[];
      for(const c of reg.all.filter(c=>c.managed)){
        const u=await deps.ledgerFor(c.id).exportMonth(month,deps.now());
        rows.push({caller:c.id,...u});
      }
      return {month,total_usd:rows.reduce((a,r)=>a+r.cost_usd,0),callers:rows};
    }
  };
}
