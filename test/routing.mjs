import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {apiConfiguration,apiModelCandidates,executeAPI,matchesModel,parsePolicyModelRequest,policyModelsForProvider,selectAPIModel,tierCandidates} from '../src/api.mjs';
import {valueOf} from '../src/canonical.mjs';
import {loadProjectPolicies} from '../src/policies.mjs';
import {resolveTaskSubmission} from '../src/task-admission.mjs';
import {agentCapabilities,agentDeliveryMode,agentReadiness,claimTimeoutSeconds,eventSubscriptionProviders,pollConfiguration,supportsEventSubscriptionType,usesOutboundTrigger,usesPullPoll,validateAgentProviders,validateAgentTrigger,wakeAgent} from '../src/agent-adapters.mjs';
import {runOpenCodeWorkflowTask} from '../src/opencode-workflow-core.mjs';
import {configuredProviderMode,decideRoute,maskProject,providerReadiness,requestHasImage,resolveComplexity,resolveScenarioMode,validateRoutingConfig} from '../src/routing.mjs';

// Quant-shaped fixtures (not Personal example_* / gemini-text catalogs).
const TIERS={
  simple:{
    muse:{model:'muse-fast',reasoning_effort:'low'},
    dot:{model:'dot-fast',reasoning_effort:'low'},
    grokbot:{model:'grokbot-fast',reasoning_effort:'low'},
    'chatgpt-plan':{model:'chatgpt-plan-fast',reasoning_effort:'low'},
    gemini:{model:'gemini-flash',reasoning_effort:'low'},
  },
  standard:{
    muse:{model:'muse-default',reasoning_effort:'medium'},
    dot:{model:'dot-default',reasoning_effort:'medium'},
    grokbot:{model:'grokbot-default',reasoning_effort:'medium'},
    'chatgpt-plan':{model:'chatgpt-plan',reasoning_effort:'medium'},
    gemini:{model:'gemini-pro',reasoning_effort:'medium'},
  },
  complex:{
    muse:{model:'muse-strong',reasoning_effort:'high'},
    dot:{model:'dot-strong',reasoning_effort:'high'},
    grokbot:{model:'grokbot-strong',reasoning_effort:'high'},
    'chatgpt-plan':{model:'chatgpt-plan-strong',reasoning_effort:'high'},
    gemini:{model:'gemini-pro',reasoning_effort:'high'},
  },
};
const ROUTING={
  schema_version:'task.routing.v1',
  categories:{
    quant_review:{default_complexity:'complex'},
    quant_ops:{default_complexity:'standard'},
    quant_signals:{default_complexity:'standard'},
    quant_notify:{default_complexity:'simple'},
  },
  scenarios:{
    pr_code_review:{
      category:'quant_review',mode:'agent',providers:['muse','grokbot','dot'],
      matching:{hints:['pull-request','code-review'],min_with_image:'standard',default_complexity:'complex'},
    },
    reconciliation_anomaly:{
      category:'quant_ops',mode:'agent',providers:['muse','grokbot','dot'],
      matching:{hints:['recon-diff'],default_complexity:'complex'},
    },
    signal_context:{
      category:'quant_signals',mode:'agent',providers:['muse','grokbot','dot'],
      matching:{hints:['signal-context'],min_with_image:'standard',default_complexity:'standard'},
    },
    quick_notification:{
      category:'quant_notify',mode:'api',providers:['chatgpt-plan'],
      matching:{hints:['short-alert','status-ping'],default_complexity:'simple'},
    },
  },
  complexity_tiers:TIERS,
};

test('validateRoutingConfig rejects empty preference lists and unknown categories',()=>{
  assert.throws(()=>validateRoutingConfig({scenarios:{quick_notification:{mode:'api',providers:[]}},complexity_tiers:TIERS}));
  assert.throws(()=>validateRoutingConfig({scenarios:{orphan:{category:'missing',mode:'agent',providers:['dot']}},complexity_tiers:TIERS}));
});

test('resolveComplexity uses registry defaults then heuristics',()=>{
  // Explicit complexity is a floor: image/size heuristics may still raise.
  assert.equal(resolveComplexity({complexity:'simple',objective:'x'.repeat(80000),materials:[{type:'image'}]},'signal_context',ROUTING),'complex');
  assert.equal(resolveComplexity({objective:'review',materials:[{text:'y'.repeat(60000)}]},'signal_context',ROUTING),'complex');
  assert.equal(resolveComplexity({objective:'hi',materials:[]},'quick_notification',ROUTING),'simple');
  // Multilingual size floors use UTF-8 bytes, not JS string length.
  assert.equal(resolveComplexity({objective:'研'.repeat(20000),materials:[]},'reconciliation_anomaly',ROUTING),'complex');
  // Explicit min_with_image wins over the image-size fallback.
  assert.equal(resolveComplexity({
    objective:'x'.repeat(25000),materials:[{type:'image'}],
  },'signal_context',ROUTING),'standard');
});

test('decideRoute skips API providers whose fixed model mismatches the tier',()=>{
  assert.throws(()=>decideRoute(ROUTING,{mode:'api',scenario:'quick_notification',objective:'ping',materials:[],output_schema:{}},{
    project:'example-org/ExampleResearch',
    providerReady:()=>[true,'ready'],
    entryReady:()=>[false,'api_model_mismatch'],
    log:{info(){}},
  }),/no ready provider for scenario/);
});

test('decideRoute skips unready providers and accepts config-only scenario additions',()=>{
  const decision=decideRoute(ROUTING,{mode:'agent',scenario:'reconciliation_anomaly',objective:'explain the recon diff',materials:[],output_schema:{}},{
    project:'example-org/ExampleResearch',
    providerReady:name=>name==='dot'?[true,'ready']:[false,name==='muse'?'unavailable':'grok_not_ready'],
    log:{info(){}},
  });
  assert.equal(decision.provider,'dot');
  assert.equal(decision.category,'quant_ops');
  assert.equal(decision.model,'dot-strong');
  assert.match(decision.reason,/skip:muse:unavailable/);
  assert.match(decision.reason,/skip:grokbot:grok_not_ready/);
  const extended=validateRoutingConfig({
    ...ROUTING,
    scenarios:{...ROUTING.scenarios,ops_note:{category:'quant_ops',mode:'agent',providers:['dot'],matching:{default_complexity:'standard'}}},
  });
  const created=decideRoute(extended,{mode:'agent',scenario:'ops_note',objective:'batch',materials:[],output_schema:{}},{
    project:'example-org/ExampleResearch',providerReady:()=>[true,'ready'],log:{info(){}},
  });
  assert.equal(created.tier,'standard');
  assert.throws(()=>decideRoute(ROUTING,{mode:'agent',scenario:'pr_code_review',objective:'review',materials:[],output_schema:{}},{
    project:'example-org/ExampleResearch',providerReady:()=>[false,'not_ready'],log:{info(){}},
  }));
});

