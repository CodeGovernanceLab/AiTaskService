import {outputValid} from '../validation.mjs';

export class RegistryError extends Error{constructor(m){super(m);this.name='RegistryError';}}
const bad=m=>{throw new RegistryError(m);};
const capabilities=['text','vision','json','tools','stream'];
const AUDITS=['flagship_audit','flagship_second','flagship_third'];// the most expensive models
const validPrice=p=>Number.isFinite(p)&&p>=0;

function validateHop(hop,required,vendors,scenario){
  if(!hop||!Object.hasOwn(vendors,hop.vendor))bad('unknown vendor');
  if(hop.vendor==='deepseek'&&scenario!=='summary')bad('deepseek is restricted to summary');
  // Google may use free-tier input, so nothing but a cropped CAPTCHA goes there.
  if(hop.vendor==='gemini_free'&&scenario!=='captcha')bad('gemini_free is restricted to captcha');
  if(!['openai','anthropic'].includes(vendors[hop.vendor]?.api))bad('unknown adapter');
  if(typeof hop.model!=='string'||!hop.model||!validPrice(hop.price_in)||!validPrice(hop.price_out))bad('invalid hop');
  if(hop.thinking!==undefined&&(!['disabled','between_tools'].includes(hop.thinking)||!(vendors[hop.vendor].api==='anthropic'||hop.vendor==='deepseek'&&hop.thinking==='disabled')))bad('invalid hop thinking');
  if(hop.timeout_ms!==undefined&&!(Number.isInteger(hop.timeout_ms)&&hop.timeout_ms>=1000&&hop.timeout_ms<=120000))bad('invalid hop timeout_ms');
  if(hop.effort!==undefined&&!['minimal','low','medium','high'].includes(hop.effort))bad('invalid hop effort');
  if(hop.thinking_tokens!==undefined&&!(Number.isInteger(hop.thinking_tokens)&&hop.thinking_tokens>=0&&hop.thinking_tokens<=16384))bad('invalid hop thinking_tokens');
  if(!Array.isArray(hop.capabilities)||!required.every(c=>hop.capabilities.includes(c)))bad('missing hop capability');
  if((required.includes('stream')||hop.capabilities.includes('stream'))&&vendors[hop.vendor].api!=='openai')bad('stream requires openai adapter');
}

// Check even routes without a registered caller, including both hops.
function validateScenarios({scenarios,vendors}){
  if(!scenarios||!vendors)bad('invalid model registry');
  for(const [name,route] of Object.entries(scenarios)){
    const required=route?.capabilities;
    if(!Array.isArray(required)||!required.includes('text')||
      !required.every(c=>capabilities.includes(c)))bad('invalid scenario');
    validateHop(route.primary,required,vendors,name);
    if(route.fallback!==undefined)validateHop(route.fallback,required,vendors,name);
  }
}

function validateCaller(c,scenarios,identities){
  for(const name of c.scenarios){
    if(!Object.hasOwn(scenarios,name))bad('unknown scenario');
    if(AUDITS.includes(name)&&c.auth.type!=='github_oidc')bad(`${name} requires github_oidc`);
  }
  const a=c.auth;
  const key=a.type==='service_binding'
    ?a.binding
    :a.type==='machine_secret'
      ?`machine:${a.secret_env}`
      :`${a.repository_id}|${a.workflow_claim}|${a.workflow}`;
  if(identities.has(key))bad('duplicate auth identity');
  identities.add(key);
}

export async function loadRegistry({registry,schema,models}){
  let ok=false;
  try{ok=await outputValid(schema,registry);}catch{bad('registry schema unusable');}
  if(!ok)bad('registry does not match schema');
  validateScenarios(models);
  const callers=new Map(),identities=new Set();
  for(const c of registry.callers){
    if(callers.has(c.id))bad('duplicate caller id');
    callers.set(c.id,c);
    if(c.managed)validateCaller(c,models.scenarios,identities);
  }
  return {callers,all:registry.callers};
}

export function activeCaller(reg,id){
  const c=reg.callers.get(id);
  return c&&c.managed&&c.enabled?c:null;
}
export const byBinding=(reg,binding)=>reg.all.find(c=>c.managed&&c.enabled&&c.auth.type==='service_binding'&&c.auth.binding===binding)??null;
