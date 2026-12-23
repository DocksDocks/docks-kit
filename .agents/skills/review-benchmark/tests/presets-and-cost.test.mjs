import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, test } from 'vitest';
import {
  DEV_SMOKE_16,
  DEV_SMOKE_CODE_8,
  DEV_SMOKE_PLAN_8,
  resolveCaseSelection,
  resolvePreset,
} from '../scripts/lib/presets.mjs';
import { modelFamily, parseConfigSelectors, sameModelFamily } from '../scripts/lib/selectors.mjs';
import { deepEquals, parseYaml, stringifyYaml } from '../scripts/lib/yaml.mjs';
import * as score from '../scripts/score.mjs';
import { CONFIGS, MODEL, put, scratch, scoreCli, SKILL_DIR, VERIFIED_OMP } from './helpers.mjs';

const CASES_DIR = path.join(SKILL_DIR, 'cases');
const EMPTY_PASS_BLOCK = '### Code review round 1\n\nCode-review: pass\n\n## Standards\n\nNone.\n\n## Spec\n\nNone.\n';

const tempDirs = [];
function makeTempRoot() {
  const dir = scratch();
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('dev-smoke-16 resolves 16 valid dev cases with 0 held-out and 0 duplicate plans per reviewer', () => {
  const all = resolvePreset('dev-smoke-16', CASES_DIR);
  const code = resolvePreset('dev-smoke-code-8', CASES_DIR);
  const plan = resolvePreset('dev-smoke-plan-8', CASES_DIR);

  assert.equal(DEV_SMOKE_16.length, 16);
  assert.equal(DEV_SMOKE_CODE_8.length, 8);
  assert.equal(DEV_SMOKE_PLAN_8.length, 8);
  assert.equal(all.length, 16);
  assert.equal(code.length, 8);
  assert.equal(plan.length, 8);

  for (const item of all) {
    assert.equal(item.split, 'dev', `${item.id} must be in dev split`);
    assert.ok(Array.isArray(item.caseData.known) && item.caseData.known.length > 0, `${item.id} must have known defects`);
  }

  assert.equal(new Set(code.map((item) => item.issue)).size, 8, 'code subset must have 8 distinct plan issues');
  assert.equal(new Set(plan.map((item) => item.issue)).size, 8, 'plan subset must have 8 distinct plan issues');
  assert.equal(code.filter((item) => item.arm === 'C1').length, 6);
  assert.equal(code.filter((item) => item.arm === 'Cd').length, 2);
  assert.equal(plan.filter((item) => item.arm === 'P1').length, 6);
  assert.equal(plan.filter((item) => item.arm === 'Pd').length, 2);
});

test('resolveCaseSelection rejects invalid combinations and unknown presets', () => {
  assert.throws(() => resolveCaseSelection({}, CASES_DIR), /specify one of/);
  assert.throws(() => resolveCaseSelection({ preset: 'dev-smoke-16', split: 'dev' }, CASES_DIR), /only one of/);
  assert.throws(() => resolvePreset('no-such-preset', CASES_DIR), /unknown preset/);
});

test('selectors parse model configs and accurately classify routed provider selectors', () => {
  for (const selector of [
    'anthropic/claude-opus-5-6',
    'amazon-bedrock/us.anthropic.claude-opus-4-6-v1',
    'google-vertex/claude-opus-5-6',
    'google-antigravity/claude-opus-5-6',
    'cursor/claude-4.5-sonnet',
    'kilo/anthropic/claude-opus-5-6',
    'openrouter/anthropic/claude-opus-5-6',
  ]) {
    assert.equal(modelFamily(selector), 'anthropic', `${selector} must classify as anthropic`);
  }

  for (const selector of [
    'openai-codex/gpt-6.3-astra',
    'openai/gpt-5',
    'azure-openai/my-deployment',
    'azure-openai-responses/gpt-5',
    'vercel-ai-gateway/openai/gpt-5',
    'cursor/gpt-5',
    'openrouter/o1-preview',
    'openrouter/o3-mini',
    'custom/o4-mini',
    'custom/codex-latest',
  ]) {
    assert.equal(modelFamily(selector), 'openai', `${selector} must classify as openai`);
  }

  for (const selector of [
    'google/gemini-3-pro',
    'google-gemini-cli/gemini-3-pro',
    'google-vertex/gemini-2.5-pro',
    'openrouter/google/gemini-2.5-pro',
    'antigravity/gemini-4-neon',
  ]) {
    assert.equal(modelFamily(selector), 'google', `${selector} must classify as google`);
  }

  assert.equal(sameModelFamily('openai-codex/gpt-6.3-astra', 'azure-openai/my-deployment'), true);
  assert.equal(sameModelFamily('anthropic/claude-opus-5-6', 'google-vertex/claude-opus-5-6'), true);
  assert.equal(sameModelFamily('google-vertex/claude-opus-5-6', 'google-vertex/gemini-2.5-pro'), false);
  assert.equal(sameModelFamily('openai-codex/gpt-6.3-astra', 'anthropic/claude-opus-5-6'), false);
  assert.equal(sameModelFamily('google-gemini-cli/gemini-3-pro', 'antigravity/gemini-4-neon'), true);

  const parsed = parseConfigSelectors('openai-codex/gpt-6.3-astra:medium,openai-codex/gpt-6.2-sol:high@priority');
  assert.deepEqual(parsed, [
    { name: 'gpt-6.3-astra-medium', model: 'openai-codex/gpt-6.3-astra', effort: 'medium', tier: null },
    { name: 'gpt-6.2-sol-high-fast', model: 'openai-codex/gpt-6.2-sol', effort: 'high', tier: 'priority' },
  ]);

  assert.throws(() => parseConfigSelectors('gpt-6.3-astra:medium'), /no provider part/);
  assert.throws(() => parseConfigSelectors('openai-codex/gpt-6.3-astra:turbo'), /unknown effort/);
  assert.throws(() => parseConfigSelectors('anthropic/claude-opus-5-6:high@flex'), /does not apply/);
});

test('yaml helper works in-process under Node and Bun', () => {
  const data = { task: { agentServiceTierOverrides: { a: 'priority' } }, count: 2 };
  const text = stringifyYaml(data);
  assert.equal(deepEquals(parseYaml(text), data), true);
  assert.equal(deepEquals(parseYaml('x: .nan'), { x: Number.NaN }), true);
  assert.equal(deepEquals({ a: -0 }, { a: 0 }), false);
});

test('transcriptFacts extracts costUsd when present and omits it when absent', () => {
  const withoutCost = [
    { type: 'session', version: 1 },
    { type: 'model_change', model: MODEL, runtime: { version: VERIFIED_OMP } },
    { type: 'thinking_level_change', thinkingLevel: 'medium', runtime: { version: VERIFIED_OMP } },
    {
      type: 'message',
      timestamp: '2026-12-23T10:00:00.000Z',
      runtime: { version: VERIFIED_OMP },
      message: { role: 'user', content: 'review' },
    },
    {
      type: 'message',
      timestamp: '2026-12-23T10:00:05.000Z',
      runtime: { version: VERIFIED_OMP },
      message: {
        role: 'assistant',
        provider: 'openai-codex',
        model: 'gpt-6.1-sol',
        serviceTier: 'default',
        usage: { input: 100, cacheRead: 20, cacheWrite: 0, output: 50 },
        content: [{ type: 'text', text: 'ok' }],
      },
    },
  ];
  const factsNoCost = score.transcriptFacts(withoutCost);
  assert.equal('costUsd' in factsNoCost, false);

  const withCost = [
    ...withoutCost,
    {
      type: 'message',
      timestamp: '2026-12-23T10:00:10.000Z',
      runtime: { version: VERIFIED_OMP },
      message: {
        role: 'assistant',
        provider: 'openai-codex',
        model: 'gpt-6.1-sol',
        serviceTier: 'default',
        usage: { input: 200, cacheRead: 10, cacheWrite: 0, output: 40, cost: { total: 0.0125 } },
        content: [{ type: 'text', text: 'done' }],
      },
    },
    {
      type: 'message',
      timestamp: '2026-12-23T10:00:12.000Z',
      runtime: { version: VERIFIED_OMP },
      message: {
        role: 'assistant',
        provider: 'openai-codex',
        model: 'gpt-6.1-sol',
        serviceTier: 'default',
        usage: { input: 50, cacheRead: 0, cacheWrite: 0, output: 10, cost: { total: 0.003 } },
        content: [{ type: 'text', text: 'final' }],
      },
    },
  ];
  const factsWithCost = score.transcriptFacts(withCost);
  assert.equal(factsWithCost.costUsd, 0.0155);
});

test('score.mjs report surfaces Cost USD total and honors --out', () => {
  const root = makeTempRoot();
  const ws = path.join(root, 'ws');
  const casesDir = path.join(root, 'cases');
  const customOut = path.join(root, 'reports', 'custom-report.md');
  const configA = { ...CONFIGS.low, name: 'cfg-a' };
  const configB = { ...CONFIGS['low-fast'], name: 'cfg-b' };

  put(casesDir, 'dev/code-7.json', {
    id: 'code-7',
    kind: 'code',
    split: 'dev',
    known: [{ id: 'D1', locator: 'src/a.mjs:1', summary: 'bug' }],
  });
  put(ws, 'code-7/case.json', { id: 'code-7', kind: 'code', split: 'dev' });
  put(ws, 'code-7/C1-cfg-a/run-1/prompts/full.txt', 'agent: a\n\nReview.\n');
  put(ws, 'code-7/C1-cfg-a/run-1/blocks/full.md', EMPTY_PASS_BLOCK);
  put(ws, 'code-7/C1-cfg-a/run-1/meta.json', {
    config: configA,
    reviewers: {
      full: {
        seconds: 12.5,
        tokens: 1500,
        costUsd: 0.0425,
        requestedTier: 'default',
        messages: [{ model: configA.model, effort: configA.effort, servedTier: configA.tier }],
        sideCalls: [],
        ompVersion: VERIFIED_OMP,
      },
    },
  });
  put(ws, 'code-7/C1-cfg-b/run-1/prompts/full.txt', 'agent: b\n\nReview.\n');
  put(ws, 'code-7/C1-cfg-b/run-1/blocks/full.md', EMPTY_PASS_BLOCK);
  put(ws, 'code-7/C1-cfg-b/run-1/meta.json', {
    config: configB,
    reviewers: {
      full: {
        seconds: 9.0,
        tokens: 1200,
        costUsd: 0.085,
        requestedTier: 'priority',
        messages: [{ model: configB.model, effort: configB.effort, servedTier: configB.tier }],
        sideCalls: [],
        ompVersion: VERIFIED_OMP,
      },
    },
  });

  score.findingsCommand(ws);
  score.pairsCommand(ws, casesDir);
  put(ws, 'judgments.json', { matches: [], adjudications: [] });

  const result = scoreCli('report', ws, '--configs', 'cfg-a,cfg-b', '--reference', 'cfg-a', '--out', customOut);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.existsSync(customOut), true);
  assert.equal(fs.existsSync(path.join(ws, 'report.md')), false);
  const reportText = fs.readFileSync(customOut, 'utf8');
  assert.match(reportText, /\| Cost USD total \| \$0\.0425 \| \$0\.0850 \|/);
});
