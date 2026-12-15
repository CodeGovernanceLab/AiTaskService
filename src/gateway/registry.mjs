import {outputValid} from '../validation.mjs';
// Fail closed: any problem throws RegistryError and the gateway refuses to serve.
export class RegistryError extends Error{constructor(m){super(m);this.name='RegistryError';}}
const bad=m=>{throw new RegistryError(m);};
export async function loadRegistry({registry,schema,models}){
  let ok=false;
  try{ok=await outputValid(schema,registry);}catch{bad('registry schema unusable');}
  if(!ok)bad('registry does not match schema');
  const ids=new Set(),bindings=new Set(),oidc=new Set();
  for(const c of registry.callers){
    if(ids.has(c.id))bad('duplicate caller id');ids.add(c.id);
    if(!c.managed)continue;
    const cls=models.classes[c.class]??bad('unknown class');
    for(const a of c.models){
      const alias=cls.aliases[a]??bad(`alias ${a} not in class ${c.class}`);
      for(const hop of [alias.primary,alias.fallback].filter(Boolean)){
        if(!models.vendors[hop.vendor])bad('unknown vendor');
        if(c.class==='coding_agent'&&hop.vendor!=='opencode_go')bad('coding_agent must use opencode_go');
        if(c.class!=='coding_agent'&&hop.vendor==='opencode_go')bad('opencode_go is coding_agent only');
      }
    }
    if(c.class==='flagship'&&c.auth.type!=='github_oidc')bad('flagship requires github_oidc');
    const key=c.auth.type==='service_binding'?c.auth.binding:`${c.auth.repository_id}|${c.auth.workflow}`;
    const set=c.auth.type==='service_binding'?bindings:oidc;
    if(set.has(key))bad('duplicate auth identity');set.add(key);
  }
  return {callers:new Map(registry.callers.map(c=>[c.id,c])),all:registry.callers};
}
// Returns the entry only when it is a live, managed caller.
export function activeCaller(reg,id){
  const c=reg.callers.get(id);
  return c&&c.managed&&c.enabled?c:null;
}
export const byBinding=(reg,binding)=>reg.all.find(c=>c.managed&&c.enabled&&c.auth.type==='service_binding'&&c.auth.binding===binding)??null;
