// Shared fixtures for the gateway tests.
import {readFileSync} from 'node:fs';
import {createGateway,UPSTREAM_STATE} from '../src/gateway/gateway.mjs';
import {Ledger} from '../src/gateway/ledger.mjs';
import {loadRegistry} from '../src/gateway/registry.mjs';
import {GITHUB_ISSUER} from '../src/gateway/oidc.mjs';
const read=f=>JSON.parse(readFileSync(new URL(`../config/${f}`,import.meta.url),'utf8'));
const SCHEMA=read('gateway-callers.schema.json'),MODELS=read('gateway-models.json'),REAL=read('gateway-callers.json');
const clone=o=>structuredClone(o);
const T0=Date.UTC(2026,11,15,12,0,0);
const KEYS={k1:'secret-one-secret-one-secret-one!!',k2:'secret-two-secret-two-secret-two!!'};
const ENV={GATEWAY_SIGNING_KEYS:JSON.stringify(KEYS),GATEWAY_ACTIVE_KID:'k1',ANTHROPIC_API_KEY:'sk-ant-FAKEKEY',GEMINI_API_KEY:'gm-FAKEKEY',OPENAI_API_KEY:'oa-FAKE',OPENCODE_API_KEY:'oc-FAKE'};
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

const TOOLS=[{type:'function',function:{name:'list_open_prs',description:'List open PRs',parameters:{type:'object',properties:{org:{type:'string'}},required:['org']}}}];
const toolTurn=[
  {role:'system',content:'read-only assistant'},
  {role:'user',content:'which PRs are open?'},
  {role:'assistant',content:null,tool_calls:[{id:'call_1',type:'function',function:{name:'list_open_prs',arguments:'{"org":"QSL"}'}}]},
  {role:'tool',tool_call_id:'call_1',content:'[{"repo":"a#1"}]'},
];

export {BINDING,ENV,KEYS,SCHEMA,T0,WORKFLOW,b64u,chatReq,clone,harness,memStorage,msg,oidcFixture,ok,read,registryWith,MODELS,REAL,TOOLS,toolTurn};
