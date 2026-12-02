// Project policy loader supporting shared defaults, sharded env bindings, and policy-backed model lists.
import {policyModelsForProvider} from './api.mjs';

const SHARD_KEY = /^PROJECT_POLICIES_[1-9][0-9]*$/;
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const denied = (message) => {
  throw Object.assign(new Error(message), {name: 'PermissionError'});
};

function mergeProjectPolicy(defaults, entry, env) {
  if (!object(entry)) denied('project policies are not configured');
  const merged = defaults ? {...defaults, ...entry} : {...entry};
  if (defaults?.providers || entry.providers) {
    if ((defaults?.providers && !object(defaults.providers)) || (entry.providers && !object(entry.providers))) {
      denied('project policies are not configured');
    }
    merged.providers = {...(defaults?.providers ?? {}), ...(entry.providers ?? {})};
  }
  if (defaults?.models || entry.models) {
    if ((defaults?.models && !object(defaults.models)) || (entry.models && !object(entry.models))) {
      denied('project policies are not configured');
    }
    const rawModels = {...(defaults?.models ?? {}), ...(entry.models ?? {})};
    const resolvedModels = Object.create(null);
    for (const [provider, admitted] of Object.entries(rawModels)) {
      if (admitted === 'policy') {
        const expanded = policyModelsForProvider(env, provider);
        if (!expanded.length) denied('project policies are not configured');
        resolvedModels[provider] = expanded;
      } else {
        resolvedModels[provider] = admitted;
      }
    }
    merged.models = resolvedModels;
  }
  return merged;
}

export function loadProjectPolicies(env) {
  if (!object(env?.PROJECT_POLICIES)) denied('project policies are not configured');
  const defaults = env.PROJECT_POLICY_DEFAULTS;
  if (defaults !== undefined && defaults !== null && !object(defaults)) {
    denied('project policies are not configured');
  }
  const shardKeys = Object.keys(env).filter((key) => SHARD_KEY.test(key)).sort();
  const sources = [env.PROJECT_POLICIES];
  for (const key of shardKeys) {
    const shard = env[key];
    if (shard == null) continue;
    if (!object(shard)) denied('project policies are not configured');
    sources.push(shard);
  }
  const policies = Object.create(null);
  for (const source of sources) {
    for (const [project, entry] of Object.entries(source)) {
      if (Object.hasOwn(policies, project)) denied('duplicate project policy');
      policies[project] = mergeProjectPolicy(defaults, entry, env);
    }
  }
  return policies;
}
