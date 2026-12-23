import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'vitest';
import { spawnProcessGroup } from '../scripts/lib/process.mjs';
import { parseRunArgs, runHeadlessBenchmark } from '../scripts/run.mjs';
import * as score from '../scripts/score.mjs';
import { gitIn, neutralScratch, put, readJson, SKILL_DIR, VERIFIED_OMP } from './helpers.mjs';

const CODE_BLOCK = [
  '### Code review round 1',
  '',
  'Code-review: fixes-required',
  '',
  '## Standards',
  '',
  '- [HIGH] Bug - src/app.mjs:1 - returns wrong constant - return 2 instead of 1 - class: wrong return value',
  '',
  '## Spec',
  '',
  'None.',
].join('\n');

function createSyntheticRepo(root) {
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  gitIn(repo, 'init', '-q', '-b', 'main');
  put(repo, 'SoT/toolchain.json', {
    tools: { omp: { floor: VERIFIED_OMP, verified: VERIFIED_OMP } },
  });
  put(repo, 'AGENTS.md', '# Root rules\n');
  put(repo, 'src/app.mjs', 'export const value = 1;\n');
  gitIn(repo, 'add', '-A');
  gitIn(repo, 'commit', '-q', '-m', 'base');
  const base = gitIn(repo, 'rev-parse', 'HEAD').trim();

  put(repo, 'src/app.mjs', 'export const value = 2;\n');
  gitIn(repo, 'add', '-A');
  gitIn(repo, 'commit', '-q', '-m', 'head');
  const head = gitIn(repo, 'rev-parse', 'HEAD').trim();

  const casesDir = path.join(root, 'cases');
  for (const [id, issue] of [
    ['code-1', 101],
    ['code-2', 102],
  ]) {
    put(casesDir, `dev/${id}-plan.md`, `# Plan ${issue}\n\n## Goal\nReturn 2.\n`);
    put(casesDir, `dev/${id}.json`, {
      id,
      kind: 'code',
      split: 'dev',
      issue,
      round: 1,
      base,
      head,
      plan: `${id}-plan.md`,
      known: [{ id: `D${issue}`, locator: 'src/app.mjs:1', severity: 'HIGH', title: 'wrong constant' }],
    });
  }
  return { repo, casesDir };
}

function writeMockOmp(root, { version = VERIFIED_OMP, probeFail = false, sleepAndSpawn = false, logFile, pidFile } = {}) {
  const script = path.join(root, 'mock-omp.mjs');
  const code = `#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const version = ${JSON.stringify(version)};
const probeFail = ${JSON.stringify(probeFail)};
const sleepAndSpawn = ${JSON.stringify(sleepAndSpawn)};
const logFile = ${JSON.stringify(logFile ?? null)};
const pidFile = ${JSON.stringify(pidFile ?? null)};

if (args[0] === '--version') {
  console.log('omp/' + version);
  process.exit(0);
}
if (args[0] === 'models' && args[1] === 'find') {
  const selector = args[2];
  const slash = selector.indexOf('/');
  console.log(JSON.stringify({
    models: [{
      selector,
      provider: selector.slice(0, slash),
      id: selector.slice(slash + 1),
      thinking: ['low', 'medium', 'high'],
    }],
  }));
  process.exit(0);
}

const getArg = (flag) => {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : null;
};

const modelSelector = getArg('--model') ?? 'openai-codex/gpt-6.3-astra';
const thinking = getArg('--thinking') ?? 'medium';
const sessionDir = getArg('--session-dir');
const cwd = getArg('--cwd') ?? process.cwd();
const prompt = args[args.length - 1] ?? '';
const isProbe = prompt.trim() === 'Reply with ok.';

if (isProbe && probeFail) {
  console.error('simulated probe failure');
  process.exit(1);
}

if (sleepAndSpawn && !isProbe) {
  const grandchild = spawn('sleep', ['30'], { stdio: 'ignore' });
  if (pidFile) fs.writeFileSync(pidFile, String(grandchild.pid));
  setTimeout(() => process.exit(0), 30000);
} else {
  const wsDir = path.dirname(cwd);
  const manifestExists = fs.existsSync(path.join(wsDir, 'manifest.json'));
  const caseId = path.basename(cwd);
  if (logFile && !isProbe) {
    fs.appendFileSync(logFile, JSON.stringify({ caseId, modelSelector, thinking, manifestExists }) + '\\n');
  }
  const slash = modelSelector.indexOf('/');
  const provider = modelSelector.slice(0, slash);
  const modelId = modelSelector.slice(slash + 1);
  const replyText = isProbe ? 'ok' : ${JSON.stringify(CODE_BLOCK)};
  const entries = [
    { type: 'session', version: 1 },
    { type: 'model_change', model: modelSelector, runtime: { version } },
    { type: 'thinking_level_change', thinkingLevel: thinking, runtime: { version } },
    {
      type: 'message',
      timestamp: '2026-12-23T12:00:00.000Z',
      runtime: { version },
      message: { role: 'user', content: prompt },
    },
    {
      type: 'message',
      timestamp: '2026-12-23T12:00:04.000Z',
      runtime: { version },
      message: {
        role: 'assistant',
        provider,
        model: modelId,
        serviceTier: 'default',
        usage: { input: 400, cacheRead: 100, cacheWrite: 0, output: 120, cost: { total: 0.015 } },
        content: [
          ...(isProbe ? [] : [{ type: 'toolCall', id: 'tc1', name: 'read', arguments: { path: path.join(cwd, 'plan.md') } }]),
          { type: 'text', text: replyText },
        ],
      },
    },
  ];
  if (sessionDir) {
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.writeFileSync(path.join(sessionDir, 'run.jsonl'), entries.map((item) => JSON.stringify(item)).join('\\n') + '\\n');
  }
  console.log(JSON.stringify({ type: 'message_end', message: entries[4].message }));
  process.exit(0);
}
`;
  fs.writeFileSync(script, code);
  fs.chmodSync(script, 0o755);
  return script;
}

