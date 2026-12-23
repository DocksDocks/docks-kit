import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, test } from 'vitest';
import { spawnProcessGroup } from '../scripts/lib/process.mjs';
import { parseRunArgs, runHeadlessBenchmark } from '../scripts/run.mjs';
import * as score from '../scripts/score.mjs';
import { gitIn, neutralScratch, put, readJson, SKILL_DIR, VERIFIED_OMP } from './helpers.mjs';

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

const PLAN_BLOCK = [
  '### Plan review round 1',
  '',
  'Plan-review: pass',
  '',
  'None.',
  '',
  'Notes:',
  '',
  'None.',
].join('\n');

function createSyntheticRepo(root, { includePlanCase = false, includePlugin = false } = {}) {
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

  if (includePlugin) {
    put(repo, 'SoT/.omp/plugin/agents/code-reviewer.md', '---\nname: code-reviewer\n---\n# Code Reviewer Agent\n');
    put(repo, 'SoT/.omp/plugin/skills/code-reviewer/SKILL.md', '---\nname: code-reviewer\n---\n# Code Skill\n');
    put(repo, 'SoT/.omp/plugin/skills/code-reviewer/references/correctness.md', 'LENS_CORRECTNESS_MARKER\n');
    put(repo, 'SoT/.omp/plugin/skills/code-reviewer/references/spec-and-tests.md', 'LENS_SPEC_MARKER\n');
    put(repo, 'SoT/.omp/plugin/skills/code-reviewer/references/text-and-safety.md', 'LENS_TEXT_SAFETY_MARKER\n');
    put(repo, 'SoT/.omp/plugin/skills/code-reviewer/references/delta.md', 'CODE_DELTA_MARKER\n');
    put(repo, 'SoT/.omp/plugin/agents/plan-reviewer.md', '---\nname: plan-reviewer\n---\n# Plan Reviewer Agent\n');
    put(repo, 'SoT/.omp/plugin/skills/plan-reviewer/SKILL.md', '---\nname: plan-reviewer\n---\n# Plan Skill\n');
    put(repo, 'SoT/.omp/plugin/skills/plan-reviewer/references/checklist.md', 'PLAN_CHECKLIST_MARKER\n');
    put(repo, 'SoT/.omp/plugin/skills/plan-reviewer/references/delta.md', 'PLAN_DELTA_MARKER\n');
  }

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
  if (includePlanCase) {
    put(
      casesDir,
      'dev/plan-1-plan.md',
      [
        '# Plan 201',
        '',
        '## Goal',
        'Return 2.',
        '',
        '## Research',
        'Check official docs.',
        '',
        '## Steps',
        '| Id | Step | Task | Files | Depends | Effect | Status | Done when |',
        '| --- | --- | --- | --- | --- | --- | --- | --- |',
        '| S1 | 1 | Update value | `src/app.mjs` | - | code | planned | returns 2 |',
        '',
        '## Acceptance',
        '- Check app.',
        '',
        '## Do not touch',
        '- None.',
        '',
        '## Open questions',
        '- None.',
      ].join('\n') + '\n',
    );
    put(casesDir, 'dev/plan-1.json', {
      id: 'plan-1',
      kind: 'plan',
      split: 'dev',
      issue: 201,
      round: 1,
      repo_ref: head,
      seeded: false,
      plan: 'plan-1-plan.md',
      known: [{ id: 'P201', locator: 'Steps', kind: 'goal_fit', title: 'missing check' }],
    });
  }
  return { repo, casesDir, base, head };
}