test('maskProject and readiness gates',()=>{
  const masked=maskProject('ExampleOrg/ExampleRepo');
  assert.equal(masked.includes('ExampleOrg'),false);
  assert.equal(masked.includes('ExampleRepo'),false);
  assert.deepEqual(providerReadiness('grokbot',{env:{},configuredProviders:{grokbot:{type:'grok_webhook',enabled:true,key_env:'AI_SERVICE_GROKBOT_WEBHOOK_KEY'}}}),[false,'grok_not_ready']);
  assert.deepEqual(providerReadiness('dot',{configuredProviders:{dot:{type:'dot_events'}},hasDotSubscription:true}),[false,'disabled']);
  assert.deepEqual(providerReadiness('dot',{configuredProviders:{dot:{type:'dot_events',enabled:false}},hasDotSubscription:true}),[false,'disabled']);
  assert.deepEqual(providerReadiness('dot',{configuredProviders:{dot:{type:'dot_events',enabled:true}},hasDotSubscription:false}),[false,'no_subscription']);
  assert.deepEqual(providerReadiness('dot',{configuredProviders:{dot:{type:'dot_events',enabled:true}},hasDotSubscription:true}),[true,'ready']);
  assert.deepEqual(providerReadiness('openai',{env:{},configuredProviders:{openai:{type:'openai_api',enabled:true,api_usage_authorized:true,key_env:'OPENAI_KEY'}}}),[false,'missing_credential']);
  assert.deepEqual(providerReadiness('openai',{env:{OPENAI_KEY:'k'},configuredProviders:{openai:{type:'openai_api',enabled:true,api_usage_authorized:true,key_env:'OPENAI_KEY'}}}),[true,'ready']);
  assert.deepEqual(providerReadiness('claude',{env:{CLAUDE_KEY:'k'},configuredProviders:{claude:{type:'anthropic_api',enabled:true,api_usage_authorized:true,key_env:'CLAUDE_KEY'}}}),[true,'ready']);
  assert.deepEqual(providerReadiness('chatgpt-plan',{
    env:{},configuredProviders:{'chatgpt-plan':{type:'chatgpt_plan_oauth',plan_usage_authorized:true,token_env:'AI_SERVICE_CHATGPT_PLAN_TOKEN'}},
  }),[false,'missing_credential']);
  assert.deepEqual(providerReadiness('muse',{configuredProviders:{muse:{type:'muse',enabled:false}}}),[false,'disabled']);
  assert.deepEqual(providerReadiness('muse',{configuredProviders:{muse:{type:'muse',enabled:true}}}),[false,'no_subscription']);
  assert.deepEqual(providerReadiness('muse',{hasMuseSubscription:true,configuredProviders:{muse:{type:'muse',enabled:true}}}),[true,'ready']);
});

test('null schema version rejects and null complexity behaves as omitted',()=>{
  assert.throws(()=>validateRoutingConfig({...ROUTING,schema_version:null}),/unsupported routing schema_version/);
  assert.equal(resolveComplexity({complexity:null},'reconciliation_anomaly',ROUTING),
    resolveComplexity({},'reconciliation_anomaly',ROUTING));
});

test('policy validation rejects unadmitted effective scenario tier models',()=>{
  const models=Object.fromEntries(Object.keys(TIERS.simple).map(provider=>
    [provider,[...new Set(Object.values(TIERS).map(tier=>tier[provider].model))]]));
  validateRoutingConfig(ROUTING,models);
  assert.throws(()=>validateRoutingConfig(ROUTING,{...models,dot:['dot-fast','dot-default']}),/scenario tier model is not admitted/);
  const overrides=structuredClone(ROUTING);
  overrides.scenarios.quick_notification.tier_overrides={simple:{'chatgpt-plan':{model:'synthetic-unadmitted',reasoning_effort:'low'}}};
  assert.throws(()=>validateRoutingConfig(overrides,models),/scenario tier model is not admitted/);
});

test('validateRoutingConfig rejects inverted effective size thresholds',()=>{
  const bad=structuredClone(ROUTING);
  bad.scenarios.signal_context.matching={...bad.scenarios.signal_context.matching,size_thresholds:{standard:60000,complex:4000}};
  assert.throws(()=>validateRoutingConfig(bad),/effective size_thresholds must keep standard < complex/);
});

test('validateRoutingConfig requires complete tier coverage and project provider admission',()=>{
  const incomplete=structuredClone(ROUTING);
  delete incomplete.complexity_tiers.complex.dot;
  assert.throws(()=>validateRoutingConfig(incomplete),/scenario tier mapping is incomplete/);
  const models=Object.fromEntries(Object.keys(TIERS.simple).map(provider=>
    [provider,[...new Set(Object.values(TIERS).map(tier=>tier[provider].model))]]));
  assert.throws(
    ()=>validateRoutingConfig(ROUTING,models,{agent:'dot'}),
    /scenario provider is not admitted/,
  );
  validateRoutingConfig(ROUTING,models,{
    agent:'dot','agent:grokbot':'grokbot','agent:muse':'muse',api:'chatgpt-plan','api:gemini':'gemini',
  });
});

test('decideRoute checks entryReady before rejecting a requested model',()=>{
  assert.throws(()=>decideRoute(ROUTING,{
    mode:'api',scenario:'quick_notification',objective:'ping',materials:[],output_schema:{},
    model:'chatgpt-plan-fast',
  },{
    project:'example-org/ExampleResearch',
    providerReady:()=>[true,'ready'],
    entryReady:()=>[false,'api_model_mismatch'],
    log:{info(){}},
  }),/no ready provider for scenario/);
});

test('quick_notification stays single-provider chatgpt-plan without gemini fallback',()=>{
  const decision=decideRoute(ROUTING,{
    mode:'api',scenario:'quick_notification',objective:'status ping',materials:[],output_schema:{},
  },{
    project:'example-org/ExampleResearch',
    providerReady:()=>[true,'ready'],
    entryReady:()=>[true,'ready'],
    log:{info(){}},
  });
  assert.equal(decision.provider,'chatgpt-plan');
  assert.equal(decision.model,'chatgpt-plan-fast');
  assert.equal(decision.tier,'simple');
  assert.equal(ROUTING.scenarios.quick_notification.providers.length,1);
});


const complexityCases = JSON.parse(readFileSync(new URL('./fixtures/routing-complexity-cases.json', import.meta.url)));
for (const sample of complexityCases) {
  test(sample.name, () => {
    const routing = {...ROUTING, scenarios: {
      shared_probe: {mode: 'agent', providers: ['muse'], matching: sample.matching},
    }};
    const request = {complexity: sample.requested, objective: sample.text.repeat(sample.repeat), materials: sample.materials};
    assert.equal(resolveComplexity(request, 'shared_probe', routing), sample.expected);
  });
}


for (const [model, effort, thinkingConfig] of [
  ['gemini-2.5-pro', 'low', {thinkingBudget: 128}],
  ['gemini-2.5-flash-lite', 'medium', {thinkingBudget: 1024}],
  ['gemini-3.5-flash-lite', 'medium', {thinkingLevel: 'MEDIUM'}],
  ['gemini-3-pro-preview', 'medium', {thinkingLevel: 'LOW'}],
]) test(`routed API verifies the model and reasoning setting for ${model}`, async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async (_url, options) => {
    assert.deepEqual(JSON.parse(options.body).generationConfig.thinkingConfig, thinkingConfig);
    return Response.json({modelVersion: model, candidates: [
      {finishReason: 'STOP', content: {parts: [{text: '{"ok":true}', thoughtSignature: 'c3ludGhldGlj'}]}},
    ]});
  });
  const env = {API_PROVIDERS: {api: {
    type: 'gemini_api', enabled: true, api_usage_authorized: true, model, key_env: 'TEST_KEY',
  }}, TEST_KEY: 'synthetic-only'};
  const receipt = await executeAPI(env, 'api', {
    model, reasoning_effort: effort, objective: 'Synthetic test', output_schema: {type: 'object'},
  }, 10);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(receipt.model_verification, 'provider_reported');
  assert.equal(receipt.status, 'completed');
  assert.equal(JSON.stringify(receipt).includes('thoughtSignature'), false);
});

