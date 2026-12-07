// Platform-specific asynchronous wake adapters for named agent providers.
// Triggers carry task identifiers only; agents pull materials and report via OAuth MCP.
import {callbackURL} from './webhooks.mjs';
import {classifyRejectionCooldown,parseRetryAfterSeconds} from './provider-health.mjs';

const ENV_KEY = /^[A-Z][A-Z0-9_]{0,127}$/;
const CLAUDE_ROUTINE_PATH = /^\/v1\/claude_code\/routines\/trig_[A-Za-z0-9]+\/fire$/;
const GITHUB_DISPATCH_PATH = /^\/repos\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/actions\/workflows\/[A-Za-z0-9_.-]+\/dispatches$/;
const GIT_REF = /^[A-Za-z0-9._/-]{1,128}$/;

function validateGitRef(ref) {
  if (typeof ref !== 'string' || !GIT_REF.test(ref) || ref.includes('..') || ref.startsWith('/') || ref.endsWith('/')) {
    return null;
  }
  return ref;
}

const rejected = (message = 'agent trigger rejected', meta = {}) => {
  throw Object.assign(new Error(message), {name: 'SubmissionRejected', ...meta});
};
const invalid = (message) => {
  throw Object.assign(new Error(message), {name: 'ValueError'});
};

const hasTriggerURL = (item) => typeof item?.url === 'string' && item.url.length > 0;
const EVENT_SLOTS = new Set(['dot', 'muse']);
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export const POLL_DEFAULTS = Object.freeze({claim_timeout_seconds: 7200, stale_after_seconds: 10800});
export const PUSH_CLAIM_TIMEOUT_DEFAULT = 900;
const PULL_CONFIG_KEYS = new Set(['type', 'enabled', 'poll', 'capabilities']);
const POLL_KEYS = new Set(['claim_timeout_seconds', 'stale_after_seconds']);
const CAPABILITY_KEYS = new Set(['image_input']);

// Pull workers have no inbound channel: presence is recorded when the worker polls.
function pullReadiness(item, {lastSeen, now = Date.now() / 1000}) {
  if (item.enabled !== true) return [false, 'disabled'];
  const {stale_after_seconds: staleAfter} = pollConfiguration(item);
  if (typeof lastSeen !== 'number' || !Number.isFinite(lastSeen) || now - lastSeen > staleAfter) {
    return [false, 'stale'];
  }
  return [true, 'ready'];
}

export function pollConfiguration(item) {
  const poll = object(item?.poll) ? item.poll : {};
  return {
    claim_timeout_seconds: poll.claim_timeout_seconds ?? POLL_DEFAULTS.claim_timeout_seconds,
    stale_after_seconds: poll.stale_after_seconds ?? POLL_DEFAULTS.stale_after_seconds,
  };
}

export function usesPullPoll(env, name) {
  return agentDeliveryMode(env, name) === 'pull_poll';
}

// One claim-timeout source for both delivery modes. Pull providers keep their
// poll block; push providers may set a top-level timeout without a poll block.
export function claimTimeoutSeconds(env, name) {
  const item = env?.AGENT_PROVIDERS?.[name];
  if (!object(item)) return PUSH_CLAIM_TIMEOUT_DEFAULT;
  if (usesPullPoll(env, name)) return pollConfiguration(item).claim_timeout_seconds;
  return item.claim_timeout_seconds ?? PUSH_CLAIM_TIMEOUT_DEFAULT;
}

export function agentCapabilities(env, name) {
  const item = env?.AGENT_PROVIDERS?.[name];
  const adapter = object(item) ? AGENT_ADAPTERS[item.type] : null;
  // Undeclared adapters keep legacy behaviour: null means "not declared".
  return adapter?.capabilities ? adapter.capabilities(item) : {image_input: null, write_needs_human: false};
}

