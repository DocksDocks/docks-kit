import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'vitest';
import { judgeReadScope, parseJudgeArgs, runHeadlessJudge } from '../scripts/judge.mjs';
import { createManifest, writeManifest } from '../scripts/lib/manifest.mjs';
import { neutralScratch, put, readJson, VERIFIED_OMP } from './helpers.mjs';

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
  put(ws, 'code-1/base-instructions/MANIFEST', 'absent AGENTS.md\n');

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

function writeMockJudgeOmp(root, { mode = 'valid', logFile, counterFile } = {}) {
  const script = path.join(root, 'mock-judge-omp.mjs');
  const code = `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const mode = ${JSON.stringify(mode)};
const logFile = ${JSON.stringify(logFile ?? null)};
const counterFile = ${JSON.stringify(counterFile ?? null)};
const version = ${JSON.stringify(VERIFIED_OMP)};

const getArg = (flag) => {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : null;
};

const modelSelector = getArg('--model') ?? 'anthropic/claude-opus-5-6';
const thinking = getArg('--thinking') ?? 'high';
const sessionDir = getArg('--session-dir');
const cwd = getArg('--cwd') ?? process.cwd();
const prompt = args[args.length - 1] ?? '';

let count = 0;
if (counterFile) {
  count = fs.existsSync(counterFile) ? Number(fs.readFileSync(counterFile, 'utf8').trim()) : 0;
  count += 1;
  fs.writeFileSync(counterFile, String(count));
}
if (logFile) {
  fs.appendFileSync(logFile, JSON.stringify({ cwd, modelSelector, thinking, count }) + '\\n');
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
        adjudications.push({
          finding: f.finding,
          rating: 'wrong',
          reason: 'src/other.mjs does not exist in snapshot.',
        });
      }
    }
  }
}

let replyText = JSON.stringify({ matches, reargued, adjudications });
if (mode === 'malformed-once' && count === 1) {
  replyText = 'not valid json {{{';
}

const toolCalls =
  mode === 'scope-escape'
    ? [{ type: 'toolCall', id: 'tc1', name: 'read', arguments: { path: '../findings.json' } }]
    : [{ type: 'toolCall', id: 'tc1', name: 'read', arguments: { path: 'code-1/snapshot/src/app.mjs' } }];

const slash = modelSelector.indexOf('/');
const provider = modelSelector.slice(0, slash);
const modelId = modelSelector.slice(slash + 1);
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
  {
    type: 'message',
    timestamp: '2026-12-23T12:10:03.000Z',
    runtime: { version },
    message: {
      role: 'assistant',
      provider,
      model: modelId,
      serviceTier: 'default',
      usage: { input: 500, cacheRead: 0, cacheWrite: 0, output: 150, cost: { total: 0.025 } },
      content: [...toolCalls, { type: 'text', text: replyText }],
    },
  },
];
if (sessionDir) {
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(path.join(sessionDir, 'judge.jsonl'), entries.map((item) => JSON.stringify(item)).join('\\n') + '\\n');
}
console.log(JSON.stringify({ type: 'message_end', message: entries[4].message }));
process.exit(0);
`;
  fs.writeFileSync(script, code);
  fs.chmodSync(script, 0o755);
  return script;
}

test('judge.mjs refuses same-family judge before spawning omp', async () => {
  const root = neutralScratch();
  const { ws, casesDir } = buildJudgableWorkspace(root);
  const logFile = path.join(root, 'judge-same-family.log');
  const mockOmp = writeMockJudgeOmp(root, { logFile });

  const options = parseJudgeArgs([
    '--ws',
    ws,
    '--model',
    'openai/gpt-5',
    '--effort',
    'high',
    '--cases',
    casesDir,
  ]);

  await assert.rejects(() => runHeadlessJudge(options, { ompBin: mockOmp }), /shares model family "openai"/);
  assert.equal(fs.existsSync(logFile), false, 'judge omp must never be spawned for same-family judge');
});

test('judgeReadScope rejects paths outside .judge-view, forbidden files, and disallowed tools', () => {
  const root = neutralScratch();
  const viewDir = path.join(root, '.judge-view');
  put(viewDir, 'code-1/snapshot/src/app.mjs', 'export const x = 1;\n');
  put(root, 'findings.json', '{}');

  const ok = judgeReadScope([{ name: 'read', path: 'code-1/snapshot/src/app.mjs:1-5' }], viewDir);
  assert.deepEqual(ok.outside, []);

  const bad = judgeReadScope(
    [
      { name: 'read', path: '../findings.json' },
      { name: 'bash', path: null },
      { name: 'read', path: path.join(root, 'outside.txt') },
    ],
    viewDir,
  );
  assert.equal(bad.outside.length, 3);
});

test('judge.mjs builds blinded .judge-view, retries malformed JSON once, caches judgments, and renders report with cost', async () => {
  const root = neutralScratch();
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
  assert.equal(meta.retries, 1);
  assert.equal(meta.cachedBundles, 0);
  assert.equal(meta.freshBundles, 4);
  assert.ok(meta.costUsd > 0);

  const viewDir = path.join(ws, '.judge-view');
  const viewEntries = fs.readdirSync(viewDir, { recursive: true, encoding: 'utf8' });
  for (const entry of viewEntries) {
    assert.equal(entry.includes('findings.json'), false, `leaked findings.json: ${entry}`);
    assert.equal(entry.includes('meta.json'), false, `leaked meta.json: ${entry}`);
    assert.equal(entry.includes('report.md'), false, `leaked report.md: ${entry}`);
    assert.equal(entry.includes('manifest.json'), false, `leaked manifest.json: ${entry}`);
    assert.equal(entry.includes('C1-'), false, `leaked arm folder: ${entry}`);
  }
  assert.equal(fs.existsSync(path.join(viewDir, 'code-1', 'snapshot', 'src', 'app.mjs')), true);
  assert.equal(fs.existsSync(path.join(viewDir, 'code-1', 'plan.md')), true);

  const judgments = readJson(path.join(ws, 'judgments.json'));
  assert.equal(judgments.matches.length, 2);
  assert.equal(judgments.reargued.length, 4);
  assert.equal(judgments.adjudications.length, 2);

  const judgeMeta = readJson(path.join(ws, 'judge-meta.json'));
  assert.equal(judgeMeta.model, 'anthropic/claude-opus-5-6');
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
  assert.equal(Number(fs.readFileSync(counterFile, 'utf8').trim()), callsBeforeSecond);

  const uncachedMeta = await runHeadlessJudge({ ...options, noCache: true }, { ompBin: mockOmp });
  assert.equal(uncachedMeta.cachedBundles, 0);
  assert.equal(uncachedMeta.freshBundles, 4);
  assert.ok(Number(fs.readFileSync(counterFile, 'utf8').trim()) > callsBeforeSecond);
});

test('judge.mjs fails immediately when judge reads outside .judge-view', async () => {
  const root = neutralScratch();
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
});