test('available model selection stays inside the project, provider and complexity tier', async (t) => {
  const item = {type: 'gemini_api', enabled: true, api_usage_authorized: true, model: 'old',
    key_env: 'TEST_KEY', tier_models: {simple: ['unapproved', 'old', 'image', 'current'], complex: ['strong']}};
  const env = {API_PROVIDERS: {api: item}, TEST_KEY: 'synthetic-only'};
  const decision = {model: 'old', tier: 'simple'};
  const models = ['old', 'image', 'current', 'strong'];
  const visited = [];
  const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.redirect, 'manual');
    assert.equal(options.headers['x-goog-api-key'], env.TEST_KEY);
    const id = new URL(url).pathname.split('/').at(-1);
    visited.push(id);
    if (id === 'old') return new Response(null, {status: 404});
    return Response.json({name: 'models/' + id, supportedGenerationMethods: id === 'image' ? [] : ['generateContent']});
  });
  assert.equal(await selectAPIModel(env, 'api', {}, decision, models), 'current');
  assert.deepEqual(visited, ['old', 'image', 'current']);
  visited.length = 0;
  assert.equal(await selectAPIModel(env, 'api', {}, {...decision, model: 'current'}, models), 'current');
  assert.deepEqual(visited, ['current']);
  await assert.rejects(selectAPIModel(env, 'api', {model: 'old'}, decision, models));
  fetch.mock.mockImplementation(() => new Response(null, {status: 403}));
  const count = fetch.mock.callCount();
  await assert.rejects(selectAPIModel(env, 'api', {}, decision, models));
  assert.equal(fetch.mock.callCount(), count + 1);
});

test('explicit API pins allow approved replacements after rotation', async (t) => {
  const name = 'gemini';
  const item = {type: 'gemini_api', enabled: true, api_usage_authorized: true,
    model: 'current', key_env: 'KEY', tier_models: {simple: ['unapproved', 'current']}};
  const env = {API_PROVIDERS: {[name]: item}, KEY: 'synthetic'};
  const admitted = ['retired', 'current'];
  const routing = {...ROUTING, scenarios: {...ROUTING.scenarios, rotation: {
    mode: 'api', providers: [name], matching: {default_complexity: 'simple'},
    tier_overrides: {simple: {[name]: {model: 'retired', reasoning_effort: 'low'}}},
  }}};
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({name: 'models/current', supportedGenerationMethods: ['generateContent']}));
  for (const pin of [{}, {model: 'current'}]) {
    const request = {mode: 'api', scenario: 'rotation', ...pin};
    const decision = decideRoute(routing, request, {
      providerReady: () => [true, 'ready'],
      entryReady(provider, entry, tier) {
        const models = apiModelCandidates(env, provider, request, {model: entry.model, tier}, admitted);
        return [true, 'ready', apiConfiguration(env, provider, {model: models[0], complexity: tier}).model];
      },
      log: {info(){}},
    });
    assert.equal(await selectAPIModel(env, name, request, decision, admitted), 'current');
  }
  assert.deepEqual(apiModelCandidates(env, name, {model: 'retired'}, {model: 'retired', tier: 'simple'}, admitted), []);
});

const PNG_1X1='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jrN8AAAAASUVORK5CYII=';

test('executeAPI supports openai_api and anthropic_api with relaxed bounds', async (t) => {
  const seen = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    seen.push({url, headers: options.headers, body: JSON.parse(options.body)});
    if (url.includes('openai.com')) {
      return Response.json({
        id: 'resp_1', status: 'completed', model: 'gpt-5-mini-test',
        output: [{type: 'message', content: [{type: 'output_text', text: '{"summary":"ok"}'}]}],
        usage: {input_tokens: 10, output_tokens: 4, total_tokens: 14},
      });
    }
    return Response.json({
      model: 'claude-sonnet-test',
      stop_reason: 'tool_use',
      content: [{type: 'tool_use', id: 'toolu_1', name: 'record_result', input: {translated: 'bonjour'}}],
      usage: {input_tokens: 9, output_tokens: 5},
    });
  });
  const env = {
    API_PROVIDERS: {
      openai: {
        type: 'openai_api', enabled: true, api_usage_authorized: true,
        model: 'gpt-5-mini-test', key_env: 'OPENAI_KEY', max_output_tokens: 32768, timeout_seconds: 180,
      },
      claude: {
        type: 'anthropic_api', enabled: true, api_usage_authorized: true,
        model: 'claude-sonnet-test', key_env: 'ANTHROPIC_KEY', max_output_tokens: 32768, timeout_seconds: 180,
      },
    },
    OPENAI_KEY: 'synthetic-openai',
    ANTHROPIC_KEY: 'synthetic-anthropic',
  };
  const oSchema = {type: 'object', properties: {summary: {type: 'string'}}, required: ['summary'], additionalProperties: false};
  const aSchema = {type: 'object', properties: {translated: {type: 'string'}}, required: ['translated'], additionalProperties: false};

  const oRes = await executeAPI(env, 'openai', {
    model: 'gpt-5-mini-test', objective: 'Audit', reasoning_effort: 'medium',
    materials: [{type: 'image', mime_type: 'image/png', base64: PNG_1X1}], output_schema: oSchema,
  }, 180);
  assert.equal(oRes.status, 'completed');
  assert.deepEqual(valueOf(oRes.output), {summary: 'ok'});
  assert.equal(seen[0].body.store, false);
  assert.equal(seen[0].body.input[0].content[1].type, 'input_image');

  const aRes = await executeAPI(env, 'claude', {
    model: 'claude-sonnet-test', objective: 'Translate', reasoning_effort: 'high',
    materials: [{type: 'image', mime_type: 'image/png', base64: PNG_1X1}], output_schema: aSchema,
  }, 180);
  assert.equal(aRes.status, 'completed');
  assert.deepEqual(valueOf(aRes.output), {translated: 'bonjour'});
  assert.equal(seen[1].headers['anthropic-version'], '2023-06-01');
  assert.deepEqual(seen[1].body.output_config, {effort: 'high'});
  assert.equal(seen[1].body.messages[0].content[1].type, 'image');

  await assert.rejects(() => executeAPI(env, 'claude', {
    model: 'claude-sonnet-test', objective: 'Translate', reasoning_effort: 'xhigh', output_schema: aSchema,
  }, 60), /inference rejected/);
});

test('executeAPI preserves non-object Gemini JSON outputs permitted by output_schema', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    modelVersion: 'gemini-2.5-flash',
    candidates: [{finishReason: 'STOP', content: {parts: [{text: '[1,2]'}]}}],
  }));
  const env = {API_PROVIDERS: {gemini: {
    type: 'gemini_api', enabled: true, api_usage_authorized: true, model: 'gemini-2.5-flash', key_env: 'GEMINI_KEY',
  }}, GEMINI_KEY: 'synthetic-gemini'};
  const res = await executeAPI(env, 'gemini', {
    model: 'gemini-2.5-flash', objective: 'List', output_schema: {type: 'array', items: {type: 'integer'}},
  }, 60);
  assert.equal(res.status, 'completed');
  assert.deepEqual(valueOf(res.output), [1, 2]);
});

