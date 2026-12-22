import {USER_AGENT,failureReason,vendorMessages} from './compat.mjs';
import {imageSource} from './request.mjs';

export class UpstreamError extends Error{constructor(kind,status,usage=null,reason=''){super(kind);this.kind=kind;this.status=status;this.usage=usage;this.reason=reason;}}
const textOf=c=>Array.isArray(c)?c.map(x=>x.text).join('\n'):c??'';

function userBlocks(content){
  if(!Array.isArray(content))return [{type:'text',text:textOf(content)}];
  return content.map(part=>part.type==='image_url'
    ?{type:'image',source:imageSource(part)}
    :{type:'text',text:part.text});
}

// Anthropic requires closed objects. Carry arbitrary json_object keys in a JSON string.
const OBJECT_ENVELOPE={
  type:'object',additionalProperties:false,required:['json'],
  properties:{json:{type:'string',description:'The complete answer serialized as a JSON object.'}}
};

function unwrapObject(text){
  const {json}=JSON.parse(text);
  const value=JSON.parse(json);
  if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('invalid JSON object');
  return json;
}

function anthropicMessages(body){
  const sys=[],messages=[];
  const push=(role,blocks)=>{const last=messages.at(-1);if(last?.role===role)last.content.push(...blocks);else messages.push({role,content:blocks});};
  for(const m of body.messages){
    if(m.role==='user'){push('user',userBlocks(m.content));continue;}
    const t=textOf(m.content);
    if(m.role==='system'||m.role==='developer')sys.push(t);
    else if(m.role==='tool')push('user',[{type:'tool_result',tool_use_id:m.tool_call_id,content:t}]);
    else if(m.role==='assistant'){
      const blocks=t?[{type:'text',text:t}]:[];
      for(const c of m.tool_calls??[])blocks.push({type:'tool_use',id:c.id,name:c.function.name,input:JSON.parse(c.function.arguments||'{}')});
      if(blocks.length)push('assistant',blocks);
    }
  }
  return {sys,messages};
}
// Current models think before they answer and count it as output, so a short limit alone
// can end in an empty reply. The registry adds room for it; the caller's limit still
// describes the answer it expects.
export const outputTokens=(body,hop)=>body.max_tokens+(hop.thinking_tokens??0);
function toAnthropic(body,hop){
  const {sys,messages}=anthropicMessages(body);
  const p={model:hop.model,max_tokens:outputTokens(body,hop),messages};
  if(body.response_format){
    const schema=body.response_format.type==='json_object'?OBJECT_ENVELOPE:body.response_format.json_schema.schema;
    p.output_config={...p.output_config,format:{type:'json_schema',schema}};
  }
  // Current Claude models reject non-default sampling, so temperature is never forwarded.
  if(hop.thinking)p.thinking={type:hop.thinking};
  if(hop.effort)p.output_config={...p.output_config,effort:hop.effort};
  if(body.tools?.length&&body.tool_choice!=='none'){
    p.tools=body.tools.map(x=>({name:x.function.name,description:x.function.description??'',input_schema:x.function.parameters??{type:'object',properties:{}}}));
    const c=body.tool_choice;
    p.tool_choice={type:'auto'};
    // Forced tool use is a 400 on current Claude models: ask for the call instead.
    if(c==='required')sys.push('Answer by calling one of the provided tools.');
    else if(c?.type==='function')sys.push(`Answer by calling the ${c.function.name} tool.`);
  }
  if(sys.length)p.system=sys.join('\n');
  return p;
}
export function buildRequest(vendor,hop,body,env,session){
  const key=env[vendor.key_env];if(!key)throw new UpstreamError('not_configured',0);
  if(vendor.api==='anthropic'){
    if(body.stream)throw new UpstreamError('http_error',400);
    return {url:`${vendor.base_url}/messages`,headers:{'x-api-key':key,'anthropic-version':'2023-06-01','content-type':'application/json','user-agent':USER_AGENT},body:JSON.stringify(toAnthropic(body,hop))};
  }
  const headers={'authorization':`Bearer ${key}`,'content-type':'application/json','user-agent':USER_AGENT};
  if(vendor.session_header&&session)headers[vendor.session_header]=session;
  const maxTokensKey=new URL(vendor.base_url).hostname==='api.openai.com'?'max_completion_tokens':'max_tokens';
  const payload={model:hop.model,[maxTokensKey]:outputTokens(body,hop),messages:vendorMessages(vendor,body.messages)};// explicit field list: nothing else is forwarded
  if(hop.thinking)payload.thinking={type:hop.thinking};
  if(hop.effort)payload.reasoning_effort=hop.effort;
  // Reasoning models of every vendor here ignore or reject custom sampling.
  else if(body.temperature!==undefined)payload.temperature=body.temperature;
  for(const k of ['tools','tool_choice','response_format'])if(body[k]!==undefined)payload[k]=body[k];
  if(body.stream){payload.stream=true;payload.stream_options={include_usage:true};}
  return {url:`${vendor.base_url}/chat/completions`,headers,body:JSON.stringify(payload)};
}
function anthropicMessage(blocks,format){
  let text=blocks.filter(b=>b.type==='text').map(b=>b.text).join('');
  const calls=blocks.filter(b=>b.type==='tool_use').map(b=>({
    id:b.id,type:'function',function:{name:b.name,arguments:JSON.stringify(b.input??{})}
  }));
  if(format?.type==='json_object'&&!calls.length)text=unwrapObject(text);
  const message={role:'assistant',content:text||(calls.length?null:'')};
  if(calls.length)message.tool_calls=calls;
  return message;
}