function writeMockOmp(
  root,
  {
    version = VERIFIED_OMP,
    probeFail = false,
    probeServedModel = null,
    probeServedThinking = null,
    probeOmitSession = false,
    omitSession = false,
    emptyReply = false,
    readOutside = null,
    webSearchUrl = null,
    failAfterCount = null,
    failErrorText = null,
    delayMs = 0,
    sleepAndSpawn = false,
    logFile,
    pidFile,
    counterFile,
  } = {},
) {
  const script = path.join(root, `mock-omp-${Math.random().toString(36).slice(2, 8)}.mjs`);
  const code = `#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const version = ${JSON.stringify(version)};
const probeFail = ${JSON.stringify(probeFail)};
const probeServedModel = ${JSON.stringify(probeServedModel)};
const probeServedThinking = ${JSON.stringify(probeServedThinking)};
const probeOmitSession = ${JSON.stringify(probeOmitSession)};
const omitSession = ${JSON.stringify(omitSession)};
const emptyReply = ${JSON.stringify(emptyReply)};
const readOutside = ${JSON.stringify(readOutside)};
const webSearchUrl = ${JSON.stringify(webSearchUrl)};
const failAfterCount = ${JSON.stringify(failAfterCount)};
const failErrorText = ${JSON.stringify(failErrorText)};
const delayMs = ${JSON.stringify(delayMs)};
const sleepAndSpawn = ${JSON.stringify(sleepAndSpawn)};
const logFile = ${JSON.stringify(logFile ?? null)};
const pidFile = ${JSON.stringify(pidFile ?? null)};
const counterFile = ${JSON.stringify(counterFile ?? null)};

const VALUE_FLAGS = new Set([
  '--model', '--thinking', '--tools', '--cwd', '--session-dir', '--mode', '--config',
  '--approval-mode', '--max-time', '--max-cost', '--service-tier', '--system-prompt',
  '--append-system-prompt', '--output-schema', '--output-schema-mode', '--warn-cost',
  '--add-dir', '--session', '--session-id', '--provider', '--api-key', '--skills',
  '--skill', '--only-mcp', '--hook', '--extension', '-e', '--plugin-dir', '--export',
]);
const SWITCH_FLAGS = new Set([
  '-p', '--print', '--no-tools', '--no-extensions', '--no-skills', '--no-rules',
  '--no-context-files', '--no-lsp', '--no-title', '--no-session', '--no-pty',
  '--no-ui', '--auto-approve', '--version',
]);
const ALLOWED_BUILTIN_TOOLS = new Set([
  'read', 'grep', 'glob', 'web_search', 'edit', 'write', 'bash', 'python', 'fetch',
  'notebook', 'lsp', 'ast_grep', 'ast_edit', 'task', 'todo_write', 'ask', 'yield',
  'calc', 'ssh', 'browser',
]);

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
      console.error('Missing value for flag: ' + token);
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
if (parsed['--max-time'] && !/^\\d+(?:\\.\\d+)?[smh]?$/.test(parsed['--max-time'])) {
  console.error('Invalid --max-time: ' + parsed['--max-time']);
  process.exit(2);
}
if (parsed['--approval-mode'] && !['always-ask', 'always-ask-cached', 'write', 'yolo'].includes(parsed['--approval-mode'])) {
  console.error('Invalid --approval-mode: ' + parsed['--approval-mode']);
  process.exit(2);
}

const modelSelector = parsed['--model'] ?? 'openai-codex/gpt-6.3-astra';
const thinking = parsed['--thinking'] ?? 'medium';
const sessionDir = parsed['--session-dir'];
const cwd = parsed['--cwd'] ?? process.cwd();
const toolsArg = parsed['--tools'] ?? null;
const maxCostArg = parsed['--max-cost'] ?? null;
const prompt = positionals[positionals.length - 1] ?? '';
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
  const finish = () => {
    let callNumber = 0;
    if (!isProbe && counterFile) {
      callNumber = fs.existsSync(counterFile) ? Number(fs.readFileSync(counterFile, 'utf8').trim()) : 0;
      callNumber += 1;
      fs.writeFileSync(counterFile, String(callNumber));
    }
    if (!isProbe && failAfterCount !== null && callNumber === failAfterCount) {
      console.error(failErrorText ?? 'simulated task failure');
      process.exit(1);
    }

    const workEntries = fs.existsSync(cwd) ? fs.readdirSync(cwd).sort() : [];
    const caseDir = path.resolve(cwd, '../../..');
    const wsDir = path.dirname(caseDir);
    const manifestExists = fs.existsSync(path.join(wsDir, 'manifest.json'));
    const caseId = path.basename(caseDir);
    if (logFile) {
      fs.appendFileSync(
        logFile,
        JSON.stringify({
          isProbe,
          caseId,
          cwd,
          workEntries,
          toolsArg,
          maxCostArg,
          modelSelector,
          thinking,
          manifestExists,
          promptLength: prompt.length,
          hasCorrectnessLens: prompt.includes('LENS_CORRECTNESS_MARKER') || prompt.includes('correctness'),
          hasSpecLens: prompt.includes('LENS_SPEC_MARKER') || prompt.includes('spec-and-tests'),
          hasTextSafetyLens: prompt.includes('LENS_TEXT_SAFETY_MARKER') || prompt.includes('text-and-safety'),
        }) + '\\n',
      );
    }

    const effectiveModel = isProbe && probeServedModel ? probeServedModel : modelSelector;
    const effectiveThinking = isProbe && probeServedThinking ? probeServedThinking : thinking;
    const slash = effectiveModel.indexOf('/');
    const provider = effectiveModel.slice(0, slash);
    const modelId = effectiveModel.slice(slash + 1);
    const isPlan = prompt.includes('Plan review of plan issue');
    const replyText = isProbe ? 'ok' : emptyReply ? '' : isPlan ? ${JSON.stringify(PLAN_BLOCK)} : ${JSON.stringify(CODE_BLOCK)};

    const toolCalls = [];
    const toolResults = [];
    if (!isProbe) {
      toolCalls.push({ type: 'toolCall', id: 'tc1', name: 'read', arguments: { path: path.join(cwd, 'plan.md') } });
      if (readOutside) {
        toolCalls.push({ type: 'toolCall', id: 'tc2', name: 'read', arguments: { path: readOutside } });
      }
      if (webSearchUrl) {
        toolCalls.push({ type: 'toolCall', id: 'tc3', name: 'web_search', arguments: { query: 'node fs docs' } });
        toolResults.push({
          type: 'message',
          timestamp: '2026-12-23T12:00:03.000Z',
          runtime: { version },
          message: {
            role: 'toolResult',
            toolCallId: 'tc3',
            isError: false,
            content: [{ type: 'text', text: 'Official docs: ' + webSearchUrl }],
          },
        });
      }
    }

    const entries = [
      { type: 'session', version: 1 },
      { type: 'model_change', model: effectiveModel, runtime: { version } },
      { type: 'thinking_level_change', thinkingLevel: effectiveThinking, runtime: { version } },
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
          content: [...toolCalls, ...(replyText ? [{ type: 'text', text: replyText }] : [])],
        },
      },
      ...toolResults,
    ];
    const shouldWriteSession = isProbe ? !probeOmitSession : !omitSession;
    if (sessionDir && shouldWriteSession) {
      fs.mkdirSync(sessionDir, { recursive: true });
      fs.writeFileSync(path.join(sessionDir, 'run.jsonl'), entries.map((item) => JSON.stringify(item)).join('\\n') + '\\n');
    }
    console.log(JSON.stringify({ type: 'message_end', message: entries[4].message }));
    process.exit(0);
  };
  if (!isProbe && delayMs > 0) setTimeout(finish, delayMs);
  else finish();
}
`;
  fs.writeFileSync(script, code);
  fs.chmodSync(script, 0o755);
  return script;
}