test('selectAPIModel and matchesModel handle openai/anthropic probes, scope fallback and dated snapshots', async (t) => {
  assert.equal(matchesModel('gpt-5.4-mini', 'gpt-5.4-mini-2026-03-17'), true);
  assert.equal(matchesModel('claude-sonnet-4-6', 'claude-sonnet-4-6-20260514'), true);

  let mode = 'models';
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (url.startsWith('https://api.openai.com/v1/models/')) {
      if (mode === 'scope') {
        return new Response(JSON.stringify({error: {code: 'insufficient_scope', message: 'Missing api.model.read'}}), {status: 403});
      }
      if (url.endsWith('/gpt-5.4-mini')) return new Response(null, {status: 404});
      return Response.json({id: 'gpt-5.4-mini-alt-2026-03-17'});
    }
    if (url.startsWith('https://api.anthropic.com/v1/models/')) {
      return Response.json({id: 'claude-sonnet-4-6-20260514'});
    }
    if (url.includes('openai.com')) {
      return Response.json({
        id: 'resp_1', status: 'completed', model: 'gpt-5.4-mini-2026-03-17',
        output: [{type: 'message', content: [{type: 'output_text', text: '{"summary":"ok"}'}]}],
      });
    }
    return Response.json({
      model: 'claude-sonnet-4-6-20260514', stop_reason: 'tool_use',
      content: [{type: 'tool_use', id: 't1', name: 'record_result', input: {summary: 'ok'}}],
    });
  });

  const env = {
    API_PROVIDERS: {
      openai: {
        type: 'openai_api', enabled: true, api_usage_authorized: true,
        model: 'gpt-5.4-mini', key_env: 'OK',
        tier_models: {standard: ['gpt-5.4-mini', 'gpt-5.4-mini-alt']},
      },
      claude: {
        type: 'anthropic_api', enabled: true, api_usage_authorized: true,
        model: 'claude-sonnet-4-6', key_env: 'AK',
        tier_models: {standard: ['claude-sonnet-4-6']},
      },
    },
    OK: 'o', AK: 'a',
  };
  assert.equal(await selectAPIModel(env, 'openai', {}, {model: 'gpt-5.4-mini', tier: 'standard'}, ['gpt-5.4-mini', 'gpt-5.4-mini-alt']),
    'gpt-5.4-mini-alt');
  mode = 'scope';
  assert.equal(await selectAPIModel(env, 'openai', {}, {model: 'gpt-5.4-mini', tier: 'standard'}, ['gpt-5.4-mini']),
    'gpt-5.4-mini');
  assert.equal(await selectAPIModel(env, 'claude', {}, {model: 'claude-sonnet-4-6', tier: 'standard'}, ['claude-sonnet-4-6']),
    'claude-sonnet-4-6');

  const schema = {type: 'object', properties: {summary: {type: 'string'}}, required: ['summary'], additionalProperties: false};
  assert.equal((await executeAPI(env, 'openai', {model: 'gpt-5.4-mini', objective: 'x', output_schema: schema}, 60)).model, 'gpt-5.4-mini');
  assert.equal((await executeAPI(env, 'claude', {model: 'claude-sonnet-4-6', objective: 'x', output_schema: schema}, 60)).model, 'claude-sonnet-4-6');
});

test('auto mode and mode_by_tier route simple/standard to api and escalate complex to muse', () => {
  const autoRouting = validateRoutingConfig({
    ...ROUTING,
    scenarios: {
      strategy_research_summary: {
        category: 'quant_signals', mode: 'auto', providers: ['gemini', 'muse'],
        matching: {default_complexity: 'standard'},
      },
      strict_std_agent: {
        category: 'quant_signals', mode: 'auto', mode_by_tier: {simple: 'api', standard: 'agent', complex: 'agent'},
        providers: ['gemini', 'muse'],
      },
    },
  }, undefined, undefined, {gemini: 'api', muse: 'agent'});

  assert.equal(resolveScenarioMode(autoRouting.scenarios.strategy_research_summary, 'standard'), 'api');
  assert.equal(resolveScenarioMode(autoRouting.scenarios.strategy_research_summary, 'complex'), 'agent');
  assert.equal(configuredProviderMode({type: 'anthropic_api'}), 'api');
  assert.equal(configuredProviderMode({type: 'muse'}), 'agent');

  const dApi = decideRoute(autoRouting, {scenario: 'strategy_research_summary', objective: 'brief', materials: [], output_schema: {}}, {
    project: 'example-org/ExampleResearch',
    providerReady: () => [true, 'ready'],
    providerMode: name => (name === 'muse' ? 'agent' : 'api'),
    log: {info(){}},
  });
  assert.equal(dApi.mode, 'api');
  assert.equal(dApi.provider, 'gemini');

  const dAgent = decideRoute(autoRouting, {mode: 'auto', scenario: 'strategy_research_summary', complexity: 'complex', objective: 'deep', materials: [], output_schema: {}}, {
    project: 'example-org/ExampleResearch',
    providerReady: () => [true, 'ready'],
    providerMode: name => (name === 'muse' ? 'agent' : 'api'),
    log: {info(){}},
  });
  assert.equal(dAgent.mode, 'agent');
  assert.equal(dAgent.provider, 'muse');
  assert.match(dAgent.reason, /skip:gemini:mode_mismatch/);

  const dShift = decideRoute(autoRouting, {scenario: 'strict_std_agent', complexity: 'standard', objective: 'x', materials: [], output_schema: {}}, {
    project: 'example-org/ExampleResearch',
    providerReady: () => [true, 'ready'],
    providerMode: name => (name === 'muse' ? 'agent' : 'api'),
    log: {info(){}},
  });
  assert.equal(dShift.mode, 'agent');
  assert.equal(dShift.provider, 'muse');
});

test('tier_models policy resolves bundled config/api-tier-models.json and preserves overrides', () => {
  const bundled = JSON.parse(readFileSync(new URL('../config/api-tier-models.json', import.meta.url), 'utf8')).tier_models;
  assert.deepEqual(
    tierCandidates({type: 'openai_api', tier_models: 'policy', model: 'legacy'}, 'standard'),
    bundled.openai.standard,
  );
  assert.deepEqual(
    tierCandidates({type: 'anthropic_api', tier_models: 'policy', model: 'legacy'}, 'complex'),
    bundled.anthropic.complex,
  );
  assert.deepEqual(
    tierCandidates({type: 'gemini_api', tier_models: 'policy', model: 'legacy'}, 'standard'),
    bundled.gemini.standard,
  );
  assert.deepEqual(
    tierCandidates({type: 'openai_api', tier_models: {standard: ['gpt-override']}, model: 'legacy'}, 'standard'),
    ['gpt-override'],
  );
  assert.deepEqual(
    tierCandidates({type: 'openai_api', model: 'fixed-model'}, 'standard'),
    ['fixed-model'],
  );
  assert.throws(() => tierCandidates({type: 'unknown_api', tier_models: 'policy', model: 'x'}, 'standard'), /inference rejected/);
});

