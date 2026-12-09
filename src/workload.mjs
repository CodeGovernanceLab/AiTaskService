// Existing GitHub Actions caller grants, restricted to one configured project and REST resource.
const ISSUER = 'https://token.actions.githubusercontent.com';
const JWKS_URL = ISSUER + '/.well-known/jwks';
const TASK_SCOPES = ['tasks:read', 'tasks:submit', 'tasks:list'];
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const numericID = value => typeof value === 'string' && /^[1-9][0-9]*$/.test(value);
const rejected = () => {throw new Error('workload_token_rejected');};
let cachedKeys;
let refreshingKeys;
let grantsCache;

function decodePart(part) {
  if (!/^[A-Za-z0-9_-]+$/.test(part)) rejected();
  const bytes = Uint8Array.from(atob(part.replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0));
  return bytes;
}

function decodeToken(token) {
  if (typeof token !== 'string' || token.length > 16384) rejected();
  const parts = token.split('.');
  if (parts.length !== 3) rejected();
  const json = part => JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(decodePart(part)));
  const header = json(parts[0]), claims = json(parts[1]);
  if (!object(header) || !object(claims)) rejected();
  return {parts, header, claims};
}

/** Returns the token and its unverified decode when the bearer claims the GitHub issuer; otherwise null. Unverified issuer is only a selector; it never authorizes a request or selects a key URL. */
export function githubWorkloadToken(request) {
  const authorization = request.headers.get('authorization');
  if (!authorization?.startsWith('Bearer ')) return null;
  const token = authorization.slice(7);
  try {
    const decoded = decodeToken(token);
    return decoded.claims.iss === ISSUER ? {token, decoded} : null;
  } catch {return null;}
}

/** Grants are server-controlled configuration; parse only when the raw binding changes. */
function parsedGrants(env) {
  const source = env.GITHUB_WORKLOAD_GRANTS_JSON || '[]';
  if (!grantsCache || grantsCache.source !== source) grantsCache = {source, values: JSON.parse(source)};
  return grantsCache.values;
}

const WORKFLOW_PATH_RE = /^\.github\/workflows\/[A-Za-z0-9_-][A-Za-z0-9_.-]*\.ya?ml$/;
const REPO_NAME_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const GRANT_KEYS = new Set(['issuer', 'identity', 'subject', 'project', 'scopes', 'claims', 'provider', 'workflow_path']);
const validRepoName = value => typeof value === 'string' && REPO_NAME_RE.test(value) &&
  !value.split('/').some(part => ['.', '..'].includes(part));
const isImmutableGrant = grant => object(grant) && typeof grant.workflow_path === 'string' && grant.workflow_path.length > 0;

function matchesCandidate(grant, claims) {
  if (!object(grant) || !object(grant.claims)) return false;
  if (!Object.entries(grant.claims).every(([k, v]) => claims[k] === v)) return false;
  if (isImmutableGrant(grant)) {
    const repo = claims.repository, ref = grant.claims.ref;
    return validRepoName(repo) && typeof ref === 'string' && claims.workflow_ref === `${repo}/${grant.workflow_path}@${ref}`;
  }
  return grant.subject === claims.sub;
}

function validImmutableSubject(claims, ref) {
  const repo = claims.repository;
  if (!validRepoName(repo)) return false;
  const [owner, repository] = repo.split('/');
  if (claims.repository_owner !== owner) return false;
  if (claims.sub === `repo:${repo}:ref:${ref}`) return true;
  if (numericID(claims.repository_owner_id) && numericID(claims.repository_id)) {
    return claims.sub === `repo:${owner}@${claims.repository_owner_id}/${repository}@${claims.repository_id}:ref:${ref}`;
  }
  return false;
}