const AGENT_ADAPTERS = Object.freeze(Object.assign(Object.create(null), {
  dot_events: {
    supportsEventSubscription: true,
    deliveryMode: (name) => (EVENT_SLOTS.has(name) ? 'mcp_events' : 'unavailable'),
    readiness: (_name, item, {hasLiveSubscription}) =>
      (item.enabled !== true ? [false, 'disabled'] : (hasLiveSubscription ? [true, 'ready'] : [false, 'no_subscription'])),
  },
  muse: {
    supportsEventSubscription: true,
    deliveryMode: (name, item) => (hasTriggerURL(item) ? 'webhook_trigger' : (EVENT_SLOTS.has(name) ? 'mcp_events' : 'unavailable')),
    readiness: (_name, item, {env, hasLiveSubscription}) => {
      if (item.enabled !== true) return [false, 'disabled'];
      if (hasTriggerURL(item)) {
        if (typeof item.key_env !== 'string' || !ENV_KEY.test(item.key_env) || !env[item.key_env]) {
          return [false, 'missing_credential'];
        }
        try {
          callbackURL(item.url);
        } catch {
          return [false, 'invalid_trigger'];
        }
        return [true, 'ready'];
      }
      return hasLiveSubscription ? [true, 'ready'] : [false, 'no_subscription'];
    },
    acceptance: 'webhook_triggered',
  },
  grok_webhook: {
    supportsEventSubscription: false,
    deliveryMode: () => 'webhook_trigger',
    readiness: (name, item, {env}) => {
      if (item.enabled !== true) return [false, 'disabled'];
      if (name === 'grokbot' && !env.AI_SERVICE_GROK_READY) return [false, 'grok_not_ready'];
      if (typeof item.key_env !== 'string' || !env[item.key_env]) return [false, 'missing_credential'];
      return [true, 'ready'];
    },
    acceptance: 'routine_started',
  },
  claude_routine: {
    supportsEventSubscription: false,
    deliveryMode: () => 'claude_routine',
    readiness: (_name, item, {env}) => {
      if (item.enabled !== true) return [false, 'disabled'];
      if (typeof item.key_env !== 'string' || !env[item.key_env]) return [false, 'missing_credential'];
      return [true, 'ready'];
    },
    acceptance: 'routine_started',
  },
  github_dispatch: {
    supportsEventSubscription: false,
    deliveryMode: () => 'github_dispatch',
    readiness: (_name, item, {env}) => {
      if (item.enabled !== true) return [false, 'disabled'];
      if (typeof item.key_env !== 'string' || !ENV_KEY.test(item.key_env) || !env[item.key_env]) {
        return [false, 'missing_credential'];
      }
      if (Object.hasOwn(item, 'ref') && validateGitRef(item.ref) === null) return [false, 'invalid_trigger'];
      try {
        const parsed = new URL(callbackURL(item.url));
        if (parsed.origin !== 'https://api.github.com' || !GITHUB_DISPATCH_PATH.test(parsed.pathname) || parsed.search) {
          return [false, 'invalid_trigger'];
        }
      } catch {
        return [false, 'invalid_trigger'];
      }
      return [true, 'ready'];
    },
    capabilities: (item) => ({image_input: item.capabilities?.image_input === true, write_needs_human: false}),
    acceptance: 'workflow_dispatched',
  },
  cloudflare_workflow: {
    supportsEventSubscription: false,
    deliveryMode: () => 'cloudflare_workflow',
    readiness: (_name, item, {env}) => {
      if (item.enabled !== true) return [false, 'disabled'];
      const binding = typeof item.binding === 'string' && ENV_KEY.test(item.binding) ? item.binding : 'OPENCODE_WORKFLOW';
      if (typeof env?.[binding]?.create !== 'function') return [false, 'missing_workflow_binding'];
      if (typeof item.key_env !== 'string' || !ENV_KEY.test(item.key_env) || !env[item.key_env]) {
        return [false, 'missing_credential'];
      }
      if (Object.hasOwn(item, 'base_url')) {
        try {
          const parsed = new URL(callbackURL(item.base_url));
          if (parsed.search) return [false, 'invalid_trigger'];
        } catch {
          return [false, 'invalid_trigger'];
        }
      }
      return [true, 'ready'];
    },
    capabilities: (item) => ({image_input: item.capabilities?.image_input === true, write_needs_human: false}),
    acceptance: 'workflow_started',
  },
  claudeduet: {
    supportsEventSubscription: false,
    deliveryMode: () => 'pull_poll',
    readiness: (_name, item, {lastSeen, now}) => pullReadiness(item, {lastSeen, now}),
    capabilities: (item) => ({image_input: item.capabilities?.image_input === true, write_needs_human: false}),
    acceptance: 'poll_pending',
  },
  gemini_spark: {
    supportsEventSubscription: false,
    deliveryMode: () => 'pull_poll',
    readiness: (_name, item, {lastSeen, now}) => pullReadiness(item, {lastSeen, now}),
    // Spark requires a manual confirmation for every write tool call.
    capabilities: (item) => ({image_input: item.capabilities?.image_input === true, write_needs_human: true}),
    acceptance: 'poll_pending',
  },
}));

export function supportsEventSubscriptionType(type) {
  return Boolean(AGENT_ADAPTERS[type]?.supportsEventSubscription);
}

