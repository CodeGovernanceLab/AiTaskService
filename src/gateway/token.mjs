// Short-lived HMAC-SHA256 JWT with a kid header (stateless verification).
export const MAX_TTL_SECONDS=3600;
const enc=new TextEncoder(),dec=new TextDecoder();
const b64u=b=>btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
const unb64u=s=>Uint8Array.from(atob(s.replace(/-/g,'+').replace(/_/g,'/')),c=>c.charCodeAt(0));
const json=o=>b64u(enc.encode(JSON.stringify(o)));
const hmacKey=(secret,use)=>crypto.subtle.importKey('raw',enc.encode(secret),{name:'HMAC',hash:'SHA-256'},false,[use]);
export async function signToken({sub,cls,models,ttl=MAX_TTL_SECONDS},{keys,activeKid},now=Date.now()){
  const secret=keys?.[activeKid];if(!secret)throw new Error('no active signing key');
  const iat=Math.floor(now/1000),exp=iat+Math.min(ttl,MAX_TTL_SECONDS);
  const body=`${json({alg:'HS256',typ:'JWT',kid:activeKid})}.${json({sub,cls,models,iat,exp})}`;
  const sig=await crypto.subtle.sign('HMAC',await hmacKey(secret,'sign'),enc.encode(body));
  return {token:`${body}.${b64u(sig)}`,expires_at:new Date(exp*1000).toISOString()};
}
// Returns claims or null; never throws on bad input.
export async function verifyToken(token,{keys},now=Date.now()){
  try{
    const [h,p,s,extra]=String(token).split('.');if(!h||!p||!s||extra!==undefined)return null;
    const head=JSON.parse(dec.decode(unb64u(h)));
    if(head.alg!=='HS256'||typeof head.kid!=='string'||!Object.hasOwn(keys??{},head.kid))return null;
    if(!await crypto.subtle.verify('HMAC',await hmacKey(keys[head.kid],'verify'),unb64u(s),enc.encode(`${h}.${p}`)))return null;
    const c=JSON.parse(dec.decode(unb64u(p))),t=Math.floor(now/1000);
    if(!Number.isInteger(c.iat)||!Number.isInteger(c.exp)||c.exp-c.iat>MAX_TTL_SECONDS||t>=c.exp||c.iat>t+60)return null;
    if(typeof c.sub!=='string'||typeof c.cls!=='string'||!Array.isArray(c.models))return null;
    return c;
  }catch{return null;}
}
// Effective scope = issued scope INTERSECT current registry entry (class must match, models intersect).
export function effectiveScope(claims,entry){
  if(!entry||claims.cls!==entry.class)return null;
  const models=entry.models.filter(m=>claims.models.includes(m));
  return models.length?{class:entry.class,models}:null;
}
