// Vendor rules that a plain OpenAI-compatible request does not satisfy.
export const USER_AGENT='cgl-ai-gateway/3.0';
// Documented by Google for tool calls that Gemini did not produce itself.
const NO_SIGNATURE='skip_thought_signature_validator';
const isGemini=vendor=>new URL(vendor.base_url).hostname==='generativelanguage.googleapis.com';

// Gemini 3 and later return a 400 when a replayed step has no signature on its first call,
// and OpenAI-style clients drop the field. Other vendors never receive it.
function toolCalls(calls,gemini){
  return calls.map(({extra_content:extra,...call},i)=>{
    if(!gemini)return call;
    if(extra?.google?.thought_signature)return {...call,extra_content:extra};
    return i===0?{...call,extra_content:{google:{thought_signature:NO_SIGNATURE}}}:call;
  });
}
export function vendorMessages(vendor,messages){
  const gemini=isGemini(vendor);
  return messages.map(m=>m.tool_calls?.length?{...m,tool_calls:toolCalls(m.tool_calls,gemini)}:m);
}

// Stable across the turns of one conversation. Keyed, so it reveals nothing about the prompt.
export async function conversationId(secret,caller,messages){
  const enc=new TextEncoder(),first=messages.find(m=>m.role==='user')??messages[0];
  const key=await crypto.subtle.importKey('raw',enc.encode(secret),{name:'HMAC',hash:'SHA-256'},false,['sign']);
  const mac=new Uint8Array(await crypto.subtle.sign('HMAC',key,enc.encode(JSON.stringify([caller,first.content??'']))));
  const hex=[...mac.slice(0,16)].map(b=>b.toString(16).padStart(2,'0')).join('');
  return hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/,'$1-$2-$3-$4-$5');
}

// Vendor messages can echo a prompt, so only one of these fixed words ever leaves this function.
const REASONS=[
  ['session',/session.?id|x-opencode-session/i],
  ['signature',/thought.?signature/i],
  ['quota',/quota|usage limit|limit reached|insufficient|credit|balance|billing/i],
  ['model',/model\b.{0,60}\b(?:not found|not supported|does not exist|unavailable|disabled)|unknown model/i],
  ['auth',/credential|api.?key|unauthorized|authentication|permission/i],
  ['max_tokens',/max_(?:completion_|output_)?tokens|context (?:length|window)/i],
  ['tools',/tool|function/i],
];
// Bounded in size and time: a slow or endless error body must not delay the fallback hop.
async function bodyPrefix(res,{maxBytes,timeoutMs}){
  const reader=res.body.getReader(),decoder=new TextDecoder();
  let text='',size=0,timer;
  const expired=new Promise(done=>{timer=setTimeout(done,timeoutMs,{done:true});});
  try{
    while(size<maxBytes){
      const {done,value}=await Promise.race([reader.read(),expired]);
      if(done)break;
      size+=value.length;text+=decoder.decode(value,{stream:true});
    }
  }finally{
    clearTimeout(timer);
    reader.cancel().catch(()=>{});
  }
  return text.slice(0,maxBytes);
}
export async function failureReason(res,limits={maxBytes:4096,timeoutMs:1000}){
  if(!res.body)return 'other';
  let text;
  try{text=await bodyPrefix(res,limits);}catch{return 'unreadable';}
  return REASONS.find(([,re])=>re.test(text))?.[0]??'other';
}
