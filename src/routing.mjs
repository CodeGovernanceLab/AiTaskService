// Abstract scenario routing registry mirrored from ai_service.routing.
// Scenarios and categories are config data; this file never hard-codes business ids.
import {agentReadiness} from './agent-adapters.mjs';
const SCHEMA_VERSION='task.routing.v1';
const TIERS=new Set(['simple','standard','complex']);
const MODES=new Set(['api','agent','sync','async','auto']);
const CONCRETE_MODES=new Set(['api','agent','sync','async']);
const normalizeMode=mode=>mode==='sync'?'api':mode==='async'?'agent':mode;
const DEFAULT_MODE_BY_TIER={simple:'api',standard:'api',complex:'agent'};
const API_PROVIDER_TYPES=new Set(['gemini_api','openai_api','anthropic_api','chatgpt_plan_oauth','opencode_go']);
const AGENT_PROVIDER_TYPES=new Set(['muse','dot_events','grok_webhook','claude_routine','claudeduet','gemini_spark','github_dispatch','cloudflare_workflow']);
const EFFORTS=new Set(['low','medium','high']);
const PROVIDER=/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const REGISTRY_ID=/^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const TIER_RANK={simple:0,standard:1,complex:2};
const DEFAULT_HEURISTICS={size_simple_max:1500,size_standard:4000,size_complex:50000,image_complex_size:20000,materials_complex_count:8};
const object=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const fail=message=>{throw Object.assign(new Error(message),{name:'RoutingError'});};
const requireId=(value,label)=>{if(typeof value!=='string'||!REGISTRY_ID.test(value))fail(`invalid ${label}`);return value;};
const raiseTier=(current,floor)=>floor&&TIER_RANK[floor]>TIER_RANK[current]?floor:current;

// Image detection is shared by tier heuristics and the pull-adapter capability filter.
export function requestHasImage(request){
  const materials=Array.isArray(request?.materials)?request.materials:[];
  return materials.some(item=>object(item)&&(item.type==='image'||Array.isArray(item.images)||
    (typeof item.mime_type==='string'&&item.mime_type.startsWith('image/'))));
}

export function configuredProviderMode(item){
  if(!object(item))return null;
  if(API_PROVIDER_TYPES.has(item.type))return 'api';
  if(AGENT_PROVIDER_TYPES.has(item.type))return 'agent';
  return null;
}

export function resolveScenarioMode(scenario,tier){
  if(scenario.mode!=='auto')return normalizeMode(scenario.mode);
  return normalizeMode(scenario.mode_by_tier?.[tier]??DEFAULT_MODE_BY_TIER[tier]);
}

export function maskProject(project){
  if(typeof project!=='string'||!project.includes('/'))return '[redacted]';
  return project.split('/').map(segment=>{
    if(!segment)return '***';
    if(segment.length<=2)return '*'.repeat(segment.length);
    return segment[0]+'*'.repeat(segment.length-2)+segment.at(-1);
  }).join('/');
}

function validateTier(tierName,mapping){
  if(!TIERS.has(tierName)||!object(mapping)||!Object.keys(mapping).length)fail('invalid complexity tier mapping');
  for(const [provider,entry] of Object.entries(mapping)){
    if(!PROVIDER.test(provider)||!object(entry)||Object.keys(entry).sort().join(',')!=='model,reasoning_effort'||
       typeof entry.model!=='string'||!entry.model||!EFFORTS.has(entry.reasoning_effort)){
      fail('tier entry requires model and reasoning_effort');
    }
  }
}

