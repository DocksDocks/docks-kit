import { EFFORT_LEVELS, EFFORT_SUFFIX, SERVICE_TIERS, TIER_FAMILIES, tierFamily } from '../omp.mjs';

const TIER_NAMES = { default: '', priority: '-fast' };

const ROUTER_PROVIDERS = new Set(['openrouter', 'bedrock', 'vertex', 'azure', 'github-copilot', 'copilot', 'litellm']);

export function modelFamily(model) {
  if (typeof model !== 'string') return null;
  const trimmed = model.trim().toLowerCase();
  if (!trimmed) return null;
  const slash = trimmed.indexOf('/');
  const provider = slash > 0 ? trimmed.slice(0, slash) : '';
  const rest = slash > 0 ? trimmed.slice(slash + 1) : trimmed;
  if (/^openai(?:[-_]|$)/.test(provider)) return 'openai';
  if (/^anthropic(?:[-_]|$)/.test(provider)) return 'anthropic';
  if (/^(?:google|antigravity)(?:[-_]|$)/.test(provider)) return 'google';
  if (/^x-?ai(?:[-_]|$)/.test(provider)) return 'xai';
  if (/^mistral(?:[-_]|$)/.test(provider)) return 'mistral';
  if (/^deepseek(?:[-_]|$)/.test(provider)) return 'deepseek';
  if (!provider || ROUTER_PROVIDERS.has(provider)) {
    if (/(?:^|[/:._-])(claude|anthropic)(?:[/:._-]|$)/.test(rest)) return 'anthropic';
    if (/(?:^|[/:._-])(gpt|codex|openai|o[134])(?:[/:._-]|$)/.test(rest)) return 'openai';
    if (/(?:^|[/:._-])(gemini|google|antigravity)(?:[/:._-]|$)/.test(rest)) return 'google';
    if (/(?:^|[/:._-])grok(?:[/:._-]|$)/.test(rest)) return 'xai';
    if (/(?:^|[/:._-])deepseek(?:[/:._-]|$)/.test(rest)) return 'deepseek';
    if (/(?:^|[/:._-])mistral(?:[/:._-]|$)/.test(rest)) return 'mistral';
  }
  return provider || null;
}

export function sameModelFamily(modelA, modelB) {
  const familyA = modelFamily(modelA);
  const familyB = modelFamily(modelB);
  if (familyA !== null && familyB !== null) return familyA === familyB;
  return String(modelA ?? '').trim().toLowerCase() === String(modelB ?? '').trim().toLowerCase();
}

export function modelSlug(model) {
  return model
    .split('/')
    .pop()
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function hasProvider(model) {
  if (typeof model !== 'string') return false;
  const slash = model.indexOf('/');
  return slash >= 1 && slash < model.length - 1;
}

export function familyTiers(model) {
  const family = tierFamily(model);
  return family === null ? null : TIER_FAMILIES[family].tiers;
}

function checkFamilyTier(option, model, tier) {
  const tiers = familyTiers(model);
  if (tiers !== null && !tiers.includes(tier)) {
    return `${option} ${tier} does not apply to ${model}: omp tier.${tierFamily(model)} takes ${tiers.join(', ')}`;
  }
  return null;
}

export function buildConfigs({ models, efforts, tiers, onError }) {
  const reject = onError ?? ((message) => {
    throw new Error(message);
  });
  const configs = [];
  for (const model of models) {
    let prefix = '';
    if (models.length > 1) {
      const slug = modelSlug(model);
      if (!slug) reject(`model ${model} gives no name for its configurations`);
      prefix = `${slug}-`;
    }
    for (const tier of tiers ?? []) {
      const error = checkFamilyTier('--tiers', model, tier);
      if (error) reject(error);
    }
    const modelTiers = tiers === null || familyTiers(model) === null ? [null] : tiers;
    for (const effort of efforts) {
      for (const tier of modelTiers) {
        const suffix = tier === null ? '' : (TIER_NAMES[tier] ?? `-${tier}`);
        configs.push({ name: `${prefix}${effort}${suffix}`, model, effort, tier });
      }
    }
  }
  const names = configs.map((config) => config.name);
  const twice = names.find((name, index) => names.indexOf(name) !== index);
  if (twice) reject(`two models give the configuration name ${twice}; give models with different last path segments`);
  return configs;
}

function parseConfigSelector(spec) {
  if (typeof spec !== 'string' || !spec.trim()) {
    throw new Error('config selector must be a non-empty <provider>/<model>:<effort>[@<tier>] string');
  }
  const trimmed = spec.trim();
  let body = trimmed;
  let tier = null;
  const atIndex = trimmed.lastIndexOf('@');
  if (atIndex !== -1) {
    tier = trimmed.slice(atIndex + 1);
    body = trimmed.slice(0, atIndex);
    if (!SERVICE_TIERS.includes(tier)) {
      throw new Error(`config selector ${spec} has unknown tier ${tier}; use ${SERVICE_TIERS.join(', ')}`);
    }
  }
  const colonIndex = body.lastIndexOf(':');
  if (colonIndex <= 0) {
    throw new Error(`config selector ${spec} must include :<effort>, for example openai-codex/gpt-6.3-astra:medium`);
  }
  const model = body.slice(0, colonIndex);
  const effort = body.slice(colonIndex + 1);
  if (!hasProvider(model)) {
    throw new Error(`config selector ${spec} has no provider part; give <provider>/<model>:<effort>`);
  }
  if (EFFORT_SUFFIX.test(model)) {
    throw new Error(`config selector ${spec} repeats an effort suffix in ${model}`);
  }
  if (!EFFORT_LEVELS.includes(effort)) {
    throw new Error(`config selector ${spec} has unknown effort ${effort}; use ${EFFORT_LEVELS.join(', ')}`);
  }
  if (tier !== null) {
    const allowed = familyTiers(model);
    if (allowed === null) {
      throw new Error(`config selector ${spec}: omp sets no service tier for ${model}`);
    }
    const tierError = checkFamilyTier('--configs', model, tier);
    if (tierError) throw new Error(tierError);
  }
  const slug = modelSlug(model);
  if (!slug) throw new Error(`model ${model} gives no name for its configuration`);
  const suffix = tier === null ? '' : (TIER_NAMES[tier] ?? `-${tier}`);
  return { name: `${slug}-${effort}${suffix}`, model, effort, tier };
}

export function parseConfigSelectors(value) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error('--configs needs at least one <provider>/<model>:<effort>[@<tier>] selector');
  }
  const parts = value.split(',').map((item) => item.trim());
  if (parts.includes('')) throw new Error(`--configs has an empty entry: ${value}`);
  const configs = parts.map(parseConfigSelector);
  const seen = new Set();
  for (const config of configs) {
    if (seen.has(config.name)) {
      throw new Error(`--configs produces duplicate configuration name ${config.name}`);
    }
    seen.add(config.name);
  }
  return configs;
}