export function eventSubscriptionProviders(env) {
  const configured = env?.AGENT_PROVIDERS ?? {};
  return Object.keys(configured).filter((name) => agentDeliveryMode(env, name) === 'mcp_events');
}

export function agentDeliveryMode(env, name) {
  const item = env?.AGENT_PROVIDERS?.[name];
  if (!item || typeof item !== 'object') return 'unavailable';
  const adapter = AGENT_ADAPTERS[item.type];
  return adapter ? adapter.deliveryMode(name, item) : 'unavailable';
}

export function usesEventSubscription(env, name) {
  return agentDeliveryMode(env, name) === 'mcp_events';
}

export function usesOutboundTrigger(env, name) {
  const mode = agentDeliveryMode(env, name);
  return mode === 'webhook_trigger' || mode === 'claude_routine' || mode === 'github_dispatch' || mode === 'cloudflare_workflow';
}

export function validateAgentTrigger(env, name) {
  const item = env?.AGENT_PROVIDERS?.[name];
  const mode = agentDeliveryMode(env, name);
  if (!item || item.enabled !== true ||
      (mode !== 'webhook_trigger' && mode !== 'claude_routine' && mode !== 'github_dispatch' && mode !== 'cloudflare_workflow')) {
    rejected();
  }
  if (typeof item.key_env !== 'string' || !ENV_KEY.test(item.key_env)) rejected();
  const key = env[item.key_env];
  if (typeof key !== 'string' || !key || /[\r\n]/.test(key)) rejected();
  if (mode === 'cloudflare_workflow') {
    const binding = Object.hasOwn(item, 'binding') ? item.binding : 'OPENCODE_WORKFLOW';
    if (typeof binding !== 'string' || !ENV_KEY.test(binding) || typeof env?.[binding]?.create !== 'function') {
      rejected();
    }
    if (Object.hasOwn(item, 'base_url')) {
      try {
        const parsed = new URL(callbackURL(item.base_url));
        if (parsed.search) rejected();
      } catch {
        rejected();
      }
    }
    return {mode, type: item.type, binding, key};
  }
  let url;
  try {
    url = new URL(callbackURL(item.url));
  } catch {
    rejected();
  }
  if (mode === 'claude_routine' && (url.origin !== 'https://api.anthropic.com' ||
      !CLAUDE_ROUTINE_PATH.test(url.pathname) || url.search)) {
    rejected();
  }
  let ref = 'main';
  if (mode === 'github_dispatch') {
    if (url.origin !== 'https://api.github.com' || !GITHUB_DISPATCH_PATH.test(url.pathname) || url.search) {
      rejected();
    }
    if (Object.hasOwn(item, 'ref')) {
      const checked = validateGitRef(item.ref);
      if (checked === null) rejected();
      ref = checked;
    }
  }
  return {mode, type: item.type, url: url.href, key, ref};
}

export function agentReadiness(name, item, {env = {}, hasLiveSubscription = false, lastSeen = null, now} = {}) {
  if (!item || typeof item !== 'object') return [false, 'not_configured'];
  const adapter = AGENT_ADAPTERS[item.type];
  if (!adapter) return [false, 'unsupported'];
  return adapter.readiness(name, item, {env, hasLiveSubscription, lastSeen, now});
}