function validateMatching(matching){
  if(matching==null)return {};
  if(!object(matching))fail('matching must be an object');
  if(Object.keys(matching).some(k=>!['hints','default_complexity','min_with_image','size_thresholds'].includes(k)))fail('unknown matching fields');
  const hints=matching.hints??[];
  if(!Array.isArray(hints)||hints.some(item=>typeof item!=='string'||!item||item.length>64))fail('matching.hints must be short strings');
  for(const key of ['default_complexity','min_with_image']){
    if(Object.hasOwn(matching,key)&&!TIERS.has(matching[key]))fail(`${key} must be a complexity tier`);
  }
  const thresholds=matching.size_thresholds??{};
  if(!object(thresholds)||Object.keys(thresholds).some(k=>!['standard','complex'].includes(k)))fail('size_thresholds may only set standard and complex');
  for(const value of Object.values(thresholds)){
    if(!Number.isSafeInteger(value)||value<1)fail('size_thresholds values must be positive integers');
  }
  return matching;
}

function validateEffectiveThresholds(matching,heuristics){
  const thresholds=matching?.size_thresholds??{};
  const standard=thresholds.standard??heuristics.size_standard;
  const complex=thresholds.complex??heuristics.size_complex;
  if(!(standard<complex))fail('effective size_thresholds must keep standard < complex');
}

function validateHeuristics(heuristics){
  if(heuristics==null)return {...DEFAULT_HEURISTICS};
  if(!object(heuristics)||Object.keys(heuristics).some(k=>!Object.hasOwn(DEFAULT_HEURISTICS,k)))fail('unknown heuristics fields');
  const merged={...DEFAULT_HEURISTICS,...heuristics};
  for(const value of Object.values(merged)){
    if(!Number.isSafeInteger(value)||value<1)fail('heuristics values must be positive integers');
  }
  if(!(merged.size_simple_max<merged.size_standard&&merged.size_standard<merged.size_complex))fail('heuristics size thresholds must increase');
  return merged;
}

