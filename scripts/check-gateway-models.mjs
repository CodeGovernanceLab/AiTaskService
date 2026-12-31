#!/usr/bin/env node
// Compare config/gateway-models.json with the public models.dev catalog.
//
//   node scripts/check-gateway-models.mjs [--report <file.md>]
//
// Exit codes: 0 = nothing must change, 1 = a hop needs a fix, 2 = the check itself failed.
// Reports only. A model swap can change accepted parameters, so it needs a tested PR.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const CATALOG_URL='https://models.dev/api.json';
// Public list that carries the Artificial Analysis intelligence index for many models.
const SCORES_URL='https://openrouter.ai/api/v1/models';
const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const CATALOG_IDS={anthropic:'anthropic',openai:'openai',gemini:'google',gemini_free:'google',opencode_go:'opencode-go',deepseek:'deepseek',siliconflow:'siliconflow-cn'};
// Reviewed and held back: glm-5.4 used about 6.7x the Go usage meter of glm-5.3 in PR review.
const HELD_BACK=new Set(['glm-5.4']);

// claude-sonnet-5-5 -> claude-sonnet-#, gemini-3.8-flash -> gemini-#-flash
export const family=id=>id.replace(/\d+(?:[.-]\d+)*/g,'#');

function successor(id,models){
  const date=models[id].release_date??'';
  return Object.entries(models)
    .filter(([other,meta])=>family(other)===family(id)&&(meta.release_date??'')>date&&
      meta.status!=='deprecated'&&meta.tool_call!==false&&!HELD_BACK.has(other))
    .sort((a,b)=>b[1].release_date.localeCompare(a[1].release_date))[0]?.[0]??null;
}

// A new line can replace an old one under another name (gemini-3.8-flash -> gemini-helium).
// List the newest few at a similar price; a person or agent decides whether one fits.
// Industry editions are not general replacements.
const EDITION=/-healthcare$/;
export function newcomers(id,models,limit=3,score=()=>null){
  const {release_date:date='',cost}=models[id];
  const near=c=>c?.input>=cost.input*0.8&&c.input<=cost.input*1.25;
  return Object.entries(models)
    .filter(([other,meta])=>family(other)!==family(id)&&(meta.release_date??'')>date&&near(meta.cost)&&
      (score(id)===null||score(other)===null)&&// with two scores, stronger() decides
      meta.status!=='deprecated'&&meta.tool_call===true&&!HELD_BACK.has(other)&&!EDITION.test(other))
    .sort((a,b)=>b[1].release_date.localeCompare(a[1].release_date)).slice(0,limit)
    .map(([other,meta])=>`\`${other}\` (${meta.release_date}, ${meta.cost.input}/${meta.cost.output})`);
}

// claude-opus-5.6 there is claude-opus-5-6 here; variants such as `:batch` are the same model.
export function scoresOf(list){
  const scores=new Map();
  for(const {id,benchmarks} of list){
    const value=benchmarks?.artificial_analysis?.intelligence_index;
    if(Number.isFinite(value)&&!id.includes(':'))scores.set(id.split('/').pop().replaceAll('.','-'),value);
  }
  return id=>scores.get(id.replaceAll('.','-'))??null;
}

// Models of the same vendor that score higher and cost no more, best first.
export function stronger(id,models,score,limit=2){
  const {cost}=models[id],own=score(id);
  if(own===null)return [];
  return Object.entries(models)
    .filter(([other,meta])=>score(other)>own&&meta.cost?.input<=cost.input&&meta.cost.output<=cost.output&&
      meta.status!=='deprecated'&&meta.tool_call===true&&!HELD_BACK.has(other)&&!EDITION.test(other))
    .sort((a,b)=>score(b[0])-score(a[0])).slice(0,limit)
    .map(([other,meta])=>`\`${other}\` (score ${score(other)} against ${own}, ${meta.cost.input}/${meta.cost.output})`);
}