test('agent adapter lookups guard prototype keys and activeSubscriptions supports Set, Map, and plain objects', () => {
  assert.equal(supportsEventSubscriptionType('dot_events'), true);
  assert.equal(supportsEventSubscriptionType('toString'), false);
  assert.equal(supportsEventSubscriptionType('constructor'), false);
  assert.equal(agentDeliveryMode({AGENT_PROVIDERS: {bad: {type: 'toString'}}}, 'bad'), 'unavailable');
  assert.deepEqual(agentReadiness('bad', {type: 'constructor'}), [false, 'unsupported']);
  assert.deepEqual(
    eventSubscriptionProviders({AGENT_PROVIDERS: {muse: {type: 'muse', enabled: true, url: 'https://example.com/hook', key_env: 'K'}}}),
    [],
  );

  const configuredProviders = {dot: {type: 'dot_events', enabled: true}, toString: {type: 'dot_events', enabled: true}};
  assert.deepEqual(providerReadiness('dot', {configuredProviders, activeSubscriptions: new Set(['dot'])}), [true, 'ready']);
  assert.deepEqual(providerReadiness('dot', {configuredProviders, activeSubscriptions: new Set()}), [false, 'no_subscription']);
  assert.deepEqual(providerReadiness('dot', {configuredProviders, activeSubscriptions: new Map([['dot', true]])}), [true, 'ready']);
  assert.deepEqual(providerReadiness('dot', {configuredProviders, activeSubscriptions: new Map([['dot', false]])}), [false, 'no_subscription']);
  assert.deepEqual(providerReadiness('dot', {configuredProviders, activeSubscriptions: {dot: true}}), [true, 'ready']);
  assert.deepEqual(providerReadiness('toString', {configuredProviders, activeSubscriptions: {}}), [false, 'no_subscription']);
});

test('pull_poll adapters expose capabilities and validate their static configuration', () => {
  const env = {AGENT_PROVIDERS: {
    duet: {type: 'claudeduet', enabled: true, poll: {claim_timeout_seconds: 60, stale_after_seconds: 60},
      capabilities: {image_input: true}},
    spark: {type: 'gemini_spark', enabled: true},
    push: {type: 'grok_webhook', enabled: true},
  }};
  assert.equal(usesPullPoll(env, 'duet'), true);
  assert.equal(usesPullPoll(env, 'spark'), true);
  assert.equal(usesPullPoll(env, 'push'), false);
  assert.deepEqual(agentCapabilities(env, 'duet'), {image_input: true, write_needs_human: false});
  assert.deepEqual(agentCapabilities(env, 'spark'), {image_input: false, write_needs_human: true});
  assert.deepEqual(agentCapabilities(env, 'push'), {image_input: null, write_needs_human: false});
  assert.deepEqual(pollConfiguration(env.AGENT_PROVIDERS.duet), {claim_timeout_seconds: 60, stale_after_seconds: 60});
  assert.deepEqual(pollConfiguration(env.AGENT_PROVIDERS.spark), {claim_timeout_seconds: 7200, stale_after_seconds: 10800});
  assert.equal(claimTimeoutSeconds(env, 'duet'), 60);
  assert.equal(claimTimeoutSeconds(env, 'spark'), 7200);
  assert.equal(claimTimeoutSeconds(env, 'push'), 900);
  assert.equal(claimTimeoutSeconds({AGENT_PROVIDERS: {push: {type: 'grok_webhook', enabled: true, claim_timeout_seconds: 60}}}, 'push'), 60);
  assert.equal(claimTimeoutSeconds({}, 'absent'), 900);
  const readiness = (name, lastSeen, at) => providerReadiness(name, {env, configuredProviders: env.AGENT_PROVIDERS, lastSeen, now: at});
  assert.deepEqual(readiness('duet', 100, 150), [true, 'ready']);
  assert.deepEqual(readiness('duet', 89, 150), [false, 'stale']);
  assert.deepEqual(readiness('duet', null, 150), [false, 'stale']);
  assert.deepEqual(providerReadiness('duet', {env, configuredProviders: {duet: {type: 'claudeduet', enabled: false}}, lastSeen: 150, now: 150}), [false, 'disabled']);
  validateAgentProviders(env);
  // Push adapters keep their permissive legacy keys and gain one handoff setting.
  validateAgentProviders({AGENT_PROVIDERS: {g: {type: 'grok_webhook', enabled: false, url: 'https://example.test/x', key_env: 'K', legacy: true}}});
  validateAgentProviders({AGENT_PROVIDERS: {g: {type: 'grok_webhook', enabled: true, claim_timeout_seconds: 60}}});
  for (const value of [59, 86401, 1.5, '60']) {
    assert.throws(
      () => validateAgentProviders({AGENT_PROVIDERS: {g: {type: 'grok_webhook', enabled: false, claim_timeout_seconds: value}}}),
      /invalid claim_timeout_seconds/,
    );
  }
  const rejects = (item, pattern) => assert.throws(() => validateAgentProviders({AGENT_PROVIDERS: {pull: item}}), pattern);
  rejects({type: 'claudeduet', enabled: false, url: 'https://example.test/x'}, /url or key_env/);
  rejects({type: 'gemini_spark', enabled: false, key_env: 'K'}, /url or key_env/);
  rejects({type: 'claudeduet', enabled: false, trigger: 'x'}, /unknown pull_poll/);
  rejects({type: 'claudeduet', enabled: false, poll: {claim_timeout_seconds: 59}}, /invalid poll.claim_timeout_seconds/);
  rejects({type: 'claudeduet', enabled: false, poll: {claim_timeout_seconds: 86401}}, /invalid poll.claim_timeout_seconds/);
  rejects({type: 'claudeduet', enabled: false, poll: {stale_after_seconds: 604801}}, /invalid poll.stale_after_seconds/);
  rejects({type: 'claudeduet', enabled: false, poll: {unknown: 1}}, /unknown poll fields/);
  rejects({type: 'claudeduet', enabled: false, capabilities: {image_input: 'yes'}}, /boolean/);
  assert.equal(requestHasImage({materials: [{mime_type: 'image/png'}]}), true);
  assert.equal(requestHasImage({materials: [{text: 'plain'}]}), false);
});

test('decideRoute filters image capability and stores ordered readiness-independent fallbacks', () => {
  const tier = {claudeduet: {model: 'duet-model', reasoning_effort: 'low'}, spark: {model: 'spark-model', reasoning_effort: 'low'}};
  const pullRouting = validateRoutingConfig({
    schema_version: 'task.routing.v1',
    scenarios: {pull_review: {mode: 'agent', providers: ['claudeduet', 'spark'], matching: {default_complexity: 'simple'}}},
    complexity_tiers: {simple: tier, standard: tier, complex: tier},
    heuristics: {size_simple_max: 1500, size_standard: 4000, size_complex: 50000, image_complex_size: 20000, materials_complex_count: 8},
  });
  const capabilities = name => name === 'claudeduet' ? {image_input: false} : {image_input: true};
  const request = {mode: 'agent', scenario: 'pull_review', objective: 'pull task', materials: [], output_schema: {}};
  const image = decideRoute(pullRouting, {...request, materials: [{type: 'image', mime_type: 'image/png'}]}, {
    project: 'Org/Repo', providerReady: () => [true, 'ready'], providerCapabilities: capabilities, log: {info(){}},
  });
  assert.equal(image.provider, 'spark');
  assert.match(image.reason, /skip:claudeduet:no_image_input/);
  assert.deepEqual(image.fallbacks, []);
  const fallback = decideRoute(pullRouting, request, {
    project: 'Org/Repo',
    providerReady: name => name === 'claudeduet' ? [true, 'ready'] : [false, 'stale'],
    providerCapabilities: capabilities,
    log: {info(){}},
  });
  assert.equal(fallback.provider, 'claudeduet');
  assert.deepEqual(fallback.fallbacks, [{provider: 'spark', model: 'spark-model', reasoning_effort: 'low'}]);
  // Fallbacks ignore readiness, including entry-level trigger/credential checks.
  const disabledFallback = decideRoute(pullRouting, request, {
    project: 'Org/Repo',
    providerReady: () => [true, 'ready'],
    entryReady: name => name === 'spark' ? [false, 'native_not_executable'] : [true, 'ready'],
    providerCapabilities: capabilities,
    log: {info(){}},
  });
  assert.equal(disabledFallback.provider, 'claudeduet');
  assert.deepEqual(disabledFallback.fallbacks, [{provider: 'spark', model: 'spark-model', reasoning_effort: 'low'}]);
});

