import assert from 'node:assert/strict';
import test from 'node:test';
import {Ledger} from '../src/gateway/ledger.mjs';
import {signToken} from '../src/gateway/token.mjs';
import {BINDING,ENV,KEYS,T0,chatReq,harness,memStorage,msg,ok} from './gateway-fixtures.mjs';

const DAY=86400000,CAPS={dailyCap:99,monthlyCapMicro:1e9};
const spend=async(l,id,cost,actual,now,settledAt=now)=>{
  assert.ok((await l.reserve({scenario:'review',id,cost,...CAPS,now})).ok);
  await l.settle({id,actual,now:settledAt});
};
const usage=(gw,token,identity=null,method='GET')=>gw.fetch(new Request('https://gw.test/v1/usage',{method,headers:token?{authorization:`Bearer ${token}`}:{}}),ENV,identity);
const tokenFor=async(sub,scn)=>(await signToken({sub,scn},{keys:KEYS,activeKid:'k1'},T0)).token;

test('ledger week: seven full days, across a month end, without today',async()=>{
  const l=new Ledger(memStorage()),now=Date.UTC(2027,0,4,1,0,0);
  await spend(l,'old',900,900,now-15*DAY);
  await spend(l,'before',500,300,now-8*DAY);
  await spend(l,'first',500,100,now-7*DAY);
  await spend(l,'last',500,null,now-DAY);// unknown usage: the reservation stays charged
  await spend(l,'today',500,400,now);
  assert.deepEqual(await l.exportWeek(now),{requests:2,cost_usd:0.0006,previous_cost_usd:0.0003,month_cost_usd:0.0009});
});
test('ledger week: a call settled after midnight belongs to the day it started',async()=>{
  const l=new Ledger(memStorage()),started=Date.UTC(2026,11,31,23,59,0),now=started+DAY;
  await spend(l,'a',500,200,started,started+2*60000);
  assert.deepEqual(await l.exportWeek(now),{requests:1,cost_usd:0.0002,previous_cost_usd:0,month_cost_usd:0});
});
test('ledger week: works on a ledger stored before days were kept, and drops old days',async()=>{
  const storage=memStorage(),l=new Ledger(storage);
  await storage.put('s',{day:'2026-12-14',requests:3,month:'2026-12',cost:50,monthRequests:3,scenarios:{},history:{},open:{},up:{}});
  assert.deepEqual(await l.exportWeek(T0),{requests:0,cost_usd:0,previous_cost_usd:0,month_cost_usd:0.00005});
  for(let i=0;i<20;i++)await spend(l,`d${i}`,10,10,T0+i*DAY);
  assert.equal(Object.keys((await storage.get('s')).days).length,15);
});

test('GET /v1/usage: only the registered reader, cost per caller',async()=>{
  let now=T0-DAY;
  const h=harness({now:()=>now,fetchImpl:async()=>ok()});
  await h.gw.fetch(chatReq(msg),ENV,BINDING);
  now=T0;
  const reader=await tokenFor('agentops-weekly-report',['summary']);
  const res=await usage(h.gw,reader),body=await res.json();
  assert.equal(res.status,200);
  assert.deepEqual([body.from,body.to],['2026-12-08','2026-12-14']);
  const row=body.callers.find(c=>c.caller==='qsl-telegram-assistant');
  assert.equal(row.requests,1);
  assert.ok(row.cost_usd>0);
  assert.deepEqual([row.month_cost_usd,row.month_limit_usd],[row.cost_usd,3]);
  assert.equal(body.total_usd,row.cost_usd);
  assert.equal(body.previous_total_usd,0);
  assert.equal((await usage(h.gw,await tokenFor('agentops-ai-allowance',['summary']))).status,200);
  assert.equal((await usage(h.gw,null,BINDING)).status,403);
  assert.equal((await usage(h.gw,await tokenFor('photostory-processor',['vision']))).status,403);
  assert.equal((await usage(h.gw,null)).status,401);
  assert.equal((await usage(h.gw,reader,null,'POST')).status,405);
});
test('the usage reader cannot call a model',async()=>{
  const h=harness({fetchImpl:async()=>ok()});
  const res=await h.gw.fetch(chatReq({...msg,model:'summary',max_tokens:1},await tokenFor('agentops-weekly-report',['summary'])),ENV);
  assert.equal(res.status,429);
  assert.equal(h.calls.length,0);
});
