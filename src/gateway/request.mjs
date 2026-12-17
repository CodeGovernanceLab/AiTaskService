// Only inline images in user messages can travel through both adapters.
const IMAGE_URL=/^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/]+={0,2})$/;
export const IMAGE_TOKENS=16384;
const ROLES=['system','developer','user','assistant','tool'];

export function imageSource(part){
  const url=part.image_url?.url;
  const match=typeof url==='string'&&IMAGE_URL.exec(url);
  if(!match||match[2].length%4!==0)return null;
  return {type:'base64',media_type:match[1],data:match[2]};
}

function validContent({role,content},vision){
  if(content==null||typeof content==='string')return true;
  if(!Array.isArray(content))return false;
  return content.every(part=>{
    if(part?.type==='text')return typeof part.text==='string';
    return vision&&role==='user'&&part?.type==='image_url'&&imageSource(part)!==null;
  });
}

const isObject=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
function validCall(call){
  if(call?.type!=='function'||typeof call.id!=='string'||typeof call.function?.name!=='string')return false;
  const args=call.function.arguments;
  if(typeof args!=='string')return false;
  try{return isObject(JSON.parse(args||'{}'));}catch{return false;}
}

function validMessage(m,capabilities){
  if(!ROLES.includes(m?.role)||!validContent(m,capabilities.includes('vision')))return false;
  if(m.role==='tool'&&(!capabilities.includes('tools')||typeof m.tool_call_id!=='string'||typeof m.content!=='string'))return false;
  if(m.tool_calls===undefined)return true;
  return capabilities.includes('tools')&&m.role==='assistant'&&Array.isArray(m.tool_calls)&&m.tool_calls.every(validCall);
}

function validTools({tools,tool_choice:choice},capabilities){
  if(tools===undefined&&choice===undefined)return true;
  if(!capabilities.includes('tools'))return false;
  if(tools!==undefined&&!(Array.isArray(tools)&&tools.every(t=>t?.type==='function'&&typeof t.function?.name==='string')))return false;
  return choice===undefined||['auto','none','required'].includes(choice)||(choice?.type==='function'&&typeof choice.function?.name==='string');
}

function validFormat(format,capabilities){
  if(format===undefined)return true;
  if(!capabilities.includes('json'))return false;
  if(format?.type==='json_object')return true;
  const spec=format?.json_schema;
  return format?.type==='json_schema'&&typeof spec?.name==='string'&&spec.name.length>0&&
    isObject(spec.schema)&&spec.schema.type==='object'&&closedSchema(spec.schema)&&(spec.strict===undefined||typeof spec.strict==='boolean');
}

// Every object in the schema must be closed (additionalProperties:false), as the caller contract requires.
function closedSchema(node){
  if(Array.isArray(node))return node.every(closedSchema);
  if(!isObject(node))return true;
  if(node.type==='object'&&node.additionalProperties!==false)return false;
  return Object.values(node).every(closedSchema);
}

export function validRequest(body,capabilities){
  const {messages,max_tokens:max,stream}=body;
  const streamOk=stream===undefined||stream===false||(stream===true&&capabilities.includes('stream'));
  return streamOk&&Number.isInteger(max)&&max>0&&Array.isArray(messages)&&messages.length>0&&
    messages.every(m=>validMessage(m,capabilities))&&validTools(body,capabilities)&&validFormat(body.response_format,capabilities);
}

// Count UTF-8 bytes for text, tools and schemas. Image cost is independent of encoded size.
export function estimateInput(body){
  let images=0;
  const messages=body.messages.map(m=>{
    if(!Array.isArray(m.content))return m;
    const content=m.content.map(part=>{
      if(part.type!=='image_url')return part;
      images++;
      return {type:'image_url'};
    });
    return {...m,content};
  });
  return new TextEncoder().encode(JSON.stringify({...body,messages})).length+images*IMAGE_TOKENS;
}