test('run.mjs preflight fails fast on invalid concurrency, version mismatch, probe failures, missing keys, and --out-report without judgments', async () => {
  const root = makeTempRoot();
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

  const missingKeysLog = path.join(root, 'missing-keys.log');
  const missingKeysOmp = writeMockOmp(root, { logFile: missingKeysLog });
  const missingKeysOpts = parseRunArgs([
    '--out',
    ws,
    '--configs',
    'openai-codex/gpt-6.3-astra:medium',
    '--cases',
    'code-1',
    '--cases-dir',
    casesDir,
    '--keys',
    path.join(root, 'does-not-exist-keys'),
  ]);
  await assert.rejects(
    () => runHeadlessBenchmark(missingKeysOpts, { repoRoot: repo, ompBin: missingKeysOmp }),
    /--keys directory does not exist/,
  );
  assert.equal(fs.existsSync(missingKeysLog), false, 'missing --keys must fail before probe spend');
  assert.equal(fs.existsSync(path.join(ws, 'manifest.json')), false);

  const reportNoJudgeOpts = parseRunArgs([
    '--out',
    ws,
    '--configs',
    'openai-codex/gpt-6.3-astra:medium',
    '--cases',
    'code-1',
    '--cases-dir',
    casesDir,
    '--out-report',
    path.join(root, 'out.md'),
  ]);
  await assert.rejects(
    () => runHeadlessBenchmark(reportNoJudgeOpts, { repoRoot: repo, ompBin: missingKeysOmp }),
    /requires an existing.*judgments\.json/,
  );
  assert.equal(fs.existsSync(missingKeysLog), false, '--out-report without judge/judgments must fail before probe');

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

  const probeModelMismatchOmp = writeMockOmp(root, { probeServedModel: 'openai-codex/gpt-6.2-sol' });
  await assert.rejects(
    () => runHeadlessBenchmark(badVersionOpts, { repoRoot: repo, ompBin: probeModelMismatchOmp }),
    /served model openai-codex\/gpt-6\.2-sol, expected openai-codex\/gpt-6\.3-astra/,
  );

  const probeEffortMismatchOmp = writeMockOmp(root, { probeServedThinking: 'low' });
  await assert.rejects(
    () => runHeadlessBenchmark(badVersionOpts, { repoRoot: repo, ompBin: probeEffortMismatchOmp }),
    /served thinking level low, expected medium/,
  );

  const probeMissingSessionOmp = writeMockOmp(root, { probeOmitSession: true });
  await assert.rejects(
    () => runHeadlessBenchmark(badVersionOpts, { repoRoot: repo, ompBin: probeMissingSessionOmp }),
    /wrote no session transcript/,
  );

  const logFile = path.join(root, 'probe-fail.log');
  const probeFailOmp = writeMockOmp(root, { probeFail: true, logFile });
  await assert.rejects(
    () => runHeadlessBenchmark(badVersionOpts, { repoRoot: repo, ompBin: probeFailOmp }),
    /probe failed/,
  );
  assert.equal(fs.existsSync(logFile), false, 'no case dispatch may run after probe failure');
  assert.equal(fs.existsSync(path.join(ws, 'manifest.json')), false, 'manifest must not be written before probe passes');
});

