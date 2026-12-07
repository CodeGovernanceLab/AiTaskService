import assert from 'node:assert/strict';
import {after, before, test} from 'node:test';
import {resolve} from 'node:path';
import {build} from 'esbuild';
import {Miniflare} from 'miniflare';
import {executeAPI} from '../src/api.mjs';
import {classifyRejectionCooldown, parseRetryAfterSeconds} from '../src/provider-health.mjs';
import {decideRoute, providerReadiness} from '../src/routing.mjs';

const TIERS = {
  simple: {
    opencode_api: {model: 'glm-5.3', reasoning_effort: 'low'},
    gemini: {model: 'gemini-2.5-flash', reasoning_effort: 'low'},
    gemini_tiered: {model: 'gemini-2.5-flash', reasoning_effort: 'low'},
    clauderoutine: {model: 'claude-routine-model', reasoning_effort: 'low'},
    claudeduet: {model: 'claude-duet-model', reasoning_effort: 'low'},
  },
  standard: {
    opencode_api: {model: 'glm-5.3', reasoning_effort: 'medium'},
    gemini: {model: 'gemini-2.5-flash', reasoning_effort: 'medium'},
    gemini_tiered: {model: 'gemini-2.5-flash', reasoning_effort: 'medium'},
    clauderoutine: {model: 'claude-routine-model', reasoning_effort: 'medium'},
    claudeduet: {model: 'claude-duet-model', reasoning_effort: 'medium'},
  },
  complex: {
    opencode_api: {model: 'glm-5.3', reasoning_effort: 'high'},
    gemini: {model: 'gemini-2.5-flash', reasoning_effort: 'high'},
    gemini_tiered: {model: 'gemini-2.5-flash', reasoning_effort: 'high'},
    clauderoutine: {model: 'claude-routine-model', reasoning_effort: 'high'},
    claudeduet: {model: 'claude-duet-model', reasoning_effort: 'high'},
  },
};

const ROUTING = {
  schema_version: 'task.routing.v1',
  categories: {ops: {default_complexity: 'simple'}},
  scenarios: {
    api_failover: {
      category: 'ops',
      mode: 'api',
      providers: ['opencode_api', 'gemini'],
      matching: {default_complexity: 'simple'},
    },
    api_submit_probe_failover: {
      category: 'ops',
      mode: 'api',
      providers: ['gemini_tiered', 'opencode_api'],
      matching: {default_complexity: 'simple'},
    },
    agent_failover: {
      category: 'ops',
      mode: 'agent',
      providers: ['clauderoutine', 'claudeduet'],
      matching: {default_complexity: 'simple'},
    },
  },
  complexity_tiers: TIERS,
};

test('classifyRejectionCooldown and parseRetryAfterSeconds separate provider outages from request errors', () => {
  assert.equal(classifyRejectionCooldown(402), 'billing_exhausted');
  assert.equal(classifyRejectionCooldown(429), 'rate_limited');
  assert.equal(classifyRejectionCooldown(401), 'auth_rejected');
  assert.equal(classifyRejectionCooldown(403), 'auth_rejected');
  assert.equal(classifyRejectionCooldown(400), null);
  assert.equal(classifyRejectionCooldown(404), null);
  assert.equal(classifyRejectionCooldown(422), null);

  assert.equal(parseRetryAfterSeconds(new Headers({'Retry-After': '120'})), 120);
  assert.equal(parseRetryAfterSeconds(new Headers({'Retry-After': '999999'})), 21600);
  assert.equal(parseRetryAfterSeconds(new Headers({'Retry-After': '0'})), null);
  const futureDate = new Date(1_700_000_000_000 + 45_000).toUTCString();
  assert.equal(parseRetryAfterSeconds(new Headers({'Retry-After': futureDate}), 1_700_000_000_000), 45);
});

