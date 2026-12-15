// Authoritative quota ledger. Pure logic over a get/put storage so it runs in a Durable Object
// (single-threaded, so each method is atomic) and in tests. Costs are integer micro-USD.
export const COOLDOWN_MS=15*60*1000;
const DAY_MS=86400000;
const fresh=()=>({day:'',requests:0,month:'',cost:0,monthRequests:0,scenarios:{},history:{},open:{},up:{}});
export class Ledger{
  #tail=Promise.resolve();
  constructor(storage){this.storage=storage;}
  // Serialize read-modify-write so every method is atomic even where storage awaits interleave.
  #run(fn){const r=this.#tail.then(fn);this.#tail=r.catch(()=>{});return r;}
  async #load(now){
    const s=(await this.storage.get('s'))??fresh();
    const d=new Date(now).toISOString(),day=d.slice(0,10),month=d.slice(0,7);
    if(s.day!==day){s.day=day;s.requests=0;}
    if(s.month!==month){
      if(s.month)s.history[s.month]={cost:s.cost,requests:s.monthRequests,scenarios:s.scenarios};
      s.month=month;s.cost=0;s.monthRequests=0;s.scenarios={};
    }
    return s;
  }
  async #save(s){await this.storage.put('s',s);}
  // Atomically count the request and reserve the max cost BEFORE an upstream call (each attempt).
  reserve(a){return this.#run(()=>this.#reserve(a));}
  async #reserve({id,scenario,cost,dailyCap,monthlyCapMicro,now=Date.now()}){
    const s=await this.#load(now);
    if(s.requests+1>dailyCap)return {ok:false,scope:'daily_requests'};
    if(s.cost+cost>monthlyCapMicro)return {ok:false,scope:'monthly_cost'};
    s.requests+=1;s.monthRequests+=1;s.cost+=cost;
    for(const [k,r] of Object.entries(s.open))if(now-r.t>DAY_MS)delete s.open[k];// stale: stays charged
    s.scenarios??={};
    const usage=s.scenarios[scenario]??={cost:0,requests:0};
    usage.cost+=cost;usage.requests++;
    s.open[id]={scenario,c:cost,m:s.month,t:now};
    await this.#save(s);return {ok:true};
  }
  // actual=null means usage unknown: the reservation stays charged.
  settle(a){return this.#run(()=>this.#settle(a));}
  async #settle({id,actual,now=Date.now()}){
    const s=await this.#load(now),r=s.open[id];
    if(!r)return;
    delete s.open[id];
    if(actual!=null&&r.m===s.month){
      s.cost=Math.max(0,s.cost+actual-r.c);
      const usage=s.scenarios[r.scenario];
      usage.cost=Math.max(0,usage.cost+actual-r.c);
    }
    await this.#save(s);
  }
  remaining(a){return this.#run(()=>this.#remaining(a));}
  async #remaining({dailyCap,monthlyCapMicro,now=Date.now()}){
    const s=await this.#load(now);
    return {daily_requests:Math.max(0,dailyCap-s.requests),monthly_micro:Math.max(0,monthlyCapMicro-s.cost)};
  }
  exportMonth(m,n){return this.#run(()=>this.#exportMonth(m,n));}
  async #exportMonth(month,now=Date.now()){
    const s=await this.#load(now);
    const m=s.month===month?{cost:s.cost,requests:s.monthRequests,scenarios:s.scenarios}:s.history[month];
    const scenarios={};
    for(const [name,u] of Object.entries(m?.scenarios??{})){
      scenarios[name]={requests:u.requests,cost_usd:u.cost/1e6};
    }
    return {month,requests:m?.requests??0,cost_usd:(m?.cost??0)/1e6,scenarios};
  }
  // Upstream credential health (shared instance): last vendor 401/402/429 within the cooldown.
  noteUpstream(a){return this.#run(()=>this.#noteUpstream(a));}
  async #noteUpstream({vendor,status,ok,now=Date.now()}){
    const s=await this.#load(now);
    if(ok)delete s.up[vendor];else s.up[vendor]={status,at:now};
    await this.#save(s);
  }
  upstream(a={}){return this.#run(()=>this.#upstream(a));}
  async #upstream({now=Date.now()}){
    const s=await this.#load(now),out={};
    for(const [v,u] of Object.entries(s.up))if(now-u.at<COOLDOWN_MS)out[v]={status:u.status,retry_after:new Date(u.at+COOLDOWN_MS).toISOString()};
    return out;
  }
}
