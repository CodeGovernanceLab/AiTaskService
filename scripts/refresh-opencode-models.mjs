#!/usr/bin/env node
// Refresh config/api-tier-models.json (tier_models.opencode_go) from models.dev/api.json.
// Tracks the latest stable flagship and flash models across GLM, Qwen, Kimi, and DeepSeek.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const MODELS_DEV_URL = 'https://models.dev/api.json';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const POLICY_PATH = path.join(ROOT, 'config', 'api-tier-models.json');

const FAMILY_MATCHERS = {
  glm_flash: {pattern: /^glm-(\d+(?:\.\d+)*)-flash$/, suffixRank: () => 1},
  deepseek_flash: {pattern: /^deepseek-v(\d+(?:\.\d+)*)-flash$/, suffixRank: () => 1},
  qwen_flash: {pattern: /^qwen(\d+(?:\.\d+)*)-flash$/, suffixRank: () => 1},
  qwen_flagship: {pattern: /^qwen(\d+(?:\.\d+)*)-(max|plus)$/, suffixRank: (s) => (s === 'max' ? 2 : 1)},
  glm_flagship: {pattern: /^glm-(\d+(?:\.\d+)*)$/, suffixRank: () => 1},
  kimi_flagship: {pattern: /^kimi-k(\d+(?:\.\d+)*)(?:-(pro))?$/, suffixRank: (s) => (s === 'pro' ? 2 : 1)},
  deepseek_flagship: {pattern: /^deepseek-v(\d+(?:\.\d+)*)(?:-(pro))?$/, suffixRank: (s) => (s === 'pro' ? 2 : 1)},
};

// Models held back from automatic refresh because they spend the OpenCode Go
// usage meter much faster than their predecessor (glm-5.4 used about 6.7x the
// weekly meter per dollar of glm-5.3 in PR review). Remove an entry only after
// checking its meter weight for high-volume tasks.
export const DEFERRED_MODELS = new Set(['glm-5.4']);

function parseVersion(raw) {
  return String(raw).split('.').map((part) => Number.parseInt(part, 10) || 0);
}

function compareVersions(a, b) {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function isStableModel(id, meta) {
  if (typeof id !== 'string' || !id) return false;
  if (/(?:^|-)(?:free|preview|alpha|beta|contributor)(?:$|-)/i.test(id)) return false;
  if (meta && meta.tool_call === false) return false;
  return true;
}

function pickLatestModel(models, matcherKey, deferred) {
  const {pattern, suffixRank} = FAMILY_MATCHERS[matcherKey];
  const candidates = [];
  for (const [id, meta] of Object.entries(models)) {
    if (!isStableModel(id, meta) || deferred.has(id)) continue;
    const match = pattern.exec(id);
    if (!match) continue;
    candidates.push({
      id,
      version: parseVersion(match[1]),
      suffix: suffixRank(match[2] ?? ''),
      releaseDate: typeof meta?.release_date === 'string' ? meta.release_date : '',
    });
  }
  candidates.sort((a, b) => {
    const v = compareVersions(b.version, a.version);
    if (v !== 0) return v;
    if (b.suffix !== a.suffix) return b.suffix - a.suffix;
    return b.releaseDate.localeCompare(a.releaseDate);
  });
  return candidates[0]?.id ?? null;
}

export function selectOpenCodeGoTierModels(catalog, {deferred = DEFERRED_MODELS} = {}) {
  const models = catalog?.['opencode-go']?.models;
  if (!models || typeof models !== 'object') {
    throw new Error('models.dev catalog missing opencode-go.models');
  }
  const pickLatest = (m, key) => pickLatestModel(m, key, deferred);
  const glmFlash = pickLatest(models, 'glm_flash');
  const deepseekFlash = pickLatest(models, 'deepseek_flash');
  const qwenFlash = pickLatest(models, 'qwen_flash');
  const qwenFlag = pickLatest(models, 'qwen_flagship');
  const glmFlag = pickLatest(models, 'glm_flagship');
  const kimiFlag = pickLatest(models, 'kimi_flagship');
  const deepseekFlag = pickLatest(models, 'deepseek_flagship');

  const simple = [glmFlash, deepseekFlash, qwenFlash].filter(Boolean);
  const standard = [qwenFlag, glmFlag, kimiFlag, deepseekFlag].filter(Boolean);
  const complex = [kimiFlag, deepseekFlag, qwenFlag, glmFlag].filter(Boolean);
  if (!simple.length || !standard.length || !complex.length) {
    throw new Error('opencode-go catalog produced an empty tier');
  }
  return {simple, standard, complex};
}

async function fetchCatalog(url = MODELS_DEV_URL) {
  const response = await fetch(url, {
    headers: {'User-Agent': 'AiTaskService-model-refresh/1.0'},
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw new Error(`models.dev fetch failed: HTTP ${response.status}`);
  return response.json();
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const write = args.has('--write');
  const check = args.has('--check');

  const catalog = await fetchCatalog();
  const nextTiers = selectOpenCodeGoTierModels(catalog);
  const policy = JSON.parse(fs.readFileSync(POLICY_PATH, 'utf8'));
  const currentTiers = policy.tier_models?.opencode_go ?? null;
  const changed = JSON.stringify(currentTiers) !== JSON.stringify(nextTiers);

  if (write && changed) {
    policy.tier_models.opencode_go = nextTiers;
    fs.writeFileSync(POLICY_PATH, JSON.stringify(policy, null, 2) + '\n', 'utf8');
  }

  console.log(JSON.stringify({changed, wrote: Boolean(write && changed), opencode_go: nextTiers}, null, 2));
  if (check && changed) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err?.message || err);
    process.exit(1);
  });
}