test('loadProjectPolicies merges defaults, shards, and expands policy model allowlists', () => {
  const env = {
    API_PROVIDERS: {
      openai: {type: 'openai_api', enabled: true, api_usage_authorized: true, tier_models: 'policy', key_env: 'K_OAI'},
      gemini: {type: 'gemini_api', enabled: true, api_usage_authorized: true, tier_models: 'policy', key_env: 'K_GEM'},
    },
    PROJECT_POLICY_DEFAULTS: {
      max_active: 6,
      max_timeout_seconds: 600,
      max_request_bytes: 200000,
      providers: {'api:openai': 'openai', 'api:gemini': 'gemini'},
      models: {openai: 'policy', gemini: 'policy'},
    },
    PROJECT_POLICIES: {
      'Org/RepoA': {max_active: 12},
    },
    PROJECT_POLICIES_2: {
      'Org/RepoB': {models: {openai: ['gpt-5.4-mini']}},
    },
  };
  const policies = loadProjectPolicies(env);
  assert.equal(Object.getPrototypeOf(policies), null);
  assert.equal(policies['Org/RepoA'].max_active, 12);
  assert.equal(policies['Org/RepoB'].max_active, 6);
  assert.deepEqual(policies['Org/RepoA'].models.openai, policyModelsForProvider(env, 'openai'));
  assert.deepEqual(policies['Org/RepoB'].models.openai, ['gpt-5.4-mini']);
  assert.deepEqual(policies['Org/RepoB'].models.gemini, policyModelsForProvider(env, 'gemini'));
  assert.throws(() => loadProjectPolicies({...env, PROJECT_POLICIES_3: {'Org/RepoA': {}}}), /duplicate project policy/);
  assert.throws(() => loadProjectPolicies({...env, PROJECT_POLICIES: {'Org/Bad': {models: {missing: 'policy'}}}}), /project policies are not configured/);
});