test('decideRoute skips cooled-down providers and half-open probes earliest expiry when all ready providers cool down', () => {
  const configured = {
    opencode_api: {type: 'opencode_go', enabled: true, api_usage_authorized: true, key_env: 'OC_KEY', model: 'glm-5.3'},
    gemini: {type: 'gemini_api', enabled: true, api_usage_authorized: true, key_env: 'GEM_KEY', model: 'gemini-2.5-flash'},
  };
  const env = {OC_KEY: 'test-oc', GEM_KEY: 'test-gem'};

  // Primary cooling down -> pick secondary, keep primary as readiness-independent fallback.
  const healthOneDown = {
    opencode_api: {coolingDown: true, reason: 'billing_exhausted', cooldownUntil: 2000},
    gemini: {coolingDown: false, reason: null, cooldownUntil: 0},
  };
  const decision1 = decideRoute(ROUTING, {scenario: 'api_failover', objective: 'ping', materials: [], output_schema: {type: 'object'}}, {
    project: 'ExampleOrg/ExampleRepo',
    providerReady: (name) => providerReadiness(name, {env, configuredProviders: configured, health: healthOneDown[name]}),
    providerHealth: (name) => healthOneDown[name],
    log: {info() {}},
  });
  assert.equal(decision1.provider, 'gemini');
  assert.match(decision1.reason, /skip:opencode_api:cooldown:billing_exhausted/);
  assert.deepEqual(decision1.fallbacks, [{provider: 'opencode_api', model: 'glm-5.3', reasoning_effort: 'low'}]);

  // Both cooling down -> pick earliest cooldownUntil as half-open probe.
  const healthAllDown = {
    opencode_api: {coolingDown: true, reason: 'billing_exhausted', cooldownUntil: 5000},
    gemini: {coolingDown: true, reason: 'rate_limited', cooldownUntil: 1500},
  };
  const decision2 = decideRoute(ROUTING, {scenario: 'api_failover', objective: 'ping', materials: [], output_schema: {type: 'object'}}, {
    project: 'ExampleOrg/ExampleRepo',
    providerReady: (name) => providerReadiness(name, {env, configuredProviders: configured, health: healthAllDown[name]}),
    providerHealth: (name) => healthAllDown[name],
    log: {info() {}},
  });
  assert.equal(decision2.provider, 'gemini');
  assert.match(decision2.reason, /half_open:gemini/);

  // Disabled / missing credential providers are NEVER rescued by half-open probe.
  assert.throws(() => decideRoute(ROUTING, {scenario: 'api_failover', objective: 'ping', materials: [], output_schema: {type: 'object'}}, {
    project: 'ExampleOrg/ExampleRepo',
    providerReady: (name) => providerReadiness(name, {env: {}, configuredProviders: configured, health: healthAllDown[name]}),
    providerHealth: (name) => healthAllDown[name],
    log: {info() {}},
  }), /no ready provider for scenario/);
});

test('executeAPI treats HTTP 402 as definitive SubmissionRejected with billing_exhausted metadata', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({error: 'insufficient balance'}), {status: 402});
  try {
    const env = {
      OC_KEY: 'test-oc',
      API_PROVIDERS: {
        opencode_api: {type: 'opencode_go', enabled: true, api_usage_authorized: true, key_env: 'OC_KEY', model: 'glm-5.3'},
      },
    };
    await assert.rejects(
      () => executeAPI(env, 'opencode_api', {mode: 'api', model: 'glm-5.3', objective: 'ping', materials: [], output_schema: {type: 'object'}}, 30),
      (err) => err?.name === 'SubmissionRejected' && err.httpStatus === 402 && err.cooldownCategory === 'billing_exhausted',
    );
  } finally {
    globalThis.fetch = realFetch;
  }
});

describeMiniflareFailover();