function checkHop(hop,models,score){
  const meta=models[hop.model];
  if(!meta)return {fix:`\`${hop.model}\` is not in the catalog`};
  if(meta.status==='deprecated')return {fix:`\`${hop.model}\` is deprecated`};
  const {input,output}=meta.cost??{};
  // A zero price marks a flat subscription, which the catalog lists at metered rates.
  const flat=hop.price_in===0&&hop.price_out===0;
  const fix=!flat&&(input!==hop.price_in||output!==hop.price_out)
    ?`\`${hop.model}\` price is ${hop.price_in}/${hop.price_out} here, ${input}/${output} in the catalog`:null;
  const next=successor(hop.model,models);
  // A subscription sells many unrelated labs, so only the same line is compared there.
  const others=!flat&&meta.cost?.input>0?newcomers(hop.model,models,3,score):[];
  const better=!flat&&meta.cost?stronger(hop.model,models,score):[];
  return {fix,better:better.length?`\`${hop.model}\`: ${better.join(', ')}`:null,others:others.length?`\`${hop.model}\`: ${others.join(', ')}`:null,newer:next&&`\`${hop.model}\` -> \`${next}\` (${models[next].cost?.input}/${models[next].cost?.output})`};
}

export function compare(config,catalog,score=()=>null){
  const fixes=new Map(),better=new Map(),newer=new Map(),others=new Map();
  const add=(map,text,where)=>{if(text)map.set(text,[...(map.get(text)??[]),where]);};
  for(const [scenario,route] of Object.entries(config.scenarios)){
    for(const slot of ['primary','fallback']){
      const hop=route[slot];
      if(!hop)continue;
      const models=catalog[CATALOG_IDS[hop.vendor]]?.models;
      if(!models||!Object.keys(models).length)throw new Error(`catalog has no models for ${hop.vendor}`);
      const found=checkHop(hop,models,score);
      add(fixes,found.fix,`${scenario}.${slot}`);
      add(better,found.better,`${scenario}.${slot}`);
      add(newer,found.newer,`${scenario}.${slot}`);
      add(others,found.others,`${scenario}.${slot}`);
    }
  }
  return {fixes:[...fixes],better:[...better],newer:[...newer],others:[...others]};
}

export function report({fixes,better=[],newer,others=[],unscored=false}){
  const list=rows=>rows.map(([text,where])=>`- ${text}: ${where.join(', ')}`);
  return [
    'Weekly check of `config/gateway-models.json` against models.dev.','',
    ...(fixes.length?['## Must change','',...list(fixes),'']:[]),
    ...(better.length?['## Stronger and not more expensive (recommended)','',...list(better),'']:[]),
    ...(newer.length?['## Newer model in the same family (optional)','',...list(newer),'']:[]),
    ...(others.length?['## Other newer models from the vendor at a similar price (optional)','',...list(others),'']:[]),
    ...(unscored?['Capability scores could not be read this time.','']:[]),
    'Confirm prices on the vendor page: the catalog can miss promotions. Before a swap, check that the new model accepts the parameters and the `thinking` and `effort` values the gateway sends.','',
  ].join('\n');
}

async function main(argv){
  const config=JSON.parse(fs.readFileSync(path.join(ROOT,'config','gateway-models.json'),'utf8'));
  const res=await fetch(CATALOG_URL,{headers:{'user-agent':'gateway-model-check/1.0'},signal:AbortSignal.timeout(30000)});
  if(!res.ok)throw new Error(`catalog HTTP ${res.status}`);
  const catalog=await res.json();// read before the next request: the time limit covers the body too
  // Scores are a help, not a requirement: without them the other checks still run.
  const score=await fetch(SCORES_URL,{signal:AbortSignal.timeout(30000)})
    .then(async r=>scoresOf((await r.json()).data)).catch(()=>null);
  const result={...compare(config,catalog,score??undefined),unscored:!score};
  const text=report(result);
  console.log(text);
  const at=argv.indexOf('--report');
  if(at!==-1&&(['fixes','better','newer','others'].some(k=>result[k].length)))fs.writeFileSync(argv[at+1],text);
  return result.fixes.length?1:0;
}

if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  main(process.argv.slice(2)).then(code=>{process.exitCode=code;},err=>{console.error(`check failed: ${err.message}`);process.exitCode=2;});
}
