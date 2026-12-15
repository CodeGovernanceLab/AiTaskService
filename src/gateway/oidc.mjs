// GitHub Actions OIDC verification and registry binding. Every condition must hold.
export const GITHUB_ISSUER='https://token.actions.githubusercontent.com';
export const ALLOWED_EVENTS=['schedule','workflow_dispatch','push','repository_dispatch'];
export const REQUIRED_CLAIMS=['repository_id','ref','event_name'];
const dec=new TextDecoder(),enc=new TextEncoder();
const unb64u=s=>Uint8Array.from(atob(s.replace(/-/g,'+').replace(/_/g,'/')),c=>c.charCodeAt(0));
export class OidcError extends Error{constructor(m){super(m);this.name='OidcError';}}
const no=m=>{throw new OidcError(m);};
async function verifiedClaims(jwt,jwks){
  const [h,p,s,extra]=String(jwt).split('.');
  if(!h||!p||!s||extra!==undefined)no('malformed');
  let head,claims;
  try{head=JSON.parse(dec.decode(unb64u(h)));claims=JSON.parse(dec.decode(unb64u(p)));}catch{no('malformed');}
  if(head.alg!=='RS256')no('alg');
  const jwk=(jwks?.keys??[]).find(k=>k.kid===head.kid&&k.kty==='RSA');if(!jwk)no('kid');
  const key=await crypto.subtle.importKey('jwk',{kty:'RSA',n:jwk.n,e:jwk.e,alg:'RS256',ext:true},{name:'RSASSA-PKCS1-v1_5',hash:'SHA-256'},false,['verify']);
  if(!await crypto.subtle.verify('RSASSA-PKCS1-v1_5',key,unb64u(s),enc.encode(`${h}.${p}`)))no('signature');
  return claims;
}
export async function verifyGithubOidc(jwt,{jwks,audience,now=Date.now()}){
  const claims=await verifiedClaims(jwt,jwks);
  const t=Math.floor(now/1000);
  if(claims.iss!==GITHUB_ISSUER)no('iss');
  const aud=Array.isArray(claims.aud)?claims.aud:[claims.aud];
  if(!aud.includes(audience))no('aud');
  if(!Number.isInteger(claims.exp)||t>=claims.exp)no('exp');
  if(Number.isInteger(claims.nbf)&&t+60<claims.nbf)no('nbf');
  return claims;
}
// Maps verified claims to exactly one live registry entry, or throws.
export function authorizeOidc(claims,reg){
  for(const k of REQUIRED_CLAIMS)if(typeof claims[k]!=='string'||!claims[k])no(`missing ${k}`);
  if(!ALLOWED_EVENTS.includes(claims.event_name))no('event');
  if(claims.ref!=='refs/heads/main')no('ref');
  const matches=reg.all.filter(c=>c.managed&&c.enabled&&c.auth.type==='github_oidc'&&
    String(c.auth.repository_id)===claims.repository_id&&c.auth.ref===claims.ref&&c.auth.workflow===claims[c.auth.workflow_claim]);
  if(matches.length!==1)no('not registered');
  return matches[0];
}
