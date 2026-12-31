// Authoritative quota ledger. Pure logic over a get/put storage so it runs in a Durable Object
// (single-threaded, so each method is atomic) and in tests. Costs are integer micro-USD.
export const COOLDOWN_MS=15*60*1000;
// A passing outage (502, 503, 504, 529) ends sooner than a refused credential or quota.
export const OUTAGE_COOLDOWN_MS=2*60*1000;
export const isOutage=status=>[502,503,504,529].includes(status);
const cooldown=status=>isOutage(status)?OUTAGE_COOLDOWN_MS:COOLDOWN_MS;
const DAY_MS=86400000;
const KEEP_DAYS=15;// today and two full weeks
const dayOf=ms=>new Date(ms).toISOString().slice(0,10);
const fresh=()=>({day:'',requests:0,month:'',cost:0,monthRequests:0,scenarios:{},history:{},days:{},open:{},up:{}});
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
  // Atomically reserve the max cost BEFORE each upstream call. A request counts once: its
  // fallback attempt passes `counted` and only reserves cost.
  reserve(a){return this.#run(()=>this.#reserve(a));}
  async #reserve({id,scenario,cost,counted=false,dailyCap,monthlyCapMicro,now=Date.now()}){
    const s=await this.#load(now);
    const n=counted?0:1;
    if(n&&s.requests+1>dailyCap)return {ok:false,scope:'daily_requests'};
    if(s.cost+cost>monthlyCapMicro)return {ok:false,scope:'monthly_cost'};
    s.requests+=n;s.monthRequests+=n;s.cost+=cost;
    for(const [k,r] of Object.entries(s.open))if(now-r.t>DAY_MS)delete s.open[k];// stale: stays charged
    s.scenarios??={};
    const usage=s.scenarios[scenario]??={cost:0,requests:0};
    usage.cost+=cost;usage.requests+=n;
    s.days??={};
    for(const day of Object.keys(s.days))if(day<=dayOf(now-KEEP_DAYS*DAY_MS))delete s.days[day];
    const daily=s.days[s.day]??={cost:0,requests:0};
    daily.cost+=cost;daily.requests+=n;
    s.open[id]={scenario,c:cost,m:s.month,d:s.day,t:now};
    await this.#save(s);return {ok:true};
  }
  // actual=null means usage unknown: the reservation stays charged.
  settle(a){return this.#run(()=>this.#settle(a));}
  async #settle({id,actual,now=Date.now()}){
    const s=await this.#load(now),r=s.open[id];
    if(!r)return;
    delete s.open[id];
    const daily=s.days?.[r.d];
    if(actual!=null&&daily)daily.cost=Math.max(0,daily.cost+actual-r.c);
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
  // The seven full days before today, the seven before those, and this month so far.
  exportWeek(n){return this.#run(()=>this.#exportWeek(n));}
  async #exportWeek(now=Date.now()){
    const s=await this.#load(now);
    const sum=(from,key)=>{
      let total=0;
      for(let i=from;i<from+7;i++)total+=s.days?.[dayOf(now-i*DAY_MS)]?.[key]??0;
      return total;
    };
    return {requests:sum(1,'requests'),cost_usd:sum(1,'cost')/1e6,previous_cost_usd:sum(8,'cost')/1e6,month_cost_usd:s.cost/1e6};
  }
  // Upstream health (shared instance): the last refusal or outage of a vendor within its cooldown.
  noteUpstream(a){return this.#run(()=>this.#noteUpstream(a));}
  async #noteUpstream({vendor,status,ok,now=Date.now()}){
    const s=await this.#load(now);
    if(ok)delete s.up[vendor];else s.up[vendor]={status,at:now};
    await this.#save(s);
  }
  upstream(a={}){return this.#run(()=>this.#upstream(a));}
  async #upstream({now=Date.now()}){
    const s=await this.#load(now),out={};
    for(const [v,u] of Object.entries(s.up)){
      const until=u.at+cooldown(u.status);
      if(now<until)out[v]={status:u.status,retry_after:new Date(until).toISOString()};
    }
    return out;
  }
}