export function validateRoutingConfig(routing,models,providers,providerModes){
  if(routing==null)return {};
  if(!object(routing))fail('routing must be an object');
  if(Object.keys(routing).some(k=>!['schema_version','categories','scenarios','complexity_tiers','heuristics'].includes(k)))fail('unknown routing fields');
  if((Object.hasOwn(routing,'schema_version')?routing.schema_version:SCHEMA_VERSION)!==SCHEMA_VERSION)fail('unsupported routing schema_version');
  const categories=routing.categories??{},scenarios=routing.scenarios??{},tiers=routing.complexity_tiers??{};
  if(!object(categories)||!object(scenarios)||!object(tiers))fail('routing maps must be objects');
  if(!Object.keys(scenarios).length)fail('routing.scenarios is required when routing is set');
  if([...TIERS].some(name=>!Object.hasOwn(tiers,name))||Object.keys(tiers).length!==3)fail('complexity_tiers must define simple, standard and complex');
  for(const [name,category] of Object.entries(categories)){
    requireId(name,'category id');
    if(!object(category)||Object.keys(category).some(k=>!['parent','default_complexity'].includes(k)))fail('unknown category fields');
    if(category.parent!=null){requireId(category.parent,'category parent');if(category.parent===name)fail('category cannot parent itself');}
    if(Object.hasOwn(category,'default_complexity')&&!TIERS.has(category.default_complexity))fail('category default_complexity must be a complexity tier');
  }
  for(const [name,category] of Object.entries(categories)){
    let parent=category.parent;const seen=new Set([name]);
    while(parent!=null){
      if(!Object.hasOwn(categories,parent))fail('category parent is not registered');
      if(seen.has(parent))fail('category parent cycle');
      seen.add(parent);parent=categories[parent].parent;
    }
  }
  for(const [name,scenario] of Object.entries(scenarios)){
    requireId(name,'scenario id');
    if(!object(scenario)||!Object.hasOwn(scenario,'mode')||!Object.hasOwn(scenario,'providers'))fail('scenario requires mode and providers');
    if(Object.keys(scenario).some(k=>!['category','mode','mode_by_tier','providers','matching','tier_overrides'].includes(k)))fail('unknown scenario fields');
    if(scenario.category!=null){requireId(scenario.category,'scenario category');if(!Object.hasOwn(categories,scenario.category))fail('scenario category is not registered');}
    if(!MODES.has(scenario.mode)||!Array.isArray(scenario.providers)||!scenario.providers.length)fail('scenario providers must be a nonempty ordered list');
    if(Object.hasOwn(scenario,'mode_by_tier')){
      if(scenario.mode!=='auto')fail('mode_by_tier requires scenario mode auto');
      if(!object(scenario.mode_by_tier)||!Object.keys(scenario.mode_by_tier).length)fail('mode_by_tier must be a nonempty tier mapping');
      for(const [tName,tMode] of Object.entries(scenario.mode_by_tier)){
        if(!TIERS.has(tName)||!CONCRETE_MODES.has(tMode))fail('mode_by_tier must map tiers to api or agent');
      }
    }
    if(new Set(scenario.providers).size!==scenario.providers.length)fail('scenario providers must be unique');
    if(scenario.providers.some(p=>typeof p!=='string'||!PROVIDER.test(p)))fail('invalid provider preference');
    validateMatching(scenario.matching);
    const overrides=scenario.tier_overrides??{};
    if(!object(overrides)||Object.keys(overrides).some(k=>!TIERS.has(k)))fail('tier_overrides may only override known tiers');
    for(const [tierName,mapping] of Object.entries(overrides))validateTier(tierName,mapping);
  }
  for(const [tierName,mapping] of Object.entries(tiers))validateTier(tierName,mapping);
  for(const scenario of Object.values(scenarios)){
    for(const [tier,mapping] of Object.entries(tiers)){
      for(const provider of scenario.providers){
        const entry=scenario.tier_overrides?.[tier]?.[provider]??mapping[provider];
        if(!entry)fail('scenario tier mapping is incomplete');
        if(models!==undefined&&!models[provider]?.includes(entry.model))fail('scenario tier model is not admitted');
      }
    }
  }
  if(providers!==undefined){
    if(!object(providers))fail('project providers must be an object');
    const admitted=new Set(Object.values(providers));
    for(const scenario of Object.values(scenarios)){
      for(const provider of scenario.providers){
        if(!admitted.has(provider))fail('scenario provider is not admitted');
      }
    }
  }
  if(providerModes&&object(providerModes)){
    for(const scenario of Object.values(scenarios)){
      if(scenario.mode!=='auto'){
        const expectedMode=normalizeMode(scenario.mode);
        for(const provider of scenario.providers){
          const pm=providerModes[provider];
          if(pm!=null&&pm!==expectedMode)fail('scenario provider mode does not match scenario mode');
        }
      }else if(scenario.providers.every(p=>providerModes[p]!=null)){
        for(const tierName of TIERS){
          const target=resolveScenarioMode(scenario,tierName);
          if(!scenario.providers.some(p=>providerModes[p]===target))fail('auto scenario has no provider for resolved tier mode');
        }
      }
    }
  }
  const heuristics=validateHeuristics(routing.heuristics);
  for(const scenario of Object.values(scenarios))validateEffectiveThresholds(scenario.matching,heuristics);
  return {schema_version:SCHEMA_VERSION,categories,scenarios,complexity_tiers:tiers,heuristics};
}

function categoryDefault(routing,categoryId){
  let current=categoryId;
  while(current!=null){
    const category=routing.categories?.[current];
    if(!category)break;
    if(Object.hasOwn(category,'default_complexity'))return category.default_complexity;
    current=category.parent??null;
  }
  return 'standard';
}

