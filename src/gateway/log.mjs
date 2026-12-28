// The ONLY logging path. Whitelist applies to success, error and diagnostic lines alike.
export const LOG_FIELDS=['ts','event','caller','scenario','scenarios','vendor','model','tokens_in','tokens_out','cost_usd','status','error_type','reason','latency_ms','fallback','downgraded_from','request_id','month'];
const ALLOWED=new Set(LOG_FIELDS);
export function sanitize(fields){
  const out={};
  for(const [k,v] of Object.entries(fields??{})){
    if(!ALLOWED.has(k))continue;
    if(typeof v==='number'||typeof v==='boolean')out[k]=v;
    else if(typeof v==='string')out[k]=v.slice(0,80);
  }
  return out;
}
export function logEvent(sink,fields){
  try{(sink??(l=>console.log(l)))(JSON.stringify(sanitize({ts:new Date().toISOString(),...fields})));}catch{/* logging must never break a request */}
}