function describeMiniflareFailover() {
  let mf;
  let worker;
  const project = 'ExampleOrg/FailoverRepo';
  const calls = [];
  let opencodeMode = '402';
  let geminiMode = 'ok';
  let routineMode = '403';

  async function rpc(op, ...args) {
    const res = await worker.fetch('https://tasks.example.test/__rpc', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({op, args}),
    });
    const text = await res.text();
    assert.equal(res.status, 200, `rpc ${op} failed (${res.status}): ${text}`);
    return text ? JSON.parse(text) : null;
  }

  async function waitUntil(fn, timeoutMs = 5000) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const value = await fn();
      if (value) return value;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error('timed out waiting for expected state');
  }

  before(async () => {
    const entry = `
      import {QuantTaskStore} from './src/state.mjs';
      export class FailoverStore extends QuantTaskStore {
        async setHealthForTest(provider, cooldownUntil, reason = 'billing_exhausted') {
          this.sql.exec(
            "INSERT INTO provider_health(provider,status,reason,http_status,cooldown_until,consecutive_failures,updated_at) VALUES(?,'cooldown',?,402,?,1,?) ON CONFLICT(provider) DO UPDATE SET status='cooldown',reason=excluded.reason,cooldown_until=excluded.cooldown_until,updated_at=excluded.updated_at",
            provider, reason, cooldownUntil, Date.now() / 1000,
          );
          return true;
        }
        async clearHealthForTest() {
          this.sql.exec('DELETE FROM provider_health');
          return true;
        }
      }
      export default {
        async fetch(request, env) {
          const {op, args} = await request.json();
          const store = env.TASK_STATE.get(env.TASK_STATE.idFromName('failover-store'));
          const result = await store[op](...args);
          return Response.json(result ?? null);
        },
      };
    `;
    const script = (await build({
      stdin: {contents: entry, resolveDir: process.cwd(), loader: 'js'},
      bundle: true,
      format: 'esm',
      platform: 'browser',
      write: false,
      external: ['cloudflare:*'],
      plugins: [{
        name: 'browser',
        setup(b) {
          b.onResolve({filter: /^@hyperjump\/browser$/}, () => ({
            path: resolve('node_modules/@hyperjump/browser/lib/index.browser.js'),
          }));
        },
      }],
    })).outputFiles[0].text;

    const policy = {
      providers: {
        api: 'opencode_api',
        'api:gemini': 'gemini',
        'api:gemini_tiered': 'gemini_tiered',
        agent: 'clauderoutine',
        'agent:duet': 'claudeduet',
      },
      models: {
        opencode_api: ['glm-5.3'],
        gemini: ['gemini-2.5-flash'],
        gemini_tiered: ['gemini-2.5-flash'],
        clauderoutine: ['claude-routine-model'],
        claudeduet: ['claude-duet-model'],
      },
      max_request_bytes: 2_000_000,
      max_active: 20,
      max_timeout_seconds: 3600,
      routing: ROUTING,
    };

    mf = new Miniflare({
      cf: false,
      workers: [{
        name: 'failover',
        modules: true,
        script,
        compatibilityDate: '2026-07-30',
        compatibilityFlags: ['global_fetch_strictly_public'],
        bindings: {
          ORGANIZATION: 'quant',
          ORGANIZATION_ID: 'Quant',
          PUBLIC_ORIGIN: 'https://tasks.example.test',
          OC_KEY: 'test-opencode-key',
          GEM_KEY: 'test-gemini-key',
          ROUTINE_KEY: 'test-routine-key',
          PROVIDER_COOLDOWN_SECONDS: '300',
          API_PROVIDERS: {
            opencode_api: {type: 'opencode_go', enabled: true, api_usage_authorized: true, key_env: 'OC_KEY', model: 'glm-5.3'},
            gemini: {type: 'gemini_api', enabled: true, api_usage_authorized: true, key_env: 'GEM_KEY', model: 'gemini-2.5-flash'},
            gemini_tiered: {
              type: 'gemini_api',
              enabled: true,
              api_usage_authorized: true,
              key_env: 'GEM_KEY',
              model: 'gemini-2.5-flash',
              tier_models: {simple: ['gemini-2.5-flash'], standard: ['gemini-2.5-flash'], complex: ['gemini-2.5-flash']},
            },
          },
          AGENT_PROVIDERS: {
            clauderoutine: {
              type: 'claude_routine',
              enabled: true,
              url: 'https://api.anthropic.com/v1/claude_code/routines/trig_SYNTHETIC01/fire',
              key_env: 'ROUTINE_KEY',
            },
            claudeduet: {type: 'claudeduet', enabled: true, capabilities: {image_input: false}},
          },
          PROJECT_POLICIES: {[project]: policy},
        },
        durableObjects: {TASK_STATE: {className: 'FailoverStore', useSQLite: true}},
        outboundService: async (req) => {
          calls.push(req.url);
          if (req.url.startsWith('https://opencode.ai/')) {
            if (opencodeMode === '402') return new Response('no balance', {status: 402});
            if (opencodeMode === '429') return new Response('rate limit', {status: 429, headers: {'Retry-After': '120'}});
            if (opencodeMode === '400') return new Response('bad request', {status: 400});
            if (opencodeMode === '503') return new Response('unavailable', {status: 503});
            return Response.json({
              model: 'opencode-go/glm-5.3',
              choices: [{finish_reason: 'stop', message: {content: JSON.stringify({ok: true, source: 'opencode'})}}],
              usage: {prompt_tokens: 10, completion_tokens: 5, total_tokens: 15},
            });
          }
          if (req.url.startsWith('https://generativelanguage.googleapis.com/')) {
            if (req.method === 'GET') {
              if (geminiMode === 'probe_402') return new Response('no balance', {status: 402});
              if (geminiMode === 'probe_400') return new Response('bad request', {status: 400});
              return Response.json({name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent']});
            }
            if (geminiMode === '429') return new Response('rate limit', {status: 429});
            return Response.json({
              modelVersion: 'gemini-2.5-flash',
              candidates: [{finishReason: 'STOP', content: {parts: [{text: JSON.stringify({ok: true, source: 'gemini'})}]}}],
              usageMetadata: {promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15},
            });
          }
          if (req.url.startsWith('https://api.anthropic.com/v1/claude_code/routines/')) {
            if (routineMode === '403') return new Response('subscription expired', {status: 403});
            return Response.json({accepted: true}, {status: 200});
          }
          return new Response('unexpected', {status: 500});
        },
      }],
    });

    worker = await mf.getWorker();
  });

  after(async () => {
    await mf?.dispose();
  });

  test('routed API task fails over on 402, cools down primary, and subsequent task skips dead primary directly', async () => {
    await rpc('clearHealthForTest');
    calls.length = 0;
    opencodeMode = '402';
    geminiMode = 'ok';

    const reqBody = JSON.stringify({
      scenario: 'api_failover',
      objective: 'summarize status',
      materials: [],
      output_schema: {type: 'object', properties: {ok: {type: 'boolean'}, source: {type: 'string'}}, required: ['ok', 'source']},
    });

    const t1 = await rpc('submit', project, 'api-402-first', reqBody);
    assert.equal(t1.provider, 'opencode_api');

    const done1 = await waitUntil(async () => {
      const row = await rpc('get', project, t1.id);
      return row.status === 'completed' ? row : null;
    });
    assert.equal(done1.provider, 'gemini');
    assert.deepEqual(done1.output, {ok: true, source: 'gemini'});

    const health = await rpc('providerHealth');
    const ocHealth = health.find((h) => h.provider === 'opencode_api');
    assert.equal(ocHealth.coolingDown, true);
    assert.equal(ocHealth.reason, 'billing_exhausted');
    assert.equal(ocHealth.httpStatus, 402);

    // Second task must skip opencode_api immediately at submit time.
    const callsBeforeT2 = calls.length;
    const t2 = await rpc('submit', project, 'api-402-second', reqBody);
    assert.equal(t2.provider, 'gemini');
    const done2 = await waitUntil(async () => {
      const row = await rpc('get', project, t2.id);
      return row.status === 'completed' ? row : null;
    });
    assert.equal(done2.provider, 'gemini');
    assert.equal(calls.slice(callsBeforeT2).some((u) => u.startsWith('https://opencode.ai/')), false);

    // Once cooldown expires and opencode recovers, primary is automatically restored and health clears.
    opencodeMode = 'ok';
    await rpc('setHealthForTest', 'opencode_api', Date.now() / 1000 - 1, 'billing_exhausted');
    const t3 = await rpc('submit', project, 'api-402-recovered', reqBody);
    assert.equal(t3.provider, 'opencode_api');
    const done3 = await waitUntil(async () => {
      const row = await rpc('get', project, t3.id);
      return row.status === 'completed' ? row : null;
    });
    assert.equal(done3.provider, 'opencode_api');
    assert.deepEqual(done3.output, {ok: true, source: 'opencode'});
    const healthAfter = await rpc('providerHealth');
    assert.equal(healthAfter.find((h) => h.provider === 'opencode_api').coolingDown, false);
  });

  test('request-level 400 and ambiguous 503 preserve fail-closed behavior without poisoning cooldown', async () => {
    await rpc('clearHealthForTest');
    const reqBody = JSON.stringify({
      scenario: 'api_failover',
      objective: 'check error classes',
      materials: [],
      output_schema: {type: 'object', properties: {ok: {type: 'boolean'}}, required: ['ok']},
    });

    opencodeMode = '400';
    const t400 = await rpc('submit', project, 'api-400-no-failover', reqBody);
    const done400 = await waitUntil(async () => {
      const row = await rpc('get', project, t400.id);
      return row.status === 'failed' ? row : null;
    });
    assert.equal(done400.provider, 'opencode_api');
    assert.equal(done400.error, 'submission_rejected');
    assert.equal((await rpc('providerHealth')).some((h) => h.provider === 'opencode_api' && h.coolingDown), false);

    opencodeMode = '503';
    const t503 = await rpc('submit', project, 'api-503-unknown', reqBody);
    const done503 = await waitUntil(async () => {
      const row = await rpc('get', project, t503.id);
      return row.status === 'outcome_unknown' ? row : null;
    });
    assert.equal(done503.provider, 'opencode_api');
    assert.equal(done503.error, 'acceptance_unknown');
  });

  test('expired push subscription cools down on 403 and subsequent agent tasks route directly to pull fallback', async () => {
    await rpc('clearHealthForTest');
    calls.length = 0;
    routineMode = '403';
    await rpc('recordAgentPresence', 'claudeduet', [project], Date.now() / 1000);

    const reqBody = JSON.stringify({
      scenario: 'agent_failover',
      objective: 'complex reasoning task',
      materials: [],
      output_schema: {type: 'object', properties: {ok: {type: 'boolean'}}, required: ['ok']},
    });

    const t1 = await rpc('submit', project, 'agent-403-first', reqBody);
    assert.equal(t1.provider, 'clauderoutine');
    const handed = await waitUntil(async () => {
      const row = await rpc('get', project, t1.id);
      return row.provider === 'claudeduet' && row.status === 'running' ? row : null;
    });
    assert.equal(handed.provider, 'claudeduet');

    const health = await rpc('providerHealth');
    const routineHealth = health.find((h) => h.provider === 'clauderoutine');
    assert.equal(routineHealth.coolingDown, true);
    assert.equal(routineHealth.reason, 'auth_rejected');

    // Second task skips the cooled-down subscription directly without hitting Anthropic fire endpoint.
    const callsBefore = calls.length;
    const t2 = await rpc('submit', project, 'agent-403-second', reqBody);
    assert.equal(t2.provider, 'claudeduet');
    assert.equal(calls.slice(callsBefore).some((u) => u.includes('/claude_code/routines/')), false);
  });

  test('submit-time selectAPIModel 402 promotes fallback immediately and records primary cooldown', async () => {
    await rpc('clearHealthForTest');
    calls.length = 0;
    geminiMode = 'probe_402';
    opencodeMode = 'ok';

    const reqBody = JSON.stringify({
      scenario: 'api_submit_probe_failover',
      objective: 'submit probe failover',
      materials: [],
      output_schema: {type: 'object', properties: {ok: {type: 'boolean'}, source: {type: 'string'}}, required: ['ok', 'source']},
    });

    const t1 = await rpc('submit', project, 'submit-probe-402', reqBody);
    assert.equal(t1.provider, 'opencode_api');

    const done1 = await waitUntil(async () => {
      const row = await rpc('get', project, t1.id);
      return row.status === 'completed' ? row : null;
    });
    assert.equal(done1.provider, 'opencode_api');
    assert.deepEqual(done1.output, {ok: true, source: 'opencode'});

    const health = await rpc('providerHealth');
    const gemHealth = health.find((h) => h.provider === 'gemini_tiered');
    assert.equal(gemHealth.coolingDown, true);
    assert.equal(gemHealth.reason, 'billing_exhausted');
    assert.equal(gemHealth.httpStatus, 402);
  });

  test('submit-time selectAPIModel 400 fails closed without fallback promotion or cooldown', async () => {
    await rpc('clearHealthForTest');
    calls.length = 0;
    geminiMode = 'probe_400';
    opencodeMode = 'ok';

    const reqBody = JSON.stringify({
      scenario: 'api_submit_probe_failover',
      objective: 'submit probe 400',
      materials: [],
      output_schema: {type: 'object', properties: {ok: {type: 'boolean'}, source: {type: 'string'}}, required: ['ok', 'source']},
    });

    await assert.rejects(() => rpc('submit', project, 'submit-probe-400', reqBody), /execution mode is unavailable/);
    assert.equal(calls.some((u) => u.startsWith('https://opencode.ai/')), false);
    const health = await rpc('providerHealth');
    const gemHealth = health.find((h) => h.provider === 'gemini_tiered');
    assert.equal(gemHealth?.coolingDown ?? false, false);
  });
}
