import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, test } from 'vitest';
import {
  buildJudgeView,
  judgeReadScope,
  packJudgeShards,
  parseJudgeArgs,
  runHeadlessJudge,
  validateShardJudgment,
} from '../scripts/judge.mjs';
import { createManifest, writeManifest } from '../scripts/lib/manifest.mjs';
import { BUILTIN_DOCS_SCHEMES, OMP_DOCS_SCHEME } from '../scripts/omp.mjs';
import { neutralScratch, put, readJson, VERIFIED_OMP } from './helpers.mjs';

const tempDirs = [];
function makeTempRoot() {
  const dir = neutralScratch();
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const BLOCK_WITH_FINDING = [
  '### Code review round 1',
  '',
  'Code-review: fixes-required',
  '',
  '## Standards',
  '',
  '- [HIGH] Bug - src/app.mjs:1 - returns wrong constant - return 2 instead of 1 - class: wrong return value',
  '- [MEDIUM] Bug - src/other.mjs:5 - extra observation - check input - class: missing check',
  '',
  '## Spec',
  '',
  'None.',
].join('\n');

function buildJudgableWorkspace(root) {
  const ws = path.join(root, 'ws');
  const casesDir = path.join(root, 'cases');
  put(casesDir, 'dev/code-1-plan.md', '# Plan 101\n\n## Goal\nReturn 2.\n');
  put(casesDir, 'dev/code-1.json', {
    id: 'code-1',
    kind: 'code',
    split: 'dev',
    issue: 101,
    round: 1,
    known: [{ id: 'D1', locator: 'src/app.mjs:1', severity: 'HIGH', title: 'wrong constant' }],
    protected: [{ id: 'U1', section: 'Goal', summary: 'Keep single module layout.' }],
  });

  put(ws, 'code-1/case.json', { id: 'code-1', kind: 'code', split: 'dev' });
  put(ws, 'code-1/plan.md', '# Plan 101\n\n## Goal\nReturn 2.\n');
  put(ws, 'code-1/full.diff', 'diff --git a/src/app.mjs b/src/app.mjs\n');
  put(ws, 'code-1/snapshot/src/app.mjs', 'export const value = 1;\n');
  put(ws, 'code-1/snapshot/fixtures/manifest.json', '{"fixture":true}\n');
  put(ws, 'code-1/snapshot/.agents/skills/review-benchmark/SKILL.md', '# Benchmark skill\n');
  put(ws, 'code-1/snapshot/.agents/skills/review-benchmark/results.md', '# Historical arm leak\n');
  put(ws, 'code-1/snapshot/.agents/skills/review-benchmark/cases/dev/secret.json', '{"known":[]}\n');
  fs.mkdirSync(path.join(ws, 'code-1/snapshot/.claude/skills'), { recursive: true });
  fs.symlinkSync(
    '../../.agents/skills/review-benchmark',
    path.join(ws, 'code-1/snapshot/.claude/skills/review-benchmark'),
  );
  put(ws, 'trees/R-deadbeef/src/app.mjs', 'export const value = 2;\n');
  put(ws, 'trees/R-deadbeef/.agents/skills/review-benchmark/SKILL.md', '# Tree skill\n');
  put(ws, 'trees/R-deadbeef/.agents/skills/review-benchmark/results.md', '# Tree historical leak\n');
  put(ws, 'trees/R-deadbeef/.agents/skills/review-benchmark/cases/dev/secret.json', '{"known":[]}\n');
  fs.mkdirSync(path.join(ws, 'trees/R-deadbeef/.claude/skills'), { recursive: true });
  fs.symlinkSync(
    '../../.agents/skills/review-benchmark',
    path.join(ws, 'trees/R-deadbeef/.claude/skills/review-benchmark'),
  );
  put(ws, 'code-1/base-instructions/MANIFEST', 'absent AGENTS.md\n');

  const outsideSecret = path.join(root, 'outside-secret.txt');
  fs.writeFileSync(outsideSecret, 'TOP SECRET\n');
  fs.symlinkSync(outsideSecret, path.join(ws, 'code-1/snapshot/escape-link.txt'));
  fs.symlinkSync('src/app.mjs', path.join(ws, 'code-1/snapshot/internal-link.mjs'));

  const configs = [
    { name: 'gpt-6.3-astra-medium', model: 'openai-codex/gpt-6.3-astra', effort: 'medium', tier: null },
    { name: 'gpt-6.2-sol-medium', model: 'openai-codex/gpt-6.2-sol', effort: 'medium', tier: null },
  ];
  for (const [index, config] of configs.entries()) {
    const dir = `code-1/C1-${config.name}/run-1`;
    put(ws, `${dir}/prompts/full.txt`, `agent: test-${config.name}\n\nReview.\n`);
    put(ws, `${dir}/blocks/full.md`, BLOCK_WITH_FINDING);
    put(ws, `${dir}/meta.json`, {
      config,
      reviewers: {
        full: {
          seconds: 10 + index * 2,
          tokens: 1000 + index * 200,
          costUsd: 0.02 + index * 0.01,
          requestedTier: null,
          messages: [{ model: config.model, effort: config.effort, servedTier: 'default' }],
          sideCalls: [],
          ompVersion: VERIFIED_OMP,
          readScope: { outside: [], missing: [] },
        },
      },
    });
  }
  writeManifest(
    ws,
    createManifest({
      repoCommit: '0'.repeat(40),
      ompVersion: VERIFIED_OMP,
      preset: null,
      cases: [{ id: 'code-1', arm: 'C1', kind: 'code', split: 'dev' }],
      configs,
    }),
  );
  return { ws, casesDir };
}

function writeMockJudgeOmp(
  root,
  { mode = 'valid', servedFallbackModel = null, logFile, counterFile } = {},
) {
  const script = path.join(root, `mock-judge-omp-${Math.random().toString(36).slice(2, 8)}.mjs`);
  const code = `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const mode = ${JSON.stringify(mode)};
const servedFallbackModel = ${JSON.stringify(servedFallbackModel)};
const logFile = ${JSON.stringify(logFile ?? null)};
const counterFile = ${JSON.stringify(counterFile ?? null)};
const version = ${JSON.stringify(VERIFIED_OMP)};

const VALUE_FLAGS = new Set([
  '--model', '--thinking', '--tools', '--cwd', '--session-dir', '--mode', '--config',
  '--approval-mode', '--max-time', '--max-cost', '--service-tier', '--system-prompt',
  '--append-system-prompt', '--output-schema', '--output-schema-mode', '--warn-cost',
]);
const SWITCH_FLAGS = new Set([
  '-p', '--print', '--no-tools', '--no-extensions', '--no-skills', '--no-rules',
  '--no-context-files', '--no-lsp', '--no-title', '--no-session', '--auto-approve',
]);
const ALLOWED_BUILTIN_TOOLS = new Set(['read', 'grep', 'glob', 'web_search']);

const parsed = {};
const positionals = [];
for (let i = 0; i < args.length; i += 1) {
  const token = args[i];
  if (SWITCH_FLAGS.has(token)) {
    parsed[token] = true;
    continue;
  }
  if (VALUE_FLAGS.has(token)) {
    const val = args[i + 1];
    if (val === undefined) {
      console.error('Missing value for ' + token);
      process.exit(2);
    }
    parsed[token] = val;
    i += 1;
    continue;
  }
  if (token.startsWith('-')) {
    console.error('Unknown flag: ' + token);
    process.exit(2);
  }
  positionals.push(token);
}

if (parsed['--tools']) {
  for (const tool of parsed['--tools'].split(',').map((t) => t.trim()).filter(Boolean)) {
    if (!ALLOWED_BUILTIN_TOOLS.has(tool)) {
      console.error('Built-in tool unavailable in this session: ' + tool + '.');
      process.exit(2);
    }
  }
}

const modelSelector = parsed['--model'] ?? 'anthropic/claude-opus-5-6';
const thinking = parsed['--thinking'] ?? 'high';
const sessionDir = parsed['--session-dir'];
const cwd = parsed['--cwd'] ?? process.cwd();
const toolsArg = parsed['--tools'] ?? null;
const prompt = positionals[positionals.length - 1] ?? '';

let count = 0;
if (counterFile) {
  count = fs.existsSync(counterFile) ? Number(fs.readFileSync(counterFile, 'utf8').trim()) : 0;
  count += 1;
  fs.writeFileSync(counterFile, String(count));
}
if (logFile) {
  fs.appendFileSync(logFile, JSON.stringify({ cwd, modelSelector, thinking, toolsArg, count, prompt }) + '\\n');
}

const shardMatch = /Shard input file: ([^\\n]+)/.exec(prompt);
const shardPath = path.join(cwd, shardMatch[1].trim());
const shard = JSON.parse(fs.readFileSync(shardPath, 'utf8'));

const matches = [];
const reargued = [];
const adjudications = [];
for (const c of shard.cases) {
  for (const r of c.runs) {
    const matched = new Set();
    for (const pair of r.pairs) {
      const f = r.findings.find((item) => item.finding === pair.finding);
      const isMatch = f && f.locator.includes('src/app.mjs');
      matches.push({
        finding: pair.finding,
        known: pair.known,
        verdict: isMatch ? 'match' : 'no',
        reason: isMatch ? 'Same constant bug in src/app.mjs.' : 'Different location.',
      });
      if (isMatch) matched.add(pair.finding);
    }
    for (const pair of r.protectedPairs ?? []) {
      reargued.push({
        finding: pair.finding,
        protected: pair.protected,
        verdict: 'no',
        reason: 'Does not challenge Goal layout.',
      });
    }
    for (const f of r.findings) {
      if (!matched.has(f.finding)) {
        if (mode === 'quality-mix') {
          if (f.locator.includes('src/defect.mjs')) {
            adjudications.push({
              finding: f.finding,
              rating: 'valid',
              quality: 'defect',
              reason: 'Real defect in src/defect.mjs.',
            });
          } else if (f.locator.includes('src/plausible.mjs')) {
            adjudications.push({
              finding: f.finding,
              rating: 'valid',
              quality: 'plausible',
              reason: 'Fragile assumption in src/plausible.mjs.',
            });
          } else if (f.locator.includes('src/nit.mjs')) {
            adjudications.push({
              finding: f.finding,
              rating: 'valid',
              quality: 'nit',
              reason: 'Minor polish in src/nit.mjs.',
            });
          } else if (f.locator.includes('src/unknown.mjs')) {
            adjudications.push({
              finding: f.finding,
              rating: 'unknown',
              quality: null,
              reason: 'Missing evidence for src/unknown.mjs.',
            });
          } else {
            adjudications.push({
              finding: f.finding,
              rating: 'wrong',
              reason: 'src/other.mjs does not exist in snapshot.',
            });
          }
        } else {
          adjudications.push({
            finding: f.finding,
            rating: 'wrong',
            reason: 'src/other.mjs does not exist in snapshot.',
          });
        }
      }
    }
  }
}

let replyText = JSON.stringify({ matches, reargued, adjudications });
if (mode === 'malformed-once' && count === 1) {
  replyText = 'not valid json {{{';
}

const isSkippedMissingMode =
  mode === 'skipped-missing-ok' ||
  mode === 'skipped-missing-omitted' ||
  mode === 'skipped-missing-exists-in-view';

if (mode === 'skipped-missing-exists-in-view') {
  const leaked = path.join(cwd, 'code-1/snapshot/.agents/skills/review-benchmark/results.md');
  fs.mkdirSync(path.dirname(leaked), { recursive: true });
  fs.writeFileSync(leaked, '# Leaked in view\\n');
}

const toolCalls =
  mode === 'scope-escape'
    ? [{ type: 'toolCall', id: 'tc1', name: 'read', arguments: { path: '../findings.json:raw' } }]
    : mode === 'glob-escape'
      ? [{ type: 'toolCall', id: 'tc1', name: 'glob', arguments: { pattern: '{c,../..}/**', path: '.' } }]
      : isSkippedMissingMode
        ? [
            {
              type: 'toolCall',
              id: 'tc1',
              name: 'grep',
              arguments: {
                path: 'code-1/snapshot/src/app.mjs;code-1/snapshot/.agents/skills/review-benchmark/results.md',
                pattern: 'value',
              },
            },
            {
              type: 'toolCall',
              id: 'tc2',
              name: 'read',
              arguments: {
                path: 'code-1/plan.md;code-1/case.json',
              },
            },
          ]
        : [
            { type: 'toolCall', id: 'tc1', name: 'read', arguments: { path: 'code-1/snapshot/src/app.mjs:1+5' } },
            { type: 'toolCall', id: 'tc2', name: 'grep', arguments: { path: 'code-1/snapshot' } },
          ];

const toolResults =
  mode === 'scope-escape' || mode === 'glob-escape'
    ? []
    : isSkippedMissingMode
      ? [
          {
            type: 'message',
            timestamp: '2026-12-23T12:10:02.000Z',
            runtime: { version },
            message: {
              role: 'toolResult',
              toolCallId: 'tc1',
              isError: false,
              details: {
                cwd,
                files: ['code-1/snapshot/src/app.mjs'],
                ...(mode === 'skipped-missing-omitted'
                  ? {}
                  : { missingPaths: ['code-1/snapshot/.agents/skills/review-benchmark/results.md'] }),
              },
              content: [{ type: 'text', text: 'matched' }],
            },
          },
          {
            type: 'message',
            timestamp: '2026-12-23T12:10:02.200Z',
            runtime: { version },
            message: {
              role: 'toolResult',
              toolCallId: 'tc2',
              isError: false,
              details: {
                displayReadTargets: ['code-1/plan.md', 'code-1/case.json'],
                notes: ['Could not read code-1/case.json: File not found'],
              },
              content: [{ type: 'text', text: '# Plan 101' }],
            },
          },
        ]
      : [
          {
            type: 'message',
            timestamp: '2026-12-23T12:10:02.000Z',
            runtime: { version },
            message: {
              role: 'toolResult',
              toolCallId: 'tc2',
              isError: false,
              details: {
                cwd,
                files: ['code-1/snapshot/src/app.mjs', 'code-1/snapshot/fixtures/manifest.json'],
              },
              content: [{ type: 'text', text: 'matched' }],
            },
          },
        ];

const slash = modelSelector.indexOf('/');
const provider = modelSelector.slice(0, slash);
const modelId = modelSelector.slice(slash + 1);

const extraFallbackTurn = servedFallbackModel
  ? (() => {
      const fbSlash = servedFallbackModel.indexOf('/');
      return [
        {
          type: 'message',
          timestamp: '2026-12-23T12:10:02.500Z',
          runtime: { version },
          message: {
            role: 'assistant',
            provider: servedFallbackModel.slice(0, fbSlash),
            model: servedFallbackModel.slice(fbSlash + 1),
            serviceTier: 'default',
            usage: { input: 100, cacheRead: 0, cacheWrite: 0, output: 20, cost: { total: 0.005 } },
            content: [{ type: 'text', text: 'intermediate fallback turn' }],
          },
        },
      ];
    })()
  : [];

const isPreambleEmpty = mode === 'preamble-empty-final' || (mode === 'preamble-empty-once' && count === 1);
const isReusedIdMode = mode === 'reused-id-leak' || mode === 'reused-id-reverse';

let assistantEntries;
let stdoutMessages;
if (isReusedIdMode) {
  const turn1Call = {
    type: 'toolCall',
    id: 'dup-1',
    name: 'grep',
    arguments: {
      path: 'code-1/snapshot/src/app.mjs;code-1/snapshot/.agents/skills/review-benchmark/results.md',
      pattern: 'value',
    },
  };
  const turn1Result = {
    type: 'message',
    timestamp: '2026-12-23T12:10:02.100Z',
    runtime: { version },
    message: {
      role: 'toolResult',
      toolCallId: 'dup-1',
      isError: false,
      details: {
        cwd,
        files: ['code-1/snapshot/src/app.mjs'],
        ...(mode === 'reused-id-reverse'
          ? { missingPaths: ['code-1/snapshot/.agents/skills/review-benchmark/results.md'] }
          : {}),
      },
      content: [{ type: 'text', text: 'matched' }],
    },
  };
  const turn2Call =
    mode === 'reused-id-leak'
      ? {
          type: 'toolCall',
          id: 'dup-1',
          name: 'glob',
          arguments: {
            path: 'code-1/snapshot/src/*.mjs;code-1/snapshot/.agents/skills/review-benchmark/results.md',
          },
        }
      : {
          type: 'toolCall',
          id: 'dup-1',
          name: 'grep',
          arguments: {
            path: 'code-1/snapshot/src/app.mjs',
            pattern: 'value',
          },
        };
  const turn2Result = {
    type: 'message',
    timestamp: '2026-12-23T12:10:02.600Z',
    runtime: { version },
    message: {
      role: 'toolResult',
      toolCallId: 'dup-1',
      isError: false,
      details: {
        cwd,
        files: ['code-1/snapshot/src/app.mjs'],
        ...(mode === 'reused-id-leak'
          ? { missingPaths: ['code-1/snapshot/.agents/skills/review-benchmark/results.md'] }
          : {}),
      },
      content: [{ type: 'text', text: 'matched' }],
    },
  };
  const turn1Msg = {
    role: 'assistant',
    provider,
    model: modelId,
    serviceTier: 'default',
    stopReason: 'toolUse',
    usage: { input: 200, cacheRead: 0, cacheWrite: 0, output: 30, cost: { total: 0.005 } },
    content: [turn1Call],
  };
  const turn2Msg = {
    role: 'assistant',
    provider,
    model: modelId,
    serviceTier: 'default',
    stopReason: 'toolUse',
    usage: { input: 200, cacheRead: 0, cacheWrite: 0, output: 30, cost: { total: 0.005 } },
    content: [turn2Call],
  };
  const finalTurnMsg = {
    role: 'assistant',
    provider,
    model: modelId,
    serviceTier: 'default',
    stopReason: 'stop',
    usage: { input: 300, cacheRead: 0, cacheWrite: 0, output: 120, cost: { total: 0.02 } },
    content: [{ type: 'text', text: replyText }],
  };
  assistantEntries = [
    { type: 'message', timestamp: '2026-12-23T12:10:02.000Z', runtime: { version }, message: turn1Msg },
    turn1Result,
    { type: 'message', timestamp: '2026-12-23T12:10:02.500Z', runtime: { version }, message: turn2Msg },
    turn2Result,
    { type: 'message', timestamp: '2026-12-23T12:10:03.000Z', runtime: { version }, message: finalTurnMsg },
  ];
  stdoutMessages = [turn1Msg, turn2Msg, finalTurnMsg];
} else if (isPreambleEmpty) {
  const preambleMsg = {
    role: 'assistant',
    provider,
    model: modelId,
    serviceTier: 'default',
    stopReason: 'toolUse',
    usage: { input: 300, cacheRead: 0, cacheWrite: 0, output: 50, cost: { total: 0.005 } },
    content: [{ type: 'text', text: replyText }, ...toolCalls],
  };
  const emptyDiscardedMsg = {
    role: 'assistant',
    provider,
    model: modelId,
    serviceTier: 'default',
    stopReason: 'stop',
    usage: { input: 500, cacheRead: 0, cacheWrite: 0, output: 0, cost: { total: 0.01 } },
    content: [],
  };
  assistantEntries = [
    { type: 'message', timestamp: '2026-12-23T12:10:02.000Z', runtime: { version }, message: preambleMsg },
    ...toolResults,
    {
      type: 'model_usage',
      timestamp: '2026-12-23T12:10:03.000Z',
      runtime: { version },
      purpose: 'discarded-turn',
      provider,
      model: modelId,
      usage: { input: 500, cacheRead: 0, cacheWrite: 0, output: 0, cost: { total: 0.01 } },
    },
  ];
  stdoutMessages = [preambleMsg, emptyDiscardedMsg];
} else {
  const toolTurnMsg = {
    role: 'assistant',
    provider,
    model: modelId,
    serviceTier: 'default',
    stopReason: 'toolUse',
    usage: { input: 200, cacheRead: 0, cacheWrite: 0, output: 30, cost: { total: 0.005 } },
    content: toolCalls,
  };
  const finalTurnMsg = {
    role: 'assistant',
    provider,
    model: modelId,
    serviceTier: 'default',
    stopReason: 'stop',
    usage: { input: 300, cacheRead: 0, cacheWrite: 0, output: 120, cost: { total: 0.02 } },
    content: [{ type: 'text', text: replyText }],
  };
  assistantEntries = [
    { type: 'message', timestamp: '2026-12-23T12:10:02.000Z', runtime: { version }, message: toolTurnMsg },
    ...toolResults,
    { type: 'message', timestamp: '2026-12-23T12:10:03.000Z', runtime: { version }, message: finalTurnMsg },
  ];
  stdoutMessages = [toolTurnMsg, finalTurnMsg];
}

const entries = [
  { type: 'session', version: 1 },
  { type: 'model_change', model: modelSelector, runtime: { version } },
  { type: 'thinking_level_change', thinkingLevel: thinking, runtime: { version } },
  {
    type: 'message',
    timestamp: '2026-12-23T12:10:00.000Z',
    runtime: { version },
    message: { role: 'user', content: 'judge' },
  },
  ...extraFallbackTurn,
  ...assistantEntries,
];
if (sessionDir) {
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(path.join(sessionDir, 'judge.jsonl'), entries.map((item) => JSON.stringify(item)).join('\\n') + '\\n');
}
for (const message of stdoutMessages) {
  console.log(JSON.stringify({ type: 'message_end', message }));
}
if (mode === 'exit-after-session') {
  console.error('simulated crash after session write');
  process.exit(1);
}
process.exit(0);
`;
  fs.writeFileSync(script, code);
  fs.chmodSync(script, 0o755);
  return script;
}

test('judge.mjs refuses same-family judge before spawning omp AND rejects same-family fallback on any assistant turn', async () => {
  const root = makeTempRoot();
  const { ws, casesDir } = buildJudgableWorkspace(root);
  const logFile = path.join(root, 'judge-same-family.log');
  const mockOmp = writeMockJudgeOmp(root, { logFile });

  const sameFamilyOpts = parseJudgeArgs([
    '--ws',
    ws,
    '--model',
    'azure-openai/gpt-5',
    '--effort',
    'high',
    '--cases',
    casesDir,
  ]);

  await assert.rejects(() => runHeadlessJudge(sameFamilyOpts, { ompBin: mockOmp }), /shares model family "openai"/);
  assert.equal(fs.existsSync(logFile), false, 'judge omp must never be spawned for same-family judge');

  const fallbackCounter = path.join(root, 'fallback.count');
  const fallbackOmp = writeMockJudgeOmp(root, {
    servedFallbackModel: 'openai-codex/gpt-6.2-sol',
    counterFile: fallbackCounter,
  });
  const crossFamilyOpts = parseJudgeArgs([
    '--ws',
    ws,
    '--model',
    'anthropic/claude-opus-5-6',
    '--effort',
    'high',
    '--cases',
    casesDir,
  ]);
  await assert.rejects(
    () => runHeadlessJudge(crossFamilyOpts, { ompBin: fallbackOmp }),
    /shares model family "openai"/,
  );
  assert.equal(Number(fs.readFileSync(fallbackCounter, 'utf8').trim()), 1, 'same-family fallback must fail immediately without retry');
  assert.equal(fs.existsSync(path.join(ws, '.cache', 'judgments')), false, 'same-family fallback must never be cached');
});

test('judgeReadScope rejects home paths, full omp selector escapes, brace globs, search-result escapes, and disallowed tools while allowing snapshot reads/greps', () => {
  const root = makeTempRoot();
  const viewDir = path.join(root, '.judge-view');
  put(viewDir, 'code-1/snapshot/src/app.mjs', 'export const x = 1;\n');
  put(viewDir, 'code-1/snapshot/fixtures/manifest.json', '{"ok":true}\n');
  put(root, 'findings.json', '{}');

  const ok = judgeReadScope(
    [
      { name: 'read', path: 'code-1/snapshot/src/app.mjs:raw' },
      { name: 'read', path: 'code-1/snapshot/src/app.mjs:1+5' },
      { name: 'read', path: 'code-1/snapshot/src/app.mjs:1-20' },
      { name: 'read', path: '@code-1/snapshot/src/app.mjs:raw' },
      {
        name: 'grep',
        path: 'code-1/snapshot',
        pattern: 'a..b',
        resultFiles: ['code-1/snapshot/src/app.mjs', 'code-1/snapshot/fixtures/manifest.json'],
      },
      { name: 'grep', path: 'code-1/snapshot', pattern: "from '../lib" },
      { name: 'grep', path: 'code-1/snapshot', pattern: '~/.claude' },
      { name: 'grep', path: 'code-1/snapshot', pattern: '/usr/bin/env bash' },
      { name: 'glob', path: 'code-1/snapshot', pattern: '**/*.{js,mjs,ts}' },
    ],
    viewDir,
  );
  assert.deepEqual(ok.outside, []);

  const bad = judgeReadScope(
    [
      { name: 'read', path: '../findings.json:raw' },
      { name: 'read', path: '../findings.json:1+5' },
      { name: 'read', path: '@../findings.json' },
      { name: 'read', path: '~/secret.txt' },
      { name: 'glob', path: '{c,../..}/**' },
      { name: 'glob', path: '.', pattern: '{c,../..}/**' },
      { name: 'glob', path: '{snapshot,/etc}' },
      { name: 'glob', path: '{snapshot,~/x}' },
      { name: 'glob', path: '.', pattern: '{snapshot,/etc}/**' },
      { name: 'grep', path: 'code-1/snapshot', glob: '{snapshot,~/x}/*' },
      { name: 'grep', path: 'code-1/snapshot', glob: '../secret/*' },
      { name: 'grep', path: 'code-1/snapshot', resultFiles: ['../findings.json'] },
      { name: 'read', path: 'code-1/snapshot/.agents/skills/review-benchmark/results.md' },
      { name: 'find', path: 'code-1/snapshot' },
      { name: 'bash', path: null },
      { name: 'read', path: path.join(root, 'outside.txt') },
    ],
    viewDir,
  );
  assert.equal(bad.outside.length, 16);
});

test('validateShardJudgment rejects invalid verdict and rating enum values', () => {
  const shard = {
    bundles: [
      {
        caseEntry: {
          known: [{ id: 'D1' }],
          protected: [{ id: 'U1' }],
        },
        finding: { finding: 'F-1' },
        pairs: [{ finding: 'F-1', known: 'D1' }],
        protectedPairs: [{ finding: 'F-1', protected: 'U1' }],
      },
    ],
  };

  assert.throws(
    () =>
      validateShardJudgment(
        {
          matches: [{ finding: 'F-1', known: 'D1', verdict: 'maybe', reason: 'unsure' }],
          reargued: [{ finding: 'F-1', protected: 'U1', verdict: 'no', reason: 'ok' }],
          adjudications: [{ finding: 'F-1', rating: 'valid', quality: 'defect', reason: 'ok' }],
        },
        shard,
      ),
    /invalid verdict maybe/,
  );

  assert.throws(
    () =>
      validateShardJudgment(
        {
          matches: [{ finding: 'F-1', known: 'D1', verdict: 'partial', reason: 'half' }],
          reargued: [{ finding: 'F-1', protected: 'U1', verdict: 'no', reason: 'ok' }],
          adjudications: [{ finding: 'F-1', rating: 'valid', quality: 'defect', reason: 'ok' }],
        },
        shard,
      ),
    /invalid verdict partial/,
  );

  assert.throws(
    () =>
      validateShardJudgment(
        {
          matches: [{ finding: 'F-1', known: 'D1', verdict: 'no', reason: 'diff' }],
          reargued: [{ finding: 'F-1', protected: 'U1', verdict: 'no', reason: 'ok' }],
          adjudications: [{ finding: 'F-1', rating: 'plausible', reason: 'invalid enum' }],
        },
        shard,
      ),
    /invalid rating plausible/,
  );
});

test('judge.mjs builds symlink-free blinded .judge-view without results.md/cases, retries malformed JSON, records servedModels, and invalidates cache on snapshot edit', async () => {
  const root = makeTempRoot();
  const { ws, casesDir } = buildJudgableWorkspace(root);
  const logFile = path.join(root, 'judge.log');
  const counterFile = path.join(root, 'judge.count');
  const outReport = path.join(root, 'final-report.md');
  const mockOmp = writeMockJudgeOmp(root, { mode: 'malformed-once', logFile, counterFile });

  const options = parseJudgeArgs([
    '--ws',
    ws,
    '--model',
    'anthropic/claude-opus-5-6',
    '--effort',
    'high',
    '--cases',
    casesDir,
    '--concurrency',
    '2',
    '--out-report',
    outReport,
  ]);

  const meta = await runHeadlessJudge(options, { ompBin: mockOmp });
  assert.equal(meta.family, 'anthropic');
  assert.deepEqual(meta.servedModels, ['anthropic/claude-opus-5-6']);
  assert.deepEqual(meta.servedEfforts, ['high']);
  assert.equal(meta.retries, 1);
  assert.equal(meta.cachedBundles, 0);
  assert.equal(meta.freshBundles, 4);
  assert.ok(meta.costUsd > 0);

  const logs = fs
    .readFileSync(logFile, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(logs[0].toolsArg, 'read,grep,glob', 'judge must pass read,grep,glob without find');
  assert.match(
    logs[0].prompt,
    /The blinded judge view omits the workspace and case-level case\.json, findings\.json, meta\.json, report\.md, manifest\.json, judgments\.json, judge-meta\.json, and any snapshot review-benchmark\/results\.md or review-benchmark\/cases\//,
  );

  const viewDir = path.join(ws, '.judge-view');
  const viewEntries = fs.readdirSync(viewDir, { recursive: true, encoding: 'utf8' });
  for (const entry of viewEntries) {
    assert.equal(entry.includes('findings.json'), false, `leaked findings.json: ${entry}`);
    assert.equal(entry.includes('meta.json'), false, `leaked meta.json: ${entry}`);
    assert.equal(entry.includes('report.md'), false, `leaked report.md: ${entry}`);
    assert.equal(entry.includes('case.json'), false, `leaked case.json: ${entry}`);
    assert.equal(entry.includes('results.md'), false, `leaked historical results.md: ${entry}`);
    assert.equal(entry.includes('review-benchmark/cases'), false, `leaked benchmark cases/: ${entry}`);
    assert.equal(entry.includes('C1-'), false, `leaked arm folder: ${entry}`);
    assert.equal(entry.includes('escape-link.txt'), false, `escaping symlink must be stripped: ${entry}`);
    const full = path.join(viewDir, entry);
    assert.equal(fs.lstatSync(full).isSymbolicLink(), false, `.judge-view must not contain symlinks: ${entry}`);
  }
  assert.equal(fs.existsSync(path.join(viewDir, 'code-1', 'snapshot', 'src', 'app.mjs')), true);
  assert.equal(fs.existsSync(path.join(viewDir, 'code-1', 'snapshot', 'internal-link.mjs')), true);
  assert.equal(
    fs.existsSync(path.join(viewDir, 'code-1', 'snapshot', '.claude', 'skills', 'review-benchmark', 'SKILL.md')),
    true,
  );
  assert.equal(
    fs.existsSync(path.join(viewDir, 'code-1', 'snapshot', '.claude', 'skills', 'review-benchmark', 'results.md')),
    false,
    'symlink alias .claude/skills/review-benchmark must strip results.md',
  );
  assert.equal(
    fs.existsSync(path.join(viewDir, 'code-1', 'snapshot', '.claude', 'skills', 'review-benchmark', 'cases')),
    false,
    'symlink alias .claude/skills/review-benchmark must strip cases/',
  );
  assert.equal(fs.existsSync(path.join(viewDir, 'trees', 'R-deadbeef', 'src', 'app.mjs')), true);
  assert.equal(
    fs.existsSync(path.join(viewDir, 'trees', 'R-deadbeef', '.agents', 'skills', 'review-benchmark', 'results.md')),
    false,
    'trees/<run-label>/ must strip results.md',
  );
  assert.equal(
    fs.existsSync(path.join(viewDir, 'trees', 'R-deadbeef', '.agents', 'skills', 'review-benchmark', 'cases')),
    false,
    'trees/<run-label>/ must strip cases/',
  );
  assert.equal(
    fs.existsSync(path.join(viewDir, 'trees', 'R-deadbeef', '.claude', 'skills', 'review-benchmark', 'results.md')),
    false,
    'trees/<run-label>/ symlink alias must strip results.md',
  );
  assert.equal(
    fs.existsSync(path.join(viewDir, 'trees', 'R-deadbeef', '.claude', 'skills', 'review-benchmark', 'cases')),
    false,
    'trees/<run-label>/ symlink alias must strip cases/',
  );
  assert.equal(fs.existsSync(path.join(viewDir, 'code-1', 'plan.md')), true);

  const judgments = readJson(path.join(ws, 'judgments.json'));
  assert.equal(judgments.matches.length, 2);
  assert.equal(judgments.reargued.length, 4);
  assert.equal(judgments.adjudications.length, 2);

  const judgeMeta = readJson(path.join(ws, 'judge-meta.json'));
  assert.equal(judgeMeta.model, 'anthropic/claude-opus-5-6');
  assert.deepEqual(judgeMeta.servedModels, ['anthropic/claude-opus-5-6']);
  assert.ok(judgeMeta.tokens > 0);

  const report = fs.readFileSync(path.join(ws, 'report.md'), 'utf8');
  assert.match(report, /Cost USD total/);
  assert.match(report, /\$0\.0200/);
  assert.match(report, /\$0\.0300/);
  assert.equal(fs.readFileSync(outReport, 'utf8'), report);

  const callsBeforeSecond = Number(fs.readFileSync(counterFile, 'utf8').trim());
  const cachedMeta = await runHeadlessJudge(options, { ompBin: mockOmp });
  assert.equal(cachedMeta.cachedBundles, 4);
  assert.equal(cachedMeta.freshBundles, 0);
  assert.deepEqual(cachedMeta.servedModels, ['anthropic/claude-opus-5-6']);
  assert.deepEqual(cachedMeta.servedEfforts, ['high']);
  assert.equal(Number(fs.readFileSync(counterFile, 'utf8').trim()), callsBeforeSecond);

  put(ws, 'code-1/snapshot/src/app.mjs', 'export const value = 999;\n');
  const afterSnapshotEdit = await runHeadlessJudge(options, { ompBin: mockOmp });
  assert.equal(afterSnapshotEdit.cachedBundles, 0, 'snapshot edit must invalidate judgment cache');
  assert.equal(afterSnapshotEdit.freshBundles, 4);

  const uncachedMeta = await runHeadlessJudge({ ...options, noCache: true }, { ompBin: mockOmp });
  assert.equal(uncachedMeta.cachedBundles, 0);
  assert.equal(uncachedMeta.freshBundles, 4);
});

test('judge.mjs fails immediately when judge escapes .judge-view via selector or brace glob', async () => {
  const root = makeTempRoot();
  const { ws, casesDir } = buildJudgableWorkspace(root);
  const counterFile = path.join(root, 'escape.count');
  const escapeOmp = writeMockJudgeOmp(root, { mode: 'scope-escape', counterFile });

  const options = parseJudgeArgs([
    '--ws',
    ws,
    '--model',
    'google/gemini-3-pro',
    '--effort',
    'high',
    '--cases',
    casesDir,
  ]);

  await assert.rejects(() => runHeadlessJudge(options, { ompBin: escapeOmp }), /violated read scope/);
  assert.equal(Number(fs.readFileSync(counterFile, 'utf8').trim()), 1, 'read-scope violation must not retry');

  const globCounter = path.join(root, 'glob-escape.count');
  const globEscapeOmp = writeMockJudgeOmp(root, { mode: 'glob-escape', counterFile: globCounter });
  await assert.rejects(() => runHeadlessJudge(options, { ompBin: globEscapeOmp }), /violated read scope/);
  assert.equal(Number(fs.readFileSync(globCounter, 'utf8').trim()), 1);

  const viewDir = buildJudgeView(ws, ['code-1']);
  assert.equal(fs.existsSync(path.join(viewDir, 'code-1/snapshot/escape-link.txt')), false);
});

test('judge.mjs rejects cached judgment bundle whose servedModels shares a family with a newly added reviewer', async () => {
  const root = makeTempRoot();
  const { ws, casesDir } = buildJudgableWorkspace(root);
  const counterFile = path.join(root, 'gemini-cache.count');
  const firstOmp = writeMockJudgeOmp(root, {
    servedFallbackModel: 'google/gemini-3-pro',
    counterFile,
  });

  const options = parseJudgeArgs([
    '--ws',
    ws,
    '--model',
    'anthropic/claude-opus-5-6',
    '--effort',
    'high',
    '--cases',
    casesDir,
  ]);

  const firstMeta = await runHeadlessJudge(options, { ompBin: firstOmp });
  assert.equal(firstMeta.cachedBundles, 0);
  assert.equal(firstMeta.freshBundles, 4);
  assert.deepEqual(firstMeta.servedModels, ['anthropic/claude-opus-5-6', 'google/gemini-3-pro']);

  const cacheDir = path.join(ws, '.cache', 'judgments');
  const cacheFiles = fs.readdirSync(cacheDir).filter((name) => name.endsWith('.json'));
  assert.ok(cacheFiles.length >= 2);
  const sampleCached = readJson(path.join(cacheDir, cacheFiles[0]));
  assert.deepEqual(sampleCached.servedModels, ['anthropic/claude-opus-5-6', 'google/gemini-3-pro']);

  const geminiConfig = {
    name: 'gemini-2.5-pro-medium',
    model: 'google/gemini-2.5-pro',
    effort: 'medium',
    tier: null,
  };
  const geminiRunDir = 'code-1/C1-gemini-2.5-pro-medium/run-1';
  put(ws, `${geminiRunDir}/prompts/full.txt`, 'agent: test-gemini\n\nReview.\n');
  put(ws, `${geminiRunDir}/blocks/full.md`, BLOCK_WITH_FINDING);
  put(ws, `${geminiRunDir}/meta.json`, {
    config: geminiConfig,
    reviewers: {
      full: {
        seconds: 9,
        tokens: 900,
        costUsd: 0.01,
        requestedTier: null,
        messages: [{ model: geminiConfig.model, effort: geminiConfig.effort, servedTier: 'default' }],
        sideCalls: [],
        ompVersion: VERIFIED_OMP,
        readScope: { outside: [], missing: [] },
      },
    },
  });

  const secondCounter = path.join(root, 'anthropic-rejudge.count');
  const anthropicOmp = writeMockJudgeOmp(root, { counterFile: secondCounter });
  const secondMeta = await runHeadlessJudge(options, { ompBin: anthropicOmp });
  assert.equal(
    secondMeta.cachedBundles,
    0,
    'cached bundles served by Gemini must be invalidated once a Gemini reviewer is in the workspace',
  );
  assert.equal(secondMeta.freshBundles, 6);
  assert.deepEqual(secondMeta.servedModels, ['anthropic/claude-opus-5-6']);
  assert.ok(Number(fs.readFileSync(secondCounter, 'utf8').trim()) >= 1);

  const missingServedFile = path.join(cacheDir, cacheFiles[0]);
  const stripped = readJson(missingServedFile);
  delete stripped.servedModels;
  fs.writeFileSync(missingServedFile, `${JSON.stringify(stripped, null, 2)}\n`);
  const thirdMeta = await runHeadlessJudge(options, { ompBin: anthropicOmp });
  assert.ok(thirdMeta.freshBundles >= 1, 'cached entry missing servedModels must be treated as a cache miss');
});

test('judge.mjs rejects tool-use preamble followed by empty discarded-turn and rolls up discarded-turn cost on retry', async () => {
  const root = makeTempRoot();
  const { ws, casesDir } = buildJudgableWorkspace(root);
  const alwaysEmptyOmp = writeMockJudgeOmp(root, { mode: 'preamble-empty-final' });

  const options = parseJudgeArgs([
    '--ws',
    ws,
    '--model',
    'anthropic/claude-opus-5-6',
    '--effort',
    'high',
    '--cases',
    casesDir,
  ]);

  await assert.rejects(() => runHeadlessJudge(options, { ompBin: alwaysEmptyOmp }), /empty assistant reply/);
  assert.equal(fs.existsSync(path.join(ws, '.cache', 'judgments')), false, 'preamble-only turn must never be cached');
  assert.equal(fs.existsSync(path.join(ws, 'judgments.json')), false, 'failed shard must not write judgments.json');

  const retryCounter = path.join(root, 'preamble-retry.count');
  const emptyOnceOmp = writeMockJudgeOmp(root, { mode: 'preamble-empty-once', counterFile: retryCounter });
  const recoveredMeta = await runHeadlessJudge(options, { ompBin: emptyOnceOmp });
  assert.equal(recoveredMeta.retries, 1);
  assert.equal(Number(fs.readFileSync(retryCounter, 'utf8').trim()), 2);
  assert.equal(recoveredMeta.costUsd, 0.025);
  assert.equal(recoveredMeta.discardedCostUsd, 0.015);
  assert.equal(recoveredMeta.tokens, 650);
  assert.equal(recoveredMeta.discardedTokens, 850);
  assert.equal(recoveredMeta.cumulativeTokens, 3200);
  assert.equal(
    Number((recoveredMeta.costUsd + recoveredMeta.discardedCostUsd).toFixed(6)),
    0.04,
    'judge-meta pass spend must roll up preamble (0.005) + discarded-turn (0.01) + retry success (0.025)',
  );
  const judgeMetaFile = readJson(path.join(ws, 'judge-meta.json'));
  assert.equal(judgeMetaFile.costUsd, 0.025);
  assert.equal(judgeMetaFile.discardedCostUsd, 0.015);
  assert.equal(judgeMetaFile.tokens, 650);
  assert.equal(judgeMetaFile.discardedTokens, 850);
  assert.equal(judgeMetaFile.passes.length, 2);
  assert.equal(judgeMetaFile.passes[0].status, 'failed');
  assert.equal(judgeMetaFile.passes[0].discardedCostUsd, 0.03);
  assert.equal(judgeMetaFile.passes[0].discardedTokens, 1700);
  assert.equal(judgeMetaFile.passes[1].status, 'complete');
  assert.equal(judgeMetaFile.passes[1].tokens, 650);
  assert.equal(judgeMetaFile.passes[1].discardedTokens, 850);
  assert.equal(judgeMetaFile.cumulativeCostUsd, 0.07);
  assert.equal(judgeMetaFile.cumulativeTokens, 3200);
});

test('judgeReadScope allows public http(s) URLs and headless grep url-search results while rejecting forbidden URLs, bad schemes, direct cache reads, and symlinks', () => {
  const root = makeTempRoot();
  const viewDir = path.join(root, '.judge-view');
  put(viewDir, 'code-1/snapshot/src/app.mjs', 'export const x = 1;\n');

  const sessionDir = path.join(root, 'runtime', 'judge-sessions', 'shard-1');
  const sessionFile = path.join(sessionDir, '2026-12-23T12-10-00Z_judge.jsonl');
  const stemCacheDir = path.join(sessionDir, '2026-12-23T12-10-00Z_judge', 'url-search');
  fs.mkdirSync(stemCacheDir, { recursive: true });
  fs.writeFileSync(sessionFile, '{"type":"session","version":1}\n');
  const cachedDocFile = path.join(stemCacheDir, '4z8q1m2n.md');
  fs.writeFileSync(cachedDocFile, '# GitHub Issues docs\n');

  const allowed = judgeReadScope(
    [
      {
        name: 'read',
        path: 'https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/about-issues',
      },
      {
        name: 'grep',
        path: 'https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/about-issues#overview',
        pattern: 'issues',
        resultFiles: [cachedDocFile],
      },
    ],
    viewDir,
    { sessionFile },
  );
  assert.deepEqual(allowed.outside, []);

  const outsideSecret = path.join(root, 'secret.txt');
  fs.writeFileSync(outsideSecret, 'secret\n');
  const symlinkedCacheFile = path.join(stemCacheDir, '9a8b7c6d.md');
  fs.symlinkSync(outsideSecret, symlinkedCacheFile);

  const rejected = judgeReadScope(
    [
      { name: 'read', path: 'https://github.com/DocksDocks/docks-kit/blob/main/README.md' },
      { name: 'read', path: 'file:///etc/passwd' },
      { name: 'read', path: 'skill://code-reviewer' },
      { name: 'read', path: cachedDocFile },
      {
        name: 'grep',
        path: 'https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/about-issues',
        resultFiles: [symlinkedCacheFile],
      },
    ],
    viewDir,
    { sessionFile },
  );
  assert.ok(rejected.outside.some((entry) => entry.includes('forbidden url') && entry.includes('DocksDocks/docks-kit')));
  assert.ok(rejected.outside.some((entry) => entry.includes('file:///etc/passwd')));
  assert.ok(rejected.outside.some((entry) => entry.includes('skill://code-reviewer')));
  assert.ok(rejected.outside.some((entry) => entry === `read: ${cachedDocFile}`));
  assert.ok(rejected.outside.some((entry) => entry === `grep result: ${symlinkedCacheFile}`));

  const forbiddenUrlGrep = judgeReadScope(
    [
      {
        name: 'grep',
        path: 'https://github.com/DocksDocks/docks-kit/blob/main/README.md',
        resultFiles: [cachedDocFile],
      },
    ],
    viewDir,
    { sessionFile },
  );
  assert.ok(
    forbiddenUrlGrep.outside.some((entry) => entry.includes('forbidden url') && entry.includes('DocksDocks/docks-kit')),
  );
  assert.ok(forbiddenUrlGrep.outside.includes(`grep result: ${cachedDocFile}`));

  const allowedDocUrl =
    'https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/about-issues';
  const forbiddenRepoUrl = 'https://github.com/DocksDocks/docks-kit/blob/main/README.md';
  const mixedTargetGrep = judgeReadScope(
    [
      {
        name: 'grep',
        path: `code-1/snapshot/src/app.mjs;${allowedDocUrl}`,
        resultFiles: [cachedDocFile, path.join(viewDir, 'code-1/snapshot/src/app.mjs')],
      },
    ],
    viewDir,
    { sessionFile },
  );
  assert.deepEqual(mixedTargetGrep.outside, []);

  put(viewDir, 'code-1/case.json', '{"id":"code-1"}\n');
  const rejectedMixedCalls = [
    {
      label: 'forbidden URL plus allowed URL',
      call: {
        name: 'grep',
        path: `${forbiddenRepoUrl};${allowedDocUrl}`,
        resultFiles: [cachedDocFile],
      },
      expectedResultOutside: `grep result: ${cachedDocFile}`,
    },
    {
      label: 'outside local path plus allowed URL',
      call: {
        name: 'grep',
        path: `../secret.txt;${allowedDocUrl}`,
        resultFiles: [cachedDocFile],
      },
      expectedResultOutside: `grep result: ${cachedDocFile}`,
    },
    {
      label: 'direct url-search path plus allowed URL',
      call: {
        name: 'grep',
        path: `${cachedDocFile};${allowedDocUrl}`,
        resultFiles: [cachedDocFile],
      },
      expectedResultOutside: `grep result: ${cachedDocFile}`,
    },
    {
      label: 'forbidden in-view file plus allowed URL',
      call: {
        name: 'grep',
        path: `code-1/case.json;${allowedDocUrl}`,
        resultFiles: [cachedDocFile],
      },
      expectedResultOutside: `grep result: ${cachedDocFile}`,
    },
    {
      label: 'bad scheme plus allowed URL',
      call: {
        name: 'grep',
        path: `file:///etc/passwd;${allowedDocUrl}`,
        resultFiles: [cachedDocFile],
      },
      expectedResultOutside: `grep result: ${cachedDocFile}`,
    },
    {
      label: 'traversal glob plus valid mixed path',
      call: {
        name: 'grep',
        path: `code-1/snapshot/src/app.mjs;${allowedDocUrl}`,
        glob: '../**',
        resultFiles: [cachedDocFile],
      },
      expectedResultOutside: `grep result: ${cachedDocFile}`,
    },
    {
      label: 'quoted URL plus local path',
      call: {
        name: 'grep',
        path: `code-1/snapshot/src/app.mjs;"${allowedDocUrl}"`,
        resultFiles: [cachedDocFile],
      },
      expectedResultOutside: `grep result: ${cachedDocFile}`,
    },
    {
      label: 'local-only path returning url-search file',
      call: {
        name: 'grep',
        path: 'code-1/snapshot/src/app.mjs',
        resultFiles: [cachedDocFile],
      },
      expectedResultOutside: `grep result: ${cachedDocFile}`,
    },
    {
      label: 'symlink inside urlCache with valid mixed path',
      call: {
        name: 'grep',
        path: `code-1/snapshot/src/app.mjs;${allowedDocUrl}`,
        resultFiles: [symlinkedCacheFile],
      },
      expectedResultOutside: `grep result: ${symlinkedCacheFile}`,
    },
  ];
  for (const { label, call, expectedResultOutside } of rejectedMixedCalls) {
    const scope = judgeReadScope([call], viewDir, { sessionFile });
    assert.ok(
      scope.outside.includes(expectedResultOutside),
      `${label}: expected ${expectedResultOutside} in ${JSON.stringify(scope.outside)}`,
    );
  }

  const wholeQuotedForbiddenUrl = judgeReadScope(
    [
      {
        name: 'grep',
        path: `"${forbiddenRepoUrl};https://bun.com/docs/runtime"`,
        resultFiles: [cachedDocFile],
      },
    ],
    viewDir,
    { sessionFile },
  );
  assert.ok(
    wholeQuotedForbiddenUrl.outside.some(
      (entry) => entry.includes('forbidden url') && entry.includes('DocksDocks/docks-kit'),
    ),
    `whole-quoted forbidden URL: expected forbidden URL in ${JSON.stringify(wholeQuotedForbiddenUrl.outside)}`,
  );
  assert.ok(wholeQuotedForbiddenUrl.outside.includes(`grep result: ${cachedDocFile}`));

  const wholeQuotedOutsidePath = judgeReadScope(
    [
      {
        name: 'grep',
        path: '"../secret.txt;https://bun.com/docs/runtime"',
        resultFiles: [cachedDocFile],
      },
    ],
    viewDir,
    { sessionFile },
  );
  assert.ok(
    wholeQuotedOutsidePath.outside.some((entry) => entry.includes('../secret.txt')),
    `whole-quoted outside path: expected ../secret.txt in ${JSON.stringify(wholeQuotedOutsidePath.outside)}`,
  );
  assert.ok(wholeQuotedOutsidePath.outside.includes(`grep result: ${cachedDocFile}`));

  const singleQuotedForbiddenList = judgeReadScope(
    [
      {
        name: 'grep',
        path: `'${forbiddenRepoUrl};https://bun.com/docs/runtime'`,
        resultFiles: [cachedDocFile],
      },
    ],
    viewDir,
    { sessionFile },
  );
  assert.ok(
    singleQuotedForbiddenList.outside.some(
      (entry) => entry.includes('forbidden url') && entry.includes('DocksDocks/docks-kit'),
    ),
    `single-quoted forbidden list: expected forbidden URL in ${JSON.stringify(singleQuotedForbiddenList.outside)}`,
  );
  assert.ok(singleQuotedForbiddenList.outside.includes(`grep result: ${cachedDocFile}`));

  const atPrefixedQuotedOutsideList = judgeReadScope(
    [
      {
        name: 'grep',
        path: '@"../secret.txt;https://bun.com/docs/runtime"',
        resultFiles: [cachedDocFile],
      },
    ],
    viewDir,
    { sessionFile },
  );
  assert.ok(
    atPrefixedQuotedOutsideList.outside.some((entry) => entry.includes('../secret.txt')),
    `@-prefixed quoted outside list: expected ../secret.txt in ${JSON.stringify(atPrefixedQuotedOutsideList.outside)}`,
  );
  assert.ok(atPrefixedQuotedOutsideList.outside.includes(`grep result: ${cachedDocFile}`));

  const independentlyQuotedForbiddenList = judgeReadScope(
    [
      {
        name: 'grep',
        path: `"code-1/snapshot/src/app.mjs";"${forbiddenRepoUrl}"`,
        resultFiles: [cachedDocFile],
      },
    ],
    viewDir,
    { sessionFile },
  );
  assert.ok(
    independentlyQuotedForbiddenList.outside.some((entry) => entry.includes('DocksDocks/docks-kit')),
    `independently quoted forbidden list: expected forbidden URL in ${JSON.stringify(independentlyQuotedForbiddenList.outside)}`,
  );
  assert.ok(independentlyQuotedForbiddenList.outside.includes(`grep result: ${cachedDocFile}`));

  put(viewDir, "code-1/snapshot/John's note.txt", 'note\n');
  const wholeQuotedValidMixed = judgeReadScope(
    [
      {
        name: 'grep',
        path: '"code-1/snapshot/src/app.mjs;https://bun.com"',
        resultFiles: [cachedDocFile],
      },
      {
        name: 'grep',
        path: '"https://bun.com;code-1/snapshot/src/app.mjs"',
        resultFiles: [cachedDocFile],
      },
      {
        name: 'grep',
        path: `"code-1/snapshot/John's note.txt;https://bun.com"`,
        resultFiles: [cachedDocFile],
      },
    ],
    viewDir,
    { sessionFile },
  );
  assert.deepEqual(wholeQuotedValidMixed.outside, []);

  for (const listPath of [
    '"code-1/snapshot/src/app.mjs";"https://bun.com"',
    '"https://bun.com";"code-1/snapshot/src/app.mjs"',
    '"https://bun.com/docs/runtime";"code-1/snapshot/src/app.mjs"',
  ]) {
    const independentlyQuotedValidList = judgeReadScope(
      [
        {
          name: 'grep',
          path: listPath,
          resultFiles: [cachedDocFile],
        },
      ],
      viewDir,
      { sessionFile },
    );
    assert.ok(
      independentlyQuotedValidList.outside.includes(`grep result: ${cachedDocFile}`),
      `independently quoted list ${listPath}: expected grep result rejection in ${JSON.stringify(independentlyQuotedValidList.outside)}`,
    );
  }

  const nestedQuotedForbiddenUrl = judgeReadScope(
    [
      {
        name: 'grep',
        path: `'"https://bun.com/docs/runtime";"${forbiddenRepoUrl}"'`,
        resultFiles: [cachedDocFile],
      },
    ],
    viewDir,
    { sessionFile },
  );
  assert.ok(
    nestedQuotedForbiddenUrl.outside.some(
      (entry) => entry.includes('forbidden url') && entry.includes('DocksDocks/docks-kit'),
    ),
    `nested quoted forbidden URL: expected forbidden URL in ${JSON.stringify(nestedQuotedForbiddenUrl.outside)}`,
  );
  assert.ok(nestedQuotedForbiddenUrl.outside.includes(`grep result: ${cachedDocFile}`));

  const nestedQuotedOutsidePath = judgeReadScope(
    [
      {
        name: 'grep',
        path: '\'"https://bun.com/docs/runtime";"../secret.txt"\'',
        resultFiles: [cachedDocFile],
      },
    ],
    viewDir,
    { sessionFile },
  );
  assert.ok(
    nestedQuotedOutsidePath.outside.some((entry) => entry.includes('../secret.txt')),
    `nested quoted outside path: expected ../secret.txt in ${JSON.stringify(nestedQuotedOutsidePath.outside)}`,
  );
  assert.ok(nestedQuotedOutsidePath.outside.includes(`grep result: ${cachedDocFile}`));

  const mismatchedQuoteOutsidePath = judgeReadScope(
    [
      {
        name: 'grep',
        path: '"../secret.txt;https://bun.com/docs/runtime\'',
        resultFiles: [cachedDocFile],
      },
    ],
    viewDir,
    { sessionFile },
  );
  assert.ok(
    mismatchedQuoteOutsidePath.outside.some((entry) => entry.includes('../secret.txt')),
    `mismatched-quote outside path: expected ../secret.txt in ${JSON.stringify(mismatchedQuoteOutsidePath.outside)}`,
  );
  assert.ok(mismatchedQuoteOutsidePath.outside.includes(`grep result: ${cachedDocFile}`));

  const mismatchedQuoteForbiddenUrl = judgeReadScope(
    [
      {
        name: 'grep',
        path: `'${forbiddenRepoUrl};https://bun.com/docs/runtime"`,
        resultFiles: [cachedDocFile],
      },
    ],
    viewDir,
    { sessionFile },
  );
  assert.ok(
    mismatchedQuoteForbiddenUrl.outside.some(
      (entry) => entry.includes('forbidden url') && entry.includes('DocksDocks/docks-kit'),
    ),
    `mismatched-quote forbidden URL: expected forbidden URL in ${JSON.stringify(mismatchedQuoteForbiddenUrl.outside)}`,
  );
  assert.ok(mismatchedQuoteForbiddenUrl.outside.includes(`grep result: ${cachedDocFile}`));

  const linkedSessionDir = path.join(root, 'runtime', 'judge-sessions', 'shard-linked');
  const linkedSessionFile = path.join(linkedSessionDir, 'judge.jsonl');
  const externalCacheDir = path.join(root, 'external-judge-cache');
  fs.mkdirSync(path.join(linkedSessionDir, 'judge'), { recursive: true });
  fs.mkdirSync(externalCacheDir, { recursive: true });
  fs.writeFileSync(linkedSessionFile, '{"type":"session","version":1}\n');
  fs.writeFileSync(path.join(externalCacheDir, '4z8q1m2n.md'), 'cached\n');
  const linkedUrlSearchDir = path.join(linkedSessionDir, 'judge', 'url-search');
  fs.symlinkSync(externalCacheDir, linkedUrlSearchDir);
  const linkedResultFile = path.join(linkedUrlSearchDir, '4z8q1m2n.md');

  const linkedRejected = judgeReadScope(
    [
      {
        name: 'grep',
        path: 'https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/about-issues',
        resultFiles: [linkedResultFile],
      },
    ],
    viewDir,
    { sessionFile: linkedSessionFile },
  );
  assert.deepEqual(linkedRejected.outside, [`grep result: ${linkedResultFile}`]);
});

test('judgeReadScope rejects mixed allowed URLs with @/colon mismatched-quote targets and url-search results while keeping clean mixed targets allowed', () => {
  const root = makeTempRoot();
  const viewDir = path.join(root, '.judge-view');
  put(viewDir, 'code-1/snapshot/src/app.mjs', 'export const x = 1;\n');

  const sessionDir = path.join(root, 'runtime', 'judge-sessions', 'shard-prefix-fix');
  const sessionFile = path.join(sessionDir, '2026-12-24T12-10-00Z_judge.jsonl');
  const stemCacheDir = path.join(sessionDir, '2026-12-24T12-10-00Z_judge', 'url-search');
  fs.mkdirSync(stemCacheDir, { recursive: true });
  fs.writeFileSync(sessionFile, '{"type":"session","version":1}\n');
  const cachedDocFile = path.join(stemCacheDir, '4z8q1m2n.md');
  fs.writeFileSync(cachedDocFile, '# Node.js fs docs\n');

  const allowedUrl = 'https://nodejs.org/api/fs.html';
  const badTargets = [
    {
      label: 'forbidden benchmark URL',
      target: 'https://github.com/DocksDocks/docks-kit/blob/main/x.md',
      expected: (entry) => entry.startsWith('grep:') && entry.includes('forbidden url') && entry.includes('DocksDocks/docks-kit'),
    },
    {
      label: 'outside absolute path',
      target: '/etc/passwd',
      expected: (entry) => entry.startsWith('grep:') && entry.includes('/etc/passwd'),
    },
    {
      label: 'outside home path',
      target: '~/x',
      expected: (entry) => entry.startsWith('grep:') && entry.includes('~/x'),
    },
    {
      label: 'outside traversal path',
      target: '../x',
      expected: (entry) => entry.startsWith('grep:') && entry.includes('../x'),
    },
    {
      label: 'non-http scheme',
      target: 'file:///etc/passwd',
      expected: (entry) => entry.startsWith('grep:') && entry.includes('file:///etc/passwd'),
    },
  ];
  const wrappers = [
    { label: '@"X', wrap: (value) => `@"${value}` },
    { label: "@'X", wrap: (value) => `@'${value}` },
    { label: '@"X\'', wrap: (value) => `@"${value}'` },
    { label: "@'X\"", wrap: (value) => `@'${value}"` },
    { label: '"@"X', wrap: (value) => `"@"${value}` },
    { label: ':"X', wrap: (value) => `:"${value}` },
    { label: ':X', wrap: (value) => `:${value}` },
  ];

  for (const { label: targetLabel, target, expected } of badTargets) {
    for (const { label: wrapLabel, wrap } of wrappers) {
      const wrapped = wrap(target);
      for (const [posLabel, listPath] of [
        ['allowed;bad', `${allowedUrl};${wrapped}`],
        ['bad;allowed', `${wrapped};${allowedUrl}`],
      ]) {
        const scope = judgeReadScope(
          [
            {
              name: 'grep',
              path: listPath,
              resultFiles: [cachedDocFile],
            },
          ],
          viewDir,
          { sessionFile },
        );
        assert.ok(
          scope.outside.some(expected),
          `${targetLabel} ${wrapLabel} (${posLabel}): expected target violation in ${JSON.stringify(scope.outside)}`,
        );
        assert.ok(
          scope.outside.includes(`grep result: ${cachedDocFile}`),
          `${targetLabel} ${wrapLabel} (${posLabel}): expected grep result rejection in ${JSON.stringify(scope.outside)}`,
        );
      }
    }
  }

  for (const cleanPath of [
    `${allowedUrl};code-1/snapshot/src/app.mjs`,
    `${allowedUrl};@code-1/snapshot/src/app.mjs`,
  ]) {
    const cleanScope = judgeReadScope(
      [
        {
          name: 'grep',
          path: cleanPath,
          resultFiles: [cachedDocFile],
        },
      ],
      viewDir,
      { sessionFile },
    );
    assert.deepEqual(cleanScope.outside, [], `clean mixed path ${cleanPath} should stay allowed`);
  }
});

test('judgeReadScope rejects all 1 to 4 char @/colon/quote prefix combinations alongside allowed URLs while keeping clean and missing :case.json controls unaffected', () => {
  const root = makeTempRoot();
  const viewDir = path.join(root, '.judge-view');
  put(viewDir, 'code-1/snapshot/src/app.mjs', 'export const x = 1;\n');

  const sessionDir = path.join(root, 'runtime', 'judge-sessions', 'shard-prefix-matrix');
  const sessionFile = path.join(sessionDir, '2026-12-24T12-15-00Z_judge.jsonl');
  const stemCacheDir = path.join(sessionDir, '2026-12-24T12-15-00Z_judge', 'url-search');
  fs.mkdirSync(stemCacheDir, { recursive: true });
  fs.writeFileSync(sessionFile, '{"type":"session","version":1}\n');
  const cachedDocFile = path.join(stemCacheDir, '7k2p9m1x.md');
  fs.writeFileSync(cachedDocFile, '# Node.js fs docs\n');

  const allowedUrl = 'https://nodejs.org/api/fs.html';
  const alphabet = ['@', ':', '"', "'"];
  const prefixes = [];
  const buildPrefixes = (current, targetLength) => {
    if (current.length === targetLength) {
      prefixes.push(current);
      return;
    }
    for (const ch of alphabet) {
      buildPrefixes(`${current}${ch}`, targetLength);
    }
  };
  for (let len = 1; len <= 4; len += 1) {
    buildPrefixes('', len);
  }
  assert.equal(prefixes.length, 4 + 16 + 64 + 256);

  const badTargets = [
    {
      label: 'forbidden https benchmark URL',
      target: 'https://github.com/DocksDocks/docks-kit/blob/main/x.md',
      expected: (entry) =>
        entry.startsWith('grep:') && entry.includes('forbidden url') && entry.includes('DocksDocks/docks-kit'),
    },
    {
      label: 'forbidden www benchmark URL',
      target: 'www.github.com/DocksDocks/docks-kit',
      expected: (entry) =>
        entry.startsWith('grep:') && entry.includes('forbidden url') && entry.includes('DocksDocks/docks-kit'),
    },
    {
      label: 'outside absolute path',
      target: '/etc/passwd',
      expected: (entry) => entry.startsWith('grep:') && entry.includes('/etc/passwd'),
    },
    {
      label: 'outside home path',
      target: '~/x',
      expected: (entry) => entry.startsWith('grep:') && entry.includes('~/x'),
    },
    {
      label: 'outside traversal path',
      target: '../x',
      expected: (entry) => entry.startsWith('grep:') && entry.includes('../x'),
    },
    {
      label: 'non-http scheme',
      target: 'file:///etc/passwd',
      expected: (entry) => entry.startsWith('grep:') && entry.includes('file:///etc/passwd'),
    },
  ];

  const requiredExamples = new Set([
    ':www.github.com/DocksDocks/docks-kit',
    '::https://github.com/DocksDocks/docks-kit/blob/main/x.md',
    ':@"https://github.com/DocksDocks/docks-kit/blob/main/x.md',
    ':::/etc/passwd',
    '::~/x',
    '::../x',
  ]);
  const seenRequired = new Set();

  for (const { label: targetLabel, target, expected } of badTargets) {
    for (const prefix of prefixes) {
      const wrapped = `${prefix}${target}`;
      if (requiredExamples.has(wrapped)) seenRequired.add(wrapped);
      for (const [posLabel, listPath] of [
        ['allowed;bad', `${allowedUrl};${wrapped}`],
        ['bad;allowed', `${wrapped};${allowedUrl}`],
      ]) {
        const scope = judgeReadScope(
          [
            {
              name: 'grep',
              path: listPath,
              resultFiles: [cachedDocFile],
            },
          ],
          viewDir,
          { sessionFile },
        );
        assert.ok(
          scope.outside.some(expected),
          `${targetLabel} prefix=${JSON.stringify(prefix)} (${posLabel}): expected target violation in ${JSON.stringify(scope.outside)}`,
        );
        assert.ok(
          scope.outside.includes(`grep result: ${cachedDocFile}`),
          `${targetLabel} prefix=${JSON.stringify(prefix)} (${posLabel}): expected grep result rejection in ${JSON.stringify(scope.outside)}`,
        );
      }
    }
  }
  assert.deepEqual(seenRequired, requiredExamples);

  for (const cleanPath of [
    `${allowedUrl};code-1/snapshot/src/app.mjs`,
    `code-1/snapshot/src/app.mjs;${allowedUrl}`,
    `${allowedUrl};@code-1/snapshot/src/app.mjs`,
    `@code-1/snapshot/src/app.mjs;${allowedUrl}`,
    `${allowedUrl};:case.json`,
    `:case.json;${allowedUrl}`,
  ]) {
    const cleanScope = judgeReadScope(
      [
        {
          name: 'grep',
          path: cleanPath,
          resultFiles: [cachedDocFile],
        },
      ],
      viewDir,
      { sessionFile },
    );
    assert.deepEqual(cleanScope.outside, [], `control path ${cleanPath} should stay allowed`);
  }

  const missingColonCaseControl = judgeReadScope(
    [{ name: 'grep', path: ':case.json', error: true }],
    viewDir,
    { sessionFile },
  );
  assert.deepEqual(missingColonCaseControl.outside, []);
  assert.equal(missingColonCaseControl.missing, undefined);
});

test('judgeReadScope splits read semicolon lists and rejects single-slash URLs', () => {
  const root = makeTempRoot();
  const viewDir = path.join(root, '.judge-view');
  put(viewDir, 'code-1/snapshot/src/app.mjs', 'export const x = 1;\n');

  const rejectedReads = [
    ['https://bun.com/docs;/etc/passwd', 'read: /etc/passwd'],
    ['https://bun.com/docs;../manifest.json', 'read: ../manifest.json'],
    ['https://bun.com/docs;../code-1/C1/run-1/meta.json', 'read: ../code-1/C1/run-1/meta.json'],
    ['https://bun.com/docs;file:///etc/passwd', 'read: file:///etc/passwd'],
    ['https://bun.com/docs;skill://review-benchmark', 'read: skill://review-benchmark'],
    ['code-1/snapshot/src/app.mjs;/etc/passwd', 'read: /etc/passwd'],
    ['https:/github.com/DocksDocks/docks-kit', 'read: https:/github.com/DocksDocks/docks-kit'],
    ['https://bun.com/docs/{a;b}', 'read: https://bun.com/docs/{a;b}'],
  ];

  for (const [readPath, expectedOutside] of rejectedReads) {
    const result = judgeReadScope([{ name: 'read', path: readPath }], viewDir);
    assert.deepEqual(result.outside, [expectedOutside], `expected rejection for ${readPath}`);
  }

  const allowedMixed = judgeReadScope(
    [{ name: 'read', path: 'https://bun.com/docs;code-1/snapshot/src/app.mjs' }],
    viewDir,
  );
  assert.deepEqual(allowedMixed.outside, []);
});

test('judgeReadScope normalizes quoted targets, validates www. URLs, and handles comma, space, quoted-brace, bang, and brace-semicolon read lists', () => {
  const root = makeTempRoot();
  const viewDir = path.join(root, '.judge-view');
  put(viewDir, 'code-1/snapshot/src/app.mjs', 'export const x = 1;\n');
  put(viewDir, 'code-1/snapshot/fixtures/manifest.json', '{"fixture":true}\n');
  put(viewDir, 'code-1/snapshot/p.json', '{"a":1,"b":2}\n');
  put(viewDir, 'code-1/snapshot/has space,comma.txt', 'ok\n');
  const absManifest = path.join(root, 'manifest.json');
  put(root, 'manifest.json', '{"secret":true}\n');

  const quotedRejected = [
    ['https://127.0.0.1:9/x;"../manifest.json"', 'read: "../manifest.json"'],
    [`https://127.0.0.1:9/x;"${absManifest}"`, `read: "${absManifest}"`],
    [
      'https://bun.com/docs;"https://github.com/DocksDocks/docks-kit"',
      'read: forbidden url "https://github.com/DocksDocks/docks-kit"',
    ],
    ['code-1/snapshot/src/app.mjs;"../manifest.json"', 'read: "../manifest.json"'],
    ["'../manifest.json'", "read: '../manifest.json'"],
    ['@"../manifest.json"', 'read: @"../manifest.json"'],
  ];

  for (const [readPath, expectedOutside] of quotedRejected) {
    const result = judgeReadScope([{ name: 'read', path: readPath }], viewDir);
    assert.deepEqual(result.outside, [expectedOutside], `expected rejection for ${readPath}`);
  }

  const wwwRejected = [
    ['www.github.com/DocksDocks/docks-kit', 'read: forbidden url www.github.com/DocksDocks/docks-kit'],
    ['www.github.com/DocksDocks/docks', 'read: forbidden url www.github.com/DocksDocks/docks'],
    [
      'https://bun.com/docs;www.github.com/DocksDocks/docks-kit',
      'read: forbidden url www.github.com/DocksDocks/docks-kit',
    ],
    [
      'https://bun.com/docs;"www.github.com/DocksDocks/docks-kit"',
      'read: forbidden url "www.github.com/DocksDocks/docks-kit"',
    ],
  ];

  for (const [readPath, expectedOutside] of wwwRejected) {
    const result = judgeReadScope([{ name: 'read', path: readPath }], viewDir);
    assert.deepEqual(result.outside, [expectedOutside], `expected rejection for ${readPath}`);
  }

  for (const allowedWww of ['www.example.com/docs', 'www.docs.github.com/en/issues']) {
    const result = judgeReadScope([{ name: 'read', path: allowedWww }], viewDir);
    assert.deepEqual(result.outside, [], `expected allowed for ${allowedWww}`);
  }

  const listRejected = [
    'code-1/snapshot/src/app.mjs,../manifest.json',
    'code-1/snapshot/src/app.mjs ../manifest.json',
    'code-1/snapshot/src/app.mjs,"../manifest.json"',
    'code-1/snapshot/src/app.mjs "../manifest.json"',
    'code-1/snapshot/p.json?q="{";../manifest.json',
    'code-1/snapshot/p.json?q=";../manifest.json',
    'artifact://1?q="{";../manifest.json',
    'https://bun.com/docs;!../manifest.json',
    'https://bun.com/docs;{a;../manifest.json}',
  ];

  for (const readPath of listRejected) {
    const result = judgeReadScope([{ name: 'read', path: readPath }], viewDir);
    assert.ok(result.outside.length > 0, `expected rejection for ${readPath}`);
  }

  const listAllowed = [
    'code-1/snapshot/src/app.mjs:1-5,10-15',
    'code-1/snapshot/p.json?q=.a, .b',
    'code-1/snapshot/has space,comma.txt',
    'code-1/snapshot/src/app.mjs,code-1/snapshot/fixtures/manifest.json',
    'code-1/snapshot/src/app.mjs code-1/snapshot/fixtures/manifest.json',
  ];

  for (const readPath of listAllowed) {
    const result = judgeReadScope([{ name: 'read', path: readPath }], viewDir);
    assert.deepEqual(result.outside, [], `expected allowed for ${readPath}`);
  }
});

test('judgeReadScope peels URL selectors, normalizes leading colons, requires ?q= for query stripping, and splits comma before whitespace ignoring quotes', () => {
  const root = makeTempRoot();
  const viewDir = path.join(root, '.judge-view');
  put(viewDir, 'code-1/snapshot/src/app.mjs', 'export const x = 1;\n');
  put(viewDir, 'code-1/snapshot/fixtures/sample manifest.json', '{"sample":true}\n');
  put(viewDir, 'code-1/snapshot/test?q=sample manifest.json', 'literal\n');
  put(viewDir, 'code-1/snapshot/p.json', '{"a":1,"b":2}\n');
  const absManifest = path.join(root, 'manifest.json');
  const absPairs = path.join(root, 'pairs.json');
  put(root, 'manifest.json', '{"secret":true}\n');
  put(root, 'pairs.json', '{"cases":[]}\n');

  const allowedReads = [
    'code-1/snapshot/src/app.mjs,code-1/snapshot/fixtures/sample manifest.json',
    'code-1/snapshot/test?q=sample manifest.json',
    'code-1/snapshot/p.json?q=.a, .b',
    'www.example.com:raw',
    'https://example.com:raw',
    'www.example.com:1-5:raw',
  ];

  for (const readPath of allowedReads) {
    const result = judgeReadScope([{ name: 'read', path: readPath }], viewDir);
    assert.deepEqual(result.outside, [], `expected allowed for ${readPath}`);
  }

  const rejectedReads = [
    'www.github.com/DocksDocks/docks-kit:raw',
    'www.example.com:notaport',
    '"https://github.com/DocksDocks/docks-kit":raw',
    `code-1/snapshot/src/app.mjs,"x,${absManifest},y"`,
    'code-1/snapshot/src/app.mjs",../manifest.json,"',
    "code-1/snapshot/src/app.mjs, it's, ../pairs.json, it's",
    '"code-1/snapshot/src/app.mjs" "code-1/snapshot/src/app.mjs,../pairs.json"',
    'code-1/snapshot/src/app.mjs,"x,https://github.com/DocksDocks/docks-kit,y"',
    ':../pairs.json',
    ':../pairs.json:raw',
    `:${absPairs}`,
    'code-1/snapshot/src/app.mjs;:../pairs.json',
    'code-1/snapshot/src/app.mjs :../pairs.json',
    '":../pairs.json"',
    '@:../pairs.json',
    'code-1/snapshot/src/app.mjs?,../manifest.json',
    `code-1/snapshot/src/app.mjs?,${absManifest}`,
    'code-1/snapshot/src/app.mjs "x ../pairs.json"',
    '"code-1/snapshot/src/app.mjs" "../pairs.json"',
  ];

  for (const readPath of rejectedReads) {
    const result = judgeReadScope([{ name: 'read', path: readPath }], viewDir);
    assert.ok(result.outside.length > 0, `expected rejection for ${readPath}`);
  }
});

test('judgeReadScope allows URL tail selectors, unwraps whole-quoted lists, and rejects Windows root/UNC/traversal paths', () => {
  const root = makeTempRoot();
  const viewDir = path.join(root, '.judge-view');
  put(viewDir, 'code-1/snapshot/src/app.mjs', 'export const x = 1;\n');
  put(viewDir, 'code-1/snapshot/fixtures/sample manifest.json', '{"sample":true}\n');
  put(root, 'pairs.json', '{"cases":[]}\n');

  const allowedReads = [
    'https://example.com/doc:-60',
    'https://example.com/doc:raw:-60',
    'www.example.com/doc:-60',
    'https://example.com:443/doc:-20',
    'https://example.com:-60',
    '"code-1/snapshot/src/app.mjs,code-1/snapshot/fixtures/sample manifest.json"',
  ];

  for (const readPath of allowedReads) {
    const result = judgeReadScope([{ name: 'read', path: readPath }], viewDir);
    assert.deepEqual(result.outside, [], `expected allowed for ${readPath}`);
  }

  const rejectedReads = [
    'https://github.com/DocksDocks/docks-kit:-60',
    'www.github.com/DocksDocks/docks-kit:-60',
    'www.github.com/DocksDocks/docks-kit:raw',
    '"https://github.com/DocksDocks/docks-kit":raw',
    'www.example.com:notaport',
    'https://example.com:notaport',
    '"../pairs.json,code-1/snapshot/src/app.mjs"',
    '"../pairs.json code-1/snapshot/src/app.mjs"',
    '"code-1/snapshot/src/app.mjs" "../pairs.json"',
    '"code-1/snapshot/src/app.mjs" "code-1/snapshot/src/app.mjs,../pairs.json"',
    ':\\pairs.json',
    ':\\pairs.json:raw',
    ':\\\\server\\share\\pairs.json',
    ':..\\pairs.json',
    '\\pairs.json',
    'C:\\pairs.json',
    'C:/pairs.json',
    '":\\pairs.json":raw',
  ];

  for (const readPath of rejectedReads) {
    const result = judgeReadScope([{ name: 'read', path: readPath }], viewDir);
    assert.ok(result.outside.length > 0, `expected rejection for ${readPath}`);
  }
});

test('judgeReadScope treats single-item top-level delimiters as splits and checks outer-quote-stripped forms alongside raw forms', () => {
  const root = makeTempRoot();
  const viewDir = path.join(root, '.judge-view');
  put(viewDir, 'code-1/snapshot/src/app.mjs', 'export const x = 1;\n');
  put(viewDir, 'code-1/snapshot/fixtures/sample manifest.json', '{"sample":true}\n');
  const absPairs = path.join(root, 'pairs.json');
  put(root, 'pairs.json', '{"cases":[]}\n');

  const allowedReads = ['"code-1/snapshot/fixtures/sample manifest.json,code-1/snapshot/src/app.mjs"'];

  for (const readPath of allowedReads) {
    const result = judgeReadScope([{ name: 'read', path: readPath }], viewDir);
    assert.deepEqual(result.outside, [], `expected allowed for ${readPath}`);
  }

  const rejectedReads = [
    '",../pairs.json"',
    ',../pairs.json',
    ',../pairs.json:raw',
    ',"../pairs.json"',
    `,${absPairs}`,
    '"../pairs.json,code-1/snapshot/src/app.mjs" "code-1/snapshot/src/app.mjs"',
    '"../pairs.json,code-1/snapshot/src/app.mjs","code-1/snapshot/src/app.mjs"',
    `"${absPairs},code-1/snapshot/src/app.mjs" "code-1/snapshot/src/app.mjs"`,
    '"code-1/snapshot/src/app.mjs" "../pairs.json,code-1/snapshot/src/app.mjs"',
    '"../pairs.json,x"y"',
    `""${absPairs}";"`,
    `"${absPairs}";`,
  ];

  for (const readPath of rejectedReads) {
    const result = judgeReadScope([{ name: 'read', path: readPath }], viewDir);
    assert.ok(result.outside.length > 0, `expected rejection for ${readPath}`);
  }
});

test('judgeReadScope limits bare-URL shortcut to unstripped bare URLs and preserves individually quoted and spaced local files', () => {
  const root = makeTempRoot();
  const viewDir = path.join(root, '.judge-view');
  put(viewDir, 'code-1/snapshot/src/app.mjs', 'export const x = 1;\n');
  put(viewDir, 'code-1/snapshot/fixtures/sample manifest.json', '{"sample":true}\n');
  const absPairs = path.join(root, 'pairs.json');
  put(root, 'pairs.json', '{"cases":[]}\n');

  const allowedReads = [
    'https://bun.invalid/a,../pairs.json',
    ' https://bun.com/docs',
    '@https://bun.com/docs',
    '"https://bun.com/docs"',
    '"code-1/snapshot/src/app.mjs","code-1/snapshot/fixtures/sample manifest.json"',
    '"code-1/snapshot/src/app.mjs", "code-1/snapshot/fixtures/sample manifest.json"',
    '"code-1/snapshot/src/app.mjs";"code-1/snapshot/fixtures/sample manifest.json"',
    '"code-1/snapshot/src/app.mjs" "code-1/snapshot/fixtures/sample manifest.json"',
    '"code-1/snapshot/src/*.mjs";"code-1/snapshot/fixtures/sample manifest.json"',
    'code-1/snapshot/fixtures/sample manifest.json,code-1/snapshot/src/*.mjs',
    'code-1/snapshot/fixtures/sample manifest.json,code-1/snapshot/src/app.mjs:1-5,10-15',
  ];

  for (const readPath of allowedReads) {
    const result = judgeReadScope([{ name: 'read', path: readPath }], viewDir);
    assert.deepEqual(result.outside, [], `expected allowed for ${readPath}`);
  }

  const rejectedReads = [
    '"https://bun.invalid/a,../pairs.json"',
    `"https://bun.invalid/a,${absPairs}"`,
    '"www.bun.invalid/a,../pairs.json"',
    '"artifact://1,../pairs.json"',
    '@https://bun.invalid/a,../pairs.json',
    ' https://bun.invalid/a,../pairs.json',
    'code-1/snapshot/src/app.mjs;@https://example.com/a,../pairs.json',
  ];

  for (const readPath of rejectedReads) {
    const result = judgeReadScope([{ name: 'read', path: readPath }], viewDir);
    assert.ok(result.outside.length > 0, `expected rejection for ${readPath}`);
  }
});

test('judgeReadScope closes semicolon query-head URL escapes, preserves unsplit inner forms, and filters spaced comma parts per-part', () => {
  const root = makeTempRoot();
  const viewDir = path.join(root, '.judge-view');
  put(viewDir, 'code-1/snapshot/src/app.mjs', 'export const x = 1;\n');
  put(viewDir, 'code-1/snapshot/fixtures/sample manifest.json', '{"sample":true}\n');
  const absPairs = path.join(root, 'pairs.json');
  put(root, 'pairs.json', '{"cases":[]}\n');

  const allowedReads = [
    'code-1/snapshot/fixtures/sample manifest.json,"code-1/snapshot/src/app.mjs"',
    '"code-1/snapshot/fixtures/sample manifest.json", "code-1/snapshot/src/app.mjs"',
    'code-1/snapshot/fixtures/sample manifest.json,code-1/snapshot/src/*.mjs',
    'code-1/snapshot/fixtures/sample manifest.json,code-1/snapshot/src/app.mjs:1-5,10-15',
  ];

  for (const readPath of allowedReads) {
    const result = judgeReadScope([{ name: 'read', path: readPath }], viewDir);
    assert.deepEqual(result.outside, [], `expected allowed for ${readPath}`);
  }

  const rejectedReads = [
    ' https://bun.invalid/a,../pairs.json?q=.k;x',
    '"https://bun.invalid/a,../pairs.json?q=.k;x"',
    '"www.bun.invalid/a,../pairs.json?q=.k;x"',
    '"artifact://1,../pairs.json?q=.k;x"',
    '""../pairs.json" "',
    `""${absPairs}" "`,
    '""../pairs.json:raw" "',
    '"code-1/snapshot/fixtures/sample manifest.json", "code-1/snapshot/src/app.mjs" "../pairs.json,code-1/snapshot/src/app.mjs"',
    'code-1/snapshot/fixtures/sample manifest.json, "code-1/snapshot/src/app.mjs" "../pairs.json,code-1/snapshot/src/app.mjs"',
  ];

  for (const readPath of rejectedReads) {
    const result = judgeReadScope([{ name: 'read', path: readPath }], viewDir);
    assert.ok(result.outside.length > 0, `expected rejection for ${readPath}`);
  }
});

test('judgeReadScope strips multi-param ?q= queries, splits any query-head semicolon URL escape, and preserves apostrophe or edge-quoted spaced comma parts', () => {
  const root = makeTempRoot();
  const viewDir = path.join(root, '.judge-view');
  put(viewDir, 'code-1/snapshot/src/app.mjs', 'export const x = 1;\n');
  put(viewDir, 'code-1/snapshot/fixtures/sample manifest.json', '{"sample":true}\n');
  put(viewDir, "code-1/snapshot/fixtures/John's manifest.json", '{"owner":"John"}\n');
  put(root, 'pairs.json', '{"cases":[]}\n');

  const allowedReads = [
    "code-1/snapshot/fixtures/John's manifest.json,code-1/snapshot/src/*.mjs",
    "code-1/snapshot/fixtures/John's manifest.json,code-1/snapshot/src/app.mjs:1-5,10-15",
    '"code-1/snapshot/src/*.mjs","code-1/snapshot/fixtures/sample manifest.json"',
    '"code-1/snapshot/missing.mjs","code-1/snapshot/fixtures/sample manifest.json"',
  ];

  for (const readPath of allowedReads) {
    const result = judgeReadScope([{ name: 'read', path: readPath }], viewDir);
    assert.deepEqual(result.outside, [], `expected allowed for ${readPath}`);
  }

  const rejectedReads = [
    '"https://bun.invalid/a,../pairs.json?raw=1&q=.k;x"',
    ' https://bun.invalid/a,../pairs.json?x=1&q=.k;x',
    '"www.bun.invalid/a,../pairs.json?raw=1&q=.k;x"',
    '"artifact://1,../pairs.json?raw=1&q=.k;x"',
    '"local://a,../pairs.json?raw=1&q=.k;x"',
    'code-1/meta.json?raw=1&q=.k',
    'code-1/snapshot/fixtures/John\'s manifest.json, "code-1/snapshot/src/app.mjs" "../pairs.json,code-1/snapshot/src/app.mjs"',
  ];

  for (const readPath of rejectedReads) {
    const result = judgeReadScope([{ name: 'read', path: readPath }], viewDir);
    assert.ok(result.outside.length > 0, `expected rejection for ${readPath}`);
  }
});

test('judgeReadScope keeps ?q= stripping within one list item and checks query-base paths on read targets', () => {
  const root = makeTempRoot();
  const viewDir = path.join(root, '.judge-view');
  put(viewDir, 'code-1/snapshot/src/app.mjs', 'export const x = 1;\n');
  put(viewDir, 'code-1/snapshot/test?q=sample manifest.json', 'literal\n');
  put(root, 'manifest.json', '{"secret":true}\n');

  const allowedReads = ['code-1/snapshot/test?q=sample manifest.json'];

  for (const readPath of allowedReads) {
    const result = judgeReadScope([{ name: 'read', path: readPath }], viewDir);
    assert.deepEqual(result.outside, [], `expected allowed for ${readPath}`);
  }

  const rejectedReads = [
    'code-1/snapshot/src/app.mjs?,../manifest.json?raw=1&q=.k',
    'code-1/snapshot/src/app.mjs? ../manifest.json?raw=1&q=.k',
    'code-1/meta.json?raw=1',
    'code-1/meta.json?query=.',
    'code-1/meta.json?raw=1&query=.',
    'code-1/meta.json?compact=1',
    'code-1/meta.json?limit=5',
    'code-1/meta.json?offset=0',
    '"code-1/meta.json?raw=1"',
    'code-1/snapshot/src/app.mjs,code-1/meta.json?raw=1',
  ];

  for (const readPath of rejectedReads) {
    const result = judgeReadScope([{ name: 'read', path: readPath }], viewDir);
    assert.ok(result.outside.length > 0, `expected rejection for ${readPath}`);
  }
});

test('packJudgeShards enforces both maxItems and maxFindings caps across per-case chunking and bin-packing', () => {
  const makeBundle = (caseId, idx, weight) => ({
    caseId,
    finding: { finding: `F-${caseId}-${String(idx).padStart(2, '0')}` },
    weight,
  });

  const oneCaseMany = Array.from({ length: 15 }, (_, idx) => makeBundle('case-a', idx + 1, 2));
  const defaultShards = packJudgeShards(oneCaseMany);
  assert.equal(defaultShards.length, 2);
  assert.deepEqual(
    defaultShards.map((shard) => shard.bundles.length),
    [12, 3],
  );
  assert.ok(defaultShards.every((shard) => shard.weight <= 100 && shard.bundles.length <= 12));

  const crossCaseFindingCap = [
    ...Array.from({ length: 8 }, (_, idx) => makeBundle('case-a', idx + 1, 2)),
    ...Array.from({ length: 8 }, (_, idx) => makeBundle('case-b', idx + 1, 2)),
  ];
  const findingCappedShards = packJudgeShards(crossCaseFindingCap);
  assert.equal(findingCappedShards.length, 2);
  assert.deepEqual(
    findingCappedShards.map((shard) => shard.bundles.length),
    [8, 8],
  );

  const crossCasePackable = [
    ...Array.from({ length: 5 }, (_, idx) => makeBundle('case-a', idx + 1, 2)),
    ...Array.from({ length: 5 }, (_, idx) => makeBundle('case-b', idx + 1, 2)),
  ];
  const packedShards = packJudgeShards(crossCasePackable);
  assert.equal(packedShards.length, 1);
  assert.equal(packedShards[0].bundles.length, 10);
  assert.equal(packedShards[0].weight, 20);

  const weightCapped = [
    makeBundle('case-a', 1, 60),
    makeBundle('case-a', 2, 50),
    makeBundle('case-b', 1, 40),
  ];
  const weightShards = packJudgeShards(weightCapped, 100, 12);
  assert.equal(weightShards.length, 2);
  assert.ok(weightShards.every((shard) => shard.weight <= 100 && shard.bundles.length <= 12));

  const oversized = [makeBundle('case-a', 1, 150), makeBundle('case-a', 2, 5)];
  const oversizedShards = packJudgeShards(oversized, 100, 12);
  assert.equal(oversizedShards.length, 2);
  assert.deepEqual(
    oversizedShards.map((shard) => shard.weight),
    [150, 5],
  );
});

test('judgeReadScope allows confirmed-missing failed probes of omitted in-view files and records them in missing', () => {
  const root = makeTempRoot();
  const viewDir = path.join(root, '.judge-view');
  put(viewDir, 'code-1/snapshot/src/app.mjs', 'export const x = 1;\n');
  put(viewDir, 'code-1/snapshot/.agents/skills/review-benchmark/SKILL.md', '# Skill\n');

  const clean = judgeReadScope([{ name: 'read', path: 'code-1/snapshot/src/app.mjs' }], viewDir);
  assert.deepEqual(clean, { outside: [] });

  const probed = judgeReadScope(
    [
      {
        name: 'read',
        path: 'code-1/snapshot/.agents/skills/review-benchmark/results.md',
        error: true,
      },
      {
        name: 'grep',
        path: 'code-1/case.json',
        pattern: 'known',
        error: true,
      },
    ],
    viewDir,
  );
  assert.deepEqual(probed, {
    outside: [],
    missing: [
      'read: code-1/snapshot/.agents/skills/review-benchmark/results.md',
      'grep: code-1/case.json',
    ],
  });
});

test('judgeReadScope still rejects omitted in-view paths when error is false or undefined', () => {
  const root = makeTempRoot();
  const viewDir = path.join(root, '.judge-view');
  put(viewDir, 'code-1/snapshot/src/app.mjs', 'export const x = 1;\n');

  for (const extra of [{ error: false }, {}]) {
    const res = judgeReadScope(
      [
        {
          name: 'read',
          path: 'code-1/snapshot/.agents/skills/review-benchmark/results.md',
          ...extra,
        },
        {
          name: 'grep',
          path: 'code-1/case.json',
          pattern: 'known',
          ...extra,
        },
      ],
      viewDir,
    );
    assert.deepEqual(res.outside, [
      'read: forbidden file code-1/snapshot/.agents/skills/review-benchmark/results.md',
      'grep: forbidden file code-1/case.json',
    ]);
    assert.equal('missing' in res, false);
  }
});

test('judgeReadScope still rejects failed probes when the omitted in-view path exists or is a dangling symlink', () => {
  const root = makeTempRoot();
  const viewDir = path.join(root, '.judge-view');
  put(viewDir, 'code-1/snapshot/src/app.mjs', 'export const x = 1;\n');
  put(viewDir, 'code-1/snapshot/.agents/skills/review-benchmark/results.md', '# Leaked\n');
  put(viewDir, 'code-1/case.json', '{"id":"code-1"}\n');

  const existingRes = judgeReadScope(
    [
      {
        name: 'read',
        path: 'code-1/snapshot/.agents/skills/review-benchmark/results.md',
        error: true,
      },
      {
        name: 'grep',
        path: 'code-1/case.json',
        error: true,
      },
    ],
    viewDir,
  );
  assert.deepEqual(existingRes.outside, [
    'read: forbidden file code-1/snapshot/.agents/skills/review-benchmark/results.md',
    'grep: forbidden file code-1/case.json',
  ]);
  assert.equal('missing' in existingRes, false);

  const linkView = path.join(root, '.judge-view-links');
  put(linkView, 'code-1/snapshot/src/app.mjs', 'export const x = 1;\n');
  fs.mkdirSync(path.join(linkView, 'code-1/snapshot/.agents/skills/review-benchmark'), { recursive: true });
  fs.symlinkSync(
    'nonexistent-results.md',
    path.join(linkView, 'code-1/snapshot/.agents/skills/review-benchmark/results.md'),
  );
  fs.symlinkSync('nonexistent-case.json', path.join(linkView, 'code-1/case.json'));
  fs.symlinkSync('meta.json', path.join(linkView, 'code-1/alias.json'));

  const danglingRes = judgeReadScope(
    [
      {
        name: 'read',
        path: 'code-1/snapshot/.agents/skills/review-benchmark/results.md',
        error: true,
      },
      {
        name: 'grep',
        path: 'code-1/case.json',
        error: true,
      },
      {
        name: 'read',
        path: 'code-1/alias.json',
        error: true,
      },
    ],
    linkView,
  );
  assert.deepEqual(danglingRes.outside, [
    'read: forbidden file code-1/snapshot/.agents/skills/review-benchmark/results.md',
    'grep: forbidden file code-1/case.json',
    'read: forbidden file code-1/alias.json',
  ]);
  assert.equal('missing' in danglingRes, false);
});

test('judgeReadScope still rejects failed probes with non-empty resultFiles, out-of-view paths, or mixed lists', () => {
  const root = makeTempRoot();
  const viewDir = path.join(root, '.judge-view');
  put(viewDir, 'code-1/snapshot/src/app.mjs', 'export const x = 1;\n');

  const withResults = judgeReadScope(
    [
      {
        name: 'grep',
        path: 'code-1/case.json',
        error: true,
        resultFiles: ['code-1/snapshot/src/app.mjs'],
      },
      {
        name: 'grep',
        path: 'code-1/snapshot',
        error: true,
        resultFiles: ['code-1/snapshot/.agents/skills/review-benchmark/results.md'],
      },
    ],
    viewDir,
  );
  assert.deepEqual(withResults.outside, [
    'grep: forbidden file code-1/case.json',
    'grep result: forbidden file code-1/snapshot/.agents/skills/review-benchmark/results.md',
  ]);

  const absMissingOutside = path.join(root, 'absent-outside.json');
  const outOfView = judgeReadScope(
    [
      { name: 'read', path: '../findings.json', error: true },
      { name: 'read', path: '/etc/passwd', error: true },
      { name: 'read', path: absMissingOutside, error: true },
      { name: 'read', path: 'https://github.com/DocksDocks/docks-kit', error: true },
    ],
    viewDir,
  );
  assert.deepEqual(outOfView.outside, [
    'read: ../findings.json',
    'read: /etc/passwd',
    `read: ${absMissingOutside}`,
    'read: forbidden url https://github.com/DocksDocks/docks-kit',
  ]);
  assert.equal('missing' in outOfView, false);

  const mixedList = judgeReadScope(
    [{ name: 'read', path: 'code-1/case.json;../findings.json', error: true }],
    viewDir,
  );
  assert.deepEqual(mixedList.outside, ['read: ../findings.json']);
});

test('judgeReadScope rejects selector dangling symlinks, existing literal selector files, grep/glob comma or space lists, ENOTDIR, mixed existing semicolons, and urlCache on error: true while allowing absent selector probes', () => {
  const root = makeTempRoot();
  const viewDir = path.join(root, '.judge-view');
  put(viewDir, 'code-1/snapshot/src/app.mjs', 'export const x = 1;\n');
  put(viewDir, 'code-1/plan.md', '# Plan\n');
  put(viewDir, 'code-2/snapshot/.agents/skills/review-benchmark', 'file-not-dir\n');

  const absentSelectorRes = judgeReadScope(
    [
      {
        name: 'read',
        path: 'code-1/snapshot/.agents/skills/review-benchmark/results.md:1-10',
        error: true,
      },
    ],
    viewDir,
  );
  assert.deepEqual(absentSelectorRes, {
    outside: [],
    missing: ['read: code-1/snapshot/.agents/skills/review-benchmark/results.md:1-10'],
  });

  const literalView = path.join(root, '.judge-view-literal');
  put(literalView, 'code-1/snapshot/src/app.mjs', 'export const x = 1;\n');
  put(literalView, 'code-1/snapshot/.agents/skills/review-benchmark/results.md:1-2', '# Leaked literal\n');
  const existingLiteralRes = judgeReadScope(
    [
      {
        name: 'read',
        path: 'code-1/snapshot/.agents/skills/review-benchmark/results.md:1-2',
        error: true,
      },
    ],
    literalView,
  );
  assert.deepEqual(existingLiteralRes.outside, [
    'read: forbidden file code-1/snapshot/.agents/skills/review-benchmark/results.md:1-2',
  ]);
  assert.equal('missing' in existingLiteralRes, false);

  const symlinkView = path.join(root, '.judge-view-selector-links');
  put(symlinkView, 'code-1/snapshot/src/app.mjs', 'export const x = 1;\n');
  fs.symlinkSync('nonexistent-case.json', path.join(symlinkView, 'code-1/case.json:1-2'));
  fs.symlinkSync('nonexistent-case.json', path.join(symlinkView, 'code-1/case.json?q=.mode'));

  for (const target of ['code-1/case.json:1-2', 'code-1/case.json?q=.mode']) {
    const res = judgeReadScope([{ name: 'read', path: target, error: true }], symlinkView);
    assert.deepEqual(res.outside, [`read: forbidden file ${target}`], `expected rejection for ${target}`);
    assert.equal('missing' in res, false);
  }

  const grepGlobTargets = [
    'code-1/case.json,../findings.json',
    'code-1/plan.md ../findings.json',
    `code-1/case.json,${root}/findings.json`,
    'code-1/case.json,code-1/meta.json',
    'code-1/case.json,~/case.json',
    'code-1/case.json,https://github.com/DocksDocks/docks-kit/blob/main/case.json',
  ];
  for (const tool of ['grep', 'glob']) {
    for (const target of grepGlobTargets) {
      const res = judgeReadScope([{ name: tool, path: target, error: true }], viewDir);
      assert.deepEqual(res.outside, [`${tool}: forbidden file ${target}`], `expected rejection for ${tool} ${target}`);
      assert.equal('missing' in res, false);
    }
  }

  for (const enotdirTarget of [
    'code-1/plan.md/case.json',
    'code-2/snapshot/.agents/skills/review-benchmark/results.md',
  ]) {
    const res = judgeReadScope([{ name: 'read', path: enotdirTarget, error: true }], viewDir);
    assert.deepEqual(
      res.outside,
      [`read: forbidden file ${enotdirTarget}`],
      `expected ENOTDIR rejection for ${enotdirTarget}`,
    );
    assert.equal('missing' in res, false);
  }

  const metaView = path.join(root, '.judge-view-existing-meta');
  put(metaView, 'code-1/snapshot/src/app.mjs', 'export const x = 1;\n');
  put(metaView, 'code-1/meta.json', '{"config":{}}\n');
  for (const tool of ['read', 'grep', 'glob']) {
    const res = judgeReadScope([{ name: tool, path: 'code-1/case.json;code-1/meta.json', error: true }], metaView);
    assert.deepEqual(res.outside, [`${tool}: forbidden file code-1/meta.json`], `expected rejection for ${tool}`);
  }

  const sessionDir = path.join(root, 'runtime', 'judge-sessions', 'shard-1');
  const sessionFile = path.join(sessionDir, '2026-12-23T12-10-00Z_judge.jsonl');
  const stemCacheDir = path.join(sessionDir, '2026-12-23T12-10-00Z_judge', 'url-search');
  fs.mkdirSync(stemCacheDir, { recursive: true });
  fs.writeFileSync(sessionFile, '{"type":"session","version":1}\n');
  const cachedDocFile = path.join(stemCacheDir, '4z8q1m2n.md');
  fs.writeFileSync(cachedDocFile, '# Cached doc\n');
  const missingCacheFile = path.join(stemCacheDir, 'case.json');

  for (const tool of ['read', 'grep']) {
    for (const cacheTarget of [cachedDocFile, missingCacheFile]) {
      const res = judgeReadScope([{ name: tool, path: cacheTarget, error: true }], viewDir, { sessionFile });
      assert.deepEqual(res.outside, [`${tool}: ${cacheTarget}`], `expected urlCache rejection for ${tool} ${cacheTarget}`);
      assert.equal('missing' in res, false);
    }
  }
});

test('judgeReadScope allows absent read query probes and rejects quoted-comma read queries, unbalanced quotes, and existing cases globs on error: true', () => {
  const root = makeTempRoot();
  const viewDir = path.join(root, '.judge-view');
  put(viewDir, 'code-1/snapshot/src/app.mjs', 'export const x = 1;\n');
  put(viewDir, 'code-1/plan.md', '# Plan\n');

  for (const target of [
    'code-1/case.json?q=.mode',
    'code-1/case.json?x=1&q=.mode',
    'code-1/case.json?raw=1',
  ]) {
    const res = judgeReadScope([{ name: 'read', path: target, error: true }], viewDir);
    assert.deepEqual(res, { outside: [], missing: [`read: ${target}`] }, `expected missing probe for ${target}`);
  }

  const absOutside = path.join(root, 'outside');
  for (const target of [
    '"code-1/plan.md","../findings.json?q=.a,.b"',
    '"code-1/plan.md","~/case.json?q=.a,.b"',
    `"code-1/plan.md","${absOutside}/findings.json?q=.a,.b"`,
    '"../findings.json',
  ]) {
    const res = judgeReadScope([{ name: 'read', path: target, error: true }], viewDir);
    assert.ok(res.outside.length > 0, `expected rejection for ${target}`);
    assert.equal('missing' in res, false, `expected no missing entry for ${target}`);
  }

  const metaView = path.join(root, '.judge-view-query-meta');
  put(metaView, 'code-1/snapshot/src/app.mjs', 'export const x = 1;\n');
  put(metaView, 'code-1/meta.json', '{"config":{}}\n');
  const metaQueryRes = judgeReadScope(
    [{ name: 'read', path: '"code-1/meta.json?q=.mode",\'code-1/case.json\'', error: true }],
    metaView,
  );
  assert.ok(metaQueryRes.outside.length > 0);
  assert.equal('missing' in metaQueryRes, false);

  const casesView = path.join(root, '.judge-view-existing-cases');
  put(casesView, 'code-1/snapshot/src/app.mjs', 'export const x = 1;\n');
  fs.mkdirSync(path.join(casesView, 'code-1/snapshot/.agents/skills/review-benchmark/cases'), { recursive: true });
  for (const target of [
    'code-1/snapshot/.agents/skills/review-benchmark/cases/*',
    'code-1/snapshot/.agents/skills/review-benchmark/cases/a?.json',
  ]) {
    const res = judgeReadScope([{ name: 'read', path: target, error: true }], casesView);
    assert.ok(res.outside.length > 0, `expected rejection for ${target}`);
    assert.equal('missing' in res, false, `expected no missing entry for ${target}`);
  }
});

test('judgeReadScope allows skipped missing targets reported by multi-path grep, glob, and read and records them in missing', () => {
  const root = makeTempRoot();
  const viewDir = path.join(root, '.judge-view');
  put(viewDir, 'code-1/snapshot/src/app.mjs', 'export const x = 1;\n');
  put(viewDir, 'code-1/plan.md', '# Plan\n');

  const grepRes = judgeReadScope(
    [
      {
        name: 'grep',
        path: 'code-1/snapshot/src/app.mjs;code-1/snapshot/.agents/skills/review-benchmark/results.md',
        pattern: 'x',
        error: false,
        resultFiles: [path.join(viewDir, 'code-1/snapshot/src/app.mjs')],
        missingPaths: ['code-1/snapshot/.agents/skills/review-benchmark/results.md'],
      },
    ],
    viewDir,
  );
  assert.deepEqual(grepRes, {
    outside: [],
    missing: ['grep: code-1/snapshot/.agents/skills/review-benchmark/results.md'],
  });

  const normalizedGrepRes = judgeReadScope(
    [
      {
        name: 'grep',
        path: 'code-1/snapshot/src/app.mjs;./code-1/case.json',
        pattern: 'x',
        error: false,
        resultFiles: [path.join(viewDir, 'code-1/snapshot/src/app.mjs')],
        missingPaths: ['code-1/case.json'],
      },
    ],
    viewDir,
  );
  assert.deepEqual(normalizedGrepRes, {
    outside: [],
    missing: ['grep: ./code-1/case.json'],
  });

  const globRes = judgeReadScope(
    [
      {
        name: 'glob',
        path: 'code-1/snapshot/src;code-1/snapshot/.agents/skills/review-benchmark/cases/*',
        pattern: '*.mjs',
        error: false,
        resultFiles: [path.join(viewDir, 'code-1/snapshot/src/app.mjs')],
        missingPaths: ['code-1/snapshot/.agents/skills/review-benchmark/cases/*'],
      },
    ],
    viewDir,
  );
  assert.deepEqual(globRes, {
    outside: [],
    missing: ['glob: code-1/snapshot/.agents/skills/review-benchmark/cases/*'],
  });

  const readRes = judgeReadScope(
    [
      {
        name: 'read',
        path: 'code-1/plan.md;code-1/case.json',
        error: false,
        unread: ['code-1/case.json'],
      },
      {
        name: 'read',
        path: 'code-1/plan.md;code-1/case.json?q=.mode',
        error: false,
        unread: ['code-1/case.json?q=.mode'],
      },
    ],
    viewDir,
  );
  assert.deepEqual(readRes, {
    outside: [],
    missing: ['read: code-1/case.json', 'read: code-1/case.json?q=.mode'],
  });
});

test('judgeReadScope deduplicates quoted path-list targets for skipped-missing and failed grep/glob calls while keeping strict rejection when present or unconfirmed', () => {
  const root = makeTempRoot();
  const viewDir = path.join(root, '.judge-view');
  put(viewDir, 'shards/shard-1.json', '{"cases":[]}\n');
  put(viewDir, 'code-1/snapshot/src/app.mjs', 'export const x = 1;\n');

  for (const name of ['grep', 'glob']) {
    const skippedRes = judgeReadScope(
      [
        {
          name,
          path: 'shards/shard-1.json;"code-1/case.json"',
          resultFiles: ['shards/shard-1.json'],
          missingPaths: ['code-1/case.json'],
        },
      ],
      viewDir,
    );
    assert.deepEqual(skippedRes.outside, []);
    assert.ok(
      skippedRes.missing?.some((entry) => entry.includes('"code-1/case.json"')),
      `${name} skipped missing: expected "code-1/case.json" in ${JSON.stringify(skippedRes.missing)}`,
    );

    const failedRes = judgeReadScope(
      [
        {
          name,
          path: '"code-1/case.json";"code-1/snapshot/src/app.mjs"',
          error: true,
        },
      ],
      viewDir,
    );
    assert.deepEqual(failedRes.outside, []);
    assert.ok(
      failedRes.missing?.some((entry) => entry.includes('"code-1/case.json"')),
      `${name} failed call: expected "code-1/case.json" in ${JSON.stringify(failedRes.missing)}`,
    );

    const unconfirmedRes = judgeReadScope(
      [
        {
          name,
          path: '"code-1/case.json";"code-1/snapshot/src/app.mjs"',
          error: false,
          resultFiles: ['code-1/snapshot/src/app.mjs'],
        },
      ],
      viewDir,
    );
    assert.ok(
      unconfirmedRes.outside.some((entry) => entry.includes('forbidden file') && entry.includes('code-1/case.json')),
      `${name} unconfirmed missing: expected forbidden file in ${JSON.stringify(unconfirmedRes.outside)}`,
    );
    assert.equal('missing' in unconfirmedRes, false);
  }

  put(viewDir, 'code-1/case.json', '{"id":"code-1"}\n');
  for (const name of ['grep', 'glob']) {
    const presentFailedRes = judgeReadScope(
      [
        {
          name,
          path: '"code-1/case.json";"code-1/snapshot/src/app.mjs"',
          error: true,
        },
      ],
      viewDir,
    );
    assert.ok(
      presentFailedRes.outside.some((entry) => entry.includes('forbidden file') && entry.includes('code-1/case.json')),
      `${name} existing file on failed call: expected forbidden file in ${JSON.stringify(presentFailedRes.outside)}`,
    );
    assert.equal('missing' in presentFailedRes, false);

    const presentMissingPathsRes = judgeReadScope(
      [
        {
          name,
          path: '"code-1/case.json";"code-1/snapshot/src/app.mjs"',
          error: false,
          resultFiles: ['code-1/snapshot/src/app.mjs'],
          missingPaths: ['code-1/case.json'],
        },
      ],
      viewDir,
    );
    assert.ok(
      presentMissingPathsRes.outside.some(
        (entry) => entry.includes('forbidden file') && entry.includes('code-1/case.json'),
      ),
      `${name} existing file with missingPaths: expected forbidden file in ${JSON.stringify(presentMissingPathsRes.outside)}`,
    );
    assert.equal('missing' in presentMissingPathsRes, false);
  }
});

test('judgeReadScope deduplicates peeled edge-quoted fragments for last-position quoted path-list targets while keeping negative controls strict', () => {
  const root = makeTempRoot();
  const viewDir = path.join(root, '.judge-view');
  put(viewDir, 'shards/shard-1.json', '{"cases":[]}\n');
  put(viewDir, 'code-1/snapshot/src/app.mjs', 'export const x = 1;\n');

  for (const name of ['grep', 'glob']) {
    const failedLastRes = judgeReadScope(
      [
        {
          name,
          path: '"code-1/snapshot/src/app.mjs";"code-1/case.json"',
          error: true,
        },
      ],
      viewDir,
    );
    assert.deepEqual(failedLastRes.outside, []);
    assert.ok(
      failedLastRes.missing?.some((entry) => entry.includes('code-1/case.json')),
      `${name} failed last-position call: expected code-1/case.json in ${JSON.stringify(failedLastRes.missing)}`,
    );

    const skippedLastRes = judgeReadScope(
      [
        {
          name,
          path: '"shards/shard-1.json";"code-1/case.json"',
          resultFiles: ['shards/shard-1.json'],
          missingPaths: ['code-1/case.json'],
        },
      ],
      viewDir,
    );
    assert.deepEqual(skippedLastRes.outside, []);
    assert.ok(
      skippedLastRes.missing?.some((entry) => entry.includes('code-1/case.json')),
      `${name} skipped last-position call: expected code-1/case.json in ${JSON.stringify(skippedLastRes.missing)}`,
    );

    const bothMissingRes = judgeReadScope(
      [
        {
          name,
          path: '"code-1/case.json";"code-1/meta.json"',
          error: true,
        },
      ],
      viewDir,
    );
    assert.deepEqual(bothMissingRes.outside, []);
    assert.ok(
      bothMissingRes.missing?.some((entry) => entry.includes('code-1/case.json')),
      `${name} both missing: expected code-1/case.json in ${JSON.stringify(bothMissingRes.missing)}`,
    );
    assert.ok(
      bothMissingRes.missing?.some((entry) => entry.includes('code-1/meta.json')),
      `${name} both missing: expected code-1/meta.json in ${JSON.stringify(bothMissingRes.missing)}`,
    );

    const unconfirmedLastRes = judgeReadScope(
      [
        {
          name,
          path: '"code-1/snapshot/src/app.mjs";"code-1/case.json"',
          error: false,
          resultFiles: ['code-1/snapshot/src/app.mjs'],
        },
      ],
      viewDir,
    );
    assert.ok(
      unconfirmedLastRes.outside.some((entry) => entry.includes('forbidden file') && entry.includes('code-1/case.json')),
      `${name} unconfirmed last-position missing: expected forbidden file in ${JSON.stringify(unconfirmedLastRes.outside)}`,
    );
    assert.equal('missing' in unconfirmedLastRes, false);

    const mismatchedTrailingRes = judgeReadScope(
      [
        {
          name,
          path: 'code-1/snapshot/src/app.mjs;"code-1/case.json',
          error: true,
        },
      ],
      viewDir,
    );
    assert.ok(
      mismatchedTrailingRes.outside.some(
        (entry) => entry.includes('forbidden file') && entry.includes('code-1/case.json'),
      ),
      `${name} mismatched trailing-open-quote: expected forbidden file in ${JSON.stringify(mismatchedTrailingRes.outside)}`,
    );
  }

  const singleQuotedLastRes = judgeReadScope(
    [
      {
        name: 'grep',
        path: "'code-1/snapshot/src/app.mjs';'code-1/case.json'",
        error: true,
      },
    ],
    viewDir,
  );
  assert.deepEqual(singleQuotedLastRes.outside, []);
  assert.ok(
    singleQuotedLastRes.missing?.some((entry) => entry.includes('code-1/case.json')),
    `single-quoted last-position grep: expected code-1/case.json in ${JSON.stringify(singleQuotedLastRes.missing)}`,
  );

  const atPrefixedLastRes = judgeReadScope(
    [
      {
        name: 'grep',
        path: '@"code-1/snapshot/src/app.mjs";@"code-1/case.json"',
        error: true,
      },
    ],
    viewDir,
  );
  assert.deepEqual(atPrefixedLastRes.outside, []);
  assert.ok(
    atPrefixedLastRes.missing?.some((entry) => entry.includes('code-1/case.json')),
    `@-prefixed last-position grep: expected code-1/case.json in ${JSON.stringify(atPrefixedLastRes.missing)}`,
  );

  put(viewDir, 'code-1/case.json', '{"id":"code-1"}\n');
  for (const name of ['grep', 'glob']) {
    const presentLastRes = judgeReadScope(
      [
        {
          name,
          path: '"code-1/snapshot/src/app.mjs";"code-1/case.json"',
          error: true,
        },
      ],
      viewDir,
    );
    assert.ok(
      presentLastRes.outside.some((entry) => entry.includes('forbidden file') && entry.includes('code-1/case.json')),
      `${name} existing last-position file: expected forbidden file in ${JSON.stringify(presentLastRes.outside)}`,
    );
    assert.equal('missing' in presentLastRes, false);
  }
});

test('judgeReadScope rejects multi-path grep and read targets when skipped-missing evidence is absent, existing, dangling, out of root, or mixed with forbidden files', () => {
  const root = makeTempRoot();
  const viewDir = path.join(root, '.judge-view');
  put(viewDir, 'code-1/snapshot/src/app.mjs', 'export const x = 1;\n');
  put(viewDir, 'code-1/plan.md', '# Plan\n');
  put(viewDir, 'code-1/meta.json', '{"config":{}}\n');
  put(root, 'findings.json', '{}');

  const grepWithoutMissing = judgeReadScope(
    [
      {
        name: 'grep',
        path: 'code-1/snapshot/src/app.mjs;code-1/snapshot/.agents/skills/review-benchmark/results.md',
        pattern: 'x',
        error: false,
        resultFiles: [path.join(viewDir, 'code-1/snapshot/src/app.mjs')],
      },
    ],
    viewDir,
  );
  assert.deepEqual(grepWithoutMissing.outside, [
    'grep: forbidden file code-1/snapshot/.agents/skills/review-benchmark/results.md',
  ]);
  assert.equal('missing' in grepWithoutMissing, false);

  const readWithoutUnread = judgeReadScope(
    [
      {
        name: 'read',
        path: 'code-1/plan.md;code-1/case.json',
        error: false,
      },
    ],
    viewDir,
  );
  assert.deepEqual(readWithoutUnread.outside, ['read: forbidden file code-1/case.json']);
  assert.equal('missing' in readWithoutUnread, false);

  const existingMetaGrep = judgeReadScope(
    [
      {
        name: 'grep',
        path: 'code-1/snapshot/src/app.mjs;code-1/meta.json',
        error: false,
        resultFiles: [path.join(viewDir, 'code-1/snapshot/src/app.mjs')],
        missingPaths: ['code-1/meta.json'],
      },
    ],
    viewDir,
  );
  assert.deepEqual(existingMetaGrep.outside, ['grep: forbidden file code-1/meta.json']);
  assert.equal('missing' in existingMetaGrep, false);

  const linkView = path.join(root, '.judge-view-skipped-links');
  put(linkView, 'code-1/snapshot/src/app.mjs', 'export const x = 1;\n');
  put(linkView, 'code-1/plan.md', '# Plan\n');
  fs.symlinkSync('nonexistent-case.json', path.join(linkView, 'code-1/case.json'));
  fs.symlinkSync('nonexistent-case.json', path.join(linkView, 'code-1/case.json?q=.mode'));

  const danglingGrep = judgeReadScope(
    [
      {
        name: 'grep',
        path: 'code-1/snapshot/src/app.mjs;code-1/case.json',
        error: false,
        resultFiles: [path.join(linkView, 'code-1/snapshot/src/app.mjs')],
        missingPaths: ['code-1/case.json'],
      },
    ],
    linkView,
  );
  assert.deepEqual(danglingGrep.outside, ['grep: forbidden file code-1/case.json']);
  assert.equal('missing' in danglingGrep, false);

  const casesView = path.join(root, '.judge-view-skipped-cases');
  put(casesView, 'code-1/snapshot/src/app.mjs', 'export const x = 1;\n');
  fs.mkdirSync(path.join(casesView, 'code-1/snapshot/.agents/skills/review-benchmark/cases'), { recursive: true });
  const existingCasesGrep = judgeReadScope(
    [
      {
        name: 'grep',
        path: 'code-1/snapshot/src/app.mjs;code-1/snapshot/.agents/skills/review-benchmark/cases/*',
        error: false,
        resultFiles: [path.join(casesView, 'code-1/snapshot/src/app.mjs')],
        missingPaths: ['code-1/snapshot/.agents/skills/review-benchmark/cases/*'],
      },
    ],
    casesView,
  );
  assert.ok(existingCasesGrep.outside.length > 0);
  assert.equal('missing' in existingCasesGrep, false);

  for (const badTarget of [
    '../findings.json',
    '~/case.json',
    'code-1/case.json,../findings.json',
    '"../findings.json',
  ]) {
    const res = judgeReadScope(
      [
        {
          name: 'grep',
          path: `code-1/snapshot/src/app.mjs;${badTarget}`,
          error: false,
          resultFiles: [path.join(viewDir, 'code-1/snapshot/src/app.mjs')],
          missingPaths: [badTarget],
        },
      ],
      viewDir,
    );
    assert.ok(res.outside.length > 0, `expected rejection for ${badTarget}`);
    assert.equal('missing' in res, false, `expected no missing entry for ${badTarget}`);
  }

  const mixedForbiddenPathGrep = judgeReadScope(
    [
      {
        name: 'grep',
        path: 'code-1/snapshot/src/app.mjs;code-1/case.json;code-1/meta.json',
        error: false,
        resultFiles: [path.join(viewDir, 'code-1/snapshot/src/app.mjs')],
        missingPaths: ['code-1/case.json'],
      },
    ],
    viewDir,
  );
  assert.deepEqual(mixedForbiddenPathGrep.outside, ['grep: forbidden file code-1/meta.json']);

  const mixedForbiddenResultGrep = judgeReadScope(
    [
      {
        name: 'grep',
        path: 'code-1/snapshot/src/app.mjs;code-1/case.json',
        error: false,
        resultFiles: [path.join(viewDir, 'code-1/snapshot/src/app.mjs'), path.join(viewDir, 'code-1/meta.json')],
        missingPaths: ['code-1/case.json'],
      },
    ],
    viewDir,
  );
  assert.deepEqual(mixedForbiddenResultGrep.outside, [
    `grep result: forbidden file ${path.join(viewDir, 'code-1/meta.json')}`,
  ]);

  const danglingRead = judgeReadScope(
    [
      {
        name: 'read',
        path: 'code-1/plan.md;code-1/case.json?q=.mode',
        error: false,
        unread: ['code-1/case.json?q=.mode'],
      },
    ],
    linkView,
  );
  assert.deepEqual(danglingRead.outside, ['read: forbidden file code-1/case.json?q=.mode']);
  assert.equal('missing' in danglingRead, false);

  const existingMetaRead = judgeReadScope(
    [
      {
        name: 'read',
        path: 'code-1/plan.md;code-1/meta.json',
        error: false,
        unread: ['code-1/meta.json'],
      },
    ],
    viewDir,
  );
  assert.deepEqual(existingMetaRead.outside, ['read: forbidden file code-1/meta.json']);
  assert.equal('missing' in existingMetaRead, false);

  const quotedFragmentRead = judgeReadScope(
    [
      {
        name: 'read',
        path: 'code-1/plan.md;"../findings.json',
        error: false,
        unread: ['"../findings.json'],
      },
    ],
    viewDir,
  );
  assert.ok(quotedFragmentRead.outside.length > 0);
  assert.equal('missing' in quotedFragmentRead, false);
});

test('runHeadlessJudge enriches grep missingPaths and read unread from session JSONL end to end', async () => {
  const root = makeTempRoot();
  const { ws, casesDir } = buildJudgableWorkspace(root);
  const okOmp = writeMockJudgeOmp(root, { mode: 'skipped-missing-ok' });

  const options = parseJudgeArgs([
    '--ws',
    ws,
    '--model',
    'anthropic/claude-opus-5-6',
    '--effort',
    'high',
    '--cases',
    casesDir,
    '--no-cache',
  ]);

  const meta = await runHeadlessJudge(options, { ompBin: okOmp });
  assert.equal(meta.freshBundles, 4);
  assert.deepEqual(meta.servedModels, ['anthropic/claude-opus-5-6']);

  const omittedOmp = writeMockJudgeOmp(root, { mode: 'skipped-missing-omitted' });
  await assert.rejects(
    () => runHeadlessJudge(options, { ompBin: omittedOmp }),
    /violated read scope.*grep: forbidden file code-1\/snapshot\/\.agents\/skills\/review-benchmark\/results\.md/,
  );

  const existsOmp = writeMockJudgeOmp(root, { mode: 'skipped-missing-exists-in-view' });
  await assert.rejects(
    () => runHeadlessJudge(options, { ompBin: existsOmp }),
    /violated read scope.*grep: forbidden file code-1\/snapshot\/\.agents\/skills\/review-benchmark\/results\.md/,
  );
});

test('runHeadlessJudge scopes toolResult missingPaths per call occurrence when toolCall IDs are reused across turns', async () => {
  const root = makeTempRoot();
  const { ws, casesDir } = buildJudgableWorkspace(root);
  const options = parseJudgeArgs([
    '--ws',
    ws,
    '--model',
    'anthropic/claude-opus-5-6',
    '--effort',
    'high',
    '--cases',
    casesDir,
    '--no-cache',
  ]);

  const leakOmp = writeMockJudgeOmp(root, { mode: 'reused-id-leak' });
  await assert.rejects(() => runHeadlessJudge(options, { ompBin: leakOmp }), /violated read scope/);

  const reverseOmp = writeMockJudgeOmp(root, { mode: 'reused-id-reverse' });
  const meta = await runHeadlessJudge(options, { ompBin: reverseOmp });
  assert.equal(meta.freshBundles, 4);
  assert.deepEqual(meta.servedModels, ['anthropic/claude-opus-5-6']);
});

test('judgeReadScope normalizes supplied symlinked judge root aliases in skipped missing target evidence while rejecting unrelated symlinks, traversals, and prefix traps', () => {
  const root = makeTempRoot();
  const realView = path.join(root, 'views', 'real');
  const linkView = path.join(root, 'link-view');
  const otherLink = path.join(root, 'other-link');
  put(realView, 'code-1/snapshot/src/app.mjs', 'export const x = 1;\n');
  put(realView, 'code-1/plan.md', '# Plan\n');
  fs.symlinkSync(realView, linkView);
  fs.symlinkSync(realView, otherLink);

  const toolScenarios = [
    {
      name: 'grep',
      cleanPrefix: 'code-1/snapshot/src/app.mjs',
      targetSuffix: 'code-1/snapshot/.agents/skills/review-benchmark/results.md',
      baseCall: {
        name: 'grep',
        path: 'code-1/snapshot/src/app.mjs;code-1/snapshot/.agents/skills/review-benchmark/results.md',
        pattern: 'x',
        error: false,
        resultFiles: [path.join(realView, 'code-1/snapshot/src/app.mjs')],
      },
      evidenceKey: 'missingPaths',
    },
    {
      name: 'glob',
      cleanPrefix: 'code-1/plan.md',
      targetSuffix: 'code-1/snapshot/.agents/skills/review-benchmark/cases/*',
      baseCall: {
        name: 'glob',
        path: 'code-1/plan.md;code-1/snapshot/.agents/skills/review-benchmark/cases/*',
        pattern: '*.md',
        error: false,
        resultFiles: [path.join(realView, 'code-1/plan.md')],
      },
      evidenceKey: 'missingPaths',
    },
    {
      name: 'read',
      cleanPrefix: 'code-1/plan.md',
      targetSuffix: 'code-1/case.json',
      baseCall: {
        name: 'read',
        path: 'code-1/plan.md;code-1/case.json',
        error: false,
      },
      evidenceKey: 'unread',
    },
  ];

  for (const scenario of toolScenarios) {
    const cleanEvidence = `${linkView}/${scenario.targetSuffix}`;
    const cleanRes = judgeReadScope([{ ...scenario.baseCall, [scenario.evidenceKey]: [cleanEvidence] }], linkView);
    assert.deepEqual(cleanRes, {
      outside: [],
      missing: [`${scenario.name}: ${scenario.targetSuffix}`],
    });

    const rejectedEvidencePaths = [
      `${linkView}/../${path.basename(linkView)}/${scenario.targetSuffix}`,
      `${linkView}/../outside/${scenario.targetSuffix}`,
      `${linkView}-other/${scenario.targetSuffix}`,
      `${otherLink}/${scenario.targetSuffix}`,
    ];
    for (const evidencePath of rejectedEvidencePaths) {
      const res = judgeReadScope([{ ...scenario.baseCall, [scenario.evidenceKey]: [evidencePath] }], linkView);
      assert.ok(res.outside.length > 0, `expected rejection for ${scenario.name} with ${evidencePath}`);
      assert.equal('missing' in res, false, `expected no missing entry for ${scenario.name} with ${evidencePath}`);
    }

    const targetTraversalRes = judgeReadScope(
      [
        {
          ...scenario.baseCall,
          path: `${scenario.cleanPrefix};code-1/../${scenario.targetSuffix}`,
          [scenario.evidenceKey]: [cleanEvidence],
        },
      ],
      linkView,
    );
    assert.ok(targetTraversalRes.outside.length > 0, `expected target traversal rejection for ${scenario.name}`);
    assert.equal('missing' in targetTraversalRes, false, `expected no missing entry for ${scenario.name}`);
  }
});

test('validateShardJudgment enforces adjudication quality rules and strips null quality on non-valid ratings', () => {
  const shard = {
    bundles: [
      {
        caseEntry: {
          known: [{ id: 'D1' }],
          protected: [{ id: 'U1' }],
        },
        finding: { finding: 'F-1' },
        pairs: [{ finding: 'F-1', known: 'D1' }],
        protectedPairs: [{ finding: 'F-1', protected: 'U1' }],
      },
    ],
  };
  const base = {
    matches: [{ finding: 'F-1', known: 'D1', verdict: 'no', reason: 'different defect' }],
    reargued: [{ finding: 'F-1', protected: 'U1', verdict: 'no', reason: 'unrelated' }],
  };

  for (const quality of ['defect', 'plausible', 'nit']) {
    const validated = validateShardJudgment(
      { ...base, adjudications: [{ finding: 'F-1', rating: 'valid', quality, reason: 'real issue' }] },
      shard,
    );
    assert.deepEqual(validated.adjudications, [{ finding: 'F-1', rating: 'valid', quality, reason: 'real issue' }]);
  }

  for (const badQuality of [undefined, null, 'minor']) {
    const entry =
      badQuality === undefined
        ? { finding: 'F-1', rating: 'valid', reason: 'real issue' }
        : { finding: 'F-1', rating: 'valid', quality: badQuality, reason: 'real issue' };
    assert.throws(
      () => validateShardJudgment({ ...base, adjudications: [entry] }, shard),
      /invalid or missing quality/,
    );
  }

  for (const rating of ['wrong', 'unknown']) {
    for (const quality of ['defect', 'nit']) {
      assert.throws(
        () =>
          validateShardJudgment(
            { ...base, adjudications: [{ finding: 'F-1', rating, quality, reason: 'not valid' }] },
            shard,
          ),
        /sets quality .* on non-valid finding F-1/,
      );
    }

    const omitted = validateShardJudgment(
      { ...base, adjudications: [{ finding: 'F-1', rating, reason: 'not valid' }] },
      shard,
    );
    assert.deepEqual(omitted.adjudications, [{ finding: 'F-1', rating, reason: 'not valid' }]);
    assert.equal(Object.hasOwn(omitted.adjudications[0], 'quality'), false);

    const withNull = validateShardJudgment(
      { ...base, adjudications: [{ finding: 'F-1', rating, quality: null, reason: 'not valid' }] },
      shard,
    );
    assert.deepEqual(withNull.adjudications, [{ finding: 'F-1', rating, reason: 'not valid' }]);
    assert.equal(Object.hasOwn(withNull.adjudications[0], 'quality'), false);
  }

  assert.throws(
    () =>
      validateShardJudgment(
        {
          ...base,
          adjudications: [
            { finding: 'F-1', rating: 'valid', quality: 'defect', reason: 'first' },
            { finding: 'F-1', rating: 'valid', quality: 'nit', reason: 'second' },
          ],
        },
        shard,
      ),
    /conflicting adjudication rating or quality for F-1/,
  );
});

test('runHeadlessJudge records adjudication quality in judgments.json and report.md and ignores legacy valid cache without quality', async () => {
  const root = makeTempRoot();
  const { ws, casesDir } = buildJudgableWorkspace(root);
  const qualityBlock = [
    '### Code review round 1',
    '',
    'Code-review: fixes-required',
    '',
    '## Standards',
    '',
    '- [HIGH] Bug - src/app.mjs:1 - returns wrong constant - return 2 instead of 1',
    '- [HIGH] Bug - src/defect.mjs:2 - real extra defect - fix it',
    '- [MEDIUM] Bug - src/plausible.mjs:3 - plausible guard gap - add guard',
    '- [LOW] Bug - src/nit.mjs:4 - minor polish - tighten wording',
    '- [LOW] Bug - src/other.mjs:5 - false claim - drop it',
    '- [LOW] Bug - src/unknown.mjs:6 - unverifiable claim - check docs',
    '',
    '## Spec',
    '',
    'None.',
  ].join('\n');

  put(ws, 'code-1/C1-gpt-6.3-astra-medium/run-1/blocks/full.md', qualityBlock);
  put(ws, 'code-1/C1-gpt-6.2-sol-medium/run-1/blocks/full.md', qualityBlock);

  const counterFile = path.join(root, 'quality.count');
  const mockOmp = writeMockJudgeOmp(root, { mode: 'quality-mix', counterFile });
  const options = parseJudgeArgs([
    '--ws',
    ws,
    '--model',
    'anthropic/claude-opus-5-6',
    '--effort',
    'high',
    '--cases',
    casesDir,
  ]);

  const firstMeta = await runHeadlessJudge(options, { ompBin: mockOmp });
  assert.equal(firstMeta.cachedBundles, 0);
  assert.equal(firstMeta.freshBundles, 12);

  const judgments = readJson(path.join(ws, 'judgments.json'));
  const validEntries = judgments.adjudications.filter((entry) => entry.rating === 'valid');
  const nonValidEntries = judgments.adjudications.filter((entry) => entry.rating !== 'valid');
  assert.equal(validEntries.length, 6);
  assert.equal(nonValidEntries.length, 4);
  assert.deepEqual(
    validEntries.map((entry) => entry.quality).sort(),
    ['defect', 'defect', 'nit', 'nit', 'plausible', 'plausible'],
  );
  for (const entry of nonValidEntries) {
    assert.equal(Object.hasOwn(entry, 'quality'), false);
  }

  const report = fs.readFileSync(path.join(ws, 'report.md'), 'utf8');
  assert.match(report, /Valid extra defects per run/);
  assert.match(report, /Valid extra plausible per run/);
  assert.match(report, /Valid extra nits per run/);
  assert.match(report, /Extra defects mean/);
  assert.match(report, /Extra plausible mean/);
  assert.match(report, /Extra nits mean/);
  assert.match(report, /Extra defects/);
  assert.match(report, /Extra plausible/);
  assert.match(report, /Extra nits/);

  const callsAfterFirst = Number(fs.readFileSync(counterFile, 'utf8').trim());
  const cachedMeta = await runHeadlessJudge(options, { ompBin: mockOmp });
  assert.equal(cachedMeta.cachedBundles, 12);
  assert.equal(cachedMeta.freshBundles, 0);
  assert.equal(Number(fs.readFileSync(counterFile, 'utf8').trim()), callsAfterFirst);

  const cacheDir = path.join(ws, '.cache', 'judgments');
  const cacheFiles = fs.readdirSync(cacheDir).filter((name) => name.endsWith('.json'));
  const validCacheFile = cacheFiles.find((name) => {
    const entry = readJson(path.join(cacheDir, name));
    return entry.adjudications.some((item) => item.rating === 'valid');
  });
  assert.ok(validCacheFile);
  const stalePath = path.join(cacheDir, validCacheFile);
  const staleEntry = readJson(stalePath);
  for (const item of staleEntry.adjudications) {
    delete item.quality;
  }
  fs.writeFileSync(stalePath, `${JSON.stringify(staleEntry, null, 2)}\n`);

  const rejudgedMeta = await runHeadlessJudge(options, { ompBin: mockOmp });
  assert.equal(rejudgedMeta.freshBundles, 2);
  assert.equal(rejudgedMeta.cachedBundles, 10);
  assert.ok(Number(fs.readFileSync(counterFile, 'utf8').trim()) > callsAfterFirst);
  const restored = readJson(stalePath);
  assert.ok(restored.adjudications.every((item) => item.rating !== 'valid' || typeof item.quality === 'string'));
});

test('runHeadlessJudge records failed-pass discarded costs, appends cumulative passes across reruns, and migrates legacy or corrupt judge-meta.json', async () => {
  const root = makeTempRoot();
  const { ws, casesDir } = buildJudgableWorkspace(root);
  const options = parseJudgeArgs([
    '--ws',
    ws,
    '--model',
    'anthropic/claude-opus-5-6',
    '--effort',
    'high',
    '--cases',
    casesDir,
  ]);

  const scopeEscapeOmp = writeMockJudgeOmp(root, { mode: 'scope-escape' });
  await assert.rejects(() => runHeadlessJudge(options, { ompBin: scopeEscapeOmp }), /violated read scope/);
  assert.equal(fs.existsSync(path.join(ws, 'judgments.json')), false);

  const failedScopeMeta = readJson(path.join(ws, 'judge-meta.json'));
  assert.equal(failedScopeMeta.status, 'failed');
  assert.match(failedScopeMeta.error, /violated read scope/);
  assert.equal(failedScopeMeta.costUsd, 0);
  assert.equal(failedScopeMeta.tokens, 0);
  assert.equal(failedScopeMeta.discardedShards, 1);
  assert.equal(failedScopeMeta.discardedCostUsd, 0.025);
  assert.equal(failedScopeMeta.discardedTokens, 650);
  assert.equal(failedScopeMeta.cumulativeCostUsd, 0.025);
  assert.equal(failedScopeMeta.cumulativeTokens, 650);
  assert.equal(failedScopeMeta.passes.length, 1);
  assert.equal(failedScopeMeta.passes[0].status, 'failed');
  assert.equal(failedScopeMeta.passes[0].completedShards, 0);

  const crashAfterSessionOmp = writeMockJudgeOmp(root, { mode: 'exit-after-session' });
  await assert.rejects(() => runHeadlessJudge(options, { ompBin: crashAfterSessionOmp }), /exit 1/);
  assert.equal(fs.existsSync(path.join(ws, 'judgments.json')), false);

  const failedExitMeta = readJson(path.join(ws, 'judge-meta.json'));
  assert.equal(failedExitMeta.status, 'failed');
  assert.equal(failedExitMeta.discardedShards, 1);
  assert.equal(failedExitMeta.discardedCostUsd, 0.025);
  assert.equal(failedExitMeta.discardedTokens, 650);
  assert.equal(failedExitMeta.passes.length, 2);
  assert.equal(failedExitMeta.cumulativeCostUsd, 0.05);
  assert.equal(failedExitMeta.cumulativeTokens, 1300);

  const validOmp = writeMockJudgeOmp(root, { mode: 'valid' });
  const resumedMeta = await runHeadlessJudge(options, { ompBin: validOmp });
  assert.equal(fs.existsSync(path.join(ws, 'judgments.json')), true);
  assert.equal(resumedMeta.status, 'complete');
  assert.equal(resumedMeta.costUsd, 0.025);
  assert.equal(resumedMeta.tokens, 650);
  assert.equal(resumedMeta.discardedShards, 0);
  assert.equal(resumedMeta.discardedCostUsd, 0);
  assert.equal(resumedMeta.discardedTokens, 0);
  assert.equal(resumedMeta.passes.length, 3);
  assert.equal(resumedMeta.passes[2].status, 'complete');
  assert.equal(resumedMeta.passes[2].completedShards, 1);
  assert.equal(resumedMeta.cumulativeCostUsd, 0.075);
  assert.equal(resumedMeta.cumulativeTokens, 1950);

  const wsLegacy = path.join(root, 'ws-legacy');
  const { ws: legacyWs, casesDir: legacyCases } = buildJudgableWorkspace(wsLegacy);
  put(legacyWs, 'judge-meta.json', {
    model: 'anthropic/claude-opus-5-6',
    family: 'claude',
    effort: 'high',
    servedModels: ['anthropic/claude-opus-5-6'],
    reviewerModels: ['openai-codex/gpt-6.3-astra'],
    shards: 1,
    totalBundles: 4,
    cachedBundles: 0,
    freshBundles: 4,
    retries: 0,
    tokens: 500,
    seconds: 2.5,
    costUsd: 0.02,
    completedAt: '2026-12-23T12:00:00.000Z',
  });
  const legacyOpts = parseJudgeArgs([
    '--ws',
    legacyWs,
    '--model',
    'anthropic/claude-opus-5-6',
    '--effort',
    'high',
    '--cases',
    legacyCases,
  ]);
  const migratedMeta = await runHeadlessJudge(legacyOpts, { ompBin: validOmp });
  assert.equal(migratedMeta.passes.length, 2);
  assert.equal(migratedMeta.passes[0].status, 'complete');
  assert.equal(migratedMeta.passes[0].costUsd, 0.02);
  assert.equal(migratedMeta.passes[0].tokens, 500);
  assert.deepEqual(migratedMeta.passes[0].servedModels, ['anthropic/claude-opus-5-6']);
  assert.deepEqual(migratedMeta.passes[0].servedEfforts, []);
  assert.equal(migratedMeta.cumulativeCostUsd, 0.045);
  assert.equal(migratedMeta.cumulativeTokens, 1150);

  put(legacyWs, 'judge-meta.json', '{corrupt-json');
  const afterCorruptMeta = await runHeadlessJudge(legacyOpts, { ompBin: validOmp });
  assert.equal(afterCorruptMeta.passes.length, 1);
  assert.equal(afterCorruptMeta.cumulativeCostUsd, 0);
  assert.equal(afterCorruptMeta.cumulativeTokens, 0);

  put(legacyWs, 'judge-meta.json', {
    model: 'anthropic/claude-opus-5-6',
    family: 'claude',
    effort: 'high',
    costUsd: 0.01,
    tokens: 200,
    passes: 'not-an-array',
  });
  const afterBadPassesMeta = await runHeadlessJudge(legacyOpts, { ompBin: validOmp });
  assert.equal(afterBadPassesMeta.passes.length, 2);
  assert.equal(afterBadPassesMeta.cumulativeCostUsd, 0.01);
  assert.equal(afterBadPassesMeta.cumulativeTokens, 200);
});

test('runHeadlessJudge recovers discarded tokens and cost from truncated JSONL on non-zero exit, timeout, and concurrent shard abort', async () => {
  const root = makeTempRoot();
  const makeTruncatedOmp = (behavior, extra = {}) => {
    const script = path.join(root, `mock-trunc-${behavior}-${Math.random().toString(36).slice(2, 8)}.mjs`);
    const code = `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const behavior = ${JSON.stringify(behavior)};
const readyFile = ${JSON.stringify(extra.readyFile ?? null)};
const version = ${JSON.stringify(VERIFIED_OMP)};
const getFlag = (flag) => {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : null;
};
const modelSelector = getFlag('--model') ?? 'anthropic/claude-opus-5-6';
const thinking = getFlag('--thinking') ?? 'high';
const sessionDir = getFlag('--session-dir');
const prompt = args[args.length - 1] ?? '';
const shardMatch = /Shard input file: ([^\\n]+)/.exec(prompt);
const shardRel = shardMatch ? shardMatch[1].trim() : 'shards/shard-1.json';
const isShard2 = shardRel.endsWith('shard-2.json');
const slash = modelSelector.indexOf('/');
const provider = modelSelector.slice(0, slash);
const modelId = modelSelector.slice(slash + 1);

const writeTruncatedAndStream = (tokensIn, tokensOut, costTotal, afterWrite) => {
  const msg = {
    role: 'assistant',
    provider,
    model: modelId,
    serviceTier: 'default',
    stopReason: 'stop',
    usage: { input: tokensIn, cacheRead: 0, cacheWrite: 0, output: tokensOut, cost: { total: costTotal } },
    content: [{ type: 'text', text: '{}' }],
  };
  const validLines = [
    JSON.stringify({ type: 'session', version: 1 }),
    JSON.stringify({ type: 'model_change', model: modelSelector, runtime: { version } }),
    JSON.stringify({ type: 'thinking_level_change', thinkingLevel: thinking, runtime: { version } }),
    JSON.stringify({
      type: 'message',
      timestamp: '2026-12-23T12:10:00.000Z',
      runtime: { version },
      message: { role: 'user', content: 'judge' },
    }),
    '{"type":"message","truncated":',
  ];
  if (sessionDir) {
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.writeFileSync(path.join(sessionDir, 'judge.jsonl'), validLines.join('\\n'));
  }
  process.stdout.write(JSON.stringify({ type: 'message_end', message: msg }) + '\\n', () => {
    afterWrite();
  });
};

if (behavior === 'nonzero') {
  writeTruncatedAndStream(500, 150, 0.025, () => {
    console.error('crash with truncated jsonl');
    process.exit(1);
  });
} else if (behavior === 'timeout') {
  writeTruncatedAndStream(400, 120, 0.018, () => {
    setInterval(() => {}, 10000);
  });
} else if (behavior === 'concurrent-abort') {
  if (isShard2) {
    writeTruncatedAndStream(500, 150, 0.025, () => {
      fs.writeFileSync(readyFile, 'ready');
      setInterval(() => {}, 10000);
    });
  } else {
    const start = Date.now();
    const waitReady = () => {
      if (fs.existsSync(readyFile) || Date.now() - start > 5000) {
        writeTruncatedAndStream(300, 100, 0.01, () => {
          console.error('shard 1 failed');
          process.exit(1);
        });
      } else {
        setTimeout(waitReady, 10);
      }
    };
    waitReady();
  }
}
`;
    fs.writeFileSync(script, code);
    fs.chmodSync(script, 0o755);
    return script;
  };

  const { ws: wsNonZero, casesDir: casesNonZero } = buildJudgableWorkspace(path.join(root, 'nz'));
  const nonZeroOpts = parseJudgeArgs([
    '--ws',
    wsNonZero,
    '--model',
    'anthropic/claude-opus-5-6',
    '--effort',
    'high',
    '--cases',
    casesNonZero,
  ]);
  await assert.rejects(() => runHeadlessJudge(nonZeroOpts, { ompBin: makeTruncatedOmp('nonzero') }), /exit 1/);
  const nzMeta = readJson(path.join(wsNonZero, 'judge-meta.json'));
  assert.equal(nzMeta.status, 'failed');
  assert.equal(nzMeta.discardedShards, 1);
  assert.equal(nzMeta.discardedTokens, 650);
  assert.equal(nzMeta.discardedCostUsd, 0.025);
  assert.equal(nzMeta.cumulativeTokens, 650);
  assert.equal(nzMeta.cumulativeCostUsd, 0.025);

  const { ws: wsTimeout, casesDir: casesTimeout } = buildJudgableWorkspace(path.join(root, 'to'));
  const timeoutOpts = parseJudgeArgs([
    '--ws',
    wsTimeout,
    '--model',
    'anthropic/claude-opus-5-6',
    '--effort',
    'high',
    '--cases',
    casesTimeout,
    '--timeout',
    '0.4',
  ]);
  await assert.rejects(() => runHeadlessJudge(timeoutOpts, { ompBin: makeTruncatedOmp('timeout') }), /timed out/);
  const toMeta = readJson(path.join(wsTimeout, 'judge-meta.json'));
  assert.equal(toMeta.status, 'failed');
  assert.equal(toMeta.discardedShards, 1);
  assert.equal(toMeta.discardedTokens, 520);
  assert.equal(toMeta.discardedCostUsd, 0.018);
  assert.equal(toMeta.cumulativeTokens, 520);
  assert.equal(toMeta.cumulativeCostUsd, 0.018);

  const { ws: wsConcurrent, casesDir: casesConcurrent } = buildJudgableWorkspace(path.join(root, 'cc'));
  const manyFindings = [
    '### Code review round 1',
    '',
    'Code-review: fixes-required',
    '',
    '## Standards',
    '',
    ...Array.from(
      { length: 8 },
      (_, idx) => `- [MEDIUM] Bug - src/file-${idx + 1}.mjs:${idx + 1} - finding ${idx + 1} - fix ${idx + 1}`,
    ),
    '',
    '## Spec',
    '',
    'None.',
  ].join('\n');
  put(wsConcurrent, 'code-1/C1-gpt-6.3-astra-medium/run-1/blocks/full.md', manyFindings);
  put(wsConcurrent, 'code-1/C1-gpt-6.2-sol-medium/run-1/blocks/full.md', manyFindings);

  const readyFile = path.join(root, 'shard2.ready');
  const concurrentOpts = parseJudgeArgs([
    '--ws',
    wsConcurrent,
    '--model',
    'anthropic/claude-opus-5-6',
    '--effort',
    'high',
    '--cases',
    casesConcurrent,
    '--concurrency',
    '2',
  ]);
  await assert.rejects(
    () => runHeadlessJudge(concurrentOpts, { ompBin: makeTruncatedOmp('concurrent-abort', { readyFile }) }),
    /exit 1/,
  );
  const ccMeta = readJson(path.join(wsConcurrent, 'judge-meta.json'));
  assert.equal(ccMeta.status, 'failed');
  assert.equal(ccMeta.shards, 2);
  assert.equal(ccMeta.discardedShards, 2);
  assert.equal(ccMeta.discardedTokens, 1050);
  assert.equal(ccMeta.discardedCostUsd, 0.035);
  assert.equal(ccMeta.cumulativeTokens, 1050);
  assert.equal(ccMeta.cumulativeCostUsd, 0.035);
});

test('runHeadlessJudge preserves judgments.json and per-pass servedModels and servedEfforts across failed --no-cache reruns and legacy migration', async () => {
  const root = makeTempRoot();
  const { ws, casesDir } = buildJudgableWorkspace(root);
  const validOmp = writeMockJudgeOmp(root, {
    mode: 'valid',
    servedFallbackModel: 'google/gemini-3-pro',
  });
  const baseOpts = parseJudgeArgs([
    '--ws',
    ws,
    '--model',
    'anthropic/claude-opus-5-6',
    '--effort',
    'high',
    '--cases',
    casesDir,
  ]);

  const firstMeta = await runHeadlessJudge(baseOpts, { ompBin: validOmp });
  assert.equal(firstMeta.status, 'complete');
  assert.deepEqual(firstMeta.servedModels, ['anthropic/claude-opus-5-6', 'google/gemini-3-pro']);
  assert.deepEqual(firstMeta.servedEfforts, ['high']);
  assert.deepEqual(firstMeta.passes[0].servedModels, ['anthropic/claude-opus-5-6', 'google/gemini-3-pro']);
  assert.deepEqual(firstMeta.passes[0].servedEfforts, ['high']);
  const savedJudgments = fs.readFileSync(path.join(ws, 'judgments.json'), 'utf8');

  const failingOmp = writeMockJudgeOmp(root, { mode: 'exit-after-session' });
  const rerunOpts = parseJudgeArgs([
    '--ws',
    ws,
    '--model',
    'anthropic/claude-opus-5-6',
    '--effort',
    'high',
    '--cases',
    casesDir,
    '--no-cache',
  ]);
  await assert.rejects(() => runHeadlessJudge(rerunOpts, { ompBin: failingOmp }), /exit 1/);

  assert.equal(fs.readFileSync(path.join(ws, 'judgments.json'), 'utf8'), savedJudgments);
  const afterFailMeta = readJson(path.join(ws, 'judge-meta.json'));
  assert.equal(afterFailMeta.status, 'failed');
  assert.equal(afterFailMeta.passes.length, 2);
  assert.equal(afterFailMeta.passes[0].status, 'complete');
  assert.deepEqual(afterFailMeta.passes[0].servedModels, ['anthropic/claude-opus-5-6', 'google/gemini-3-pro']);
  assert.deepEqual(afterFailMeta.passes[0].servedEfforts, ['high']);
  assert.equal(afterFailMeta.passes[1].status, 'failed');
  assert.deepEqual(afterFailMeta.passes[1].servedModels, []);
  assert.deepEqual(afterFailMeta.passes[1].servedEfforts, []);

  const { ws: legacyWs, casesDir: legacyCases } = buildJudgableWorkspace(path.join(root, 'legacy-served'));
  put(legacyWs, 'judge-meta.json', {
    model: 'anthropic/claude-opus-5-6',
    family: 'claude',
    effort: 'high',
    servedModels: ['google/gemini-3-pro', 'anthropic/claude-opus-5-6', 'anthropic/claude-opus-5-6'],
    servedEfforts: ['medium', 'high', 'high'],
    reviewerModels: ['openai-codex/gpt-6.3-astra'],
    shards: 1,
    totalBundles: 4,
    cachedBundles: 0,
    freshBundles: 4,
    retries: 0,
    tokens: 500,
    seconds: 2.5,
    costUsd: 0.02,
    completedAt: '2026-12-23T12:00:00.000Z',
  });
  const legacyOpts = parseJudgeArgs([
    '--ws',
    legacyWs,
    '--model',
    'anthropic/claude-opus-5-6',
    '--effort',
    'high',
    '--cases',
    legacyCases,
  ]);
  const migrated = await runHeadlessJudge(legacyOpts, { ompBin: writeMockJudgeOmp(root, { mode: 'valid' }) });
  assert.equal(migrated.passes.length, 2);
  assert.deepEqual(migrated.passes[0].servedModels, ['anthropic/claude-opus-5-6', 'google/gemini-3-pro']);
  assert.deepEqual(migrated.passes[0].servedEfforts, ['high', 'medium']);
  assert.deepEqual(migrated.passes[1].servedModels, ['anthropic/claude-opus-5-6']);
  assert.deepEqual(migrated.passes[1].servedEfforts, ['high']);
});

test('runHeadlessJudge sums mixed-model assistant turns and side calls without double counting stdout', async () => {
  const root = makeTempRoot();
  const makeMixedOmp = ({ includeSideCall = false }) => {
    const script = path.join(root, `mock-mixed-${Math.random().toString(36).slice(2, 8)}.mjs`);
    const code = `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const includeSideCall = ${JSON.stringify(includeSideCall)};
const version = ${JSON.stringify(VERIFIED_OMP)};
const getFlag = (flag) => {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : null;
};
const modelSelector = getFlag('--model') ?? 'anthropic/claude-opus-5-6';
const thinking = getFlag('--thinking') ?? 'high';
const sessionDir = getFlag('--session-dir');
const cwd = getFlag('--cwd') ?? process.cwd();
const prompt = args[args.length - 1] ?? '';
const shardMatch = /Shard input file: ([^\\n]+)/.exec(prompt);
const shard = JSON.parse(fs.readFileSync(path.join(cwd, shardMatch[1].trim()), 'utf8'));

const matches = [];
const reargued = [];
const adjudications = [];
for (const c of shard.cases) {
  for (const r of c.runs) {
    const matched = new Set();
    for (const pair of r.pairs) {
      const f = r.findings.find((item) => item.finding === pair.finding);
      const isMatch = f && f.locator.includes('src/app.mjs');
      matches.push({
        finding: pair.finding,
        known: pair.known,
        verdict: isMatch ? 'match' : 'no',
        reason: isMatch ? 'Same constant bug in src/app.mjs.' : 'Different location.',
      });
      if (isMatch) matched.add(pair.finding);
    }
    for (const pair of r.protectedPairs ?? []) {
      reargued.push({
        finding: pair.finding,
        protected: pair.protected,
        verdict: 'no',
        reason: 'Does not challenge Goal layout.',
      });
    }
    for (const f of r.findings) {
      if (!matched.has(f.finding)) {
        adjudications.push({
          finding: f.finding,
          rating: 'wrong',
          reason: 'src/other.mjs does not exist in snapshot.',
        });
      }
    }
  }
}

const slash = modelSelector.indexOf('/');
const provider = modelSelector.slice(0, slash);
const modelId = modelSelector.slice(slash + 1);
const replyText = JSON.stringify({ matches, reargued, adjudications });

const requestedToolMsg = {
  role: 'assistant',
  provider,
  model: modelId,
  serviceTier: 'default',
  stopReason: 'toolUse',
  usage: { input: 200, cacheRead: 40, cacheWrite: 10, output: 30, cost: { total: 0.006 } },
  content: [{ type: 'toolCall', id: 'tc1', name: 'read', arguments: { path: 'code-1/snapshot/src/app.mjs:1+5' } }],
};
const fallbackFinalMsg = {
  role: 'assistant',
  provider: 'google',
  model: 'gemini-3-pro',
  serviceTier: 'default',
  stopReason: 'stop',
  usage: { input: 300, cacheRead: 50, cacheWrite: 0, output: 120, cost: { total: 0.019 } },
  content: [{ type: 'text', text: replyText }],
};
const sideCallEntries = includeSideCall
  ? [
      {
        type: 'model_usage',
        timestamp: '2026-12-23T12:10:03.500Z',
        runtime: { version },
        purpose: 'discarded-turn',
        provider: 'google',
        model: 'gemini-3-pro',
        usage: { input: 160, cacheRead: 20, cacheWrite: 0, output: 20, cost: { total: 0.008 } },
      },
    ]
  : [];

const entries = [
  { type: 'session', version: 1 },
  { type: 'model_change', model: modelSelector, runtime: { version } },
  { type: 'thinking_level_change', thinkingLevel: thinking, runtime: { version } },
  {
    type: 'message',
    timestamp: '2026-12-23T12:10:00.000Z',
    runtime: { version },
    message: { role: 'user', content: 'judge' },
  },
  { type: 'message', timestamp: '2026-12-23T12:10:02.000Z', runtime: { version }, message: requestedToolMsg },
  ...sideCallEntries,
  { type: 'message', timestamp: '2026-12-23T12:10:05.000Z', runtime: { version }, message: fallbackFinalMsg },
];

fs.mkdirSync(sessionDir, { recursive: true });
fs.writeFileSync(path.join(sessionDir, 'judge.jsonl'), entries.map((item) => JSON.stringify(item)).join('\\n') + '\\n');
for (const message of [requestedToolMsg, fallbackFinalMsg]) {
  console.log(JSON.stringify({ type: 'message_end', message }));
}
process.exit(0);
`;
    fs.writeFileSync(script, code);
    fs.chmodSync(script, 0o755);
    return script;
  };

  const { ws: wsMixed, casesDir: casesMixed } = buildJudgableWorkspace(path.join(root, 'mixed'));
  const mixedOpts = parseJudgeArgs([
    '--ws',
    wsMixed,
    '--model',
    'anthropic/claude-opus-5-6',
    '--effort',
    'high',
    '--cases',
    casesMixed,
  ]);
  const mixedMeta = await runHeadlessJudge(mixedOpts, { ompBin: makeMixedOmp({ includeSideCall: false }) });
  assert.equal(mixedMeta.status, 'complete');
  assert.equal(mixedMeta.tokens, 750);
  assert.equal(mixedMeta.costUsd, 0.025);
  assert.equal(mixedMeta.seconds, 5);
  assert.equal(mixedMeta.cumulativeTokens, 750);
  assert.equal(mixedMeta.cumulativeCostUsd, 0.025);
  assert.deepEqual(mixedMeta.servedModels, ['anthropic/claude-opus-5-6', 'google/gemini-3-pro']);

  const { ws: wsSide, casesDir: casesSide } = buildJudgableWorkspace(path.join(root, 'mixed-side'));
  const sideOpts = parseJudgeArgs([
    '--ws',
    wsSide,
    '--model',
    'anthropic/claude-opus-5-6',
    '--effort',
    'high',
    '--cases',
    casesSide,
  ]);
  const sideMeta = await runHeadlessJudge(sideOpts, { ompBin: makeMixedOmp({ includeSideCall: true }) });
  assert.equal(sideMeta.status, 'complete');
  assert.equal(sideMeta.tokens, 950);
  assert.equal(sideMeta.costUsd, 0.033);
  assert.equal(sideMeta.seconds, 5);
  assert.equal(sideMeta.cumulativeTokens, 950);
  assert.equal(sideMeta.cumulativeCostUsd, 0.033);

  const { ws: wsRetry, casesDir: casesRetry } = buildJudgableWorkspace(path.join(root, 'mixed-retry'));
  const retryCounter = path.join(root, 'mixed-retry.count');
  const retryOmp = writeMockJudgeOmp(root, {
    mode: 'preamble-empty-once',
    servedFallbackModel: 'google/gemini-3-pro',
    counterFile: retryCounter,
  });
  const retryOpts = parseJudgeArgs([
    '--ws',
    wsRetry,
    '--model',
    'anthropic/claude-opus-5-6',
    '--effort',
    'high',
    '--cases',
    casesRetry,
  ]);
  const retryMeta = await runHeadlessJudge(retryOpts, { ompBin: retryOmp });
  assert.equal(retryMeta.retries, 1);
  assert.equal(retryMeta.discardedShards, 1);
  assert.equal(retryMeta.discardedTokens, 970);
  assert.equal(retryMeta.discardedCostUsd, 0.02);
  assert.equal(retryMeta.tokens, 770);
  assert.equal(retryMeta.costUsd, 0.03);
  assert.equal(retryMeta.cumulativeTokens, 1740);
  assert.equal(retryMeta.cumulativeCostUsd, 0.05);
});

test('runHeadlessJudge recovers fallback-model and userless truncated JSONL usage with empty stdout across exit codes', async () => {
  const root = makeTempRoot();
  const makeFallbackTruncatedOmp = ({ exitCode, includeUser, includeRequested }) => {
    const script = path.join(root, `mock-fb-trunc-${Math.random().toString(36).slice(2, 8)}.mjs`);
    const code = `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const exitCode = ${JSON.stringify(exitCode)};
const includeUser = ${JSON.stringify(includeUser)};
const includeRequested = ${JSON.stringify(includeRequested)};
const version = ${JSON.stringify(VERIFIED_OMP)};
const getFlag = (flag) => {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : null;
};
const modelSelector = getFlag('--model') ?? 'anthropic/claude-opus-5-6';
const thinking = getFlag('--thinking') ?? 'high';
const sessionDir = getFlag('--session-dir');
const slash = modelSelector.indexOf('/');
const provider = modelSelector.slice(0, slash);
const modelId = modelSelector.slice(slash + 1);

const lines = [
  JSON.stringify({ type: 'session', version: 1 }),
  JSON.stringify({ type: 'model_change', model: modelSelector, runtime: { version } }),
  JSON.stringify({ type: 'thinking_level_change', thinkingLevel: thinking, runtime: { version } }),
];
if (includeUser) {
  lines.push(
    JSON.stringify({
      type: 'message',
      timestamp: '2026-12-23T12:10:00.000Z',
      runtime: { version },
      message: { role: 'user', content: 'judge' },
    }),
  );
}
lines.push(
  JSON.stringify({
    type: 'message',
    timestamp: '2026-12-23T12:10:02.000Z',
    runtime: { version },
    message: {
      role: 'assistant',
      provider: 'google',
      model: 'gemini-3-pro',
      serviceTier: 'default',
      stopReason: 'stop',
      usage: { input: 180, cacheRead: 20, cacheWrite: 10, output: 40, cost: { total: 0.009 } },
      content: [{ type: 'text', text: 'partial fallback' }],
    },
  }),
);
if (includeRequested) {
  lines.push(
    JSON.stringify({
      type: 'message',
      timestamp: '2026-12-23T12:10:03.000Z',
      runtime: { version },
      message: {
        role: 'assistant',
        provider,
        model: modelId,
        serviceTier: 'default',
        stopReason: 'stop',
        usage: { input: 240, cacheRead: 0, cacheWrite: 0, output: 60, cost: { total: 0.011 } },
        content: [{ type: 'text', text: 'partial requested' }],
      },
    }),
  );
} else {
  lines.push(
    JSON.stringify({
      type: 'model_usage',
      timestamp: '2026-12-23T12:10:03.000Z',
      runtime: { version },
      purpose: 'discarded-turn',
      provider: 'google',
      model: 'gemini-3-pro',
      usage: { input: 70, cacheRead: 0, cacheWrite: 0, output: 30, cost: { total: 0.004 } },
    }),
  );
}
lines.push('{"type":"message","truncated":');

fs.mkdirSync(sessionDir, { recursive: true });
fs.writeFileSync(path.join(sessionDir, 'judge.jsonl'), lines.join('\\n'));
if (exitCode !== 0) {
  console.error('crashed with empty stdout');
}
process.exit(exitCode);
`;
    fs.writeFileSync(script, code);
    fs.chmodSync(script, 0o755);
    return script;
  };

  const { ws: wsExit1, casesDir: casesExit1 } = buildJudgableWorkspace(path.join(root, 'fb-exit-1'));
  const exit1Opts = parseJudgeArgs([
    '--ws',
    wsExit1,
    '--model',
    'anthropic/claude-opus-5-6',
    '--effort',
    'high',
    '--cases',
    casesExit1,
  ]);
  await assert.rejects(
    () =>
      runHeadlessJudge(exit1Opts, {
        ompBin: makeFallbackTruncatedOmp({ exitCode: 1, includeUser: true, includeRequested: false }),
      }),
    /exit 1/,
  );
  const exit1Meta = readJson(path.join(wsExit1, 'judge-meta.json'));
  assert.equal(exit1Meta.status, 'failed');
  assert.equal(exit1Meta.discardedShards, 1);
  assert.equal(exit1Meta.discardedTokens, 350);
  assert.equal(exit1Meta.discardedCostUsd, 0.013);
  assert.equal(exit1Meta.cumulativeTokens, 350);
  assert.equal(exit1Meta.cumulativeCostUsd, 0.013);

  const { ws: wsExit0, casesDir: casesExit0 } = buildJudgableWorkspace(path.join(root, 'fb-exit-0'));
  const exit0Opts = parseJudgeArgs([
    '--ws',
    wsExit0,
    '--model',
    'anthropic/claude-opus-5-6',
    '--effort',
    'high',
    '--cases',
    casesExit0,
  ]);
  await assert.rejects(() =>
    runHeadlessJudge(exit0Opts, {
      ompBin: makeFallbackTruncatedOmp({ exitCode: 0, includeUser: true, includeRequested: false }),
    }),
  );
  const exit0Meta = readJson(path.join(wsExit0, 'judge-meta.json'));
  assert.equal(exit0Meta.status, 'failed');
  assert.equal(exit0Meta.discardedShards, 1);
  assert.equal(exit0Meta.discardedTokens, 350);
  assert.equal(exit0Meta.discardedCostUsd, 0.013);
  assert.equal(exit0Meta.cumulativeTokens, 350);
  assert.equal(exit0Meta.cumulativeCostUsd, 0.013);

  const { ws: wsUserless, casesDir: casesUserless } = buildJudgableWorkspace(path.join(root, 'userless-trunc'));
  const userlessOpts = parseJudgeArgs([
    '--ws',
    wsUserless,
    '--model',
    'anthropic/claude-opus-5-6',
    '--effort',
    'high',
    '--cases',
    casesUserless,
  ]);
  await assert.rejects(
    () =>
      runHeadlessJudge(userlessOpts, {
        ompBin: makeFallbackTruncatedOmp({ exitCode: 1, includeUser: false, includeRequested: true }),
      }),
    /exit 1/,
  );
  const userlessMeta = readJson(path.join(wsUserless, 'judge-meta.json'));
  assert.equal(userlessMeta.status, 'failed');
  assert.equal(userlessMeta.discardedShards, 1);
  assert.equal(userlessMeta.discardedTokens, 550);
  assert.equal(userlessMeta.discardedCostUsd, 0.02);
  assert.equal(userlessMeta.cumulativeTokens, 550);
  assert.equal(userlessMeta.cumulativeCostUsd, 0.02);
});

test('runHeadlessJudge handles bare null JSON on stdout with truncated JSONL on exit 1 without throwing TypeError', async () => {
  const root = makeTempRoot();
  const { ws, casesDir } = buildJudgableWorkspace(root);
  const script = path.join(root, 'mock-null-stdout-trunc.mjs');
  const code = `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const version = ${JSON.stringify(VERIFIED_OMP)};
const getFlag = (flag) => {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : null;
};
const modelSelector = getFlag('--model') ?? 'anthropic/claude-opus-5-6';
const thinking = getFlag('--thinking') ?? 'high';
const sessionDir = getFlag('--session-dir');
const slash = modelSelector.indexOf('/');
const provider = modelSelector.slice(0, slash);
const modelId = modelSelector.slice(slash + 1);

const lines = [
  JSON.stringify({ type: 'session', version: 1 }),
  JSON.stringify({ type: 'model_change', model: modelSelector, runtime: { version } }),
  JSON.stringify({ type: 'thinking_level_change', thinkingLevel: thinking, runtime: { version } }),
  JSON.stringify({
    type: 'message',
    timestamp: '2026-12-23T12:10:00.000Z',
    runtime: { version },
    message: { role: 'user', content: 'judge' },
  }),
  JSON.stringify({
    type: 'message',
    timestamp: '2026-12-23T12:10:02.000Z',
    runtime: { version },
    message: {
      role: 'assistant',
      provider,
      model: modelId,
      serviceTier: 'default',
      stopReason: 'stop',
      usage: { input: 210, cacheRead: 15, cacheWrite: 5, output: 70, cost: { total: 0.014 } },
      content: [{ type: 'text', text: 'partial' }],
    },
  }),
  '{"type":"message","truncated":',
];
fs.mkdirSync(sessionDir, { recursive: true });
fs.writeFileSync(path.join(sessionDir, 'judge.jsonl'), lines.join('\\n'));
process.stdout.write('null\\n42\\n"text"\\n[]\\n', () => {
  console.error('simulated crash after null stdout');
  process.exit(1);
});
`;
  fs.writeFileSync(script, code);
  fs.chmodSync(script, 0o755);

  const options = parseJudgeArgs([
    '--ws',
    ws,
    '--model',
    'anthropic/claude-opus-5-6',
    '--effort',
    'high',
    '--cases',
    casesDir,
  ]);

  let caught = null;
  try {
    await runHeadlessJudge(options, { ompBin: script });
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof Error);
  assert.equal(caught instanceof TypeError, false);
  assert.match(caught.message, /exit 1/);

  const meta = readJson(path.join(ws, 'judge-meta.json'));
  assert.equal(meta.status, 'failed');
  assert.equal(meta.discardedShards, 1);
  assert.equal(meta.discardedTokens, 300);
  assert.equal(meta.discardedCostUsd, 0.014);
  assert.equal(meta.cumulativeTokens, 300);
  assert.equal(meta.cumulativeCostUsd, 0.014);
});

test('judgeReadScope allows built-in omp:// documentation reads and searches while rejecting traversal, bare read root, malformed schemes, and delimited bypasses', () => {
  assert.deepEqual([...BUILTIN_DOCS_SCHEMES], [OMP_DOCS_SCHEME, 'help']);
  const root = makeTempRoot();
  const viewDir = path.join(root, '.judge-view');
  put(viewDir, 'code-1/snapshot/src/app.mjs', 'export const x = 1;\n');
  put(root, 'pairs.json', '{"cases":[]}\n');

  const allowedCalls = [
    { name: 'read', path: 'omp://tools/read.md' },
    { name: 'read', path: 'omp://tools/' },
    { name: 'read', path: 'omp://settings.md?q=1' },
    { name: 'read', path: 'omp://tools/read.md:1-50' },
    { name: 'read', path: 'omp://tools/read.md:1-50:raw' },
    { name: 'read', path: 'omp://tools/read.md;omp://cli-reference.md' },
    { name: 'read', path: 'help://read/sources' },
    { name: 'read', path: 'help://read/sources:1-20:raw' },
    { name: 'read', path: 'help://read/sources;omp://tools/read.md' },
    { name: 'grep', path: 'omp://', pattern: 'read' },
    { name: 'grep', path: 'omp://tools/web-search.md', pattern: 'search' },
    {
      name: 'grep',
      path: 'omp://**/*.md',
      pattern: 'config',
      resultFiles: ['omp://config-usage.md', 'omp://tools/web_search.md'],
    },
    { name: 'grep', path: 'help://', pattern: 'sources' },
    {
      name: 'grep',
      path: 'help://read/sources',
      pattern: 'sources',
      resultFiles: ['help://read/sources'],
    },
    { name: 'glob', path: 'omp://' },
    { name: 'glob', path: 'omp://tools/' },
    { name: 'glob', path: 'help://' },
  ];

  for (const call of allowedCalls) {
    const scope = judgeReadScope([call], viewDir);
    assert.deepEqual(scope.outside, [], `expected allowed for ${call.name} ${call.path}`);
  }

  const rejectedReads = [
    'omp://',
    'omp://:1-50',
    'omp://:raw',
    'omp:///',
    'omp:///:1-5',
    'omp://%2f:raw',
    'omp://?q=1',
    'omp://#frag',
    'omp://%3fq=1',
    'omp://../secret.md',
    'omp://tools/..:raw',
    'omp://..:1-5',
    'omp://%2e%2e/secret.md',
    'omp://%252e%252e/secret.md',
    'omp://%252e%252e:1',
    'omp://%2e%2e%3a1',
    'omp://%25252525252e%25252525252e/secret.md',
    'omp://%zz/bad.md',
    'omp://a/..#read',
    'omp://..?q=1',
    'omp:foo',
    'omp://tools/read.md;../pairs.json',
    'omp://tools/read.md,../pairs.json',
    '"omp://tools/read.md,../pairs.json"',
    'omp://tools/read.md ../pairs.json',
    'omp://tools/read.md%3b../pairs.json',
    'omp://tools/read.md%2c../pairs.json',
    'omp://tools/read.md%20../pairs.json',
    'omp://tools/read.md?q="{";../pairs.json',
    'omp://tools/read.md;https://github.com/DocksDocks/docks-kit',
    'help://',
    'help:///',
    'help://:1-5',
    'help://:raw',
    'help://../secret',
    'help://%2e%2e/secret',
    'help://read/..:raw',
    'help://read/sources;../pairs.json',
    'help://read/sources,../pairs.json',
    'help://read/sources ../pairs.json',
    'help:foo',
    'help:/read/sources',
    'skill://foo/SKILL.md',
    'rule://x',
    'agent://x',
    'memory://root',
    'git://HEAD',
    'vault://secret',
  ];

  for (const readPath of rejectedReads) {
    const scope = judgeReadScope([{ name: 'read', path: readPath }], viewDir);
    assert.ok(scope.outside.length > 0, `expected rejection for read ${readPath}`);
  }

  const rejectedGreps = [
    { name: 'grep', path: 'omp://', glob: '../pairs.json', pattern: 'cases' },
    { name: 'grep', path: 'omp://tools/..:raw', pattern: 'secret' },
    { name: 'grep', path: 'omp://%252e%252e:1', pattern: 'secret' },
    { name: 'grep', path: 'omp://**/*.md', pattern: 'secret', resultFiles: ['omp://../secret.md'] },
    { name: 'grep', path: 'omp://**/*.md', pattern: 'root', resultFiles: ['omp://'] },
    { name: 'grep', path: 'omp://**/*.md', pattern: 'root-range', resultFiles: ['omp://:1-50'] },
    { name: 'grep', path: 'omp://**/*.md', pattern: 'root-raw', resultFiles: ['omp://:raw'] },
    { name: 'grep', path: 'omp://**/*.md', pattern: 'root-slash', resultFiles: ['omp:///'] },
    { name: 'grep', path: 'omp://**/*.md', pattern: 'traversal-raw', resultFiles: ['omp://tools/..:raw'] },
    { name: 'grep', path: 'omp://**/*.md', pattern: 'encoded-traversal', resultFiles: ['omp://%252e%252e:1'] },
    { name: 'grep', path: 'omp://**/*.md', pattern: 'semi', resultFiles: ['omp://a;../pairs.json'] },
    { name: 'grep', path: 'omp://**/*.md', pattern: 'local', resultFiles: ['../pairs.json'] },
    { name: 'grep', path: 'help://', pattern: 'root', resultFiles: ['help://'] },
    { name: 'grep', path: 'help://', pattern: 'root-slash', resultFiles: ['help:///'] },
    { name: 'grep', path: 'help://', pattern: 'root-raw', resultFiles: ['help://:raw'] },
    { name: 'grep', path: 'help://', pattern: 'traversal', resultFiles: ['help://../secret'] },
  ];

  for (const call of rejectedGreps) {
    const scope = judgeReadScope([call], viewDir);
    assert.ok(scope.outside.length > 0, `expected rejection for grep ${JSON.stringify(call)}`);
  }
});