function configuredGrant(env, config, claims) {
  const audience = env.GITHUB_WORKLOAD_AUDIENCE;
  if (typeof audience !== 'string' || !audience || /\s/.test(audience)) rejected();
  const target = new URL(audience);
  if (target.protocol !== 'https:' || !target.hostname || target.username || target.password || target.search || target.hash) rejected();
  const grants = parsedGrants(env);
  if (!Array.isArray(grants) || !grants.length || grants.length>100) rejected();
  // Unverified claims select a candidate only. Signature and all constraints are checked below.
  const candidates = grants.filter(g => matchesCandidate(g, claims));
  if(candidates.length!==1)rejected();
  const grant=candidates[0],home=env.PROJECT_CONTEXTS?.[config.projectId];
  if(!object(home)||home.organization!==config.organization)rejected();
  const contexts=Object.entries(env.PROJECT_CONTEXTS??{}).filter(([,c])=>c.project===grant.project&&c.organization===config.organization);
  if(contexts.length!==1||contexts[0][1].ownerId!==home.ownerId)rejected();
  const [projectId,context]=contexts[0];
  if (!object(grant) || !object(context) || context.organization !== config.organization ||
      !validRepoName(context.project) ||
      typeof context.ownerId !== 'string' || !context.ownerId || grant.project !== context.project ||
      grant.issuer !== ISSUER || typeof grant.identity !== 'string' ||
      !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(grant.identity) ||
      grant.provider != null || Object.keys(grant).some(k => !GRANT_KEYS.has(k)) ||
      !Array.isArray(grant.scopes) || !grant.scopes.length || new Set(grant.scopes).size !== grant.scopes.length ||
      grant.scopes.some(scope => !TASK_SCOPES.includes(scope)) || !object(grant.claims)) rejected();
  const constraints = grant.claims, ref = constraints.ref;
  if (typeof ref !== 'string' ||
      !/^refs\/heads\/[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(ref) || ref.includes('..') || ref.includes('//') ||
      !ref.split('/').every(part => part && part !== '.') ||
      !Object.values(constraints).every(value => typeof value === 'string' && value.length > 0)) rejected();
  if (isImmutableGrant(grant)) {
    if (!WORKFLOW_PATH_RE.test(grant.workflow_path) || !numericID(constraints.repository_id) ||
        (constraints.repository_owner_id !== undefined && !numericID(constraints.repository_owner_id)) ||
        grant.subject != null || constraints.repository !== undefined || constraints.workflow_ref !== undefined) rejected();
    return {grant, context, audience, projectId, immutable: true};
  }
  if (constraints.repository !== context.project) rejected();
  const workflowPrefix = context.project + '/.github/workflows/';
  const workflow = constraints.workflow_ref;
  if (typeof workflow !== 'string' || !workflow.startsWith(workflowPrefix) || !workflow.endsWith('@' + ref) ||
      !/^[A-Za-z0-9_-][A-Za-z0-9_.-]*\.ya?ml$/.test(workflow.slice(workflowPrefix.length, -(ref.length + 1)))) rejected();
  const standardSubject = `repo:${context.project}:ref:${ref}`;
  const [owner, repository] = context.project.split('/');
  const immutableSubject = numericID(constraints.repository_owner_id) && numericID(constraints.repository_id)
    ? `repo:${owner}@${constraints.repository_owner_id}/${repository}@${constraints.repository_id}:ref:${ref}` : null;
  if (grant.subject !== standardSubject && (immutableSubject === null || grant.subject !== immutableSubject)) rejected();
  return {grant, context, audience, projectId, immutable: false};
}

async function signingKey(kid) {
  if (!cachedKeys || cachedKeys.until <= Date.now()) {
    if (!refreshingKeys) refreshingKeys = (async () => {
      const response = await fetch(JWKS_URL, {method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(5000)});
      if (response.status !== 200) rejected();
      const body = await response.json();
      if (!object(body) || !Array.isArray(body.keys) || !body.keys.length) rejected();
      // Imported keys live exactly as long as the JWKS snapshot they came from,
      // so a rotated key set re-imports on the same five-minute refresh as today.
      cachedKeys = {keys: body.keys, until: Date.now() + 300000, imported: new Map()};
    })();
    const pending = refreshingKeys;
    try { await pending; } finally { if (refreshingKeys === pending) refreshingKeys = undefined; }
  }
  const snapshot = cachedKeys;
  let key = snapshot.imported.get(kid);
  if (key === undefined) {
    const matches = snapshot.keys.filter(key => object(key) && key.kid === kid && key.kty === 'RSA' &&
      (key.alg === undefined || key.alg === 'RS256') && (key.use === undefined || key.use === 'sig') &&
      (key.key_ops === undefined || Array.isArray(key.key_ops) && key.key_ops.includes('verify')));
    if (matches.length !== 1) rejected();
    const {n, e} = matches[0];
    key = crypto.subtle.importKey('jwk', {kty: 'RSA', n, e, alg: 'RS256', ext: true, key_ops: ['verify']},
      {name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256'}, false, ['verify']);
    snapshot.imported.set(kid, key);
    // An import belongs to this exact JWKS snapshot, even if refresh completes
    // while it is pending. A rejected import must be retryable.
    key.catch(() => { if (snapshot.imported.get(kid) === key) snapshot.imported.delete(kid); });
  }
  return key;
}

/** Returns the existing service-binding identity shape; never a worker/provider identity. */
export async function authenticateGitHubWorkload(token, env, config, decoded) {
  const {parts, header, claims} = decoded ?? decodeToken(token);
  const {grant, context, audience, projectId, immutable} = configuredGrant(env, config, claims);
  if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid || header.kid.length > 256 ||
      header.typ !== undefined && header.typ !== 'JWT' || header.crit !== undefined || header.b64 !== undefined ||
      header.jku !== undefined || header.x5u !== undefined) rejected();
  if (claims.iss !== ISSUER || claims.aud !== audience ||
      !['exp', 'iat', 'nbf'].every(name => Number.isSafeInteger(claims[name])) ||
      claims.exp <= Date.now() / 1000 || claims.iat > Date.now() / 1000 || claims.nbf > Date.now() / 1000 ||
      claims.exp <= claims.iat || claims.exp <= claims.nbf || !numericID(claims.actor_id) ||
      typeof claims.event_name === 'string' && claims.event_name.startsWith('pull_request') ||
      Object.entries(grant.claims).some(([name, value]) => claims[name] !== value)) rejected();
  if (immutable) {
    if (!validImmutableSubject(claims, grant.claims.ref) ||
        claims.workflow_ref !== `${claims.repository}/${grant.workflow_path}@${grant.claims.ref}`) rejected();
  } else if (claims.sub !== grant.subject || claims.repository_owner !== context.project.split('/')[0]) {
    rejected();
  }
  const key = await signingKey(header.kid);
  const verified = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, decodePart(parts[2]),
    new TextEncoder().encode(parts[0] + '.' + parts[1]));
  if (!verified) rejected();
  let scopes = [...grant.scopes];
  if (claims.scope !== undefined) {
    if (typeof claims.scope !== 'string') rejected();
    scopes = scopes.filter(scope => claims.scope.split(/\s+/).includes(scope));
  }
  return Object.freeze({organization: config.organization, projectId, ownerId: context.ownerId,
    // Kept for the internal RPC shape only. The signed actor ID grants no authority.
    githubUserId: claims.actor_id, clientId: grant.identity, provider: null,
    scopes: Object.freeze(scopes), resource: config.origin + '/v1/tasks'});
}

export function workloadOperation(request) {
  const path = new URL(request.url).pathname;
  if (request.method === 'GET' && ['/v1/tasks', '/v1/tasks/stats'].includes(path)) return 'tasks:list';
  return request.method === 'POST' && (path === '/v1/tasks' || /^\/v1\/tasks\/[^/]+\/(messages|cancel)$/.test(path)) ? 'tasks:submit'
    : request.method === 'GET' && (/^\/v1\/tasks\/[^/]+(\/events)?$/.test(path)) ? 'tasks:read' : null;
}