test('run.mjs uses isolated work cwd, exact tools (no find), injects full code lenses, interleaves configs, and invalidates cache on input/instruction edits', async () => {
  const root = makeTempRoot();
  const { repo, casesDir } = createSyntheticRepo(root, { includePlanCase: true, includePlugin: true });
  const ws = path.join(root, 'ws-run');
  const secretKeysDir = path.join(root, 'super-secret-keys-dir');
  fs.mkdirSync(secretKeysDir, { recursive: true });
  const logFile = path.join(root, 'dispatch.log');
  const mockOmp = writeMockOmp(root, { logFile, webSearchUrl: 'https://nodejs.org/api/fs.html' });

  const options = parseRunArgs([
    '--out',
    ws,
    '--configs',
    'openai-codex/gpt-6.3-astra:medium,openai-codex/gpt-6.2-sol:medium',
    '--cases',
    'code-1,plan-1',
    '--cases-dir',
    casesDir,
    '--concurrency',
    '1',
    '--max-cost',
    '0.5',
    '--keys',
    secretKeysDir,
  ]);

  const first = await runHeadlessBenchmark(options, { repoRoot: repo, ompBin: mockOmp });
  assert.equal(first.status, 'completed');
  assert.equal(first.summary.totalTasks, 4);
  assert.equal(first.summary.freshTasks, 4);
  assert.equal(first.summary.cachedTasks, 0);
  assert.equal(first.summary.freshCostUsd, 0.06);
  assert.equal(first.summary.cachedCostUsd, 0);
  assert.equal(first.summary.totalCostUsd, 0.06);
  assert.equal(fs.existsSync(path.join(repo, '.omp')), false, 'repo .omp must stay untouched');

  const manifestRaw = fs.readFileSync(path.join(ws, 'manifest.json'), 'utf8');
  assert.equal(manifestRaw.includes(secretKeysDir), false, 'manifest.json must never contain --keys path');
  assert.equal(JSON.parse(manifestRaw).hasExternalKeys, true);

  const entries = fs
    .readFileSync(logFile, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  const probes = entries.filter((item) => item.isProbe);
  const dispatches = entries.filter((item) => !item.isProbe);
  assert.equal(probes.length, 2);
  for (const probe of probes) {
    assert.equal(probe.toolsArg, 'read,grep,glob,web_search', 'probe must pass exact reviewer tools (no find)');
  }
  assert.equal(dispatches.length, 4);
  assert.deepEqual(
    dispatches.map((item) => `${item.caseId}:${item.modelSelector}`),
    [
      'code-1:openai-codex/gpt-6.3-astra',
      'code-1:openai-codex/gpt-6.2-sol',
      'plan-1:openai-codex/gpt-6.3-astra',
      'plan-1:openai-codex/gpt-6.2-sol',
    ],
  );
  for (const dispatch of dispatches) {
    assert.equal(path.basename(dispatch.cwd), 'work', 'reviewer cwd must be isolated <run-dir>/work');
    assert.equal(dispatch.workEntries.includes('case.json'), false, 'isolated work cwd must not contain case.json');
    assert.equal(dispatch.workEntries.includes('meta.json'), false);
    assert.equal(dispatch.workEntries.some((name) => name.startsWith('C1-') || name.startsWith('P1-')), false);
    assert.equal(dispatch.workEntries.includes('snapshot'), true);
    assert.equal(dispatch.workEntries.includes('plan.md'), true);
    assert.equal(dispatch.maxCostArg, '0.5');
    assert.equal(dispatch.manifestExists, true);
  }
  const codeDispatches = dispatches.filter((item) => item.caseId === 'code-1');
  const planDispatches = dispatches.filter((item) => item.caseId === 'plan-1');
  for (const d of codeDispatches) {
    assert.equal(d.toolsArg, 'read,grep,glob', 'code reviewer must use read,grep,glob without find');
    assert.equal(d.hasCorrectnessLens, true, 'code reviewer must receive correctness.md');
    assert.equal(d.hasSpecLens, true, 'code reviewer must receive spec-and-tests.md');
    assert.equal(d.hasTextSafetyLens, true, 'code reviewer must receive text-and-safety.md');
  }
  for (const d of planDispatches) {
    assert.equal(d.toolsArg, 'read,grep,glob,web_search', 'plan reviewer must include web_search without find');
  }

  const planMeta = readJson(path.join(ws, 'plan-1', 'P1-gpt-6.3-astra-medium', 'run-1', 'meta.json'));
  assert.deepEqual(planMeta.reviewers.plan.readScope.outside, [], 'official docs web_search must stay in scope');
  assert.deepEqual(planMeta.reviewers.plan.readScope.queries, ['node fs docs']);

  const second = await runHeadlessBenchmark(options, { repoRoot: repo, ompBin: mockOmp });
  assert.equal(second.summary.cachedTasks, 4);
  assert.equal(second.summary.freshTasks, 0);
  assert.equal(second.summary.freshCostUsd, 0);
  assert.equal(second.summary.cachedCostUsd, 0.06);

  put(casesDir, 'dev/code-1-plan.md', '# Plan 101\n\n## Goal\nReturn 2 (updated).\n');
  const afterPlanEdit = await runHeadlessBenchmark({ ...options, skipProbe: true }, { repoRoot: repo, ompBin: mockOmp });
  assert.equal(afterPlanEdit.summary.freshTasks, 2, 'editing source plan.md must invalidate code-1 cache');
  assert.equal(afterPlanEdit.summary.cachedTasks, 2);
  assert.match(fs.readFileSync(path.join(ws, 'code-1', 'plan.md'), 'utf8'), /\(updated\)/);

  put(repo, 'SoT/.omp/plugin/skills/code-reviewer/references/correctness.md', 'LENS_CORRECTNESS_V2\n');
  const afterLensEdit = await runHeadlessBenchmark({ ...options, skipProbe: true }, { repoRoot: repo, ompBin: mockOmp });
  assert.equal(afterLensEdit.summary.freshTasks, 2, 'editing lens reference must invalidate code-reviewer cache');
  assert.equal(afterLensEdit.summary.cachedTasks, 2);

  fs.rmSync(path.join(ws, 'code-1', 'snapshot'), { recursive: true, force: true });
  fs.mkdirSync(path.join(ws, 'code-1', 'snapshot'), { recursive: true });
  await runHeadlessBenchmark({ ...options, skipProbe: true }, { repoRoot: repo, ompBin: mockOmp });
  assert.ok(fs.readdirSync(path.join(ws, 'code-1', 'snapshot')).length > 0, 'empty snapshot must be restaged');

  put(ws, 'code-1/snapshot/src/app.mjs', 'export const value = 42;\n');
  const afterSnapshotEdit = await runHeadlessBenchmark({ ...options, skipProbe: true }, { repoRoot: repo, ompBin: mockOmp });
  assert.equal(afterSnapshotEdit.summary.freshTasks, 2, 'editing snapshot/ must invalidate code-1 run cache');
  assert.equal(afterSnapshotEdit.summary.cachedTasks, 2);

  put(ws, 'code-1/base-instructions/AGENTS.md', '# Updated base instructions\n');
  const afterBaseInstEdit = await runHeadlessBenchmark({ ...options, skipProbe: true }, { repoRoot: repo, ompBin: mockOmp });
  assert.equal(afterBaseInstEdit.summary.freshTasks, 2, 'editing base-instructions/ must invalidate code-1 run cache');
  assert.equal(afterBaseInstEdit.summary.cachedTasks, 2);
});

test('run.mjs flags outside reads (case.json, ~), refuses to fabricate missing JSONL evidence, and rejects empty replies', async () => {
  const root = makeTempRoot();
  const { repo, casesDir } = createSyntheticRepo(root);

  const wsEscape = path.join(root, 'ws-escape');
  const escapeOmp = writeMockOmp(root, { readOutside: '../../../case.json' });
  await runHeadlessBenchmark(
    parseRunArgs([
      '--out',
      wsEscape,
      '--configs',
      'openai-codex/gpt-6.3-astra:medium',
      '--cases',
      'code-1',
      '--cases-dir',
      casesDir,
      '--skip-probe',
    ]),
    { repoRoot: repo, ompBin: escapeOmp },
  );
  const escapeMeta = readJson(path.join(wsEscape, 'code-1', 'C1-gpt-6.3-astra-medium', 'run-1', 'meta.json'));
  assert.ok(escapeMeta.reviewers.full.readScope.outside.length > 0, 'reading ../../../case.json must be outside scope');
  const escapeFindings = score.findingsCommand(wsEscape);
  score.pairsCommand(wsEscape, casesDir);
  put(wsEscape, 'judgments.json', {
    matches: [{ finding: escapeFindings.findings[0].blind, known: 'D101', verdict: 'match', reason: 'test' }],
    adjudications: [],
  });
  score.reportCommand(wsEscape, { configs: ['gpt-6.3-astra-medium'] });
  const escapeReport = fs.readFileSync(path.join(wsEscape, 'report.md'), 'utf8');
  assert.match(escapeReport, /## Invalid runs/);
  assert.match(escapeReport, /read outside its inputs/);

  const wsHome = path.join(root, 'ws-home');
  const homeOmp = writeMockOmp(root, { readOutside: '~/secret.txt' });
  await runHeadlessBenchmark(
    parseRunArgs([
      '--out',
      wsHome,
      '--configs',
      'openai-codex/gpt-6.3-astra:medium',
      '--cases',
      'code-1',
      '--cases-dir',
      casesDir,
      '--skip-probe',
    ]),
    { repoRoot: repo, ompBin: homeOmp },
  );
  const homeMeta = readJson(path.join(wsHome, 'code-1', 'C1-gpt-6.3-astra-medium', 'run-1', 'meta.json'));
  assert.ok(homeMeta.reviewers.full.readScope.outside.length > 0, 'reading ~/secret.txt must be outside scope');

  const wsNoSession = path.join(root, 'ws-nosession');
  const noSessionOmp = writeMockOmp(root, { omitSession: true });
  await runHeadlessBenchmark(
    parseRunArgs([
      '--out',
      wsNoSession,
      '--configs',
      'openai-codex/gpt-6.3-astra:medium',
      '--cases',
      'code-1',
      '--cases-dir',
      casesDir,
      '--skip-probe',
    ]),
    { repoRoot: repo, ompBin: noSessionOmp },
  );
  const noSessionMeta = readJson(path.join(wsNoSession, 'code-1', 'C1-gpt-6.3-astra-medium', 'run-1', 'meta.json'));
  assert.equal('messages' in noSessionMeta.reviewers.full, false, 'must not fabricate messages without session JSONL');
  assert.equal('ompVersion' in noSessionMeta.reviewers.full, false, 'must not fabricate ompVersion without session JSONL');
  assert.deepEqual(noSessionMeta.reviewers.full.readScope.outside, ['missing session transcript']);
  assert.equal(fs.existsSync(path.join(wsNoSession, '.cache', 'runs')), false, 'must not cache run without session JSONL');

  const wsEmpty = path.join(root, 'ws-empty');
  const emptyOmp = writeMockOmp(root, { emptyReply: true });
  await assert.rejects(
    () =>
      runHeadlessBenchmark(
        parseRunArgs([
          '--out',
          wsEmpty,
          '--configs',
          'openai-codex/gpt-6.3-astra:medium',
          '--cases',
          'code-1',
          '--cases-dir',
          casesDir,
          '--skip-probe',
        ]),
        { repoRoot: repo, ompBin: emptyOmp },
      ),
    /empty assistant reply/,
  );
  assert.equal(fs.existsSync(path.join(wsEmpty, '.cache', 'runs')), false, 'empty reply must never be cached');
});

test('run.mjs cancels and drains pool on first failure, sanitizes --keys in manifest errors, and reports accurate summary', async () => {
  const root = makeTempRoot();
  const { repo, casesDir } = createSyntheticRepo(root);
  const ws = path.join(root, 'ws-fail-fast');
  const secretKeysDir = path.join(root, 'top-secret-keys-vault');
  fs.mkdirSync(secretKeysDir, { recursive: true });
  const counterFile = path.join(root, 'fail.count');
  const logFile = path.join(root, 'fail.log');
  const failingOmp = writeMockOmp(root, {
    failAfterCount: 2,
    failErrorText: `fatal error reading ${secretKeysDir}/code-1.key.json`,
    delayMs: 50,
    counterFile,
    logFile,
  });

  const options = parseRunArgs([
    '--out',
    ws,
    '--configs',
    'openai-codex/gpt-6.3-astra:medium,openai-codex/gpt-6.2-sol:medium',
    '--cases',
    'code-1,code-2',
    '--cases-dir',
    casesDir,
    '--runs',
    '2',
    '--concurrency',
    '1',
    '--keys',
    secretKeysDir,
    '--skip-probe',
  ]);

  await assert.rejects(() => runHeadlessBenchmark(options, { repoRoot: repo, ompBin: failingOmp }), /<redacted-keys-dir>/);

  const manifestRaw = fs.readFileSync(path.join(ws, 'manifest.json'), 'utf8');
  assert.equal(manifestRaw.includes(secretKeysDir), false, 'manifest.json must redact --keys path from error');
  assert.match(manifestRaw, /<redacted-keys-dir>/);
  const manifest = JSON.parse(manifestRaw);
  assert.equal(manifest.status, 'failed');
  assert.equal(manifest.summary.completedTasks, 1);
  assert.equal(manifest.summary.failedTasks, 1);
  assert.equal(manifest.summary.totalCostUsd, 0.015);
  assert.equal(manifest.summary.freshCostUsd, 0.015);
  assert.equal(Number(fs.readFileSync(counterFile, 'utf8').trim()), 2, 'pool must stop dequeuing remaining 6 tasks');
});

test('spawnProcessGroup kills SIGTERM-ignoring grandchild after grace even when direct child exits immediately on SIGTERM', async () => {
  const root = makeTempRoot();
  const pidFile = path.join(root, 'stubborn-grandchild.pid');
  const grandchildScript = path.join(root, 'stubborn-grandchild.mjs');
  fs.writeFileSync(
    grandchildScript,
    `#!/usr/bin/env node
process.on('SIGTERM', () => {});
setInterval(() => {}, 10000);
`,
  );
  fs.chmodSync(grandchildScript, 0o755);

  const parentScript = path.join(root, 'parent-exits-fast.mjs');
  fs.writeFileSync(
    parentScript,
    `#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
const grandchild = spawn(process.execPath, [${JSON.stringify(grandchildScript)}], { stdio: 'ignore' });
fs.writeFileSync(${JSON.stringify(pidFile)}, String(grandchild.pid));
process.on('SIGTERM', () => process.exit(0));
setInterval(() => {}, 10000);
`,
  );
  fs.chmodSync(parentScript, 0o755);

  const result = await spawnProcessGroup(process.execPath, [parentScript], {
    timeoutMs: 250,
    terminationGraceMs: 150,
  });
  assert.equal(result.timedOut, true);
  assert.equal(fs.existsSync(pidFile), true);
  const grandchildPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
  assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0);
  await new Promise((resolve) => setTimeout(resolve, 100));
  let alive = true;
  try {
    process.kill(grandchildPid, 0);
  } catch {
    alive = false;
  }
  assert.equal(alive, false, 'SIGTERM-ignoring grandchild must be killed by SIGKILL after grace');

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

test('run.mjs refuses --out inside tracked working tree but allows <git-common-dir>/docks-review/', async () => {
  const root = makeTempRoot();
  const { repo, casesDir } = createSyntheticRepo(root);

  const insideOptions = parseRunArgs([
    '--out',
    path.join(SKILL_DIR, 'tmp-inside-ws'),
    '--configs',
    'openai-codex/gpt-6.3-astra:medium',
    '--preset',
    'dev-smoke-code-8',
    '--skip-probe',
  ]);
  await assert.rejects(() => runHeadlessBenchmark(insideOptions), /must be outside the repository checkout/);

  const gitReviewWs = path.join(repo, '.git', 'docks-review', 'bench-test');
  const mockOmp = writeMockOmp(root);
  const gitReviewOpts = parseRunArgs([
    '--out',
    gitReviewWs,
    '--configs',
    'openai-codex/gpt-6.3-astra:medium',
    '--cases',
    'code-1',
    '--cases-dir',
    casesDir,
    '--skip-probe',
  ]);
  const manifest = await runHeadlessBenchmark(gitReviewOpts, { repoRoot: repo, ompBin: mockOmp });
  assert.equal(manifest.status, 'completed');

  const findingsDoc = score.findingsCommand(gitReviewWs);
  score.pairsCommand(gitReviewWs, casesDir);
  put(gitReviewWs, 'judgments.json', {
    matches: [{ finding: findingsDoc.findings[0].blind, known: 'D101', verdict: 'match', reason: 'matched' }],
    adjudications: [],
  });
  fs.rmSync(path.join(gitReviewWs, 'findings.json'), { force: true });
  const outReportFile = path.join(root, 'standalone-report.md');
  const reportOnlyOpts = parseRunArgs([
    '--out',
    gitReviewWs,
    '--configs',
    'openai-codex/gpt-6.3-astra:medium',
    '--cases',
    'code-1',
    '--cases-dir',
    casesDir,
    '--skip-probe',
    '--out-report',
    outReportFile,
  ]);
  await runHeadlessBenchmark(reportOnlyOpts, { repoRoot: repo, ompBin: mockOmp });
  assert.equal(fs.existsSync(path.join(gitReviewWs, 'findings.json')), true);
  assert.equal(fs.existsSync(outReportFile), true);
  assert.match(fs.readFileSync(outReportFile, 'utf8'), /Cost USD total/);
});
