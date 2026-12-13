import test from 'node:test';
import assert from 'node:assert/strict';
import {selectOpenCodeGoTierModels} from '../scripts/refresh-opencode-models.mjs';
import {policyModelsForProvider, tierCandidates} from '../src/api.mjs';

test('selectOpenCodeGoTierModels picks latest stable models per family and ignores preview/free variants', () => {
  const catalog = {
    'opencode-go': {
      models: {
        'glm-5.2': {release_date: '2026-06-13', tool_call: true},
        'glm-5.3': {release_date: '2026-08-14', tool_call: true},
        'glm-5.4-preview': {release_date: '2026-12-01', tool_call: true},
        'glm-5.3-flash': {release_date: '2026-08-26', tool_call: true},
        'qwen3.7-plus': {release_date: '2026-06-02', tool_call: true},
        'qwen3.8-max': {release_date: '2026-08-03', tool_call: true},
        'qwen3.8-flash': {release_date: '2026-08-26', tool_call: true},
        'qwen4-max': {release_date: '2026-11-16', tool_call: true},
        'kimi-k3': {release_date: '2026-07-16', tool_call: true},
        'kimi-k3.1-pro': {release_date: '2026-10-23', tool_call: true},
        'deepseek-v4-pro': {release_date: '2026-04-24', tool_call: true},
        'deepseek-v4.1-flash': {release_date: '2026-10-17', tool_call: true},
        'deepseek-v5-free': {release_date: '2026-12-01', tool_call: true},
      },
    },
  };
  assert.deepEqual(selectOpenCodeGoTierModels(catalog), {
    simple: ['glm-5.3-flash', 'deepseek-v4.1-flash', 'qwen3.8-flash'],
    standard: ['qwen4-max', 'glm-5.3', 'kimi-k3.1-pro', 'deepseek-v4-pro'],
    complex: ['kimi-k3.1-pro', 'deepseek-v4-pro', 'qwen4-max', 'glm-5.3'],
  });
});

test('selectOpenCodeGoTierModels skips deferred high-meter models', () => {
  const models = {
    'glm-5.3': {release_date: '2026-08-14', tool_call: true},
    'glm-5.4': {release_date: '2026-11-20', tool_call: true},
    'glm-5.3-flash': {release_date: '2026-08-26', tool_call: true},
    'qwen4-max': {release_date: '2026-11-16', tool_call: true},
  };
  const tiers = selectOpenCodeGoTierModels({'opencode-go': {models}});
  assert.deepEqual(tiers.standard, ['qwen4-max', 'glm-5.3']);
  assert.ok(!tiers.complex.includes('glm-5.4'));
  const unrestricted = selectOpenCodeGoTierModels({'opencode-go': {models}}, {deferred: new Set()});
  assert.deepEqual(unrestricted.standard, ['qwen4-max', 'glm-5.4']);
});

test('opencode_go provider resolves tier_models and models from policy config', () => {
  const env = {
    API_PROVIDERS: {
      'opencode-go': {
        type: 'opencode_go',
        enabled: true,
        api_usage_authorized: true,
        model: 'qwen4-max',
        tier_models: 'policy',
        key_env: 'AI_SERVICE_OPENCODE_GO_API_KEY',
      },
    },
  };
  const admitted = policyModelsForProvider(env, 'opencode-go');
  assert.ok(admitted.includes('qwen4-max'));
  assert.ok(admitted.includes('glm-5.3'));
  assert.ok(admitted.includes('kimi-k3.1-pro'));
  assert.ok(admitted.includes('deepseek-v4-pro'));
  assert.ok(admitted.includes('glm-5.3-flash'));
  assert.deepEqual(tierCandidates(env.API_PROVIDERS['opencode-go'], 'simple')[0], 'glm-5.3-flash');
  assert.deepEqual(tierCandidates(env.API_PROVIDERS['opencode-go'], 'standard')[0], 'qwen4-max');
  assert.deepEqual(tierCandidates(env.API_PROVIDERS['opencode-go'], 'complex')[0], 'kimi-k3.1-pro');
});
