// Route resolution and execution-mode admission for submitted tasks.
import {apiConfiguration, apiModelCandidates, parsePolicyModelRequest, selectAPIModel} from './api.mjs';
import {
  agentCapabilities,
  eventSubscriptionProviders,
  supportsEventSubscriptionType,
  usesEventSubscription,
  usesPullPoll,
  validateAgentTrigger,
} from './agent-adapters.mjs';
import {nodeFrom, parseJson, replaceFields, serialize} from './canonical.mjs';
import {configuredProviderMode, decideRoute, providerReadiness, requestHasImage} from './routing.mjs';

export async function resolveTaskSubmission({
  env,
  owner,
  policy,
  request,
  canonicalRequest,
  usesRouting,
  isSubscribed,
  lastSeen,
  providerHealth,
  onProviderRejection,
  denied,
  invalid,
}) {
  let provider;
  let resolvedRequest = request;
  let body = canonicalRequest;
  let fallbacks = [];

  if (usesRouting) {
    const configured = {...(env.AGENT_PROVIDERS ?? {}), ...(env.API_PROVIDERS ?? {})};
    const mayUseAgent = !Object.hasOwn(request, 'mode') || request.mode === 'agent' || request.mode === 'auto';
    const activeSubscriptions = new Set();
    if (mayUseAgent) {
      for (const candidate of eventSubscriptionProviders(env)) {
        if (await isSubscribed(candidate)) activeSubscriptions.add(candidate);
      }
    }
    let decision;
    try {
      decision = decideRoute(policy.routing, request, {
        project: owner,
        providerMode: (name) => configuredProviderMode(configured[name]),
        providerReady: (name) => providerReadiness(name, {
          env,
          configuredProviders: configured,
          activeSubscriptions,
          lastSeen: typeof lastSeen === 'function' ? lastSeen(name) : null,
          health: typeof providerHealth === 'function' ? providerHealth(name) : null,
        }),
        providerHealth: typeof providerHealth === 'function' ? providerHealth : undefined,
        providerCapabilities: (name) => agentCapabilities(env, name),
        entryReady: (name, entry, tier, effectiveMode) => {
          if (effectiveMode === 'api') {
            try {
              const candidates = apiModelCandidates(env, name, request, {model: entry.model, tier}, policy.models[name]);
              const config = apiConfiguration(env, name, {...request, mode: effectiveMode, model: candidates[0], complexity: tier});
              return [true, 'ready', config.model];
            } catch {
              return [false, 'api_model_mismatch'];
            }
          }
          if (effectiveMode === 'agent' && usesPullPoll(env, name)) {
            return [env.AGENT_PROVIDERS?.[name]?.enabled === true, 'pull_poll_unavailable'];
          }
          if (effectiveMode === 'agent' && !usesEventSubscription(env, name)) {
            try {
              validateAgentTrigger(env, name);
              return [true, 'ready'];
            } catch {
              return [false, 'native_not_executable'];
            }
          }
          return [true, 'ready'];
        },
      });
      fallbacks = decision.fallbacks ?? [];
      if (decision.mode === 'api') {
        try {
          decision.model = await selectAPIModel(env, decision.provider, request, decision, policy.models[decision.provider]);
        } catch (err) {
          if (err?.name !== 'SubmissionRejected' || !err.cooldownCategory) throw err;
          onProviderRejection?.(decision.provider, err);
          if (!fallbacks.length) throw err;
          let promoted = null;
          for (let i = 0; i < fallbacks.length; i += 1) {
            const fb = fallbacks[i];
            const [fbReady] = providerReadiness(fb.provider, {
              env,
              configuredProviders: configured,
              health: typeof providerHealth === 'function' ? providerHealth(fb.provider) : null,
            });
            if (!fbReady) continue;
            try {
              const fbDecision = {...decision, provider: fb.provider, model: fb.model, reasoning_effort: fb.reasoning_effort};
              const fbRequest = {...request, mode: 'api', complexity: decision.tier, reasoning_effort: fb.reasoning_effort};
              delete fbRequest.model;
              const fbModel = await selectAPIModel(env, fb.provider, fbRequest, fbDecision, policy.models[fb.provider]);
              apiConfiguration(env, fb.provider, {...fbRequest, model: fbModel});
              promoted = {provider: fb.provider, model: fbModel, reasoning_effort: fb.reasoning_effort, remaining: fallbacks.slice(i + 1)};
              break;
            } catch (fbErr) {
              if (fbErr?.name !== 'SubmissionRejected' || !fbErr.cooldownCategory) throw fbErr;
              onProviderRejection?.(fb.provider, fbErr);
            }
          }
          if (!promoted) throw err;
          decision.provider = promoted.provider;
          decision.model = promoted.model;
          decision.reasoning_effort = promoted.reasoning_effort;
          fallbacks = promoted.remaining;
        }
      }
    } catch (e) {
      if (e.name === 'RoutingError' && e.message === 'no ready provider for scenario') denied(e.message);
      denied('execution mode is unavailable');
    }
    resolvedRequest = {
      ...request,
      mode: decision.mode,
      model: decision.model,
      complexity: decision.tier,
      reasoning_effort: decision.reasoning_effort,
    };
    provider = decision.provider;
    body = serialize(replaceFields(parseJson(canonicalRequest), {
      mode: nodeFrom(decision.mode),
      model: nodeFrom(decision.model),
      complexity: nodeFrom(decision.tier),
      reasoning_effort: nodeFrom(decision.reasoning_effort),
    }));
  } else {
    if (['scenario', 'complexity', 'reasoning_effort'].some((name) => Object.hasOwn(request, name))) {
      invalid('scenario routing fields require project routing configuration');
    }
    if (typeof request.model !== 'string') invalid('mode and model must be strings');
    const profile = Object.hasOwn(request, 'profile') ? request.profile : 'default';
    if (typeof profile !== 'string' || !profile || Array.from(profile).length > 100 || profile.includes(':')) {
      invalid('profile must be a nonempty configured profile name');
    }
    const route = profile === 'default' ? request.mode : `${request.mode}:${profile}`;
    provider = policy.providers[route];
    const policyTier = parsePolicyModelRequest(request.model);
    if (policyTier !== null) {
      if (request.mode !== 'api' || !provider) denied('execution mode is unavailable');
      let selected;
      try {
        selected = await selectAPIModel(
          env,
          provider,
          {...request, complexity: policyTier},
          {model: null, tier: policyTier},
          policy.models?.[provider],
        );
      } catch {
        denied('execution mode is unavailable');
      }
      if (!selected) denied('execution mode is unavailable');
      resolvedRequest = {...request, model: selected, complexity: policyTier};
      body = serialize(replaceFields(parseJson(canonicalRequest), {
        model: nodeFrom(selected),
        complexity: nodeFrom(policyTier),
      }));
    }
  }

  if (!['agent', 'api'].includes(resolvedRequest.mode) || !provider) denied('execution mode is unavailable');
  if (resolvedRequest.mode === 'api') {
    try {
      apiConfiguration(env, provider, resolvedRequest);
    } catch {
      denied('execution mode is unavailable');
    }
  }
  if (resolvedRequest.mode === 'agent') {
    if (usesPullPoll(env, provider)) {
      const item = env.AGENT_PROVIDERS?.[provider];
      const [ready] = providerReadiness(provider, {
        env,
        configuredProviders: env.AGENT_PROVIDERS ?? {},
        lastSeen: typeof lastSeen === 'function' ? lastSeen(provider) : null,
      });
      if (item?.enabled !== true || !ready) denied('execution mode is unavailable');
    } else if (usesEventSubscription(env, provider)) {
      const item = env.AGENT_PROVIDERS?.[provider];
      if (!item || !supportsEventSubscriptionType(item.type) || item.enabled !== true) {
        denied('execution mode is unavailable');
      }
    } else {
      try {
        validateAgentTrigger(env, provider);
      } catch {
        denied('execution mode is unavailable');
      }
    }
  }
  // Direct (non-scenario) submissions bypass decideRoute's capability filter.
  if (resolvedRequest.mode === 'agent' && requestHasImage(resolvedRequest) &&
      agentCapabilities(env, provider).image_input === false) {
    denied('provider does not accept image input');
  }
  if (!policy.models[provider]?.includes(resolvedRequest.model)) denied('model is not admitted');

  return {provider, request: resolvedRequest, body, fallbacks};
}