export function resolveComplexity(request,scenarioId,routing={}){
  routing=Object.keys(routing||{}).length?validateRoutingConfig(routing):{};
  const scenario=routing.scenarios?.[scenarioId]??{};
  const matching=scenario.matching??{};
  const heuristics=routing.heuristics??{...DEFAULT_HEURISTICS};
  const materials=Array.isArray(request.materials)?request.materials:[];
  // Size floors are UTF-8 bytes (same unit as the Python material_bytes helper).
  const size=new TextEncoder().encode(JSON.stringify({objective:request.objective??'',materials})).length;
  const hasImage=requestHasImage(request);
  const thresholds=matching.size_thresholds??{};
  const sizeStandard=thresholds.standard??heuristics.size_standard;
  const sizeComplex=thresholds.complex??heuristics.size_complex;
  let tier;
  if(request.complexity!=null){
    if(!TIERS.has(request.complexity))fail('complexity must be simple, standard or complex');
    tier=request.complexity;
  }else{
    tier=matching.default_complexity??categoryDefault(routing,scenario.category);
  }
  // Match the shared Python helper: min_with_image wins over the image-size
  // fallback; overall size and material-count floors stay independent.
  if(hasImage){
    const floor=Object.hasOwn(matching,'min_with_image')?matching.min_with_image:
      (size>=heuristics.image_complex_size?'complex':null);
    if(floor)tier=raiseTier(tier,floor);
  }
  if(materials.length>=heuristics.materials_complex_count)tier=raiseTier(tier,'complex');
  if(size>=sizeComplex)tier=raiseTier(tier,'complex');
  else if(size>=sizeStandard)tier=raiseTier(tier,'standard');
  return tier;
}

function tierEntry(routing,scenarioId,tier,provider){
  const override=routing.scenarios[scenarioId].tier_overrides?.[tier]?.[provider];
  if(override)return override;
  const entry=routing.complexity_tiers?.[tier]?.[provider];
  if(!entry)fail('no tier mapping for provider');
  return entry;
}

export function decideRoute(routing,request,{project,providerReady,providerMode,entryReady,providerCapabilities,providerHealth,log}={}){
  routing=validateRoutingConfig(routing);
  const scenarioId=request.scenario;
  if(typeof scenarioId!=='string'||!Object.hasOwn(routing.scenarios,scenarioId))fail('scenario is not configured for this project');
  const configured=routing.scenarios[scenarioId];
  const tier=resolveComplexity(request,scenarioId,routing);
  const effectiveMode=resolveScenarioMode(configured,tier);
  if(request.mode!=null && request.mode!=='auto' && normalizeMode(request.mode)!==effectiveMode)fail('request mode does not match scenario mode');
  const category=configured.category??null;
  const skips=[];
  const coolingDownCandidates=[];
  const imageRequest=requestHasImage(request);
  // Capability and tier checks are readiness-independent so the same ordered
  // candidate set can be reused for claim-timeout handoff fallbacks.
  const capabilityAllowed=provider=>{
    if(!imageRequest||typeof providerCapabilities!=='function')return true;
    const capabilities=providerCapabilities(provider);
    return capabilities?.image_input!==false;
  };
  // Fallbacks intentionally skip the trigger/credential readiness check: a
  // provider that is merely offline now may be ready when the claim timeout expires.
  const candidate=(provider,checkEntryReady)=>{
    if(typeof providerMode==='function'){
      const pm=providerMode(provider);
      if(pm!=null&&pm!==effectiveMode)return {skip:'mode_mismatch'};
    }
    if(!capabilityAllowed(provider))return {skip:'no_image_input'};
    let entry;
    try{entry=tierEntry(routing,scenarioId,tier,provider);}
    catch(e){return {skip:e.message};}
    let model=entry.model;
    if(checkEntryReady&&typeof entryReady==='function'){
      const [ok,why,configuredModel]=entryReady(provider,entry,tier,effectiveMode);
      if(!ok)return {skip:why};
      model=configuredModel??model;
    }
    return {provider,model,reasoning_effort:entry.reasoning_effort};
  };
  const buildDecision=(provider,eligible,extraNote=null)=>{
    const {model,reasoning_effort}=eligible;
    if(Object.hasOwn(request,'model')&&request.model!==model)fail('model does not match complexity tier');
    const fallbacks=[];
    for(const other of configured.providers){
      if(other===provider)continue;
      const fallback=candidate(other,false);
      if(!fallback.skip)fallbacks.push({provider:fallback.provider,model:fallback.model,reasoning_effort:fallback.reasoning_effort});
    }
    let reason=`scenario:${scenarioId};tier:${tier};mode:${effectiveMode}`;
    if(category)reason=`category:${category};`+reason;
    if(skips.length)reason+=';'+skips.join(';');
    if(extraNote)reason+=';'+extraNote;
    const decision={provider,scenario:scenarioId,category,tier,model,reasoning_effort,mode:effectiveMode,reason,fallbacks};
    const payload={event:'task_routing',project_masked:maskProject(project),provider:decision.provider,mode:decision.mode,category:decision.category,
      tier:decision.tier,model:decision.model,effort:decision.reasoning_effort,reason:decision.reason,scenario:decision.scenario};
    (log??console).info?.(JSON.stringify(payload));
    return decision;
  };
  for(const provider of configured.providers){
    const eligible=candidate(provider,true);
    if(eligible.skip){skips.push(`skip:${provider}:${eligible.skip}`);continue;}
    const [ready,detail]=providerReady(provider);
    if(!ready){
      if(typeof detail==='string'&&detail.startsWith('cooldown:')){
        const info=typeof providerHealth==='function'?providerHealth(provider):null;
        coolingDownCandidates.push({
          provider,
          eligible,
          cooldownUntil:Number.isFinite(info?.cooldownUntil)?info.cooldownUntil:Number.POSITIVE_INFINITY,
        });
      }
      skips.push(`skip:${provider}:${detail}`);
      continue;
    }
    return buildDecision(provider,eligible);
  }
  if(coolingDownCandidates.length){
    coolingDownCandidates.sort((a,b)=>a.cooldownUntil-b.cooldownUntil);
    const chosen=coolingDownCandidates[0];
    return buildDecision(chosen.provider,chosen.eligible,`half_open:${chosen.provider}`);
  }
  fail('no ready provider for scenario');
}