// Pull adapters have no outbound trigger, so their static config is validated
// here rather than at call time: unknown keys and stale trigger fields fail closed.
export function validateAgentProviders(env) {
  const configured = env?.AGENT_PROVIDERS;
  if (configured == null) return;
  if (!object(configured)) invalid('agent providers must be an object');
  for (const item of Object.values(configured)) {
    if (!object(item)) invalid('agent provider must be an object');
    const pullPoll = AGENT_ADAPTERS[item.type]?.deliveryMode('', item) === 'pull_poll';
    if (!pullPoll) {
      // Push adapters keep their existing behaviour; the optional claim timeout
      // is the only handoff setting they share with pull adapters.
      if (Object.hasOwn(item, 'claim_timeout_seconds')) {
        const timeout = item.claim_timeout_seconds;
        if (!Number.isSafeInteger(timeout) || timeout < 60 || timeout > 86400) {
          invalid('invalid claim_timeout_seconds');
        }
      }
      if (item.type === 'github_dispatch' && Object.hasOwn(item, 'ref') && validateGitRef(item.ref) === null) {
        invalid('invalid github_dispatch ref');
      }
      if (Object.hasOwn(item, 'capabilities')) {
        if (!object(item.capabilities) || Object.keys(item.capabilities).some((key) => !CAPABILITY_KEYS.has(key))) {
          invalid('unknown capabilities fields');
        }
        if (Object.hasOwn(item.capabilities, 'image_input') && typeof item.capabilities.image_input !== 'boolean') {
          invalid('capabilities.image_input must be a boolean');
        }
      }
      continue;
    }
    if (Object.hasOwn(item, 'url') || Object.hasOwn(item, 'key_env')) {
      invalid('pull_poll providers cannot set url or key_env');
    }
    if (Object.keys(item).some((key) => !PULL_CONFIG_KEYS.has(key))) {
      invalid('unknown pull_poll provider fields');
    }
    if (Object.hasOwn(item, 'poll')) {
      if (!object(item.poll) || Object.keys(item.poll).some((key) => !POLL_KEYS.has(key))) {
        invalid('unknown poll fields');
      }
      for (const [key, min, max] of [
        ['claim_timeout_seconds', 60, 86400],
        ['stale_after_seconds', 60, 604800],
      ]) {
        if (!Object.hasOwn(item.poll, key)) continue;
        const value = item.poll[key];
        if (!Number.isSafeInteger(value) || value < min || value > max) invalid(`invalid poll.${key}`);
      }
    }
    if (Object.hasOwn(item, 'capabilities')) {
      if (!object(item.capabilities) || Object.keys(item.capabilities).some((key) => !CAPABILITY_KEYS.has(key))) {
        invalid('unknown capabilities fields');
      }
      if (Object.hasOwn(item.capabilities, 'image_input') && typeof item.capabilities.image_input !== 'boolean') {
        invalid('capabilities.image_input must be a boolean');
      }
    }
  }
}

function buildWakeRequest(config, envelope) {
  const headers = {'Content-Type': 'application/json', 'Authorization': 'Bearer ' + config.key};
  if (config.mode === 'claude_routine') {
    headers['anthropic-version'] = '2026-10-21';
    return {headers, body: JSON.stringify({text: JSON.stringify(envelope)}), acceptance: 'routine_started'};
  }
  if (config.mode === 'github_dispatch') {
    headers['Accept'] = 'application/vnd.github+json';
    headers['X-GitHub-Api-Version'] = '2022-11-28';
    headers['User-Agent'] = 'ai-task-service';
    const inputs = {
      task_id: String(envelope.task_id ?? ''),
      project: String(envelope.project ?? ''),
      revision: String(envelope.revision ?? ''),
      change: String(envelope.change ?? ''),
      resource: String(envelope.resource ?? ''),
    };
    return {headers, body: JSON.stringify({ref: config.ref, inputs}), acceptance: 'workflow_dispatched'};
  }
  const acceptance = AGENT_ADAPTERS[config.type]?.acceptance ?? 'routine_started';
  return {headers, body: JSON.stringify(envelope), acceptance};
}

export async function wakeAgent(env, name, event, remainingSeconds = 30, _existingHandle = null) {
  const config = validateAgentTrigger(env, name);
  if (config.mode === 'cloudflare_workflow') {
    const instanceId = `t-${String(event.task_id).replace(/[^A-Za-z0-9_-]/g, '')}-r${event.revision ?? 1}`.slice(0, 64);
    await env[config.binding].create({
      id: instanceId,
      params: {
        task_id: event.task_id,
        project: event.project,
        provider: name,
        revision: event.revision,
        change: event.change,
      },
    });
    return {task_id: event.task_id, acceptance: 'workflow_started', workflow_id: instanceId, model_verification: 'unavailable'};
  }
  const envelope = {type: 'task.requested', ...event, resource: env.PUBLIC_ORIGIN + '/mcp'};
  const {headers, body, acceptance} = buildWakeRequest(config, envelope);
  const reply = await fetch(config.url, {
    method: 'POST',
    headers,
    redirect: 'manual',
    signal: AbortSignal.timeout(Math.max(1, Math.floor(Math.min(30, remainingSeconds) * 1000))),
    body,
  });
  const retryAfterSeconds = parseRetryAfterSeconds(reply.headers);
  await reply.body?.cancel();
  if (reply.status >= 200 && reply.status < 300) {
    return {task_id: event.task_id, acceptance, model_verification: 'unavailable'};
  }
  // 5xx/timeouts may follow an accepted run; never blindly resubmit.
  if (reply.status >= 500) throw Error('agent trigger acceptance unknown');
  rejected('agent trigger rejected', {
    httpStatus: reply.status,
    cooldownCategory: classifyRejectionCooldown(reply.status),
    retryAfterSeconds,
  });
}
