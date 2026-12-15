// Vendor adapters: callers speak OpenAI chat-completions (incl. tool calling); Anthropic is translated.
export const textOf=c=>c===null||c===undefined?'':typeof c==='string'?c:Array.isArray(c)&&c.every(x=>x?.type==='text'&&typeof x.text==='string')?c.map(x=>x.text).join('\n'):null;
export class UpstreamError extends Error{constructor(kind,status){super(kind);this.kind=kind;this.status=status;}}
const argsOk=a=>{try{const v=JSON.parse(a||'{}');return !!v&&typeof v==='object'&&!Array.isArray(v);}catch{return false;}};
const ROLES=['system','user','assistant','tool'];
// Shape check shared by the handler (before any reservation) and the adapters.
export function validMessages(messages){
  return Array.isArray(messages)&&messages.length>0&&messages.every(m=>ROLES.includes(m?.role)&&textOf(m.content)!==null&&
    (m.role!=='tool'||(typeof m.tool_call_id==='string'&&typeof m.content==='string'))&&
    (m.tool_calls===undefined||(m.role==='assistant'&&Array.isArray(m.tool_calls)&&m.tool_calls.every(t=>t?.type==='function'&&typeof t.id==='string'&&typeof t.function?.name==='string'&&typeof t.function?.arguments==='string'&&argsOk(t.function.arguments)))));
}
export function validTools(body){
  const t=body.tools;
  if(t!==undefined&&!(Array.isArray(t)&&t.every(x=>x?.type==='function'&&typeof x.function?.name==='string')))return false;
  const c=body.tool_choice;
  return c===undefined||['auto','none','required'].includes(c)||(c?.type==='function'&&typeof c.function?.name==='string');
}
const parseArgs=s=>{try{const v=JSON.parse(s||'{}');return v&&typeof v==='object'?v:{};}catch{throw new UpstreamError('bad_request',400);}};
function toAnthropic(body,hop){
  const sys=[],messages=[];
  const push=(role,blocks)=>{const last=messages.at(-1);if(last?.role===role)last.content.push(...blocks);else messages.push({role,content:blocks});};
  for(const m of body.messages){
    const t=textOf(m.content);
    if(m.role==='system')sys.push(t);
    else if(m.role==='tool')push('user',[{type:'tool_result',tool_use_id:m.tool_call_id,content:t}]);
    else if(m.role==='assistant'){
      const blocks=t?[{type:'text',text:t}]:[];
      for(const c of m.tool_calls??[])blocks.push({type:'tool_use',id:c.id,name:c.function.name,input:parseArgs(c.function.arguments)});
      if(blocks.length)push('assistant',blocks);
    }else push('user',[{type:'text',text:t}]);
  }
  const p={model:hop.model,max_tokens:body.max_tokens,messages};
  if(sys.length)p.system=sys.join('\n');
  if(body.temperature!==undefined)p.temperature=body.temperature;
  if(body.tools?.length&&body.tool_choice!=='none'){
    p.tools=body.tools.map(x=>({name:x.function.name,description:x.function.description??'',input_schema:x.function.parameters??{type:'object',properties:{}}}));
    const c=body.tool_choice;
    if(c==='required')p.tool_choice={type:'any'};
    else if(c?.type==='function')p.tool_choice={type:'tool',name:c.function.name};
    else p.tool_choice={type:'auto'};
  }
  return p;
}
export function buildRequest(vendor,hop,body,env,sessionId){
  const key=env[vendor.key_env];if(!key)throw new UpstreamError('not_configured',0);
  if(vendor.api==='anthropic')
    return {url:`${vendor.base_url}/messages`,headers:{'x-api-key':key,'anthropic-version':'2023-06-01','content-type':'application/json'},body:JSON.stringify(toAnthropic(body,hop))};
  const headers={'authorization':`Bearer ${key}`,'content-type':'application/json'};
  if(vendor.user_agent){headers['user-agent']=vendor.user_agent;headers['x-opencode-session']=sessionId;}
  const payload={model:hop.model,max_tokens:body.max_tokens,messages:body.messages};// explicit field list: nothing else is forwarded
  for(const k of ['temperature','tools','tool_choice'])if(body[k]!==undefined)payload[k]=body[k];
  return {url:`${vendor.base_url}/chat/completions`,headers,body:JSON.stringify(payload)};
}
export function parseResponse(vendor,hop,json){
  if(vendor.api==='anthropic'){
    const blocks=json.content??[];
    const text=blocks.filter(b=>b.type==='text').map(b=>b.text).join('');
    const calls=blocks.filter(b=>b.type==='tool_use').map(b=>({id:b.id,type:'function',function:{name:b.name,arguments:JSON.stringify(b.input??{})}}));
    const u=json.usage;
    const message={role:'assistant',content:text||(calls.length?null:'')};
    if(calls.length)message.tool_calls=calls;
    const finish=json.stop_reason==='tool_use'?'tool_calls':json.stop_reason==='max_tokens'?'length':'stop';
    return {tokens_in:u?.input_tokens??null,tokens_out:u?.output_tokens??null,
      response:{id:json.id,object:'chat.completion',model:hop.model,choices:[{index:0,message,finish_reason:finish}],
        usage:u?{prompt_tokens:u.input_tokens,completion_tokens:u.output_tokens,total_tokens:(u.input_tokens??0)+(u.output_tokens??0)}:undefined}};
  }
  const u=json.usage;
  return {tokens_in:u?.prompt_tokens??null,tokens_out:u?.completion_tokens??null,response:json};
}
export async function callVendor(vendor,hop,body,env,{fetchImpl=fetch,sessionId,timeoutMs=60000}){
  const req=buildRequest(vendor,hop,body,env,sessionId);
  let res;
  try{res=await fetchImpl(req.url,{method:'POST',headers:req.headers,body:req.body,redirect:'manual',signal:AbortSignal.timeout(timeoutMs)});}
  catch{throw new UpstreamError('unknown_usage',0);}
  if(res.status>=400)throw new UpstreamError(res.status===429?'rate_limited':'http_error',res.status);
  try{return parseResponse(vendor,hop,await res.json());}catch{throw new UpstreamError('unknown_usage',res.status);}
}