// Named agents that may register MCP event subscriptions (Dot always; Muse when not using webhook_trigger).
export const EVENT_AGENTS=new Set(['dot','muse']);

export function providerReadiness(name,{env={},configuredProviders={},activeSubscriptions=null,hasDotSubscription=false,hasMuseSubscription=false,lastSeen=null,now,health=null}={}){
  const item=configuredProviders[name];
  if(!item)return [false,'not_configured'];
  const kind=item.type;
  let staticResult=[false,'unsupported'];
  if(AGENT_PROVIDER_TYPES.has(kind)){
    const hasLiveSubscription=activeSubscriptions!==null
      ?(activeSubscriptions instanceof Set
        ?activeSubscriptions.has(name)
        :activeSubscriptions instanceof Map
          ?Boolean(activeSubscriptions.get(name))
          :Object.hasOwn(activeSubscriptions,name)&&Boolean(activeSubscriptions[name]))
      :(kind==='dot_events'?hasDotSubscription:kind==='muse'?hasMuseSubscription:false);
    staticResult=agentReadiness(name,item,{env,hasLiveSubscription,lastSeen,now});
  }else if(['gemini_api','openai_api','anthropic_api','opencode_go'].includes(kind)){
    if(item.enabled!==true||item.api_usage_authorized!==true)staticResult=[false,'disabled'];
    else if(typeof item.key_env!=='string'||!env[item.key_env])staticResult=[false,'missing_credential'];
    else staticResult=[true,'ready'];
  }else if(kind==='chatgpt_plan_oauth'){
    if(item.plan_usage_authorized!==true)staticResult=[false,'disabled'];
    else if(typeof item.token_env!=='string'||!env[item.token_env])staticResult=[false,'missing_credential'];
    else staticResult=[true,'ready'];
  }
  if(!staticResult[0])return staticResult;
  if(health?.coolingDown===true)return [false,`cooldown:${health.reason||'unavailable'}`];
  return staticResult;
}

export function admittedProviders(policy){
  const names=new Set(Object.values(policy.providers??{}));
  for(const scenario of Object.values(policy.routing?.scenarios??{})){
    for(const provider of scenario.providers??[])names.add(provider);
  }
  return names;
}