function anthropicUsage(usage){
  if(!usage)return undefined;
  const {input_tokens:prompt_tokens,output_tokens:completion_tokens}=usage;
  return {prompt_tokens,completion_tokens,total_tokens:(prompt_tokens??0)+(completion_tokens??0)};
}

export function parseResponse(vendor,hop,json,format){
  const u=json.usage;
  if(vendor.api!=='anthropic'){
    return {tokens_in:u?.prompt_tokens??null,tokens_out:u?.completion_tokens??null,response:json};
  }
  const message=anthropicMessage(json.content??[],format);
  const finish=json.stop_reason==='tool_use'?'tool_calls':json.stop_reason==='max_tokens'?'length':'stop';
  const usage=anthropicUsage(u);
  return {tokens_in:u?.input_tokens??null,tokens_out:u?.output_tokens??null,
    response:{id:json.id,object:'chat.completion',model:hop.model,choices:[{index:0,message,finish_reason:finish}],usage}};
}
// 402 is a used-up balance or subscription: like 429, it ends without a repair.
const httpError=async res=>new UpstreamError([402,429].includes(res.status)?'rate_limited':'http_error',res.status,null,await failureReason(res));
export async function callVendor(vendor,hop,body,env,{fetchImpl=fetch,timeoutMs=hop.timeout_ms??60000,session}){
  const req=buildRequest(vendor,hop,body,env,session);
  let res;
  try{res=await fetchImpl(req.url,{method:'POST',headers:req.headers,body:req.body,redirect:'manual',signal:AbortSignal.timeout(timeoutMs)});}
  catch{throw new UpstreamError('unknown_usage',0);}
  if(!res.ok)throw await httpError(res);
  let json;
  try{json=await res.json();}catch{throw new UpstreamError('unknown_usage',res.status);}
  const usage=knownUsage(vendor,json);
  try{
    if(json.error)throw new Error('upstream error');
    return parseResponse(vendor,hop,json,body.response_format);
  }catch{throw new UpstreamError('unknown_usage',res.status,usage);}
}
export async function callVendorStream(vendor,hop,body,env,{fetchImpl=fetch,timeoutMs=120000,session}){
  const req=buildRequest(vendor,hop,{...body,stream:true},env,session);
  let res;
  try{res=await fetchImpl(req.url,{method:'POST',headers:req.headers,body:req.body,redirect:'manual',signal:AbortSignal.timeout(timeoutMs)});}
  catch{throw new UpstreamError('unknown_usage',0);}
  if(!res.ok)throw await httpError(res);
  if(!res.body)throw new UpstreamError('unknown_usage',res.status);
  return {body:res.body,contentType:res.headers.get('content-type')||'text/event-stream; charset=utf-8'};
}
export function scanSseUsage(text,state){
  const combined=state.buf+text;
  const lines=combined.split('\n');
  state.buf=lines.pop()??'';
  for(const raw of lines){
    const line=raw.trim();
    if(!line.startsWith('data:'))continue;
    const data=line.slice(5).trim();
    if(!data||data==='[DONE]')continue;
    try{
      const usage=knownUsage({api:'openai'},JSON.parse(data));
      if(usage)state.usage=usage;
    }catch{}
  }
}
// Usage is read independently of the message, so a response that cannot be parsed still settles at its real cost.
function knownUsage(vendor,json){
  const u=json?.usage;
  const [i,o]=vendor.api==='anthropic'?[u?.input_tokens,u?.output_tokens]:[u?.prompt_tokens,u?.completion_tokens];
  return Number.isInteger(i)&&Number.isInteger(o)&&i>=0&&o>=0?{tokens_in:i,tokens_out:o}:null;
}
