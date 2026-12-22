import test from 'node:test';
import assert from 'node:assert/strict';
import {compare,family,newcomers,report,scoresOf,stronger} from '../scripts/check-gateway-models.mjs';

const model=(release_date,input,output,extra={})=>({release_date,cost:{input,output},tool_call:true,...extra});
const catalog=()=>({
  anthropic:{models:{
    'claude-sonnet-5-5':model('2026-09-28',2,10),'claude-sonnet-5-6':model('2026-12-21',2,10),'claude-opus-5-6':model('2026-12-21',4,20)}},
  google:{models:{'gemini-3.8-flash':model('2026-09-02',1.5,7.5),'gemini-3.5-flash-lite':model('2026-07-21',0.3,2.5)}},
  'opencode-go':{models:{'glm-5.3':model('2026-08-14',1.4,4.4),'glm-5.4':model('2026-12-01',3,9)}},
});
const hop=(vendor,id,price_in,price_out)=>({vendor,model:id,price_in,price_out});
const config=primary=>({scenarios:{review:{primary}}});

test('family keeps the product line and drops the version',()=>{
  assert.equal(family('claude-sonnet-5-5'),family('claude-sonnet-6'));
  assert.equal(family('gemini-3.8-flash'),family('gemini-4-flash'));
  assert.notEqual(family('gemini-3.8-flash'),family('gemini-3.5-flash-lite'));
  assert.notEqual(family('gpt-6-luna'),family('gpt-6-luna-healthcare'));
});

test('price drift and retired models must change; a newer sibling is only a suggestion',()=>{
  const drift=compare(config(hop('gemini','gemini-3.8-flash',0.75,3.75)),catalog());
  assert.match(drift.fixes[0][0],/0\.75\/3\.75 here, 1\.5\/7\.5/);
  assert.deepEqual(drift.fixes[0][1],['review.primary']);

  const newer=compare(config(hop('anthropic','claude-sonnet-5-5',2,10)),catalog());
  assert.deepEqual(newer.fixes,[]);
  assert.match(newer.newer[0][0],/claude-sonnet-5-6/);
  assert.match(report(newer),/optional/);

  const old=catalog();old.anthropic.models['claude-sonnet-5-5'].status='deprecated';
  assert.match(compare(config(hop('anthropic','claude-sonnet-5-5',2,10)),old).fixes[0][0],/deprecated/);
  assert.match(compare(config(hop('anthropic','claude-gone-1',2,10)),catalog()).fixes[0][0],/not in the catalog/);
});

test('flat subscriptions skip the price check, held-back models stay quiet, a broken catalog throws',()=>{
  assert.deepEqual(compare(config(hop('opencode_go','glm-5.3',0,0)),catalog()),{fixes:[],better:[],newer:[],others:[]});
  assert.throws(()=>compare(config(hop('openai','gpt-6-luna',0.1,0.5)),catalog()),/no models for openai/);
});

test('a renamed line at a similar price is listed; other prices, old and unusable models are not',()=>{
  const models={'gemini-3.8-flash':model('2026-09-02',1.5,7.5),'gemini-helium':model('2026-12-18',1.5,7.5),
    'gemini-big':model('2026-12-18',4,20),'gemini-old':model('2026-01-01',1.5,7.5),
    'gemini-gone':model('2026-12-18',1.5,7.5,{status:'deprecated'}),'gemini-embed':model('2026-12-18',1.5,0,{tool_call:false})};
  assert.deepEqual(newcomers('gemini-3.8-flash',models),['`gemini-helium` (2026-12-18, 1.5/7.5)']);
  const found=compare(config(hop('gemini','gemini-3.8-flash',1.5,7.5)),{google:{models}});
  assert.deepEqual([found.fixes,found.newer],[[],[]]);
  assert.match(report(found),/similar price[^]*gemini-helium[^]*review\.primary/);
});

test('a stronger model that costs no more is recommended; price or a missing score rules it out',()=>{
  const entry=(id,value)=>({id,benchmarks:{artificial_analysis:{intelligence_index:value}}});
  const score=scoresOf([entry('anthropic/claude-fable-5.2',62),entry('anthropic/claude-opus-5.6',65),
    entry('anthropic/claude-sonnet-5.6',59),{id:'anthropic/claude-new'},entry('anthropic/claude-new:batch',99)]);
  const models={'claude-fable-5-2':model('2026-11-09',8,40),'claude-opus-5-6':model('2026-12-21',4,20),
    'claude-sonnet-5-6':model('2026-12-21',2,10),'claude-new':model('2026-12-21',8,40)};
  assert.deepEqual(stronger('claude-fable-5-2',models,score),['`claude-opus-5-6` (score 65 against 62, 4/20)']);
  assert.deepEqual(stronger('claude-sonnet-5-6',models,score),[]);// stronger ones cost more
  assert.deepEqual(stronger('claude-new',models,score),[]);
  const found=compare(config(hop('anthropic','claude-fable-5-2',8,40)),{anthropic:{models}},score);
  assert.match(report(found),/recommended[^]*claude-opus-5-6[^]*review\.primary/);
  assert.match(found.others[0][0],/claude-new/);// no score yet, so it is still listed as new
});
