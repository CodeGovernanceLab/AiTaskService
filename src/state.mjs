import {initializeTaskMetadata,listTaskMetadata,taskMetadataStats} from './task-metadata.mjs';
import {imageMaterials} from './image-materials.mjs';
import {workerContext} from './projects.mjs';
import {callbackURL,signingKey,signedHeaders} from './webhooks.mjs';
import {callbackHost,classifyDelivery,emitEventLog,shortSubscriptionId} from './delivery-log.mjs';
import {apiConfiguration,apiModelCandidates,executeAPI,selectAPIModel} from './api.mjs';
import {CompletionWebhooks} from './completion-webhooks.mjs';
import {getProviderHealth,initializeProviderHealth,listProviderHealth,recordProviderFailure,recordProviderSuccess} from './provider-health.mjs';
import {agentCapabilities,claimTimeoutSeconds,eventSubscriptionProviders,usesEventSubscription,usesOutboundTrigger,usesPullPoll,validateAgentProviders,validateAgentTrigger,wakeAgent} from './agent-adapters.mjs';
import {loadProjectPolicies} from './policies.mjs';
import {resolveTaskSubmission} from './task-admission.mjs';
import {outputValid} from './validation.mjs';
import {serialize,valueOf,objectNode,nodeFrom,parseJson,replaceFields} from './canonical.mjs';
import {admittedProviders,configuredProviderMode,EVENT_AGENTS,providerReadiness,requestHasImage,validateRoutingConfig} from './routing.mjs';
import { DurableObject } from "cloudflare:workers";

// M1 is a storage capability, not an HTTP API or an authentication layer.
export default {
  fetch() {
    return Response.json({ error: "not_found" }, { status: 404 });
  },
};

const TERMINAL = new Set(["completed", "failed", "invalid_output", "cancelled"]);
const fail = (name, message) => { throw Object.assign(new Error(message), { name }); };
const conflict = (message) => fail("Conflict", message);
const invalid = (message) => fail("ValueError", message);
const denied = (message) => fail("PermissionError", message);
const missing = () => fail("NotFound", "task not found");
const now = () => Date.now() / 1000;
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const bytes = (value) => new TextEncoder().encode(value);

async function digest(body) {
  const hash = await crypto.subtle.digest("SHA-256", bytes(body));
  return Array.from(new Uint8Array(hash), (part) => part.toString(16).padStart(2, "0")).join("");
}

function ensureColumn(sql, table, name, definition) {
  if (!sql.exec(`PRAGMA table_info(${table})`).toArray().some((column) => column.name === name)) {
    sql.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
  }
}

function deliveryTaskId(body) {
  try {
    const parsed = JSON.parse(body);
    const taskId = parsed?.data?.task_id;
    if (parsed?.name === 'task.requested' && typeof taskId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(taskId)) return taskId;
  } catch { /* The body is never copied into the log. */ }
  return 'invalid-task';
}

function parseBody(body) {
  if (typeof body !== "string") invalid("a prepared canonical JSON body is required");
  try { return JSON.parse(body); } catch { invalid("invalid JSON body"); }
}

function key(value, label = "Idempotency-Key is required (1..200 characters)") {
  if (typeof value !== "string" || Array.from(value).length < 1 || Array.from(value).length > 200) invalid(label);
}

function noExternalReferences(value) {
  if (!object(value) && !Array.isArray(value)) return;
  for (const [name, item] of Object.entries(value)) {
    if (["$ref", "$dynamicRef"].includes(name) && (typeof item !== "string" || !item.startsWith("#"))) {
      invalid("external schema references are forbidden");
    }
    noExternalReferences(item);
  }
}

// Trusted callers must perform the full existing Python contract validation
// (including Draft 2020-12) BEFORE invoking this capability. Canonical JSON bytes
// come from ai_service.runtime._json; JavaScript JSON.stringify is not equivalent
// for Python floats such as 1.0. No external caller may prepare its own verdict.
const isFlagEnabled=(v)=>v===true||v==='true'||v==='1';
const bytesToBase64=(bytes)=>{
  let bin='';
  for(let i=0;i<bytes.length;i++)bin+=String.fromCharCode(bytes[i]);
  return btoa(bin);
};
const base64ToBytes=(b64)=>{
  const bin=atob(b64),out=new Uint8Array(bin.length);
  for(let i=0;i<bin.length;i++)out[i]=bin.charCodeAt(i);
  return out;
};

