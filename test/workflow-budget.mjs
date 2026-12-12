import test from 'node:test';
import assert from 'node:assert/strict';
import {runOpenCodeWorkflowTask} from '../src/opencode-workflow-core.mjs';

async function simulate(t, status, extra = [], expected = 'failed') {
  const calls = [];
  const reports = [];
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    calls.push(JSON.parse(init.body).model);
    const reply = typeof status === 'function' ? status(calls.at(-1)) : status;
    return reply instanceof Response ? reply : new Response('{}', {status: reply});
  });
  const store = {
    async getCanonical() {
      return {status: 'running', revision: 1, request_json: JSON.stringify({
        model: 'first', objective: 'Test', materials: [], output_schema: {type: 'object'},
      })};
    },
    async claim() {},
    async commitReport(...args) { reports.push(args[5].terminal_status); },
  };
  const env = {
    AGENT_PROVIDERS: {go: {enabled: true, type: 'cloudflare_workflow', key_env: 'TEST_KEY',
      fallback_models: ['second', 'second', 'first', ...extra]}},
    TEST_KEY: 'fixture', TASK_STATE: {idFromName: () => 'fixture', get: () => store},
  };
  const step = {async do(name, options, fn) {
    if (!fn) return options();
    for (let i = 0; ; i++) {
      try { return await fn(); } catch (e) { if (i >= options.retries.limit) throw e; }
    }
  }};
  const result = await runOpenCodeWorkflowTask(env, {task_id: 't', project: 'a/b', provider: 'go'}, step);
  assert.equal(result.action, expected);
  assert.deepEqual(reports, [expected]);
  return calls;
}

test('a shared credential rejection stops all models and step retries', async t => {
  assert.deepEqual(await simulate(t, 401), ['first']);
});
test('all model rate limits do not restart the exhausted list', async t => {
  assert.deepEqual(await simulate(t, 429), ['first', 'second']);
});
test('invalid results use the configured repair rounds only once per model', async t => {
  assert.deepEqual(await simulate(t, 200), ['first', 'first', 'first', 'second', 'second', 'second']);
});
test('transient service failures retain bounded step retries', async t => {
  assert.deepEqual(await simulate(t, 503), ['first', 'second', 'first', 'second', 'first', 'second']);
});

test('shared billing rejection stops before the fallback loop', async t => {
  assert.deepEqual(await simulate(t, 402), ['first']);
});
test('a final 503 does not replay earlier paid repair rounds', async t => {
  assert.deepEqual(await simulate(t, model => model === 'first' ? 200 : 503),
    ['first', 'first', 'first', 'second']);
});

test('a network error advances to the next model without replaying earlier work', async t => {
  const calls = await simulate(t, model => {
    if (model === 'first') return 429;
    if (model === 'second') throw new TypeError('fetch failed');
    return Response.json({model, choices: [{finish_reason: 'stop', message: {content: '{}'}}]});
  }, ['third'], 'completed');
  assert.deepEqual(calls, ['first', 'second', 'third']);
});

test('a rate limit does not disable bounded retries for a transient fallback', async t => {
  let attempts = 0;
  const calls = await simulate(t, model => {
    if (model === 'first') return 429;
    if (!attempts++) return 503;
    return Response.json({model, choices: [{finish_reason: 'stop', message: {content: '{}'}}]});
  }, [], 'completed');
  assert.deepEqual(calls, ['first', 'second', 'first', 'second']);
});
