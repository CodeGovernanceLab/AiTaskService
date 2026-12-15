import {activeCaller,byBinding,loadRegistry} from './registry.mjs';
import {effectiveScope,signToken,verifyToken} from './token.mjs';
import {authorizeOidc,verifyGithubOidc} from './oidc.mjs';
import {logEvent} from './log.mjs';
import {callVendor,UpstreamError,validMessages,validTools} from './upstream.mjs';

const JSON_HEADERS={'content-type':'application/json'};
const reply=(status,body)=>new Response(JSON.stringify(body),{status,headers:JSON_HEADERS});
const err=(status,type,extra={})=>reply(status,{error:{type,...extra}});
const bearer=r=>{const m=/^Bearer (\S+)$/.exec(r.headers.get('authorization')??'');return m?m[1]:null;};
const hopsOf=a=>[a.primary,a.fallback].filter(Boolean);
const micro=(tokensIn,tokensOut,hop)=>Math.ceil(tokensIn*hop.price_in+tokensOut*hop.price_out);// $/MTok == micro-USD/token
export const UPSTREAM_STATE='upstream-state';

// deps: {registryJson, schema, models, ledgerFor(name), getJwks(), fetchImpl, now(), logSink}
export function createGateway(deps){
  let ready;
  const init=()=>ready??=loadRegistry({registry:deps.registryJson,schema:deps.schema,models:deps.models});
  const now=()=>(deps.now?deps.now():Date.now());
  const log=f=>logEvent(deps.logSink,f);

  async function mint(request,env,reg){
    const jwt=bearer(request);if(!jwt)return err(401,'invalid_token');
    let entry;
    try{
      const claims=await verifyGithubOidc(jwt,{jwks:await deps.getJwks(),audience:env.GATEWAY_AUDIENCE??'ai-gateway',now:now()});
      entry=authorizeOidc(claims,reg);
    }catch(e){
      log({event:'token',status:403,error_type:e.name==='OidcError'?'caller_not_registered':'upstream_unavailable'});
      return e.name==='OidcError'?err(403,'caller_not_registered'):err(502,'upstream_unavailable');
    }
    const keys=JSON.parse(env.GATEWAY_SIGNING_KEYS??'{}');
    const t=await signToken({sub:entry.id,cls:entry.class,models:entry.models},{keys,activeKid:env.GATEWAY_ACTIVE_KID},now());
    log({event:'token',caller:entry.id,class:entry.class,status:200});
    return reply(200,t);
  }

  function authenticate(request,env,reg,identity){
    if(identity){// service binding: no bearer; the entrypoint identity IS the caller
      const entry=byBinding(reg,identity.binding);
      return entry?{entry,scope:{class:entry.class,models:entry.models}}:{res:err(403,'caller_not_registered')};
    }
    const tok=bearer(request);if(!tok)return {res:err(401,'invalid_token')};
    return verifyToken(tok,{keys:JSON.parse(env.GATEWAY_SIGNING_KEYS??'{}')},now()).then(claims=>{
      if(!claims)return {res:err(401,'invalid_token')};
      const entry=activeCaller(reg,claims.sub);
      if(!entry)return {res:err(403,'caller_not_registered')};
      const scope=effectiveScope(claims,entry);
      return scope?{entry,scope}:{res:err(403,'policy_denied')};
    });
  }

  async function quota({entry,scope}){
    const cap=entry.limits,ledger=deps.ledgerFor(entry.id);
    const rem=await ledger.remaining({dailyCap:cap.daily_requests,monthlyCapMicro:Math.round(cap.monthly_cost_usd*1e6),now:now()});
    const down=await deps.ledgerFor(UPSTREAM_STATE).upstream({now:now()});
    const cls=deps.models.classes[entry.class];
    const usable=scope.models.some(a=>hopsOf(cls.aliases[a]).some(h=>!down[h.vendor]));
    const out={caller:entry.id,class:entry.class,daily_requests_remaining:rem.daily_requests,monthly_budget_remaining_usd:rem.monthly_micro/1e6,
      upstream:{usable,degraded_vendors:Object.keys(down)},sufficient:rem.daily_requests>0&&rem.monthly_micro>0&&usable};
    log({event:'quota',caller:entry.id,class:entry.class,status:200});
    return reply(200,out);
  }

  async function chat(request,env,{entry,scope}){
    const started=now(),rid=crypto.randomUUID();
    const base={caller:entry.id,class:entry.class,request_id:rid};
    const fail=(status,type,extra)=>{log({...base,event:'chat',status,error_type:type,latency_ms:now()-started});return err(status,type,extra);};
    let raw,body;
    try{raw=await request.text();body=JSON.parse(raw);}catch{return fail(400,'bad_request');}
    const alias=body?.model;
    if(typeof alias!=='string'||!scope.models.includes(alias))return fail(403,'policy_denied');
    if(body.stream)return fail(400,'bad_request');
    if(!validMessages(body.messages)||!validTools(body))return fail(400,'bad_request');
    const maxTokens=body.max_tokens===undefined?entry.limits.max_tokens:body.max_tokens;
    if(!Number.isInteger(maxTokens)||maxTokens<1)return fail(400,'bad_request');
    if(maxTokens>entry.limits.max_tokens)return fail(403,'policy_denied');
    body={...body,max_tokens:maxTokens};
    const inTokens=new TextEncoder().encode(raw).length;// bytes >= tokens: safe upper bound
    const ledger=deps.ledgerFor(entry.id),upstreamState=deps.ledgerFor(UPSTREAM_STATE);
    const capMicro=Math.round(entry.limits.monthly_cost_usd*1e6);
    let sawOther=false,attempts=0;
    for(const [i,hop] of hopsOf(deps.models.classes[entry.class].aliases[alias]).entries()){
      const id=`${rid}:${i}`;
      const r=await ledger.reserve({id,cost:micro(inTokens,maxTokens,hop),dailyCap:entry.limits.daily_requests,monthlyCapMicro:capMicro,now:now()});
      if(!r.ok)return fail(429,'quota_exhausted',{scope:r.scope});
      attempts++;
      const vendor=deps.models.vendors[hop.vendor];
      try{
        const out=await callVendor(vendor,hop,{...body,model:hop.model},env,{fetchImpl:deps.fetchImpl,sessionId:`gateway-${entry.id}`});
        const known=out.tokens_in!==null&&out.tokens_out!==null;
        const cost=known?micro(out.tokens_in,out.tokens_out,hop):null;
        await ledger.settle({id,actual:cost,now:now()});
        await upstreamState.noteUpstream({vendor:hop.vendor,ok:true,now:now()});
        log({...base,event:'chat',alias,vendor:hop.vendor,model:hop.model,tokens_in:out.tokens_in??undefined,tokens_out:out.tokens_out??undefined,
          cost_usd:(cost??micro(inTokens,maxTokens,hop))/1e6,status:200,fallback:i>0,latency_ms:now()-started});
        return reply(200,out.response);
      }catch(e){
        const kind=e instanceof UpstreamError?e.kind:'unknown_usage';
        await ledger.settle({id,actual:kind==='unknown_usage'?null:0,now:now()});
        if(e instanceof UpstreamError&&[401,402,429].includes(e.status))await upstreamState.noteUpstream({vendor:hop.vendor,status:e.status,now:now()});
        if(kind!=='rate_limited')sawOther=true;
        log({...base,event:'chat',alias,vendor:hop.vendor,model:hop.model,status:e.status??0,error_type:kind==='rate_limited'?'upstream_rate_limited':'upstream_unavailable',fallback:i>0});
      }
    }
    return sawOther||!attempts?fail(502,'upstream_unavailable'):fail(503,'upstream_rate_limited');
  }

  return {
    // identity is set only by the service-binding entrypoint wiring, never from request data.
    async fetch(request,env,identity=null){
      let reg;
      try{reg=await init();}catch{log({event:'init',status:503,error_type:'registry_invalid'});return err(503,'gateway_misconfigured');}
      const {pathname}=new URL(request.url),m=request.method;
      if(pathname==='/v1/token')return m==='POST'&&!identity?mint(request,env,reg):err(405,'method_not_allowed');
      if(pathname!=='/v1/quota'&&pathname!=='/v1/chat/completions')return err(404,'not_found');
      if(m!==(pathname==='/v1/quota'?'GET':'POST'))return err(405,'method_not_allowed');
      const auth=await authenticate(request,env,reg,identity);
      if(auth.res){log({event:'auth',status:auth.res.status,error_type:'invalid_token'});return auth.res;}
      return pathname==='/v1/quota'?quota(auth):chat(request,env,auth);
    },
    // Monthly export: one record per managed caller from the DO ledger (single cost source).
    async exportUsage(month){
      const reg=await init(),rows=[];
      for(const c of reg.all.filter(c=>c.managed)){
        const u=await deps.ledgerFor(c.id).exportMonth(month,now());
        rows.push({caller:c.id,class:c.class,...u});
      }
      return {month,total_usd:rows.reduce((a,r)=>a+r.cost_usd,0),callers:rows};
    }
  };
}