test('run.mjs preflight fails fast on invalid concurrency, version mismatch, probe failure, and same-family judge', async () => {
  const root = neutralScratch();
  const { repo, casesDir } = createSyntheticRepo(root);
  const ws = path.join(root, 'ws-preflight');

  assert.throws(
    () =>
      parseRunArgs([
        '--out',
        ws,
        '--configs',
        'openai-codex/gpt-6.3-astra:medium',
        '--cases',
        'code-1',
        '--concurrency',
        '9',
      ]),
    /between 1 and 8/,
  );

  assert.throws(
    () =>
      parseRunArgs([
        '--out',
        ws,
        '--configs',
        'openai-codex/gpt-6.3-astra:medium',
        '--cases',
        'code-1',
        '--judge-model',
        'openai/gpt-5',
        '--judge-effort',
        'high',
      ]),
    /shares family openai/,
  );

  const badVersionOmp = writeMockOmp(root, { version: '19.0.0' });
  const badVersionOpts = parseRunArgs([
    '--out',
    ws,
    '--configs',
    'openai-codex/gpt-6.3-astra:medium',
    '--cases',
    'code-1',
    '--cases-dir',
    casesDir,
  ]);
  await assert.rejects(
    () => runHeadlessBenchmark(badVersionOpts, { repoRoot: repo, ompBin: badVersionOmp }),
    /19\.0\.0/,
  );
  assert.equal(fs.existsSync(path.join(ws, 'manifest.json')), false);

  const logFile = path.join(root, 'probe-fail.log');
  const probeFailOmp = writeMockOmp(root, { probeFail: true, logFile });
  const probeFailOpts = parseRunArgs([
    '--out',
    ws,
    '--configs',
    'openai-codex/gpt-6.3-astra:medium',
    '--cases',
    'code-1',
    '--cases-dir',
    casesDir,
  ]);
  await assert.rejects(
    () => runHeadlessBenchmark(probeFailOpts, { repoRoot: repo, ompBin: probeFailOmp }),
    /probe failed/,
  );
  assert.equal(fs.existsSync(logFile), false, 'no case dispatch may run after probe failure');
  assert.equal(fs.existsSync(path.join(ws, 'manifest.json')), false, 'manifest must not be written before probe passes');
});