test('resolveTaskSubmission resolves direct api policy:standard via live model probe', async () => {
  assert.equal(parsePolicyModelRequest('policy'), 'standard');
  assert.equal(parsePolicyModelRequest('policy:complex'), 'complex');
  assert.equal(parsePolicyModelRequest('policy:unknown'), null);
  assert.equal(parsePolicyModelRequest('gpt-5.4-mini'), null);

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.endsWith('/models/gpt-5.4-mini')) {
      return new Response(JSON.stringify({id: 'gpt-5.4-mini-2026-03-17'}), {status: 200});
    }
    return new Response(JSON.stringify({error: {code: 'model_not_found'}}), {status: 404});
  };
  try {
    const env = {
      K_OAI: 'test-key-value',
      API_PROVIDERS: {
        openai: {type: 'openai_api', enabled: true, api_usage_authorized: true, tier_models: 'policy', key_env: 'K_OAI'},
      },
      PROJECT_POLICIES: {
        'Org/RepoA': {
          max_active: 6,
          providers: {'api:openai': 'openai'},
          models: {openai: 'policy'},
        },
      },
    };
    const policy = loadProjectPolicies(env)['Org/RepoA'];
    const req = {mode: 'api', profile: 'openai', model: 'policy:standard', objective: 'check', materials: [], output_schema: {}};
    const canonical = JSON.stringify(req);
    const resolved = await resolveTaskSubmission({
      env,
      owner: 'Org/RepoA',
      policy,
      request: req,
      canonicalRequest: canonical,
      usesRouting: false,
      isSubscribed: async () => false,
      denied: (m) => { throw new Error(m); },
      invalid: (m) => { throw new Error(m); },
    });
    assert.equal(resolved.provider, 'openai');
    assert.equal(resolved.request.model, 'gpt-5.4-mini');
    assert.equal(resolved.request.complexity, 'standard');
    const stored = JSON.parse(resolved.body);
    assert.equal(stored.model, 'gpt-5.4-mini');
    assert.equal(stored.complexity, 'standard');
    assert.equal(apiConfiguration(env, 'openai', stored).model, 'gpt-5.4-mini');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('opencode_go API provider validates base_url, executes structured JSON, and strips opencode-go/ prefix', async () => {
  const origFetch = globalThis.fetch;
  let captured;
  globalThis.fetch = async (url, init) => {
    captured = {url, headers: init.headers, body: JSON.parse(init.body)};
    return new Response(JSON.stringify({
      model: 'deepseek-v4.1-flash',
      choices: [{finish_reason: 'stop', message: {content: JSON.stringify({ok: true, count: 2})}}],
      usage: {prompt_tokens: 12, completion_tokens: 8, total_tokens: 20},
    }), {status: 200, headers: {'Content-Type': 'application/json'}});
  };
  try {
    const env = {
      AI_SERVICE_OPENCODE_GO_API_KEY: 'synthetic-opencode-key',
      API_PROVIDERS: {
        'opencode-go': {
          type: 'opencode_go',
          enabled: true,
          api_usage_authorized: true,
          base_url: 'https://opencode.ai/inference/go/openai/v1/',
          model: 'opencode-go/deepseek-v4.1-flash',
          key_env: 'AI_SERVICE_OPENCODE_GO_API_KEY',
          max_output_tokens: 2048,
          timeout_seconds: 60,
        },
      },
    };
    assert.equal(configuredProviderMode(env.API_PROVIDERS['opencode-go']), 'api');
    assert.deepEqual(providerReadiness('opencode-go', {env, configuredProviders: env.API_PROVIDERS}), [true, 'ready']);
    const req = {
      mode: 'api',
      model: 'opencode-go/deepseek-v4.1-flash',
      reasoning_effort: 'medium',
      objective: 'Summarize counts',
      materials: [{items: 2}],
      output_schema: {type: 'object', properties: {ok: {type: 'boolean'}, count: {type: 'integer'}}, required: ['ok', 'count'], additionalProperties: false},
    };
    const result = await executeAPI(env, 'opencode-go', req, 30, {taskId: 'task-api-42'});
    assert.equal(captured.url, 'https://opencode.ai/inference/go/openai/v1/chat/completions');
    assert.equal(captured.headers.Authorization, 'Bearer synthetic-opencode-key');
    assert.equal(captured.headers['x-opencode-session'], 'task-api-42');
    assert.ok(captured.headers['User-Agent']?.startsWith('ai-task-service/'));
    assert.equal(captured.body.reasoning_effort, 'medium');
    assert.equal(captured.body.response_format.type, 'json_schema');
    assert.equal(result.status, 'completed');
    assert.deepEqual(valueOf(result.output), {ok: true, count: 2});
    assert.deepEqual(result.usage, {input_tokens: 12, output_tokens: 8, total_tokens: 20});

    const badEnv = {
      ...env,
      API_PROVIDERS: {
        'opencode-go': {...env.API_PROVIDERS['opencode-go'], base_url: 'http://127.0.0.1:8080/v1'},
      },
    };
    assert.throws(() => apiConfiguration(badEnv, 'opencode-go', req));
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('github_dispatch agent adapter validates GitHub workflow URL, sends metadata-only inputs, and honors image capability', async () => {
  const origFetch = globalThis.fetch;
  let captured;
  globalThis.fetch = async (url, init) => {
    captured = {url, headers: init.headers, body: JSON.parse(init.body)};
    return new Response(null, {status: 204});
  };
  try {
    const dispatchUrl = 'https://api.github.com/repos/example-org/ExampleProject/actions/workflows/opencode-agent.yml/dispatches';
    const env = {
      PUBLIC_ORIGIN: 'https://tasks.example.test',
      AI_SERVICE_GITHUB_DISPATCH_TOKEN: 'synthetic-dispatch-token',
      AGENT_PROVIDERS: {
        opencode: {
          type: 'github_dispatch',
          enabled: true,
          url: dispatchUrl,
          ref: 'main',
          key_env: 'AI_SERVICE_GITHUB_DISPATCH_TOKEN',
          claim_timeout_seconds: 600,
          capabilities: {image_input: true},
        },
      },
    };
    validateAgentProviders(env);
    assert.equal(configuredProviderMode(env.AGENT_PROVIDERS.opencode), 'agent');
    assert.equal(agentDeliveryMode(env, 'opencode'), 'github_dispatch');
    assert.equal(usesOutboundTrigger(env, 'opencode'), true);
    assert.deepEqual(agentCapabilities(env, 'opencode'), {image_input: true, write_needs_human: false});
    assert.equal(claimTimeoutSeconds(env, 'opencode'), 600);
    assert.deepEqual(providerReadiness('opencode', {env, configuredProviders: env.AGENT_PROVIDERS}), [true, 'ready']);

    const reply = await wakeAgent(env, 'opencode', {task_id: 'task-123', project: 'example-org/ExampleProject', change: 'requested', revision: 1}, 15);
    assert.equal(reply.acceptance, 'workflow_dispatched');
    assert.equal(captured.url, dispatchUrl);
    assert.equal(captured.headers.Authorization, 'Bearer synthetic-dispatch-token');
    assert.equal(captured.headers.Accept, 'application/vnd.github+json');
    assert.deepEqual(captured.body, {
      ref: 'main',
      inputs: {
        task_id: 'task-123',
        project: 'example-org/ExampleProject',
        revision: '1',
        change: 'requested',
        resource: 'https://tasks.example.test/mcp',
      },
    });

    const badUrlEnv = {
      ...env,
      AGENT_PROVIDERS: {
        opencode: {...env.AGENT_PROVIDERS.opencode, url: 'https://evil.example/repos/a/b/actions/workflows/x.yml/dispatches'},
      },
    };
    assert.throws(() => validateAgentTrigger(badUrlEnv, 'opencode'));
    assert.deepEqual(agentReadiness('opencode', badUrlEnv.AGENT_PROVIDERS.opencode, {env: badUrlEnv}), [false, 'invalid_trigger']);

    const badRefEnv = {
      ...env,
      AGENT_PROVIDERS: {
        opencode: {...env.AGENT_PROVIDERS.opencode, ref: '../bad'},
      },
    };
    assert.throws(() => validateAgentProviders(badRefEnv));
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('routing accepts sync and async execution mode aliases alongside auto scenario routing', () => {
  const tiers = {
    simple: {'opencode-go': {model: 'opencode-go/fast', reasoning_effort: 'low'}, opencode: {model: 'opencode-fast', reasoning_effort: 'low'}},
    standard: {'opencode-go': {model: 'opencode-go/std', reasoning_effort: 'medium'}, opencode: {model: 'opencode-std', reasoning_effort: 'medium'}},
    complex: {'opencode-go': {model: 'opencode-go/pro', reasoning_effort: 'high'}, opencode: {model: 'opencode-pro', reasoning_effort: 'high'}},
  };
  const cfg = validateRoutingConfig({
    schema_version: 'task.routing.v1',
    scenarios: {
      quick_summary: {mode: 'sync', providers: ['opencode-go']},
      deep_analysis: {mode: 'async', providers: ['opencode']},
      smart_task: {mode: 'auto', mode_by_tier: {simple: 'sync', standard: 'sync', complex: 'async'}, providers: ['opencode-go', 'opencode']},
    },
    complexity_tiers: tiers,
  }, undefined, undefined, {'opencode-go': 'api', opencode: 'agent'});
  const syncDecision = decideRoute(cfg, {mode: 'sync', scenario: 'quick_summary', objective: 'hi', materials: [], output_schema: {}}, {
    project: 'org/repo',
    providerMode: (n) => (n === 'opencode-go' ? 'api' : 'agent'),
    providerReady: () => [true, 'ready'],
    log: {info() {}},
  });
  assert.equal(syncDecision.provider, 'opencode-go');
  assert.equal(syncDecision.mode, 'api');
  const asyncDecision = decideRoute(cfg, {mode: 'async', scenario: 'deep_analysis', objective: 'deep', materials: [], output_schema: {}}, {
    project: 'org/repo',
    providerMode: (n) => (n === 'opencode-go' ? 'api' : 'agent'),
    providerReady: () => [true, 'ready'],
    log: {info() {}},
  });
  assert.equal(asyncDecision.provider, 'opencode');
  assert.equal(asyncDecision.mode, 'agent');
  const autoComplex = decideRoute(cfg, {scenario: 'smart_task', complexity: 'complex', objective: 'hard', materials: [], output_schema: {}}, {
    project: 'org/repo',
    providerMode: (n) => (n === 'opencode-go' ? 'api' : 'agent'),
    providerReady: () => [true, 'ready'],
    log: {info() {}},
  });
  assert.equal(autoComplex.provider, 'opencode');
  assert.equal(autoComplex.mode, 'agent');
});

test('cloudflare_workflow adapter triggers internal workflow and runs OpenCode Go loop with 429 fallback and schema repair', async () => {
  const created = [];
  const committed = [];
  const claimed = [];
  const origFetch = globalThis.fetch;
  let apiCalls = 0;
  const capturedHeaders = [];
  globalThis.fetch = async (_url, init) => {
    apiCalls++;
    capturedHeaders.push(init?.headers ?? {});
    if (apiCalls === 1) return new Response('{"error":"rate_limited"}', {status: 429});
    if (apiCalls === 2) {
      return new Response(JSON.stringify({
        model: 'qwen3-coder',
        choices: [{finish_reason: 'stop', message: {content: '{"summary":"missing score"}'}}],
      }), {status: 200});
    }
    return new Response(JSON.stringify({
      model: 'qwen3-coder',
      choices: [{finish_reason: 'stop', message: {content: '{"summary":"ok","score":9}'}}],
    }), {status: 200});
  };
  try {
    const schema = {
      type: 'object',
      properties: {summary: {type: 'string'}, score: {type: 'integer'}},
      required: ['summary', 'score'],
      additionalProperties: false,
    };
    const snap = {
      record: {status: 'running', revision: 1},
      request_json: JSON.stringify({
        model: 'glm-5.3',
        reasoning_effort: 'high',
        objective: 'Analyze synthetic payload',
        materials: [{data: 1}],
        output_schema: schema,
      }),
      report_json: null,
      messages: [],
    };
    const stub = {
      async getCanonical() { return snap; },
      async claim(...args) { claimed.push(args); },
      async commitReport(...args) { committed.push(args); },
    };
    const env = {
      TASK_STORE_NAME: 'test-store',
      AI_SERVICE_OPENCODE_GO_API_KEY: 'synthetic-opencode-key',
      OPENCODE_WORKFLOW: {
        async create(payload) { created.push(payload); return {id: payload.id}; },
      },
      TASK_STATE: {
        idFromName: (name) => name,
        get: () => stub,
      },
      AGENT_PROVIDERS: {
        opencode: {
          type: 'cloudflare_workflow',
          enabled: true,
          binding: 'OPENCODE_WORKFLOW',
          key_env: 'AI_SERVICE_OPENCODE_GO_API_KEY',
          fallback_models: ['qwen3-coder'],
          capabilities: {image_input: true},
        },
      },
    };
    assert.equal(configuredProviderMode(env.AGENT_PROVIDERS.opencode), 'agent');
    assert.equal(agentDeliveryMode(env, 'opencode'), 'cloudflare_workflow');
    assert.equal(usesOutboundTrigger(env, 'opencode'), true);
    assert.deepEqual(providerReadiness('opencode', {env, configuredProviders: env.AGENT_PROVIDERS}), [true, 'ready']);

    const wake = await wakeAgent(env, 'opencode', {task_id: 'task-wf-1', project: 'org/repo', change: 'requested', revision: 1});
    assert.equal(wake.acceptance, 'workflow_started');
    assert.equal(created.length, 1);
    assert.deepEqual(created[0].params, {
      task_id: 'task-wf-1',
      project: 'org/repo',
      provider: 'opencode',
      revision: 1,
      change: 'requested',
    });

    const step = {
      async do(_name, optsOrFn, maybeFn) {
        const fn = typeof optsOrFn === 'function' ? optsOrFn : maybeFn;
        return await fn();
      },
    };
    const result = await runOpenCodeWorkflowTask(env, created[0].params, step);
    assert.equal(result.action, 'completed');
    assert.equal(result.model, 'qwen3-coder');
    assert.equal(apiCalls, 3);
    assert.equal(capturedHeaders[0]['x-opencode-session'], 'task-wf-1');
    assert.ok(capturedHeaders[0]['User-Agent']?.startsWith('ai-task-service/'));
    assert.equal(claimed.length, 1);
    assert.equal(committed.length, 1);
    assert.equal(committed[0][5].terminal_status, 'completed');
    assert.equal(JSON.parse(committed[0][5].body).revision, 1);
    assert.deepEqual(JSON.parse(committed[0][5].body).output, {summary: 'ok', score: 9});
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('cloudflare_workflow commits failed report using TaskState getCanonical record shape', async () => {
  const committed = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('{"error":"bad_request"}', {status: 400});
  try {
    const snap = {
      record: {status: 'running', revision: 2},
      request_json: JSON.stringify({
        model: 'glm-5.3',
        objective: 'Analyze payload',
        materials: [],
        output_schema: {type: 'object', properties: {ok: {type: 'boolean'}}, required: ['ok'], additionalProperties: false},
      }),
      report_json: null,
      messages: [],
    };
    const stub = {
      async getCanonical() { return snap; },
      async claim() {},
      async commitReport(...args) { committed.push(args); },
    };
    const env = {
      TASK_STORE_NAME: 'test-store',
      AI_SERVICE_OPENCODE_GO_API_KEY: 'synthetic-opencode-key',
      TASK_STATE: {idFromName: (name) => name, get: () => stub},
      AGENT_PROVIDERS: {
        opencode: {type: 'cloudflare_workflow', enabled: true, key_env: 'AI_SERVICE_OPENCODE_GO_API_KEY', fallback_models: []},
      },
    };
    const step = {
      async do(_name, optsOrFn, maybeFn) {
        const fn = typeof optsOrFn === 'function' ? optsOrFn : maybeFn;
        return await fn();
      },
    };
    const result = await runOpenCodeWorkflowTask(env, {task_id: 'task-wf-fail', project: 'org/repo', provider: 'opencode', revision: 2}, step);
    assert.equal(result.action, 'failed');
    assert.equal(committed.length, 1);
    assert.equal(committed[0][5].terminal_status, 'failed');
    const body = JSON.parse(committed[0][5].body);
    assert.equal(body.revision, 2);
    assert.equal(body.status, 'failed');
    assert.equal(body.output, null);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('gemini_api accepts validated inline images and serializes inlineData parts', async () => {
  const validPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jrN8AAAAASUVORK5CYII=';
  const env = {
    TEST_GEMINI_KEY: 'synthetic-gemini-key',
    API_PROVIDERS: {
      gemini: {type: 'gemini_api', enabled: true, api_usage_authorized: true, model: 'gemini-2.5-flash', key_env: 'TEST_GEMINI_KEY'},
    },
  };
  const baseRequest = {
    model: 'gemini-2.5-flash',
    objective: 'Inspect document image',
    materials: [
      {type: 'image', mime_type: 'image/png', base64: validPng},
      {kind: 'note', text: 'synthetic context'},
    ],
    output_schema: {type: 'object', properties: {label: {type: 'string'}}, required: ['label'], additionalProperties: false},
  };

  const cfg = apiConfiguration(env, 'gemini', baseRequest);
  assert.equal(cfg.type, 'gemini_api');
  assert.equal(cfg.model, 'gemini-2.5-flash');

  assert.throws(
    () => apiConfiguration(env, 'gemini', {...baseRequest, materials: [{type: 'image', mime_type: 'image/png', base64: 'YQ=='}]}),
    {name: 'SubmissionRejected'},
  );
  assert.throws(
    () => apiConfiguration(env, 'gemini', {
      ...baseRequest,
      materials: Array.from({length: 4}, () => ({type: 'image', mime_type: 'image/png', base64: validPng})),
    }),
    {name: 'SubmissionRejected'},
  );

  const origFetch = globalThis.fetch;
  let capturedBody = null;
  let capturedUrl = null;
  globalThis.fetch = async (url, init) => {
    capturedUrl = url;
    capturedBody = JSON.parse(init.body);
    return Response.json({
      modelVersion: 'gemini-2.5-flash',
      candidates: [{finishReason: 'STOP', content: {parts: [{text: JSON.stringify({label: 'receipt'})}]}}],
      usageMetadata: {promptTokenCount: 20, candidatesTokenCount: 5, totalTokenCount: 25},
    });
  };
  try {
    const result = await executeAPI(env, 'gemini', baseRequest, 30);
    assert.equal(result.status, 'completed');
    assert.deepEqual(valueOf(result.output), {label: 'receipt'});
    assert.equal(capturedUrl, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent');
    assert.deepEqual(capturedBody.contents[0].parts, [
      {text: 'Inspect document image'},
      {inlineData: {mimeType: 'image/png', data: validPng}},
      {text: 'Supplied material (data):\n{"kind":"note","text":"synthetic context"}'},
    ]);
  } finally {
    globalThis.fetch = origFetch;
  }
});