export class TaskStore extends DurableObject {
  constructor(ctx, env, organization) {
    super(ctx, env);
    if (env.ORGANIZATION_ID !== organization) denied("namespace organization mismatch");
    this.policies = loadProjectPolicies(env);
    validateAgentProviders(env);
    this.sql = ctx.storage.sql;
    this.env = env;
    this.apiInFlight = new Set();
    this.nativeInFlight = new Set();
    this.completionWatchdog = null;
    this.completions = new CompletionWebhooks(this.sql, env);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, idem TEXT NOT NULL,
        digest TEXT NOT NULL, provider TEXT NOT NULL, request TEXT NOT NULL,
        status TEXT NOT NULL, handle TEXT, output TEXT, artifacts TEXT NOT NULL DEFAULT '[]',
        error TEXT, created REAL NOT NULL, updated REAL NOT NULL,
        deadline REAL NOT NULL, cancel_sent INTEGER NOT NULL DEFAULT 0,
        worker TEXT, attempt TEXT, revision INTEGER NOT NULL DEFAULT 1, report_digest TEXT, report_json TEXT,
        UNIQUE(owner, idem));
      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL,
        status TEXT NOT NULL, created REAL NOT NULL, fanout_noted INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS native_notifications (seq INTEGER PRIMARY KEY, status TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS messages (
        task_id TEXT NOT NULL, idem TEXT NOT NULL, body TEXT NOT NULL,
        revision INTEGER NOT NULL, created REAL NOT NULL,
        PRIMARY KEY(task_id, idem));
    `);
    this.sql.exec('CREATE TABLE IF NOT EXISTS muse_polls (owner TEXT PRIMARY KEY, identity_json TEXT NOT NULL, seen REAL NOT NULL)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS agent_presence (owner TEXT NOT NULL, provider TEXT NOT NULL, last_seen REAL NOT NULL, PRIMARY KEY(owner,provider))');
    this.sql.exec(`CREATE TABLE IF NOT EXISTS completion_deliveries (
      route TEXT NOT NULL, seq INTEGER NOT NULL, owner TEXT NOT NULL, body TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt REAL NOT NULL DEFAULT 0, PRIMARY KEY(route,seq));`);
    initializeTaskMetadata(this.sql);
    initializeProviderHealth(this.sql);
    // Local M1 stores may predate canonical report preservation. Never invent a
    // report body for old rows: the lost numeric lexemes cannot be recovered.
    if (!this.sql.exec("PRAGMA table_info(tasks)").toArray().some((column) => column.name === "report_json")) {
      this.sql.exec("ALTER TABLE tasks ADD COLUMN report_json TEXT");
    }
    this.sql.exec(`CREATE TABLE IF NOT EXISTS subscriptions (
      id TEXT PRIMARY KEY, principal TEXT NOT NULL, owner TEXT NOT NULL, identity_json TEXT NOT NULL,
      url TEXT NOT NULL, secret TEXT NOT NULL, previous_secret TEXT, previous_expires REAL,
      expires REAL NOT NULL, start_seq INTEGER NOT NULL, created REAL NOT NULL, deleted REAL,
      last_attempt_at REAL, last_status INTEGER, last_error_class TEXT,
      consecutive_failures INTEGER NOT NULL DEFAULT 0, expiry_logged INTEGER NOT NULL DEFAULT 0,
      ttl_seconds INTEGER, non_expiring INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS event_deliveries (
      subscription TEXT NOT NULL, seq INTEGER NOT NULL, body TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt REAL NOT NULL DEFAULT 0, PRIMARY KEY(subscription,seq));`);
    ensureColumn(this.sql, 'events', 'fanout_noted', 'INTEGER NOT NULL DEFAULT 0');
    ensureColumn(this.sql, 'subscriptions', 'last_attempt_at', 'REAL');
    ensureColumn(this.sql, 'subscriptions', 'last_status', 'INTEGER');
    ensureColumn(this.sql, 'subscriptions', 'last_error_class', 'TEXT');
    ensureColumn(this.sql, 'subscriptions', 'consecutive_failures', 'INTEGER NOT NULL DEFAULT 0');
    ensureColumn(this.sql, 'subscriptions', 'expiry_logged', 'INTEGER NOT NULL DEFAULT 0');
    // Additive TTL columns: older Durable Object SQLite rows keep delivering with non_expiring=0.
    ensureColumn(this.sql, 'subscriptions', 'ttl_seconds', 'INTEGER');
    ensureColumn(this.sql, 'subscriptions', 'non_expiring', 'INTEGER NOT NULL DEFAULT 0');
    // Pull delivery columns are additive: old rows keep NULL until routed agent submission.
    ensureColumn(this.sql, 'tasks', 'fallbacks', 'TEXT');
    ensureColumn(this.sql, 'tasks', 'assigned_at', 'REAL');
  }

  fetch() {
    return Response.json({ error: "not_found" }, { status: 404 });
  }

  #policy(owner) {
    const policy = Object.hasOwn(this.policies, owner) ? this.policies[owner] : null;
    if (!policy) denied("project is not admitted");
    if (policy.routing) {
      const configured = {...(this.env.AGENT_PROVIDERS ?? {}), ...(this.env.API_PROVIDERS ?? {})};
      const providerModes = Object.fromEntries(
        Object.entries(configured).map(([name, item]) => [name, configuredProviderMode(item)]),
      );
      validateRoutingConfig(policy.routing, policy.models, policy.providers, providerModes);
    }
    return policy;
  }

  #eventProviders() {
    if (this.env?.AGENT_PROVIDERS == null) return [...EVENT_AGENTS];
    return eventSubscriptionProviders(this.env);
  }

  #row(owner, taskId) {
    if (!Object.hasOwn(this.policies, owner)) missing();
    const rows = this.sql.exec("SELECT * FROM tasks WHERE id=? AND owner=?", taskId, owner).toArray();
    if (rows.length !== 1) missing();
    return rows[0];
  }

  #record(row) {
    const result = { ...row };
    for (const name of ["request", "handle", "output", "artifacts"]) {
      result[name] = result[name] === null ? null : JSON.parse(result[name]);
    }
    // Routing handoff internals stay private to the store: neither the caller
    // REST record nor the assigned agent's MCP snapshot may expose them.
    for (const name of ["idem", "digest", "cancel_sent", "report_digest", "report_json", "claimed_at", "completed_at", "fallbacks", "assigned_at"]) delete result[name];
    return { ...result, result_kind: "advisory" };
  }

  #state(taskId, status, fields = {}, recordedAt = now()) {
    if (TERMINAL.has(status)) fields = {...fields, completed_at: recordedAt};
    const names = Object.keys(fields);
    this.sql.exec(`UPDATE tasks SET status=?,updated=?${names.map((name) => `,${name}=?`).join("")} WHERE id=?`,
      status, recordedAt, ...Object.values(fields), taskId);
    this.sql.exec("INSERT INTO events(task_id,status,created) VALUES(?,?,?)", taskId, status, recordedAt);
    if (TERMINAL.has(status)) {
      const eventId = this.sql.exec("SELECT last_insert_rowid() AS id").one().id;
      this.completions.enqueue(this.sql.exec("SELECT id,owner,revision,COALESCE(json_extract(request,'$.profile'),'default') AS profile FROM tasks WHERE id=?", taskId).one(), status, eventId);
    }
  }

  #agentRow(owner, taskId, providerName) {
    const row = this.#row(owner, taskId);
    if (JSON.parse(row.request).mode !== "agent" || row.provider !== providerName || !admittedProviders(this.#policy(owner)).has(providerName)) {
      denied("worker is not assigned to this task");
    }
    return row;
  }

  async submit(owner, idempotencyKey, canonicalRequest) {
    const policy = this.#policy(owner);
    key(idempotencyKey);
    let request = parseBody(canonicalRequest);
    const allowed = new Set(["mode", "profile", "objective", "model", "materials", "output_schema", "timeout_seconds", "issue", "scenario", "complexity", "reasoning_effort"]);
    if (!object(request) || Object.keys(request).some((name) => !allowed.has(name))) invalid("unknown task fields");
    const usesRouting = Boolean(policy.routing) && typeof request.scenario === "string";
    const required = usesRouting ? ["objective", "output_schema"] : ["mode", "objective", "model", "output_schema"];
    if (!required.every((name) => Object.hasOwn(request, name))) {
      invalid(usesRouting ? "objective and output_schema are required" : "mode, objective, model and output_schema are required");
    }
    if (typeof request.objective !== "string" || !request.objective.trim()) invalid("objective is required");
    if (Object.hasOwn(request, "mode") && typeof request.mode !== "string") invalid("mode and model must be strings");
    if (bytes(canonicalRequest).length > policy.max_request_bytes) invalid("request too large");
    const requestDigest = await digest(canonicalRequest);
    const existing = this.sql.exec("SELECT * FROM tasks WHERE owner=? AND idem=?", owner, idempotencyKey).toArray()[0];
    if (existing) {
      if (existing.digest !== requestDigest) conflict("idempotency key already binds a different request");
      // Replay still wakes the processor in case the first attempt persisted
      // the row but failed before scheduling an alarm.
      await this.#wake();
      return this.#record(existing);
    }
    const activeCount = this.#activeTaskCount(owner, now());
    if (activeCount >= policy.max_active) conflict("project active task quota exhausted");
    const timeout = Object.hasOwn(request, "timeout_seconds") ? request.timeout_seconds : policy.max_timeout_seconds;
    const resolved = await resolveTaskSubmission({
      env: this.env,
      owner,
      policy,
      request,
      canonicalRequest,
      usesRouting,
      isSubscribed: (candidate) => this.#liveSubscription(owner, candidate),
      lastSeen: (candidate) => this.#presence(owner, candidate),
      providerHealth: (candidate) => getProviderHealth(this.sql, candidate, now()),
      onProviderRejection: (candidate, err) => this.#recordRejection(candidate, err),
      denied,
      invalid,
    });
    const {provider, body} = resolved;
    request = resolved.request;
    if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > policy.max_timeout_seconds) invalid("timeout_seconds exceeds project policy");
    if (!Array.isArray(Object.hasOwn(request, "materials") ? request.materials : [])) invalid("materials must be an array");
    if (Object.hasOwn(request, "issue")) denied("App comments are not configured");
    if (!object(request.output_schema)) invalid("output_schema must be an object");
    noExternalReferences(request.output_schema);
    if (bytes(body).length > policy.max_request_bytes) invalid("request too large");
    if(provider==='dot')imageMaterials(request.materials??[]);
    const record = this.ctx.storage.transactionSync(() => {
      const old = this.sql.exec("SELECT * FROM tasks WHERE owner=? AND idem=?", owner, idempotencyKey).toArray()[0];
      if (old) {
        if (old.digest !== requestDigest) conflict("idempotency key already binds a different request");
        return this.#record(old);
      }
      const timestamp = now();
      const count = this.#activeTaskCount(owner, timestamp);
      if (count >= policy.max_active) conflict("project active task quota exhausted");
      const taskId = crypto.randomUUID();
      const routedAgent = usesRouting && request.mode === "agent";
      const storedFallbacks = usesRouting && Array.isArray(resolved.fallbacks) && resolved.fallbacks.length
        ? JSON.stringify(resolved.fallbacks) : null;
      this.sql.exec("INSERT INTO tasks(id,owner,idem,digest,provider,request,status,created,updated,deadline,fallbacks,assigned_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
        taskId, owner, idempotencyKey, requestDigest, provider, body, "queued", timestamp, timestamp, timestamp + timeout,
        storedFallbacks, routedAgent ? timestamp : null);
      this.sql.exec("INSERT INTO events(task_id,status,created) VALUES(?,?,?)", taskId, "queued", timestamp);
      return this.#record(this.#row(owner, taskId));
    });
    await this.#wake();
    return record;
  }

  #activeTaskCount(owner, timestamp) {
    return this.sql.exec(
      "SELECT COUNT(*) AS n FROM tasks WHERE owner=? AND status NOT IN ('completed','failed','invalid_output','cancelled') AND NOT (status='outcome_unknown' AND deadline<=?)",
      owner,
      timestamp,
    ).one().n;
  }

  async lookup(owner, idempotencyKey, requestSHA256) {
    this.#policy(owner);
    key(idempotencyKey, "a frozen Idempotency-Key is required (1..200 characters)");
    if (/[\r\n]/.test(idempotencyKey)) invalid("a frozen Idempotency-Key is required (1..200 characters)");
    if (typeof requestSHA256 !== "string" || !/^[0-9a-f]{64}$/.test(requestSHA256)) invalid("a full lowercase request SHA256 is required");
    const rows = this.sql.exec("SELECT * FROM tasks WHERE owner=? AND idem=?", owner, idempotencyKey).toArray();
    // Digest is the frozen client request identity. Scenario routing may store
    // filled model/complexity/effort fields that differ from that preimage.
    if (rows.length !== 1 || rows[0].digest !== requestSHA256) missing();
    return this.#record(rows[0]);
  }

  projectForTask(projects,taskId) {
    key(taskId,'task ID required');
    const row=this.sql.exec('SELECT owner FROM tasks WHERE id=?',taskId).toArray()[0];
    if(!row||!Array.isArray(projects)||!projects.includes(row.owner))missing();
    this.#policy(row.owner);return row.owner;
  }

  listMetadata(owner, query) {
    this.#policy(owner);
    return listTaskMetadata(this.sql, owner, query);
  }

  metadataStats(owner, query) {
    this.#policy(owner);
    return taskMetadataStats(this.sql, owner, query, now());
  }

  get(owner, taskId) {
    return this.#record(this.#row(owner, taskId));
  }

  // Trusted adapter snapshot: raw JSON preserves Python float/exponent lexemes.
  // It is evidence for serialization, not a schema or authorization verdict.
  // Returning the record in the same synchronous read avoids mixing revisions
  // from separate get()/getCanonical() calls at the API boundary.
  getCanonical(owner, taskId) {
    const row = this.#row(owner, taskId);
    return {
      record: this.#record(row), request_json: row.request, report_json: row.report_json,
      messages: this.sql.exec("SELECT revision,created,body FROM messages WHERE task_id=? ORDER BY revision", taskId).toArray(),
    };
  }

  // Narrow replacement for the existing _advance queued -> submitting write.
  // It does not invoke any provider. A false ticket NEVER permits submission.
  beginSubmission(owner, taskId) {
    return this.ctx.storage.transactionSync(() => {
      const row = this.#row(owner, taskId);
      if (row.status !== "queued") return { task: this.#record(row), should_submit: false };
      if (now() >= row.deadline) {
        this.#state(taskId, "cancelled", { error: "deadline_before_submission" });
        return { task: this.get(owner, taskId), should_submit: false };
      }
      this.#state(taskId, "submitting");
      return { task: this.get(owner, taskId), should_submit: true };
    });
  }

  claim(owner, taskId, providerName, worker, attemptId) {
    key(attemptId, "a stable attempt_id is required");
    return this.ctx.storage.transactionSync(() => {
      const row = this.#agentRow(owner, taskId, providerName);
      if (row.attempt && (row.worker !== worker || row.attempt !== attemptId)) conflict("task already belongs to another execution attempt");
      if (!row.attempt) {
        if (this.env.AGENT_PROVIDERS?.[providerName]?.enabled !== true) denied("worker is not assigned to this task");
        if (!["submitting", "running", "outcome_unknown"].includes(row.status)) conflict("task cannot be claimed in its current state");
        if (now() >= row.deadline) conflict("task deadline passed");
        this.#state(taskId, "running", { worker, attempt: attemptId, error: null, claimed_at: now() });
      }
      return { ...this.get(owner, taskId), attempt_id: attemptId, messages: this.messages(owner, taskId) };
    });
  }

  // Storage commit for a report already checked by a TRUSTED schema adapter.
  // preparedReport.body is Python _json({revision,status,output,artifacts}).
  // terminal_status preserves invalid_output without changing the replay digest
  // of the original completed report. This method MUST NOT be a raw MCP handler.
  async commitReport(owner, taskId, providerName, worker, attemptId, preparedReport) {
    const policy = this.#policy(owner);
    const report = parseBody(preparedReport?.body);
    if (!object(report) || Object.keys(report).sort().join(",") !== "artifacts,output,revision,status") invalid("invalid prepared report fields");
    if (!["completed", "failed", "cancelled"].includes(report.status)) invalid("report status must be completed, failed or cancelled");
    if (!Array.isArray(report.artifacts)) invalid("artifacts must be an array");
    const terminalStatus = preparedReport.terminal_status;
    if (report.status === "completed" ? !["completed", "invalid_output"].includes(terminalStatus) : terminalStatus !== report.status) {
      invalid("trusted report normalization is required");
    }
    if (bytes(preparedReport.body).length > policy.max_request_bytes) invalid("report too large");
    const reportDigest = await digest(preparedReport.body);
    return this.ctx.storage.transactionSync(() => {
      const row = this.#agentRow(owner, taskId, providerName);
      if (!row.attempt || row.worker !== worker || row.attempt !== attemptId) denied("report does not match the task owner and attempt");
      if (!Number.isSafeInteger(report.revision) || report.revision !== row.revision) conflict("materials changed; read the current revision before reporting");
      if (row.report_digest) {
        if (row.report_digest !== reportDigest) conflict("a different final report already exists");
        return this.#record(row);
      }
      if (!["running", "cancel_requested"].includes(row.status)) conflict("task is not accepting results");
      const acceptedAt = now();
      if (terminalStatus === "completed" && acceptedAt >= row.deadline) conflict("task deadline passed");
      this.#state(taskId, terminalStatus, {
        output: terminalStatus === "invalid_output" ? "null" : JSON.stringify(report.output),
        artifacts: JSON.stringify(report.artifacts), report_digest: reportDigest, report_json: preparedReport.body,
        error: terminalStatus === "invalid_output" ? "output_schema_mismatch" : null,
      }, acceptedAt);
      return this.get(owner, taskId);
    });
    if(this.completions.routes.size)await this.#wake();
    return record;
  }

  async message(owner, taskId, idempotencyKey, canonicalMessage) {
    key(idempotencyKey, "Idempotency-Key is required");
    const message = parseBody(canonicalMessage);
    if (!object(message) || Object.keys(message).some((name) => !["text", "materials"].includes(name)) || typeof message.text !== "string") {
      invalid("message requires text and optional materials");
    }
    if (!Array.isArray(Object.hasOwn(message, "materials") ? message.materials : [])) invalid("materials must be an array");
    if (bytes(canonicalMessage).length > this.#policy(owner).max_request_bytes) invalid("message too large");
    const record = this.ctx.storage.transactionSync(() => {
      const row = this.#row(owner, taskId);
      const old = this.sql.exec("SELECT body FROM messages WHERE task_id=? AND idem=?", taskId, idempotencyKey).toArray()[0];
      if (old) {
        if (old.body !== canonicalMessage) conflict("message key binds different content");
      } else {
        if (TERMINAL.has(row.status) || row.status === "cancel_requested" || JSON.parse(row.request).mode !== "agent") conflict("task does not accept follow-ups");
        if (requestHasImage({materials: message.materials ?? []}) && agentCapabilities(this.env, row.provider).image_input === false) {
          invalid("task provider does not accept image input");
        }
        const timestamp = now();
        this.sql.exec("INSERT INTO messages(task_id,idem,body,revision,created) VALUES(?,?,?,?,?)", taskId, idempotencyKey, canonicalMessage, row.revision + 1, timestamp);
        this.sql.exec("UPDATE tasks SET revision=?,updated=? WHERE id=?", row.revision + 1, timestamp, taskId);
        this.sql.exec("INSERT INTO events(task_id,status,created) VALUES(?,?,?)", taskId, "message", timestamp);
      }
      return this.get(owner, taskId);
    });
    await this.#wake();
    return record;
  }

  messages(owner, taskId) {
    this.#row(owner, taskId);
    return this.sql.exec("SELECT * FROM messages WHERE task_id=? ORDER BY revision", taskId).toArray()
      .map((row) => ({ revision: row.revision, created: row.created, ...JSON.parse(row.body) }));
  }

  events(owner, taskId, after = 0) {
    this.#row(owner, taskId);
    return this.sql.exec("SELECT seq,status,created FROM events WHERE task_id=? AND seq>? ORDER BY seq LIMIT 100", taskId, after).toArray();
  }
  async #wake(at=Date.now()+10) {
    const existing=await this.ctx.storage.getAlarm();
    if(existing===null||existing>at)await this.ctx.storage.setAlarm(at);
  }

  async #eventAccess(owner,identity,scopes=['events:subscribe']) {
    if(!EVENT_AGENTS.has(identity.provider)||typeof identity.grantId!=='string'||!identity.grantId||!scopes.every(scope=>identity.scopes?.includes(scope)))return false;
    if(!Object.hasOwn(this.policies,owner) || !admittedProviders(this.policies[owner]).has(identity.provider) ||
      this.env.AGENT_PROVIDERS?.[identity.provider]?.enabled!==true) return false;
    // Provider 1.2.4 persists grants under this key. No bearer token is stored.
    // Do not cache authority across admissions, sends, retries or restarts.
    let grant;
    try { grant=await this.env.OAUTH_KV.get(`grant:github-${identity.githubUserId}:${identity.grantId}`,{type:'json'}); }
    catch { return false; }
    if(!grant||grant.id!==identity.grantId||grant.userId!==`github-${identity.githubUserId}`||grant.clientId!==identity.clientId||grant.resource!==identity.resource||
      !Array.isArray(grant.scope)||!scopes.every(scope=>grant.scope.includes(scope))||
      (grant.expiresAt!==undefined&&(!Number.isFinite(grant.expiresAt)||grant.expiresAt<=now())))return false;
    let project;try{project=workerContext(this.env,identity,owner);}catch{return false;}
    const client=this.env.AUTH_CLIENTS?.[identity.clientId];
    if(!project||project.project!==owner||client?.provider!==identity.provider||!scopes.every(scope=>client.scopes?.includes(scope)))return false;
    let admissions;try{admissions=JSON.parse(this.env.ADMISSIONS_JSON??'[]');}catch{return false;}
    return admissions.some(a=>a.githubUserId===identity.githubUserId&&a.ownerId===project.ownerId&&a.clientIds.includes(identity.clientId)&&a.providers.includes(identity.provider)&&scopes.every(scope=>a.scopes.includes(scope)));
  }

  async #liveSubscription(owner, provider='dot') {
    for(const sub of this.sql.exec('SELECT * FROM subscriptions WHERE owner=? AND deleted IS NULL AND (non_expiring=1 OR expires>?)',owner,now()).toArray()){
      const identity=JSON.parse(sub.identity_json);
      if(identity.provider!==provider)continue;
      if(await this.#eventAccess(owner,identity)&&this.#subscriptionLive(sub))return true;
    }
    return false;
  }

  #presence(owner, provider) {
    const row = this.sql.exec('SELECT last_seen FROM agent_presence WHERE owner=? AND provider=?', owner, provider).toArray()[0];
    return row ? row.last_seen : null;
  }

  // Polling records liveness only after the caller's project list has been authorized.
  async recordAgentPresence(provider, projects, timestamp = now()) {
    for (const owner of projects) {
      this.sql.exec(`INSERT INTO agent_presence(owner,provider,last_seen) VALUES(?,?,?)
        ON CONFLICT(owner,provider) DO UPDATE SET last_seen=excluded.last_seen`, owner, provider, timestamp);
    }
    // A late poll can make a due fallback ready; re-run the handoff pass soon.
    await this.#wake();
  }

  // All eligible tasks across the worker's projects, oldest assignment first.
  // A single hourly poll drains up to the requested limit instead of one task.
  listAssignedTasks(provider, worker, projects, limit = 10) {
    const rows = [];
    for (const owner of projects) {
      rows.push(...this.sql.exec(`SELECT * FROM tasks WHERE owner=? AND provider=?
        AND json_extract(request,'$.mode')='agent' AND (
          ((worker IS NULL AND attempt IS NULL) AND status IN ('running','outcome_unknown'))
          OR (worker=? AND status IN ('running','cancel_requested')))
        ORDER BY assigned_at ASC, created ASC, id ASC LIMIT ?`, owner, provider, worker, limit).toArray());
    }
    return rows.sort((a, b) => (a.assigned_at ?? 0) - (b.assigned_at ?? 0) || a.created - b.created || a.id.localeCompare(b.id)).slice(0, limit);
  }

  // A fallback must pass the same checks as an initial submission: current
  // project admission of provider and model, live readiness, a valid outbound
  // trigger for push providers, and the capabilities the task now needs
  // (including images added through follow-up messages).
  async #handoffReady(owner, taskId, fallback, request, timestamp, {allowCooldown = false} = {}) {
    const provider = fallback.provider;
    let policy;
    try { policy = this.#policy(owner); } catch { return false; }
    if (!admittedProviders(policy).has(provider) || !policy.models?.[provider]?.includes(fallback.model)) return false;
    if (usesOutboundTrigger(this.env, provider)) {
      try { validateAgentTrigger(this.env, provider); } catch { return false; }
    }
    const configured = {...(this.env.AGENT_PROVIDERS ?? {}), ...(this.env.API_PROVIDERS ?? {})};
    const active = await this.#liveSubscription(owner, provider);
    const [ready] = providerReadiness(provider, {
      env: this.env,
      configuredProviders: configured,
      activeSubscriptions: active ? new Set([provider]) : new Set(),
      lastSeen: this.#presence(owner, provider),
      now: timestamp,
      health: allowCooldown ? null : getProviderHealth(this.sql, provider, timestamp),
    });
    if (!ready) return false;
    if (agentCapabilities(this.env, provider).image_input !== false) return true;
    const followUps = this.sql.exec("SELECT body FROM messages WHERE task_id=?", taskId).toArray().flatMap((row) => {
      try { const body = JSON.parse(row.body); return Array.isArray(body?.materials) ? body.materials : []; } catch { return []; }
    });
    const materials = [...(Array.isArray(request?.materials) ? request.materials : []), ...followUps];
    return !requestHasImage({materials});
  }

  async #chooseFallback(task, fallbacks, request, timestamp) {
    const cooled = [];
    for (let i = 0; i < fallbacks.length; i += 1) {
      const fallback = fallbacks[i];
      if (!fallback || typeof fallback.provider !== 'string' || typeof fallback.model !== 'string' ||
          !['low', 'medium', 'high'].includes(fallback.reasoning_effort)) continue;
      // Event-subscription agents deliver through their own cursor-based fan-out;
      // a mid-flight reassignment cannot be delivered to them exactly once, so
      // they are never handoff targets (they remain valid primary providers).
      if (usesEventSubscription(this.env, fallback.provider)) continue;
      if (await this.#handoffReady(task.owner, task.id, fallback, request, timestamp)) {
        return {chosen: fallback, index: i};
      }
      const health = getProviderHealth(this.sql, fallback.provider, timestamp);
      if (health.coolingDown && await this.#handoffReady(task.owner, task.id, fallback, request, timestamp, {allowCooldown: true})) {
        cooled.push({chosen: fallback, index: i, cooldownUntil: health.cooldownUntil});
      }
    }
    if (cooled.length) {
      cooled.sort((a, b) => a.cooldownUntil - b.cooldownUntil);
      return {chosen: cooled[0].chosen, index: cooled[0].index};
    }
    return null;
  }

  // One transactional handoff to an already-chosen fallback. Readiness is
  // computed by the caller before this transaction; all state changes commit
  // together so a claim or cancellation can never interleave.
  #applyHandoff(task, fallbacks, chosen, index, {force = false} = {}) {
    const targetPull = usesPullPoll(this.env, chosen.provider);
    const pollHandle = JSON.stringify({task_id: task.id, acceptance: 'poll_pending', model_verification: 'unavailable'});
    return this.ctx.storage.transactionSync(() => {
      const row = this.#row(task.owner, task.id);
      // A claim, cancellation or a second handoff wins over this stale snapshot.
      if (row.cancel_sent || row.provider !== task.provider || row.worker || row.attempt) return null;
      if (force) {
        // Wake rejection happens while the task is still submitting.
        if (row.status !== 'submitting') return null;
      } else {
        // Timeout handoff covers unclaimed running and ambiguous-wake rows.
        if (!['running', 'outcome_unknown'].includes(row.status)) return null;
        if (row.assigned_at == null || now() - row.assigned_at < claimTimeoutSeconds(this.env, row.provider)) return null;
      }
      const remaining = fallbacks.slice(index + 1);
      const rewritten = serialize(replaceFields(parseJson(row.request), {
        model: nodeFrom(chosen.model),
        reasoning_effort: nodeFrom(chosen.reasoning_effort),
      }));
      const at = now();
      this.sql.exec('UPDATE tasks SET provider=?,request=?,fallbacks=?,assigned_at=?,updated=?,status=?,handle=?,error=NULL WHERE id=?',
        chosen.provider, rewritten, remaining.length ? JSON.stringify(remaining) : null, at, at,
        targetPull ? 'running' : 'queued', targetPull ? pollHandle : null, task.id);
      this.sql.exec("INSERT INTO events(task_id,status,created) VALUES(?,?,?)", task.id, 'reassigned', at);
      return {targetPull};
    });
  }

  #recordRejection(provider, err, timestamp = now()) {
    if (!err?.cooldownCategory) return;
    recordProviderFailure(this.sql, provider, {
      reason: err.cooldownCategory,
      httpStatus: err.httpStatus ?? null,
      retryAfterSeconds: err.retryAfterSeconds ?? null,
      nowSec: timestamp,
      env: this.env,
    });
  }

  async #handoffApiReady(owner, fallback, request, timestamp, {allowCooldown = false} = {}) {
    const provider = fallback.provider;
    let policy;
    try { policy = this.#policy(owner); } catch { return null; }
    if (!admittedProviders(policy).has(provider)) return null;
    const configured = {...(this.env.AGENT_PROVIDERS ?? {}), ...(this.env.API_PROVIDERS ?? {})};
    const [ready] = providerReadiness(provider, {
      env: this.env,
      configuredProviders: configured,
      now: timestamp,
      health: allowCooldown ? null : getProviderHealth(this.sql, provider, timestamp),
    });
    if (!ready) return null;
    const admittedModels = policy.models?.[provider];
    if (!Array.isArray(admittedModels) || !admittedModels.length) return null;
    const tier = request?.complexity ?? 'standard';
    const probeRequest = {...request, mode: 'api', complexity: tier, reasoning_effort: fallback.reasoning_effort};
    delete probeRequest.model;
    const decision = {provider, model: fallback.model, tier, reasoning_effort: fallback.reasoning_effort};
    let model;
    try {
      const candidates = apiModelCandidates(this.env, provider, probeRequest, decision, admittedModels);
      if (!candidates.length) return null;
      model = await selectAPIModel(this.env, provider, probeRequest, {...decision, model: candidates[0]}, admittedModels);
      if (!admittedModels.includes(model)) return null;
      apiConfiguration(this.env, provider, {...probeRequest, model});
    } catch (err) {
      if (err?.name === 'SubmissionRejected') {
        this.#recordRejection(provider, err, timestamp);
      }
      return null;
    }
    return {provider, model, reasoning_effort: fallback.reasoning_effort};
  }

  async #handoffApiTask(task, {timestamp}) {
    if (task.deadline <= timestamp || !task.fallbacks) return null;
    let fallbacks;
    try { fallbacks = JSON.parse(task.fallbacks); } catch { return null; }
    if (!Array.isArray(fallbacks) || !fallbacks.length) return null;
    let request;
    try { request = JSON.parse(task.request); } catch { return null; }
    const applyChosen = (chosen, index) => {
      const remaining = fallbacks.slice(index + 1);
      return this.ctx.storage.transactionSync(() => {
        const row = this.#row(task.owner, task.id);
        if (row.cancel_sent || row.status !== 'submitting' || row.provider !== task.provider) return null;
        const rewritten = serialize(replaceFields(parseJson(row.request), {
          model: nodeFrom(chosen.model),
          reasoning_effort: nodeFrom(chosen.reasoning_effort),
        }));
        const at = now();
        this.sql.exec(
          'UPDATE tasks SET provider=?,request=?,fallbacks=?,updated=?,status=?,handle=NULL,error=NULL WHERE id=?',
          chosen.provider, rewritten, remaining.length ? JSON.stringify(remaining) : null, at, 'queued', task.id,
        );
        this.sql.exec("INSERT INTO events(task_id,status,created) VALUES(?,?,?)", task.id, 'reassigned', at);
        return chosen;
      });
    };
    const cooled = [];
    for (let i = 0; i < fallbacks.length; i += 1) {
      const fb = fallbacks[i];
      if (!fb || typeof fb.provider !== 'string' || typeof fb.model !== 'string' ||
          !['low', 'medium', 'high'].includes(fb.reasoning_effort)) continue;
      const preHealth = getProviderHealth(this.sql, fb.provider, timestamp);
      if (preHealth.coolingDown) {
        cooled.push({fb, index: i, cooldownUntil: preHealth.cooldownUntil});
        continue;
      }
      const chosen = await this.#handoffApiReady(task.owner, fb, request, timestamp);
      if (chosen) return applyChosen(chosen, i);
    }
    if (cooled.length) {
      cooled.sort((a, b) => a.cooldownUntil - b.cooldownUntil);
      for (const candidate of cooled) {
        const chosen = await this.#handoffApiReady(task.owner, candidate.fb, request, timestamp, {allowCooldown: true});
        if (chosen) return applyChosen(chosen, candidate.index);
      }
    }
    return null;
  }

  providerHealth() {
    return listProviderHealth(this.sql, now());
  }

  async #handoffTask(task, {timestamp, force = false} = {}) {
    // An expired task is cancelled by the main pass; never extend it by handoff.
    if (task.deadline <= timestamp) return null;
    let fallbacks;
    try { fallbacks = JSON.parse(task.fallbacks); } catch { return null; }
    if (!Array.isArray(fallbacks) || !fallbacks.length) return null;
    let request;
    try { request = JSON.parse(task.request); } catch { return null; }
    const picked = await this.#chooseFallback(task, fallbacks, request, timestamp);
    if (!picked) return null;
    return this.#applyHandoff(task, fallbacks, picked.chosen, picked.index, {force});
  }

  // Claim-timeout handoff is delivery-mode agnostic: any unclaimed agent task
  // with stored fallbacks may move to the first ready fallback.
  async #handoffUnclaimed(timestamp, onPush) {
    const candidates = this.sql.exec(`SELECT * FROM tasks WHERE status IN ('running','outcome_unknown')
      AND cancel_sent=0 AND worker IS NULL AND attempt IS NULL AND fallbacks IS NOT NULL
      AND json_extract(request,'$.mode')='agent'`).toArray();
    for (const task of candidates) {
      if (task.assigned_at == null) continue;
      if (timestamp - task.assigned_at < claimTimeoutSeconds(this.env, task.provider)) continue;
      const applied = await this.#handoffTask(task, {timestamp});
      if (applied && !applied.targetPull) onPush();
    }
  }

  #log(fields) {
    const line = emitEventLog(fields);
    if (!this.eventLogs) this.eventLogs = [];
    this.eventLogs.push(line);
    if (this.eventLogs.length > 40) this.eventLogs.shift();
  }

  recentEventLogs() { return [...(this.eventLogs ?? [])]; }

  // Live means not deleted and either non-expiring or still before the granted expiry.
  // Expired rows are never silently extended or treated as a continuing refresh target.
  #subscriptionLive(row, timestamp = now()) {
    return Boolean(row && row.deleted === null && (Number(row.non_expiring) === 1 || row.expires > timestamp));
  }

  async #publicSubscription(id, row, owner) {
    const accessible = this.#subscriptionLive(row) && await this.#eventAccess(owner, JSON.parse(row.identity_json));
    return {
      id, status: !row || row.deleted !== null ? 'gone' : accessible ? 'active' : 'inactive', event: 'task.requested',
      callback_host: row?.url ? callbackHost(row.url) : null,
      created_at: row ? new Date(row.created * 1000).toISOString() : null,
      expires_at: row && !row.non_expiring ? new Date(Math.round(row.expires * 1000)).toISOString() : null,
      deleted_at: row?.deleted ? new Date(row.deleted * 1000).toISOString() : null,
      last_attempt_at: row?.last_attempt_at ? new Date(row.last_attempt_at * 1000).toISOString() : null,
      last_status: Number.isInteger(row?.last_status) ? row.last_status : null,
      last_error_class: typeof row?.last_error_class === 'string' ? row.last_error_class : null,
      consecutive_failures: Number.isInteger(row?.consecutive_failures) ? row.consecutive_failures : 0,
    };
  }

  async subscribe(owner,principal,identity,params) {
    return this.ctx.blockConcurrencyWhile(async()=>{
      this.#policy(owner);
      if(!await this.#eventAccess(owner,identity))denied('event access denied');
      if(!object(params)||Object.keys(params).some(k=>!['name','arguments','delivery','cursor','ttlMs'].includes(k))||params.name!=='task.requested'||!object(params.arguments)||Object.keys(params.arguments).join(',')!=='project'||params.arguments.project!==owner||params.cursor!=null)invalid('invalid event request');
      const delivery=params.delivery;
      if(!object(delivery)||Object.keys(delivery).sort().join(',')!=='mode,secret,url'||delivery.mode!=='webhook')invalid('webhook required');
      try{callbackURL(delivery.url);signingKey(delivery.secret);}catch{invalid('invalid webhook destination or key');}
      const ttl=Object.hasOwn(params,'ttlMs')?params.ttlMs:3600000;
      if(ttl!==null&&(!Number.isSafeInteger(ttl)||ttl<1||!Number.isFinite(new Date(Date.now()+ttl).getTime())))invalid('invalid ttlMs');
      const nonExpiring=ttl===null?1:0,ttlSeconds=nonExpiring?null:ttl/1000;
      let expires;
      const identityText=JSON.stringify(identity);
      const subscription='sub_'+await digest(JSON.stringify([principal,delivery.url,'task.requested',{project:owner}]));
      const challenge=crypto.randomUUID(),id='msg_verification_'+crypto.randomUUID(),body=JSON.stringify({type:'verification',challenge});
      const verifyStarted=Date.now();
      const verifyLog=(errorClass,httpStatus)=>this.#log({message:'subscription_verification_failed',subscription:shortSubscriptionId(subscription),callback_host:callbackHost(delivery.url),event:'verification',http_status:httpStatus,error_class:errorClass,latency_ms:Date.now()-verifyStarted});
      let reply;
      try{reply=await fetch(delivery.url,{method:'POST',headers:await signedHeaders(subscription,delivery.secret,id,body),body,redirect:'manual',signal:AbortSignal.timeout(5000)});}
      catch(error){verifyLog(classifyDelivery(error,0),null);fail('CallbackEndpointError','transport_failed');}
      let response;try{response=await reply.json();}catch{response=null;}
      if(!reply.ok||response?.challenge!==challenge){verifyLog(reply.ok?'challenge_failed':classifyDelivery(null,reply.status),reply.status);fail('CallbackEndpointError','challenge_failed');}
      if(!await this.#eventAccess(owner,identity))denied('event access revoked');
      const continuing=this.ctx.storage.transactionSync(()=>{
        const timestamp=now();
        // Grant the full lifetime only after successful callback verification.
        expires=nonExpiring?0:timestamp+ttlSeconds;
        if(!nonExpiring&&!Number.isFinite(new Date(expires*1000).getTime()))invalid('invalid ttlMs');
        const count=this.sql.exec('SELECT COUNT(*) AS n FROM subscriptions WHERE principal=? AND owner=? AND id!=? AND deleted IS NULL AND (non_expiring=1 OR expires>?)',principal,owner,subscription,timestamp).one().n;
        if(count>=4)invalid('subscription limit reached');
        const old=this.sql.exec('SELECT * FROM subscriptions WHERE id=?',subscription).toArray()[0];
        const continuing=this.#subscriptionLive(old,timestamp)&&JSON.parse(old.identity_json).grantId===identity.grantId;
        const start=continuing?old.start_seq:this.sql.exec('SELECT COALESCE(MAX(seq),0) AS n FROM events').one().n;
        const rotate=continuing&&old.secret!==delivery.secret;
        const previous=rotate?old.secret:continuing?old.previous_secret:null;
        const oldBound=old&&Number(old.non_expiring)===1?now()+60:old?.expires;
        const newBound=nonExpiring?now()+60:expires;
        const until=rotate?Math.min(now()+60,oldBound,newBound):continuing?Math.min(old.previous_expires??0,newBound):null;
        if(!continuing)this.sql.exec('DELETE FROM event_deliveries WHERE subscription=?',subscription);
        this.sql.exec(`INSERT INTO subscriptions(id,principal,owner,identity_json,url,secret,previous_secret,previous_expires,expires,start_seq,created,deleted,ttl_seconds,non_expiring)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,NULL,?,?) ON CONFLICT(id) DO UPDATE SET identity_json=excluded.identity_json,secret=excluded.secret,
          previous_secret=excluded.previous_secret,previous_expires=excluded.previous_expires,expires=excluded.expires,start_seq=excluded.start_seq,deleted=NULL,
          ttl_seconds=excluded.ttl_seconds,non_expiring=excluded.non_expiring`,
          subscription,principal,owner,identityText,delivery.url,delivery.secret,previous,until,expires,start,continuing?old.created:now(),ttlSeconds,nonExpiring);
        this.sql.exec('UPDATE subscriptions SET expiry_logged=0 WHERE id=?',subscription);
        return continuing;
      });
      this.#log({message:continuing?'subscription_refreshed':'subscription_subscribed',subscription:shortSubscriptionId(subscription),callback_host:callbackHost(delivery.url),event:'task.requested'});
      await this.#wake();
      return {id:subscription,refreshBefore:nonExpiring?null:new Date(Math.round(expires*1000)).toISOString(),cursor:null,truncated:false};
    });
  }

  async subscriptionStatus(owner,principal,id) {
    this.#policy(owner);key(id,'subscription ID required');
    const row=this.sql.exec('SELECT * FROM subscriptions WHERE id=?',id).toArray()[0];
    if(row&&(row.owner!==owner||row.principal!==principal))denied('subscription access denied');
    return this.#publicSubscription(id,row,owner);
  }

  async listSubscriptions(owner,principal) {
    this.#policy(owner);
    if(typeof principal!=='string'||!principal)denied('subscription access denied');
    const rows=this.sql.exec('SELECT * FROM subscriptions WHERE principal=? AND owner=? ORDER BY created DESC LIMIT 20',principal,owner).toArray();
    return {subscriptions:await Promise.all(rows.map(row=>this.#publicSubscription(row.id,row,owner)))};
  }

  async unsubscribe(owner,principal,id) {
    return this.ctx.blockConcurrencyWhile(async()=>{
      const old=await this.subscriptionStatus(owner,principal,id),deleted=old.status!=='gone';
      if(deleted)this.ctx.storage.transactionSync(()=>{this.sql.exec('UPDATE subscriptions SET deleted=?,secret=?,previous_secret=NULL WHERE id=?',now(),'',id);this.sql.exec('DELETE FROM event_deliveries WHERE subscription=?',id);});
      return {...await this.subscriptionStatus(owner,principal,id),deleted};
    });
  }

  async unsubscribeRequest(owner,principal,params) {
    if(!object(params)||Object.keys(params).sort().join(',')!=='arguments,delivery,name'||params.name!=='task.requested'||!object(params.arguments)||Object.keys(params.arguments).join(',')!=='project'||params.arguments.project!==owner||!object(params.delivery)||Object.keys(params.delivery).sort().join(',')!=='mode,url'||params.delivery.mode!=='webhook')invalid('invalid unsubscribe');
    const id='sub_'+await digest(JSON.stringify([principal,params.delivery.url,'task.requested',{project:owner}]));
    await this.unsubscribe(owner,principal,id);return {};
  }

  async cancel(owner,taskId) {
    const record=this.ctx.storage.transactionSync(()=>{
      const row=this.#row(owner,taskId);
      const unclaimedLocal=(usesEventSubscription(this.env,row.provider)||usesPullPoll(this.env,row.provider))&&JSON.parse(row.request).mode==='agent'&&!row.worker&&!row.attempt;
      let acceptance=null;try{acceptance=row.handle?JSON.parse(row.handle).acceptance:null;}catch{}
      // Event/poll-pending rows cancel locally; leftover Cloud Agent handles need a stop report.
      if(row.status==='queued'||(unclaimedLocal&&['running','cancel_requested'].includes(row.status)&&acceptance!=='agent_started'))this.#state(taskId,'cancelled');
      else if(!TERMINAL.has(row.status)){
        // Record intent durably so a later claim timeout never hands off a cancelled task.
        this.sql.exec('UPDATE tasks SET cancel_sent=1 WHERE id=?',taskId);
        if(!['outcome_unknown','cancel_requested'].includes(row.status))this.#state(taskId,'cancel_requested');
      }
      return this.get(owner,taskId);
    });
    await this.#wake();return record;
  }

  async #startCompletionDelivery() {
    if(this.completionWatchdog){
      await this.#wake(Math.max(Date.now()+1000,this.completionWatchdog));
      return;
    }
    const next=this.completions.nextAttempt();
    if(next===null)return;
    if(next>now()){
      await this.#wake(next*1000);
      return;
    }
    this.completionWatchdog=Date.now()+30000;
    try{await this.#wake(this.completionWatchdog);}
    catch(error){this.completionWatchdog=null;throw error;}
    this.ctx.waitUntil(this.completions.flush()
      .then(due=>due===null?undefined:this.#wake(Math.max(Date.now()+10,due*1000)))
      .catch(()=>console.warn('completion_delivery_failed'))
      .finally(()=>{this.completionWatchdog=null;}));
  }

  async alarm() {
    if(isFlagEnabled(this.env.DISPATCH_PAUSED)){
      const nextAt=this.#nextAlarmAt(5000);
      if(nextAt!==null)await this.ctx.storage.setAlarm(nextAt);
      return;
    }
    const apiJobs=[],nativeJobs=[];
    await this.ctx.blockConcurrencyWhile(async()=>{
      const timestamp=now();
      let handedOffToPush=false;
      await this.#handoffUnclaimed(timestamp,()=>{handedOffToPush=true;});
      for(const candidate of this.sql.exec("SELECT * FROM tasks WHERE status IN ('queued','submitting','running') OR (status='cancel_requested' AND ((json_extract(request,'$.mode')='api' AND handle IS NULL) OR (json_extract(request,'$.mode')='agent' AND worker IS NULL AND attempt IS NULL)))").toArray()){
        const eventDriven=usesEventSubscription(this.env,candidate.provider),pullDriven=usesPullPoll(this.env,candidate.provider);
        if(candidate.status==='cancel_requested'&&JSON.parse(candidate.request).mode==='agent'&&!eventDriven&&!pullDriven)continue;
        const active=eventDriven&&candidate.status==='queued'
          ?await this.#liveSubscription(candidate.owner,candidate.provider):false;
        this.ctx.storage.transactionSync(()=>{
          const task=this.#row(candidate.owner,candidate.id),timestamp=now();
          const unclaimedLocal=(eventDriven||pullDriven)&&JSON.parse(task.request).mode==='agent'&&!task.worker&&!task.attempt;
          if(task.status==='cancel_requested'&&unclaimedLocal){this.#state(task.id,'cancelled',{error:task.error});return;}
          if(task.status==='submitting'||task.status==='cancel_requested'){
            if(this.apiInFlight.has(task.id)||this.nativeInFlight.has(task.id))return;
            // Crash before acceptance is unknown, never an instruction to submit a new task.
            this.#state(task.id,'outcome_unknown',{error:'acceptance_unknown'});return;
          }
          if(task.deadline<=timestamp){this.#state(task.id,task.status==='queued'||unclaimedLocal?'cancelled':'cancel_requested',{error:task.status==='queued'?'deadline_before_submission':'deadline_exceeded'});return;}
          if(task.status!=='queued')return;
          this.#state(task.id,'submitting');
          if(JSON.parse(task.request).mode==='api'){this.apiInFlight.add(task.id);apiJobs.push(task);return;}
          if(pullDriven){
            // The worker's own poll is the only wake; no outbound call is made here.
            this.#state(task.id,'running',{handle:JSON.stringify({task_id:task.id,acceptance:'poll_pending',model_verification:'unavailable'})});
            return;
          }
          if(!eventDriven){this.nativeInFlight.add(task.id);nativeJobs.push({...task,change:'requested'});return;}
          if(!active){this.#state(task.id,'failed',{error:'submission_rejected'});return;}
          // Pure durable event acceptance has no remote side effect between these writes.
          this.#state(task.id,'running',{handle:JSON.stringify({task_id:task.id,acceptance:'event_pending',model_verification:'unavailable'})});
        });
      }
      const matchedOwners=new Set();
      const matchedCounts=new Map();
      for(const candidate of this.sql.exec('SELECT * FROM subscriptions WHERE deleted IS NULL').toArray()){
        const accessible=await this.#eventAccess(candidate.owner,JSON.parse(candidate.identity_json));
        this.ctx.storage.transactionSync(()=>{
          const sub=this.sql.exec('SELECT * FROM subscriptions WHERE id=?',candidate.id).one();
          if(sub.deleted!==null)return;
          if(!this.#subscriptionLive(sub)){
            if(!Number(sub.non_expiring)&&!sub.expiry_logged){
              this.#log({message:'subscription_expired',subscription:shortSubscriptionId(sub.id),callback_host:callbackHost(sub.url),event:'task.requested'});
              this.sql.exec('UPDATE subscriptions SET expiry_logged=1 WHERE id=?',sub.id);
            }
            this.sql.exec('DELETE FROM event_deliveries WHERE subscription=?',sub.id);return;
          }
          if(!accessible){this.sql.exec('DELETE FROM event_deliveries WHERE subscription=?',sub.id);return;}
          matchedOwners.add(sub.owner);
          matchedCounts.set(sub.owner,(matchedCounts.get(sub.owner)??0)+1);
          const identity=JSON.parse(sub.identity_json);
          const provider=identity.provider;
          if(!usesEventSubscription(this.env,provider))return;
          const pending=this.sql.exec("SELECT COUNT(*) AS n FROM event_deliveries WHERE subscription=? AND status='pending'",sub.id).one().n;
          const rows=this.sql.exec(`SELECT e.seq,e.status,e.created,t.id,t.owner,t.revision FROM events e JOIN tasks t ON t.id=e.task_id
            WHERE t.owner=? AND t.provider=? AND e.seq>? AND e.status IN ('queued','message','cancel_requested')
            AND t.status IN ('running','cancel_requested','outcome_unknown') ORDER BY e.seq LIMIT ?`,sub.owner,provider,sub.start_seq,Math.max(0,128-pending)).toArray();
          for(const e of rows){const body=JSON.stringify({eventId:'evt_'+e.seq,name:'task.requested',timestamp:new Date(e.created*1000).toISOString(),cursor:null,data:{task_id:e.id,project:e.owner,revision:e.revision,change:e.status}});this.sql.exec('INSERT OR IGNORE INTO event_deliveries(subscription,seq,body) VALUES(?,?,?)',sub.id,e.seq,body);}
          if(rows.length)this.sql.exec('UPDATE subscriptions SET start_seq=? WHERE id=?',rows.at(-1).seq,sub.id);
        });
      }
      this.ctx.storage.transactionSync(()=>{
        const fresh=this.sql.exec(`SELECT e.seq,t.id AS task_id,t.owner,t.provider FROM events e JOIN tasks t ON t.id=e.task_id
          WHERE json_extract(t.request,'$.mode')='agent' AND e.status IN ('queued','message','cancel_requested') AND COALESCE(e.fanout_noted,0)=0
          AND e.created>=? LIMIT 32`,timestamp-3600).toArray().filter(event=>usesEventSubscription(this.env,event.provider));
        for(const event of fresh){
          const matches=matchedCounts.get(event.owner)??0;
          if(!matchedOwners.has(event.owner))this.#log({message:'event_unmatched',event:'task.requested',task_id:event.task_id,matching_subscriptions:0});
          else if(!this.sql.exec('SELECT COUNT(*) AS n FROM event_deliveries WHERE seq=?',event.seq).one().n){
            const task=this.sql.exec('SELECT status FROM tasks WHERE id=?',event.task_id).toArray()[0];
            // Terminal tasks are intentionally skipped by the enqueue query; only warn when a live match still failed to queue.
            if(task&&['running','cancel_requested','outcome_unknown'].includes(task.status)){
              this.#log({message:'enqueue_empty',event:'task.requested',task_id:event.task_id,matching_subscriptions:matches});
            }
          }
          this.sql.exec('UPDATE events SET fanout_noted=1 WHERE seq=?',event.seq);
        }
      });
      this.sql.exec("UPDATE native_notifications SET status='outcome_unknown' WHERE status='sending'");
      // Event and pull providers own no outbound wake channel: their message and
      // cancellation events are local or delivered by the worker's own poll.
      const localProviders=Object.keys(this.env.AGENT_PROVIDERS??{}).filter(name=>usesEventSubscription(this.env,name)||usesPullPoll(this.env,name));
      const excludeClause=localProviders.length?`AND t.provider NOT IN (${localProviders.map(()=>'?').join(',')})`:'';
      const notifications=this.sql.exec(`SELECT e.seq,e.status AS change,t.* FROM events e JOIN tasks t ON t.id=e.task_id
        LEFT JOIN native_notifications n ON n.seq=e.seq WHERE e.status IN ('message','cancel_requested')
        AND n.seq IS NULL AND json_extract(t.request,'$.mode')='agent' ${excludeClause}
        AND t.status IN ('running','cancel_requested') ORDER BY e.seq LIMIT 100`,...localProviders).toArray();
      for(const event of notifications){
        this.sql.exec("INSERT INTO native_notifications(seq,status) VALUES(?,'sending')",event.seq);
        nativeJobs.push(event);
      }
      const deliveries=this.sql.exec(`SELECT d.*,s.url,s.secret,s.previous_secret,s.previous_expires,s.owner,s.identity_json,s.expires,s.deleted,s.non_expiring FROM event_deliveries d JOIN subscriptions s ON s.id=d.subscription
        WHERE d.status='pending' AND d.next_attempt<=? ORDER BY d.seq LIMIT 4`,timestamp).toArray();
      for(const row of deliveries){
        if(row.deleted!==null||!this.#subscriptionLive(row)||!await this.#eventAccess(row.owner,JSON.parse(row.identity_json)))continue;
        let status=0,failure=null;const started=Date.now();
        try{
          const headers=await signedHeaders(row.subscription,row.secret,'evt_'+row.seq,row.body,row.previous_expires>now()?row.previous_secret:null);
          // Signing and grant reads yield. Check current authority and lifetime at every send.
          const current=this.sql.exec('SELECT * FROM subscriptions WHERE id=?',row.subscription).toArray()[0];
          if(!current||!await this.#eventAccess(current.owner,JSON.parse(current.identity_json))||!this.#subscriptionLive(current))continue;
          const reply=await fetch(row.url,{method:'POST',headers,body:row.body,redirect:'manual',signal:AbortSignal.timeout(2000)});status=reply.status;await reply.body?.cancel();
        }catch(error){failure=error;}
        const attempts=row.attempts+1,transient=status===0||status===429||status>=500;
        const state=status>=200&&status<300?'sent':transient&&attempts<5?'pending':'stopped';
        const httpStatus=status>=100&&status<=599?status:null;
        const errorClass=classifyDelivery(failure,status);
        this.#log({message:'event_delivery',subscription:shortSubscriptionId(row.subscription),callback_host:callbackHost(row.url),event:'task.requested',task_id:deliveryTaskId(row.body),attempt:attempts,http_status:httpStatus,error_class:errorClass,latency_ms:Date.now()-started});
        this.sql.exec('UPDATE event_deliveries SET status=?,attempts=?,next_attempt=? WHERE subscription=? AND seq=?',state,attempts,now()+Math.min(2**attempts,60),row.subscription,row.seq);
        this.sql.exec('UPDATE subscriptions SET last_attempt_at=?,last_status=?,last_error_class=?,consecutive_failures=CASE WHEN ? THEN 0 ELSE consecutive_failures+1 END WHERE id=?',now(),httpStatus,errorClass,state==='sent'?1:0,row.subscription);
      }
      const delivery=this.sql.exec("SELECT MIN(next_attempt) AS n FROM event_deliveries WHERE status='pending'").one().n;
      // An expired live API call can only finish or become unknown; inspect its
      // recovery state at most once per second instead of rearming every 10ms.
      const scheduledAt=now();
      const taskDeadlines=this.sql.exec("SELECT id,provider,status,request,deadline FROM tasks WHERE status IN ('queued','submitting','running') OR (status='cancel_requested' AND ((json_extract(request,'$.mode')='api' AND handle IS NULL) OR (json_extract(request,'$.mode')='agent' AND worker IS NULL AND attempt IS NULL)))").toArray()
        .filter(task=>task.status!=='cancel_requested'||JSON.parse(task.request).mode!=='agent'||usesEventSubscription(this.env,task.provider)||usesPullPoll(this.env,task.provider))
        .map(task=>(this.apiInFlight.has(task.id)||this.nativeInFlight.has(task.id))&&task.deadline<=scheduledAt?scheduledAt+1:task.deadline);
      const handoff=this.#nextHandoffAt(scheduledAt);
      const next=[delivery,handoff,...taskDeadlines].filter(v=>v!==null);
      if(handedOffToPush)next.push(scheduledAt+0.01);
      if(next.length)await this.ctx.storage.setAlarm(Math.max(Date.now()+10,Math.min(...next)*1000));
    });
    await this.#startCompletionDelivery();
    // Marked durably before sending. Lost receipts never cause a second routine run.
    for(const task of nativeJobs){
      let status='accepted',handle,rejectedErr=null;
      try{
        const current=this.#row(task.owner,task.id);
        if(task.change==='requested'&&(current.status==='cancel_requested'||task.deadline<=now())){
          this.#state(task.id,'cancelled');continue;
        }
        let prior=null;
        try{prior=current.handle?JSON.parse(current.handle):null;}catch{prior=null;}
        handle=await wakeAgent(this.env,task.provider,{task_id:task.id,project:task.owner,change:task.change,revision:task.revision},task.change==='requested'?task.deadline-now():30,prior);
        recordProviderSuccess(this.sql,task.provider,now());
      }catch(e){
        status=e.name==='SubmissionRejected'?'rejected':'outcome_unknown';
        if(status==='rejected')rejectedErr=e;
      }
      finally{this.nativeInFlight.delete(task.id);}
      if(status==='rejected'&&rejectedErr){
        this.#recordRejection(task.provider,rejectedErr);
      }
      // A definitively rejected push wake hands off now, but only when a ready
      // fallback exists. Ambiguous wakes stay outcome_unknown and wait for the
      // unclaimed claim timeout instead of risking a duplicate routine run.
      if(status==='rejected'&&task.seq===undefined&&task.change==='requested'){
        const applied=await this.#handoffTask(task,{timestamp:now(),force:true});
        if(applied){
          if(!applied.targetPull)await this.#wake(Date.now()+10);
          continue;
        }
      }
      this.ctx.storage.transactionSync(()=>{
        if(task.seq!==undefined){
          this.sql.exec('UPDATE native_notifications SET status=? WHERE seq=?',status,task.seq);
          if(status==='accepted'&&handle?.agent_id){
            this.sql.exec('UPDATE tasks SET handle=? WHERE id=?',JSON.stringify(handle),task.id);
          }
          return;
        }
        const latest=this.#row(task.owner,task.id);
        // A fast worker may have already claimed, cancelled or completed the task.
        // Still persist Muse agent/run ids so later message/cancel can steer.
        if(latest.status!=='submitting'){
          if(status==='accepted'&&handle){
            this.sql.exec('UPDATE tasks SET handle=? WHERE id=?',JSON.stringify(handle),task.id);
          }
          return;
        }
        this.#state(task.id,status==='accepted'?'running':status==='rejected'?'failed':'outcome_unknown',
          {handle:handle?JSON.stringify(handle):null,error:status==='accepted'?null:status==='rejected'?'submission_rejected':'acceptance_unknown'});
      });
    }
    // Native wakes run after the state block, so their accepted/ambiguous status
    // was not visible when the main alarm chose its next time. Schedule the
    // claim-timeout handoff now that those rows are durable. Only a pass that
    // actually sent a new wake may request an immediate re-check; otherwise a
    // due row with no eligible fallback would re-arm the alarm every pass.
    const wokeNow=nativeJobs.some(job=>job.seq===undefined&&job.change==='requested');
    const nextHandoff=this.#nextHandoffAt(now(),{dueNow:wokeNow});
    if(nextHandoff!==null)await this.#wake(Math.max(Date.now()+10,nextHandoff*1000));
    // The durable submitting transition commits before any outbound inference.
    // A crash/lost receipt is outcome_unknown and never submits a replacement.
    for(const task of apiJobs){
      const before=this.#row(task.owner,task.id);
      if(before.status==='cancel_requested'||task.deadline<=now()){
        this.ctx.storage.transactionSync(()=>{this.#state(task.id,'cancelled',{error:before.status==='cancel_requested'?null:'deadline_before_submission'});});
        this.apiInFlight.delete(task.id);
        continue;
      }
      let result,error,rejectedErr=null;
      try{
        result=await executeAPI(this.env,task.provider,JSON.parse(task.request),task.deadline-now(),{taskId:task.id});
        if(result.status==='completed'){
          recordProviderSuccess(this.sql,task.provider,now());
          if(!await outputValid(JSON.parse(task.request).output_schema,valueOf(result.output))){
            result={...result,status:'invalid_output',output:null};error='output_schema_mismatch';
          }
        }
      }catch(e){
        if(e.name==='SubmissionRejected'){
          rejectedErr=e;
          result={status:'failed',output:null};error='submission_rejected';
        }else{
          result={status:'outcome_unknown',output:null};error='acceptance_unknown';
        }
      }
      if(rejectedErr){
        this.#recordRejection(task.provider,rejectedErr);
      }
      if(rejectedErr?.cooldownCategory&&task.fallbacks){
        const handed=await this.#handoffApiTask(task,{timestamp:now()});
        if(handed){
          this.apiInFlight.delete(task.id);
          await this.#wake(Date.now()+10);
          continue;
        }
      }
      this.ctx.storage.transactionSync(()=>{
        const current=this.#row(task.owner,task.id);
        if(!['submitting','cancel_requested'].includes(current.status))return;
        const {output,...handle}=result;
        const report=objectNode([['revision',nodeFrom(current.revision)],['status',nodeFrom(result.status)],['output',output??nodeFrom(null)],['artifacts',nodeFrom([])]]);
        this.#state(task.id,result.status,{handle:JSON.stringify({task_id:task.id,...handle}),output:output?serialize(output):null,report_json:serialize(report),error:error??null});
      });
      this.apiInFlight.delete(task.id);
    }
    if(apiJobs.length||nativeJobs.length)await this.#startCompletionDelivery();
  }

  // A future due time is rearmed exactly. A due row that has not been handed
  // off (for example because its wake completed after the claim timeout, or no
  // fallback was ready yet) gets a bounded retry instead of waiting only for a
  // presence observation or the deadline. Presence polls still wake it sooner.
  #nextHandoffAt(timestamp = now(), {dueNow = false} = {}) {
    let next = null;
    for (const row of this.sql.exec(`SELECT provider,assigned_at,deadline FROM tasks WHERE status IN ('running','outcome_unknown')
      AND cancel_sent=0 AND worker IS NULL AND attempt IS NULL AND fallbacks IS NOT NULL
      AND json_extract(request,'$.mode')='agent'`).toArray()) {
      // Expired rows are cancelled by the main pass and can never hand off.
      if (row.assigned_at == null || row.deadline <= timestamp) continue;
      const due = row.assigned_at + claimTimeoutSeconds(this.env, row.provider);
      // A row already due is retried right away when the caller asks (after a
      // slow wake), otherwise after a bounded 60s, never past its deadline.
      const candidate = due > timestamp ? due : Math.min(dueNow ? timestamp : timestamp + 60, row.deadline);
      if (next === null || candidate < next) next = candidate;
    }
    return next;
  }

  #nextAlarmAt(minDelayMs = 10) {
    const hasImmediateTask = this.sql.exec("SELECT 1 FROM tasks WHERE status IN ('queued','submitting','cancel_requested') LIMIT 1").toArray().length > 0;
    const eventProviders = this.#eventProviders();
    const hasPendingEvent = eventProviders.length
      ? (() => {
          const placeholders = eventProviders.map(() => '?').join(',');
          return this.sql.exec(`SELECT 1 FROM events e JOIN tasks t ON t.id=e.task_id
            LEFT JOIN native_notifications n ON n.seq=e.seq
            WHERE e.status IN ('message','cancel_requested') AND t.status IN ('running','cancel_requested')
              AND ((t.provider NOT IN (${placeholders}) AND json_extract(t.request,'$.mode')='agent' AND n.seq IS NULL)
                OR (t.provider IN (${placeholders}) AND COALESCE(e.fanout_noted,0)=0 AND COALESCE(json_extract(t.handle,'$.acceptance'),'')<>'poll_pending'))
            LIMIT 1`, ...eventProviders, ...eventProviders).toArray().length > 0;
        })()
      : this.sql.exec(`SELECT 1 FROM events e JOIN tasks t ON t.id=e.task_id
          LEFT JOIN native_notifications n ON n.seq=e.seq
          WHERE e.status IN ('message','cancel_requested') AND t.status IN ('running','cancel_requested')
            AND json_extract(t.request,'$.mode')='agent' AND n.seq IS NULL
          LIMIT 1`).toArray().length > 0;
    if (hasImmediateTask || hasPendingEvent) return Date.now() + minDelayMs;
    const delivery = this.sql.exec("SELECT MIN(next_attempt) AS n FROM event_deliveries WHERE status='pending'").one().n;
    const completion = this.completions.nextAttempt();
    const deadline = this.sql.exec("SELECT MIN(deadline) AS d FROM tasks WHERE status IN ('queued','submitting','running') OR (status='cancel_requested' AND ((json_extract(request,'$.mode')='api' AND handle IS NULL) OR (json_extract(request,'$.mode')='agent' AND worker IS NULL AND attempt IS NULL)))").one().d;
    const handoff = this.#nextHandoffAt();
    const candidates = [delivery, completion, deadline, handoff].filter((v) => v !== null);
    if (!candidates.length) return null;
    return Math.max(Date.now() + minDelayMs, Math.min(...candidates) * 1000);
  }

  async drainStatus() {
    return await this.ctx.blockConcurrencyWhile(async () => {
      const counts = Object.fromEntries(
        this.sql.exec("SELECT status, COUNT(*) AS n FROM tasks GROUP BY status").toArray().map((r) => [r.status, r.n]),
      );
      const unknown = this.sql.exec("SELECT id, owner, provider, updated, attempt FROM tasks WHERE status='outcome_unknown' ORDER BY updated DESC").toArray();
      const pendingDeliveries = this.sql.exec("SELECT COUNT(*) AS n FROM event_deliveries WHERE status='pending'").one().n;
      const activeSubscriptions = this.sql.exec("SELECT COUNT(*) AS n FROM subscriptions WHERE deleted IS NULL").one().n;
      return {
        organization_id: this.env.ORGANIZATION_ID,
        write_frozen: isFlagEnabled(this.env.WRITE_FROZEN),
        dispatch_paused: isFlagEnabled(this.env.DISPATCH_PAUSED),
        task_counts: counts,
        in_flight_count: (counts.submitting ?? 0) + (counts.running ?? 0) + (counts.cancel_requested ?? 0),
        outcome_unknown: unknown,
        pending_deliveries: pendingDeliveries,
        active_subscriptions: activeSubscriptions,
      };
    });
  }

  async exportState() {
    return await this.ctx.blockConcurrencyWhile(async () => this.ctx.storage.transactionSync(() => {
      const cursorRows = this.sql.exec("SELECT id, material FROM task_metadata_cursor_key").toArray()
        .map((r) => ({ id: r.id, material_b64: bytesToBase64(new Uint8Array(r.material)) }));
      const seqRow = this.sql.exec("SELECT seq FROM sqlite_sequence WHERE name='events'").toArray()[0];
      return {
        version: 1,
        organization_id: this.env.ORGANIZATION_ID,
        exported_at: now(),
        events_seq: seqRow ? seqRow.seq : 0,
        tables: {
          tasks: this.sql.exec("SELECT * FROM tasks ORDER BY created ASC, id ASC").toArray(),
          events: this.sql.exec("SELECT * FROM events ORDER BY seq ASC").toArray(),
          native_notifications: this.sql.exec("SELECT * FROM native_notifications ORDER BY seq ASC").toArray(),
          messages: this.sql.exec("SELECT * FROM messages ORDER BY created ASC, task_id ASC, idem ASC").toArray(),
          muse_polls: this.sql.exec("SELECT * FROM muse_polls ORDER BY owner ASC").toArray(),
          subscriptions: this.sql.exec("SELECT * FROM subscriptions ORDER BY created ASC, id ASC").toArray(),
          event_deliveries: this.sql.exec("SELECT * FROM event_deliveries ORDER BY seq ASC, subscription ASC").toArray(),
          completion_deliveries: this.sql.exec("SELECT * FROM completion_deliveries ORDER BY seq ASC, route ASC").toArray(),
          agent_presence: this.sql.exec("SELECT * FROM agent_presence ORDER BY owner ASC, provider ASC").toArray(),
          task_metadata_cursor_key: cursorRows,
        },
      };
    }));
  }

  async importState(snapshot, { replace = false } = {}) {
    const requiredTables = ["tasks", "events", "native_notifications", "messages", "muse_polls", "subscriptions", "event_deliveries", "task_metadata_cursor_key"];
    if (!snapshot || snapshot.version !== 1 || snapshot.organization_id !== this.env.ORGANIZATION_ID || !object(snapshot.tables) ||
        requiredTables.some((name) => !Array.isArray(snapshot.tables[name]))) {
      throw Object.assign(new Error("invalid migration snapshot"), { name: "ValueError" });
    }
    let nextAlarmAt = null;
    await this.ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.transactionSync(() => {
        const existing = this.sql.exec("SELECT (SELECT COUNT(*) FROM tasks) + (SELECT COUNT(*) FROM events) + (SELECT COUNT(*) FROM subscriptions) + (SELECT COUNT(*) FROM muse_polls) + (SELECT COUNT(*) FROM completion_deliveries) + (SELECT COUNT(*) FROM agent_presence) AS n").one().n;
        if (existing > 0 && !replace) {
          throw Object.assign(new Error("target store is not empty"), { name: "Conflict" });
        }
        if (replace) {
          for (const table of ["completion_deliveries", "event_deliveries", "subscriptions", "muse_polls", "messages", "native_notifications", "agent_presence", "events", "tasks", "task_metadata_cursor_key"]) {
            this.sql.exec(`DELETE FROM ${table}`);
          }
        }
        const t = snapshot.tables;
        for (const r of t.tasks ?? []) {
          this.sql.exec(
            `INSERT INTO tasks(id,owner,idem,digest,provider,request,status,handle,output,artifacts,error,created,updated,deadline,cancel_sent,worker,attempt,revision,report_digest,report_json,fallbacks,assigned_at,claimed_at,completed_at)
             VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
            r.id, r.owner, r.idem, r.digest, r.provider, r.request, r.status, r.handle ?? null, r.output ?? null,
            r.artifacts ?? "[]", r.error ?? null, r.created, r.updated, r.deadline, r.cancel_sent ?? 0,
            r.worker ?? null, r.attempt ?? null, r.revision ?? 1, r.report_digest ?? null, r.report_json ?? null,
            r.fallbacks ?? null, r.assigned_at ?? null, r.claimed_at ?? null, r.completed_at ?? null,
          );
        }
        for (const r of t.events ?? []) {
          this.sql.exec("INSERT INTO events(seq,task_id,status,created,fanout_noted) VALUES(?,?,?,?,?)", r.seq, r.task_id, r.status, r.created, r.fanout_noted ?? 0);
        }
        const insertedMax = this.sql.exec("SELECT COALESCE(MAX(seq), 0) AS m FROM events").one().m;
        const maxSeq = Math.max(Number(snapshot.events_seq ?? 0), insertedMax);
        if (maxSeq > 0) {
          this.sql.exec("DELETE FROM sqlite_sequence WHERE name='events'");
          this.sql.exec("INSERT INTO sqlite_sequence(name, seq) VALUES('events', ?)", maxSeq);
        }
        for (const r of t.native_notifications ?? []) {
          this.sql.exec("INSERT INTO native_notifications(seq,status) VALUES(?,?)", r.seq, r.status);
        }
        for (const r of t.messages ?? []) {
          this.sql.exec("INSERT INTO messages(task_id,idem,body,revision,created) VALUES(?,?,?,?,?)", r.task_id, r.idem, r.body, r.revision, r.created);
        }
        for (const r of t.muse_polls ?? []) {
          this.sql.exec("INSERT INTO muse_polls(owner,identity_json,seen) VALUES(?,?,?)", r.owner, r.identity_json, r.seen);
        }
        for (const r of t.agent_presence ?? []) {
          this.sql.exec("INSERT INTO agent_presence(owner,provider,last_seen) VALUES(?,?,?)", r.owner, r.provider, r.last_seen);
        }
        for (const r of t.subscriptions ?? []) {
          this.sql.exec(
            `INSERT INTO subscriptions(id,principal,owner,identity_json,url,secret,previous_secret,previous_expires,expires,start_seq,created,deleted,last_attempt_at,last_status,last_error_class,consecutive_failures,expiry_logged,ttl_seconds,non_expiring)
             VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
            r.id, r.principal, r.owner, r.identity_json, r.url, r.secret, r.previous_secret ?? null, r.previous_expires ?? null,
            r.expires, r.start_seq, r.created, r.deleted ?? null, r.last_attempt_at ?? null, r.last_status ?? null,
            r.last_error_class ?? null, r.consecutive_failures ?? 0, r.expiry_logged ?? 0, r.ttl_seconds ?? null, r.non_expiring ?? 0,
          );
        }
        for (const r of t.event_deliveries ?? []) {
          this.sql.exec("INSERT INTO event_deliveries(subscription,seq,body,status,attempts,next_attempt) VALUES(?,?,?,?,?,?)",
            r.subscription, r.seq, r.body, r.status ?? "pending", r.attempts ?? 0, r.next_attempt ?? 0);
        }
        for (const r of t.completion_deliveries ?? []) {
          this.sql.exec("INSERT INTO completion_deliveries(route,seq,owner,body,status,attempts,next_attempt) VALUES(?,?,?,?,?,?,?)",
            r.route, r.seq, r.owner, r.body, r.status ?? "pending", r.attempts ?? 0, r.next_attempt ?? 0);
        }
        for (const r of t.task_metadata_cursor_key ?? []) {
          this.sql.exec("INSERT OR REPLACE INTO task_metadata_cursor_key(id,material) VALUES(?,?)", r.id, base64ToBytes(r.material_b64));
        }
        nextAlarmAt = this.#nextAlarmAt(10);
      });
      if (nextAlarmAt !== null) await this.ctx.storage.setAlarm(nextAlarmAt);
    });
    return { imported: true, alarm_scheduled_at: nextAlarmAt };
  }

}

export class PigbibiTaskStore extends TaskStore {
  constructor(ctx, env) { super(ctx, env, "Pigbibi"); }
}

export class QuantTaskStore extends TaskStore {
  constructor(ctx, env) { super(ctx, env, "Quant"); }
}
