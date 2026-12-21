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
const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const CATALOG_IDS={anthropic:'anthropic',openai:'openai',gemini:'google',opencode_go:'opencode-go',deepseek:'deepseek'};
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

function checkHop(hop,models){
  const meta=models[hop.model];
  if(!meta)return {fix:`\`${hop.model}\` is not in the catalog`};
  if(meta.status==='deprecated')return {fix:`\`${hop.model}\` is deprecated`};
  const {input,output}=meta.cost??{};
  // A zero price marks a flat subscription, which the catalog lists at metered rates.
  const flat=hop.price_in===0&&hop.price_out===0;
  const fix=!flat&&(input!==hop.price_in||output!==hop.price_out)
    ?`\`${hop.model}\` price is ${hop.price_in}/${hop.price_out} here, ${input}/${output} in the catalog`:null;
  const next=successor(hop.model,models);
  return {fix,newer:next&&`\`${hop.model}\` -> \`${next}\` (${models[next].cost?.input}/${models[next].cost?.output})`};
}

export function compare(config,catalog){
  const fixes=new Map(),newer=new Map();
  const add=(map,text,where)=>{if(text)map.set(text,[...(map.get(text)??[]),where]);};
  for(const [scenario,route] of Object.entries(config.scenarios)){
    for(const slot of ['primary','fallback']){
      const hop=route[slot];
      if(!hop)continue;
      const models=catalog[CATALOG_IDS[hop.vendor]]?.models;
      if(!models||!Object.keys(models).length)throw new Error(`catalog has no models for ${hop.vendor}`);
      const found=checkHop(hop,models);
      add(fixes,found.fix,`${scenario}.${slot}`);
      add(newer,found.newer,`${scenario}.${slot}`);
    }
  }
  return {fixes:[...fixes],newer:[...newer]};
}

export function report({fixes,newer}){
  const list=rows=>rows.map(([text,where])=>`- ${text}: ${where.join(', ')}`);
  return [
    'Weekly check of `config/gateway-models.json` against models.dev.','',
    ...(fixes.length?['## Must change','',...list(fixes),'']:[]),
    ...(newer.length?['## Newer model in the same family (optional)','',...list(newer),'']:[]),
    'Confirm prices on the vendor page: the catalog can miss promotions. Before a swap, check that the new model accepts the parameters and `thinking` value the gateway sends.','',
  ].join('\n');
}

async function main(argv){
  const config=JSON.parse(fs.readFileSync(path.join(ROOT,'config','gateway-models.json'),'utf8'));
  const res=await fetch(CATALOG_URL,{headers:{'user-agent':'gateway-model-check/1.0'},signal:AbortSignal.timeout(30000)});
  if(!res.ok)throw new Error(`catalog HTTP ${res.status}`);
  const result=compare(config,await res.json());
  const text=report(result);
  console.log(text);
  const at=argv.indexOf('--report');
  if(at!==-1&&(result.fixes.length||result.newer.length))fs.writeFileSync(argv[at+1],text);
  return result.fixes.length?1:0;
}

if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  main(process.argv.slice(2)).then(code=>{process.exitCode=code;},err=>{console.error(`check failed: ${err.message}`);process.exitCode=2;});
}