test('run.mjs interleaves configs, writes manifest before spend without keys, keeps repo .omp untouched, and caches runs', async () => {
  const root = neutralScratch();
  const { repo, casesDir } = createSyntheticRepo(root);
  const ws = path.join(root, 'ws-run');
  const secretKeysDir = path.join(root, 'super-secret-keys-dir');
  fs.mkdirSync(secretKeysDir, { recursive: true });
  const logFile = path.join(root, 'dispatch.log');
  const mockOmp = writeMockOmp(root, { logFile });

  const options = parseRunArgs([
    '--out',
    ws,
    '--configs',
    'openai-codex/gpt-6.3-astra:medium,openai-codex/gpt-6.2-sol:medium',
    '--cases',
    'code-1,code-2',
    '--cases-dir',
    casesDir,
    '--concurrency',
    '1',
    '--keys',
    secretKeysDir,
  ]);

  const first = await runHeadlessBenchmark(options, { repoRoot: repo, ompBin: mockOmp });
  assert.equal(first.status, 'completed');
  assert.equal(first.summary.totalTasks, 4);
  assert.equal(first.summary.cachedTasks, 0);
  assert.equal(first.summary.totalCostUsd, 0.06);
  assert.equal(fs.existsSync(path.join(repo, '.omp')), false, 'repo .omp must stay untouched');

  const manifestRaw = fs.readFileSync(path.join(ws, 'manifest.json'), 'utf8');
  assert.equal(manifestRaw.includes(secretKeysDir), false, 'manifest.json must never contain --keys path');
  assert.equal(JSON.parse(manifestRaw).hasExternalKeys, true);

  const dispatches = fs
    .readFileSync(logFile, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(dispatches.length, 4);
  assert.deepEqual(
    dispatches.map((item) => `${item.caseId}:${item.modelSelector}`),
    [
      'code-1:openai-codex/gpt-6.3-astra',
      'code-1:openai-codex/gpt-6.2-sol',
      'code-2:openai-codex/gpt-6.3-astra',
      'code-2:openai-codex/gpt-6.2-sol',
    ],
  );
  assert.equal(dispatches[0].manifestExists, true, 'manifest.json must exist before first review dispatch');

  const findingsDoc = score.findingsCommand(ws);
  assert.equal(findingsDoc.findings.length, 4);
  const pairsDoc = score.pairsCommand(ws, casesDir);
  assert.equal(pairsDoc.cases.length, 2);
  const meta = readJson(path.join(ws, 'code-1', 'C1-gpt-6.3-astra-medium', 'run-1', 'meta.json'));
  assert.equal(meta.reviewers.full.costUsd, 0.015);
  assert.equal(meta.reviewers.full.tokens, 620);
  assert.equal(meta.reviewers.full.seconds, 4);
  assert.deepEqual(meta.reviewers.full.readScope.outside, []);

  const second = await runHeadlessBenchmark(options, { repoRoot: repo, ompBin: mockOmp });
  assert.equal(second.summary.cachedTasks, 4);
  const afterCacheLines = fs.readFileSync(logFile, 'utf8').trim().split('\n');
  assert.equal(afterCacheLines.length, 4, 'cached run must not invoke omp again');

  const third = await runHeadlessBenchmark({ ...options, noCache: true }, { repoRoot: repo, ompBin: mockOmp });
  assert.equal(third.summary.cachedTasks, 0);
  const afterNoCacheLines = fs.readFileSync(logFile, 'utf8').trim().split('\n');
  assert.equal(afterNoCacheLines.length, 8, '--no-cache must rerun every task');
});

test('spawnProcessGroup and run.mjs timeout kill process groups without orphaned grandchildren', async () => {
  const root = neutralScratch();
  const pidFile = path.join(root, 'grandchild.pid');
  const script = path.join(root, 'spawn-hang.mjs');
  fs.writeFileSync(
    script,
    `#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
const child = spawn('sleep', ['30'], { stdio: 'ignore' });
fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
setTimeout(() => {}, 30000);
`,
  );
  fs.chmodSync(script, 0o755);

  const result = await spawnProcessGroup(script, [], { timeoutMs: 250, terminationGraceMs: 150 });
  assert.equal(result.timedOut, true);
  assert.equal(fs.existsSync(pidFile), true);
  const grandchildPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
  assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0);
  await new Promise((resolve) => setTimeout(resolve, 200));
  let alive = true;
  try {
    process.kill(grandchildPid, 0);
  } catch {
    alive = false;
  }
  assert.equal(alive, false, 'grandchild process must be dead after process-group termination');

  const { repo, casesDir } = createSyntheticRepo(root);
  const ws = path.join(root, 'ws-timeout');
  const timeoutPidFile = path.join(root, 'run-grandchild.pid');
  const slowOmp = writeMockOmp(root, { sleepAndSpawn: true, pidFile: timeoutPidFile });
  const options = parseRunArgs([
    '--out',
    ws,
    '--configs',
    'openai-codex/gpt-6.3-astra:medium',
    '--cases',
    'code-1',
    '--cases-dir',
    casesDir,
    '--timeout',
    '0.3',
    '--skip-probe',
  ]);
  await assert.rejects(() => runHeadlessBenchmark(options, { repoRoot: repo, ompBin: slowOmp }), /timed out/);
  await new Promise((resolve) => setTimeout(resolve, 250));
  if (fs.existsSync(timeoutPidFile)) {
    const pid = Number(fs.readFileSync(timeoutPidFile, 'utf8').trim());
    let stillAlive = true;
    try {
      process.kill(pid, 0);
    } catch {
      stillAlive = false;
    }
    assert.equal(stillAlive, false, 'grandchild spawned by headless omp must not survive timeout');
  }
});

test('run.mjs refuses --out inside repository checkout', async () => {
  const options = parseRunArgs([
    '--out',
    path.join(SKILL_DIR, 'tmp-inside-ws'),
    '--configs',
    'openai-codex/gpt-6.3-astra:medium',
    '--preset',
    'dev-smoke-code-8',
    '--skip-probe',
  ]);
  await assert.rejects(() => runHeadlessBenchmark(options), /must be outside the repository checkout/);
});
