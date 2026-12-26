import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, test, vi } from 'vitest';
import { hashDirectoryTree, runCacheKey, sha256Hex, verifierCacheKey, writeCacheEntry } from '../scripts/lib/cache.mjs';
import { spawnProcessGroup } from '../scripts/lib/process.mjs';
import { prepareStandaloneCaseWorkspace } from '../scripts/prepare.mjs';
import { parseRunArgs, parseStrictVerifierVerdicts, runHeadlessBenchmark } from '../scripts/run.mjs';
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
    put(repo, 'SoT/.omp/plugin/agents/review-verifier.md', '---\nname: review-verifier\n---\n# Review Verifier Agent\n');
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
    probeServedTier = 'default',
    probeOmitSession = false,
    omitSession = false,
    emptyReply = false,
    preambleThenEmptyFinal = false,
    grepPatterns = null,
    readOutside = null,
    readOwnDiff = false,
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
const probeServedTier = ${JSON.stringify(probeServedTier)};
const probeOmitSession = ${JSON.stringify(probeOmitSession)};
const omitSession = ${JSON.stringify(omitSession)};
const emptyReply = ${JSON.stringify(emptyReply)};
const preambleThenEmptyFinal = ${JSON.stringify(preambleThenEmptyFinal)};
const grepPatterns = ${JSON.stringify(grepPatterns)};
const readOutside = ${JSON.stringify(readOutside)};
const readOwnDiff = ${JSON.stringify(readOwnDiff)};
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
      if (readOwnDiff && !isPlan) {
        const diffName = prompt.includes('Delta diff:') ? 'delta.diff' : 'full.diff';
        const diffPath = path.join(cwd, diffName);
        if (fs.existsSync(diffPath)) {
          const diffRaw = fs.readFileSync(diffPath, 'utf8');
          const diffLines = diffRaw === '' ? [] : (diffRaw.endsWith('\\n') ? diffRaw.slice(0, -1) : diffRaw).split('\\n');
          toolCalls.push({ type: 'toolCall', id: 'tc-diff', name: 'read', arguments: { path: diffPath } });
          toolResults.push({
            type: 'message',
            timestamp: '2026-12-23T12:00:02.500Z',
            runtime: { version },
            message: {
              role: 'toolResult',
              toolCallId: 'tc-diff',
              isError: false,
              details: { totalLines: diffLines.length },
              content: [{ type: 'text', text: diffRaw }],
            },
          });
        }
      }
      if (Array.isArray(grepPatterns)) {
        for (const [idx, pattern] of grepPatterns.entries()) {
          toolCalls.push({
            type: 'toolCall',
            id: 'tc-grep-' + idx,
            name: 'grep',
            arguments: { path: path.join(cwd, 'snapshot'), pattern },
          });
        }
      }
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

    const effectiveTier = isProbe ? probeServedTier : 'default';
    let assistantEntries;
    let stdoutMessages;
    if (isProbe) {
      const probeMsg = {
        role: 'assistant',
        provider,
        model: modelId,
        serviceTier: effectiveTier,
        stopReason: 'stop',
        usage: { input: 100, cacheRead: 0, cacheWrite: 0, output: 10, cost: { total: 0.001 } },
        content: [{ type: 'text', text: replyText }],
      };
      assistantEntries = [
        { type: 'message', timestamp: '2026-12-23T12:00:02.000Z', runtime: { version }, message: probeMsg },
      ];
      stdoutMessages = [probeMsg];
    } else if (preambleThenEmptyFinal) {
      const preambleMsg = {
        role: 'assistant',
        provider,
        model: modelId,
        serviceTier: effectiveTier,
        stopReason: 'toolUse',
        usage: { input: 300, cacheRead: 0, cacheWrite: 0, output: 20, cost: { total: 0.005 } },
        content: [{ type: 'text', text: 'I will inspect the plan.' }, ...toolCalls],
      };
      const emptyDiscardedMsg = {
        role: 'assistant',
        provider,
        model: modelId,
        serviceTier: effectiveTier,
        stopReason: 'stop',
        usage: { input: 400, cacheRead: 100, cacheWrite: 0, output: 0, cost: { total: 0.01 } },
        content: [],
      };
      assistantEntries = [
        { type: 'message', timestamp: '2026-12-23T12:00:02.000Z', runtime: { version }, message: preambleMsg },
        {
          type: 'message',
          timestamp: '2026-12-23T12:00:03.000Z',
          runtime: { version },
          message: {
            role: 'toolResult',
            toolCallId: 'tc1',
            isError: false,
            content: [{ type: 'text', text: '# Plan' }],
          },
        },
        {
          type: 'model_usage',
          timestamp: '2026-12-23T12:00:04.000Z',
          runtime: { version },
          purpose: 'discarded-turn',
          provider,
          model: modelId,
          usage: { input: 400, cacheRead: 100, cacheWrite: 0, output: 0, cost: { total: 0.01 } },
        },
      ];
      stdoutMessages = [preambleMsg, emptyDiscardedMsg];
    } else {
      const toolTurnMsg = {
        role: 'assistant',
        provider,
        model: modelId,
        serviceTier: effectiveTier,
        stopReason: 'toolUse',
        usage: { input: 200, cacheRead: 0, cacheWrite: 0, output: 20, cost: { total: 0.005 } },
        content: toolCalls,
      };
      const finalTurnMsg = {
        role: 'assistant',
        provider,
        model: modelId,
        serviceTier: effectiveTier,
        stopReason: 'stop',
        usage: { input: 200, cacheRead: 100, cacheWrite: 0, output: 100, cost: { total: 0.01 } },
        content: replyText ? [{ type: 'text', text: replyText }] : [],
      };
      assistantEntries = [
        { type: 'message', timestamp: '2026-12-23T12:00:02.000Z', runtime: { version }, message: toolTurnMsg },
        {
          type: 'message',
          timestamp: '2026-12-23T12:00:03.000Z',
          runtime: { version },
          message: {
            role: 'toolResult',
            toolCallId: 'tc1',
            isError: false,
            content: [{ type: 'text', text: '# Plan' }],
          },
        },
        ...toolResults,
        { type: 'message', timestamp: '2026-12-23T12:00:04.000Z', runtime: { version }, message: finalTurnMsg },
      ];
      stdoutMessages = [toolTurnMsg, finalTurnMsg];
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
      ...assistantEntries,
    ];
    const shouldWriteSession = isProbe ? !probeOmitSession : !omitSession;
    if (sessionDir && shouldWriteSession) {
      fs.mkdirSync(sessionDir, { recursive: true });
      fs.writeFileSync(path.join(sessionDir, 'run.jsonl'), entries.map((item) => JSON.stringify(item)).join('\\n') + '\\n');
    }
    for (const message of stdoutMessages) {
      console.log(JSON.stringify({ type: 'message_end', message }));
    }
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

  const probeTierLog = path.join(root, 'probe-tier.log');
  const probeTierMismatchOmp = writeMockOmp(root, { probeServedTier: 'default', logFile: probeTierLog });
  const priorityTierOpts = parseRunArgs([
    '--out',
    ws,
    '--configs',
    'openai-codex/gpt-6.3-astra:medium@priority',
    '--cases',
    'code-1',
    '--cases-dir',
    casesDir,
  ]);
  await assert.rejects(
    () => runHeadlessBenchmark(priorityTierOpts, { repoRoot: repo, ompBin: probeTierMismatchOmp }),
    /served tier default, expected priority/,
  );
  const tierLogEntries = fs
    .readFileSync(probeTierLog, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(tierLogEntries.filter((entry) => !entry.isProbe).length, 0, 'tier mismatch must stop before review dispatch');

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
    assert.equal(
      probe.toolsArg,
      'read,grep,glob,ast_grep,web_search',
      'probe must pass exact reviewer tools (no find)',
    );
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
    assert.equal(
      d.toolsArg,
      'read,grep,glob,ast_grep,web_search',
      'code reviewer must use read,grep,glob,ast_grep,web_search without find',
    );
    assert.equal(d.hasCorrectnessLens, true, 'code reviewer must receive correctness.md');
    assert.equal(d.hasSpecLens, true, 'code reviewer must receive spec-and-tests.md');
    assert.equal(d.hasTextSafetyLens, true, 'code reviewer must receive text-and-safety.md');
  }
  for (const d of planDispatches) {
    assert.equal(
      d.toolsArg,
      'read,grep,glob,ast_grep,web_search',
      'plan reviewer must use read,grep,glob,ast_grep,web_search without find',
    );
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

  fs.rmSync(path.join(ws, 'code-1', 'full.diff'), { force: true });
  await runHeadlessBenchmark({ ...options, skipProbe: true }, { repoRoot: repo, ompBin: mockOmp });
  assert.equal(fs.existsSync(path.join(ws, 'code-1', 'full.diff')), true, 'missing full.diff must trigger restaging');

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
  assert.equal(fs.existsSync(path.join(wsEscape, '.cache', 'runs')), false, 'run with outside read must never be cached');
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

  const wsPreamble = path.join(root, 'ws-preamble-empty');
  const preambleOmp = writeMockOmp(root, { preambleThenEmptyFinal: true });
  await assert.rejects(
    () =>
      runHeadlessBenchmark(
        parseRunArgs([
          '--out',
          wsPreamble,
          '--configs',
          'openai-codex/gpt-6.3-astra:medium',
          '--cases',
          'code-1',
          '--cases-dir',
          casesDir,
          '--skip-probe',
        ]),
        { repoRoot: repo, ompBin: preambleOmp },
      ),
    /empty assistant reply/,
  );
  assert.equal(
    fs.existsSync(path.join(wsPreamble, 'code-1', 'C1-gpt-6.3-astra-medium', 'run-1', 'blocks', 'full.md')),
    false,
    'tool-use preamble must not be saved as review block',
  );
  assert.equal(fs.existsSync(path.join(wsPreamble, '.cache', 'runs')), false, 'preamble-only turn must never be cached');
  const preambleManifest = readJson(path.join(wsPreamble, 'manifest.json'));
  assert.equal(preambleManifest.status, 'failed');
  assert.equal(preambleManifest.summary.failedTasks, 1);
  assert.equal(
    preambleManifest.summary.freshCostUsd,
    0.015,
    'discarded-turn cost must be summed alongside preamble cost without double-counting',
  );
  assert.equal(preambleManifest.summary.totalCostUsd, 0.015);
  const preambleSession = path.join(wsPreamble, 'code-1', 'C1-gpt-6.3-astra-medium', 'run-1', 'session', 'run.jsonl');
  const preambleFacts = score.transcriptFacts(
    score.transcriptEntries(fs.readFileSync(preambleSession, 'utf8'), preambleSession),
  );
  assert.equal(preambleFacts.costUsd, 0.015);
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

test('evaluateHeadlessReadScope allows grep regex patterns (a..b, relative imports, ~/, absolute paths) while flagging grep glob escapes', async () => {
  const root = makeTempRoot();
  const { repo, casesDir } = createSyntheticRepo(root);
  const ws = path.join(root, 'ws-grep-patterns');
  const grepOmp = writeMockOmp(root, {
    grepPatterns: ['a..b', "from '../lib", '~/.claude', '/usr/bin/env bash'],
  });
  await runHeadlessBenchmark(
    parseRunArgs([
      '--out',
      ws,
      '--configs',
      'openai-codex/gpt-6.3-astra:medium',
      '--cases',
      'code-1',
      '--cases-dir',
      casesDir,
      '--skip-probe',
    ]),
    { repoRoot: repo, ompBin: grepOmp },
  );
  const meta = readJson(path.join(ws, 'code-1', 'C1-gpt-6.3-astra-medium', 'run-1', 'meta.json'));
  assert.deepEqual(meta.reviewers.full.readScope.outside, []);

  const runDir = path.join(ws, 'code-1', 'C1-gpt-6.3-astra-medium', 'run-1');
  const workDir = path.join(runDir, 'work');
  const badEntries = [
    { type: 'session', version: 1, cwd: workDir },
    {
      type: 'message',
      timestamp: '2026-12-23T12:00:01.000Z',
      runtime: { version: VERIFIED_OMP },
      message: {
        role: 'assistant',
        provider: 'openai-codex',
        model: 'gpt-6.3-astra',
        usage: { input: 10, cacheRead: 0, cacheWrite: 0, output: 10 },
        content: [
          { type: 'toolCall', id: 'g1', name: 'grep', arguments: { path: path.join(workDir, 'snapshot'), glob: '../secret/*' } },
          { type: 'toolCall', id: 'g2', name: 'glob', arguments: { path: path.join(workDir, 'snapshot'), pattern: '../secret/*' } },
        ],
      },
    },
  ];
  const badScope = score.evaluateHeadlessReadScope(badEntries, {
    runDir,
    workDir,
    caseDir: path.join(ws, 'code-1'),
    family: 'code',
    sessionFile: null,
  });
  assert.ok(badScope.outside.some((entry) => entry.includes('grep glob: ../secret/*')));
  assert.ok(badScope.outside.some((entry) => entry.includes('glob pattern: ../secret/*')));
});

test('run.mjs validates held-out --keys before probe spend and does not corrupt manifest strings for --keys .', async () => {
  const root = makeTempRoot();
  const { repo, casesDir, base, head } = createSyntheticRepo(root);
  put(casesDir, 'heldout/held-1-plan.md', '# Plan 301\n\n## Goal\nReturn 2.\n');
  put(casesDir, 'heldout/held-1.json', {
    id: 'held-1',
    kind: 'code',
    split: 'heldout',
    issue: 301,
    round: 1,
    base,
    head,
    plan: 'held-1-plan.md',
  });

  const emptyKeysDir = path.join(root, 'empty-keys');
  fs.mkdirSync(emptyKeysDir, { recursive: true });
  const wsEmptyKeys = path.join(root, 'ws-empty-keys');
  const probeLog = path.join(root, 'heldout-empty.log');
  const mockOmp = writeMockOmp(root, { logFile: probeLog });

  const emptyKeysOpts = parseRunArgs([
    '--out',
    wsEmptyKeys,
    '--configs',
    'openai-codex/gpt-6.3-astra:medium',
    '--cases',
    'held-1',
    '--cases-dir',
    casesDir,
    '--keys',
    emptyKeysDir,
  ]);
  await assert.rejects(
    () => runHeadlessBenchmark(emptyKeysOpts, { repoRoot: repo, ompBin: mockOmp }),
    /missing key file/,
  );
  assert.equal(fs.existsSync(probeLog), false, 'empty --keys dir must fail before probe with 0 probes/reviews dispatched');
  assert.equal(fs.existsSync(path.join(wsEmptyKeys, 'manifest.json')), false);

  const wsDotKeys = path.join(root, 'ws-dot-keys');
  const dotKeysOpts = parseRunArgs([
    '--out',
    wsDotKeys,
    '--configs',
    'openai-codex/gpt-6.3-astra:medium',
    '--cases',
    'code-1',
    '--cases-dir',
    casesDir,
    '--keys',
    '.',
    '--skip-probe',
  ]);
  const manifest = await runHeadlessBenchmark(dotKeysOpts, { repoRoot: repo, ompBin: mockOmp });
  assert.equal(manifest.ompVersion, VERIFIED_OMP, '--keys . must not corrupt dots in ompVersion');
  assert.equal(manifest.configs[0].model, 'openai-codex/gpt-6.3-astra', '--keys . must not corrupt dots in model name');
  assert.equal(manifest.cases[0].split, 'dev');
  const rawManifest = fs.readFileSync(path.join(wsDotKeys, 'manifest.json'), 'utf8');
  assert.equal(rawManifest.includes('<redacted-keys-dir>'), false, '--keys . must not corrupt unrelated manifest text');
});

test('run.mjs prunes stale runs, configs, and dropped managed cases while preserving arbitrary user directories', async () => {
  const root = makeTempRoot();
  const { repo, casesDir } = createSyntheticRepo(root);
  const ws = path.join(root, 'ws-prune-runs');
  const mockOmp = writeMockOmp(root);

  await runHeadlessBenchmark(
    parseRunArgs([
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
      '--skip-probe',
    ]),
    { repoRoot: repo, ompBin: mockOmp },
  );
  assert.equal(fs.existsSync(path.join(ws, 'code-1', 'C1-gpt-6.3-astra-medium', 'run-2')), true);
  assert.equal(fs.existsSync(path.join(ws, 'code-1', 'C1-gpt-6.2-sol-medium', 'run-1')), true);
  assert.equal(fs.existsSync(path.join(ws, 'code-2', 'case.json')), true);
  assert.equal(fs.existsSync(path.join(ws, 'code-2', '.staged-digest')), true);

  put(ws, 'code-1/notes/keep.txt', 'user notes inside case\n');
  put(ws, 'code-1/C1-user-notes/keep.txt', 'user folder with arm-like prefix\n');
  put(ws, 'user-scratch/keep.txt', 'user folder in workspace root\n');

  await runHeadlessBenchmark(
    parseRunArgs([
      '--out',
      ws,
      '--configs',
      'openai-codex/gpt-6.3-astra:medium',
      '--cases',
      'code-1',
      '--cases-dir',
      casesDir,
      '--runs',
      '1',
      '--skip-probe',
    ]),
    { repoRoot: repo, ompBin: mockOmp },
  );
  assert.equal(fs.existsSync(path.join(ws, 'code-1', 'C1-gpt-6.3-astra-medium', 'run-2')), false, 'stale run-2 must be pruned');
  assert.equal(fs.existsSync(path.join(ws, 'code-1', 'C1-gpt-6.2-sol-medium')), false, 'stale dropped config must be pruned');
  assert.equal(fs.existsSync(path.join(ws, 'code-2')), false, 'dropped managed case code-2 must be pruned');
  assert.equal(fs.readFileSync(path.join(ws, 'code-1', 'notes', 'keep.txt'), 'utf8'), 'user notes inside case\n');
  assert.equal(
    fs.readFileSync(path.join(ws, 'code-1', 'C1-user-notes', 'keep.txt'), 'utf8'),
    'user folder with arm-like prefix\n',
  );
  assert.equal(fs.readFileSync(path.join(ws, 'user-scratch', 'keep.txt'), 'utf8'), 'user folder in workspace root\n');

  const findingsDoc = score.findingsCommand(ws);
  score.pairsCommand(ws, casesDir);
  put(ws, 'judgments.json', {
    matches: findingsDoc.findings.map((finding) => ({
      finding: finding.blind,
      known: 'D101',
      verdict: 'match',
      reason: 'matched',
    })),
    adjudications: [],
  });
  const scores = score.reportCommand(ws, { configs: ['gpt-6.3-astra-medium'] });
  assert.equal(scores.runs.length, 1, 'report after --runs 2 then --runs 1 must have exactly 1 run');
  const report = fs.readFileSync(path.join(ws, 'report.md'), 'utf8');
  assert.match(report, /\| Runs \| 1 \|/);
});

test('prepareStandaloneCaseWorkspace rolls back cleanly when rename fails at case.json during restaging', () => {
  const root = makeTempRoot();
  const { repo, casesDir, base } = createSyntheticRepo(root);
  const ws = path.join(root, 'ws-rollback');
  const casePath = path.join(casesDir, 'dev', 'code-1.json');

  const initial = prepareStandaloneCaseWorkspace({ repo, casePath, keys: null, ws });
  const caseDir = initial.caseDir;
  const origSnapshot = fs.readFileSync(path.join(caseDir, 'snapshot', 'src', 'app.mjs'), 'utf8');
  const origDiff = fs.readFileSync(path.join(caseDir, 'full.diff'), 'utf8');
  const origPlan = fs.readFileSync(path.join(caseDir, 'plan.md'), 'utf8');
  const origCaseJson = fs.readFileSync(path.join(caseDir, 'case.json'), 'utf8');
  const origDigest = fs.readFileSync(path.join(caseDir, '.staged-digest'), 'utf8');

  put(repo, 'src/app.mjs', 'export const value = 99;\n');
  gitIn(repo, 'add', '-A');
  gitIn(repo, 'commit', '-q', '-m', 'head-v2');
  const headV2 = gitIn(repo, 'rev-parse', 'HEAD').trim();
  put(casesDir, 'dev/code-1-plan.md', '# Plan 101\n\n## Goal\nReturn 99.\n');
  put(casesDir, 'dev/code-1.json', {
    id: 'code-1',
    kind: 'code',
    split: 'dev',
    issue: 101,
    round: 1,
    base,
    head: headV2,
    plan: 'code-1-plan.md',
    known: [{ id: 'D101', locator: 'src/app.mjs:1', severity: 'HIGH', title: 'wrong constant' }],
  });

  const realRenameSync = fs.renameSync.bind(fs);
  const targetCaseJson = path.join(caseDir, 'case.json');
  const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((oldPath, newPath) => {
    if (String(oldPath).includes('.stage-') && path.resolve(String(newPath)) === path.resolve(targetCaseJson)) {
      throw new Error('EACCES: injected rename failure at case.json');
    }
    return realRenameSync(oldPath, newPath);
  });

  try {
    assert.throws(
      () => prepareStandaloneCaseWorkspace({ repo, casePath, keys: null, ws }),
      /injected rename failure at case\.json/,
    );
  } finally {
    renameSpy.mockRestore();
  }

  assert.equal(fs.readFileSync(path.join(caseDir, 'snapshot', 'src', 'app.mjs'), 'utf8'), origSnapshot);
  assert.equal(fs.readFileSync(path.join(caseDir, 'full.diff'), 'utf8'), origDiff);
  assert.equal(fs.readFileSync(path.join(caseDir, 'plan.md'), 'utf8'), origPlan);
  assert.equal(fs.readFileSync(path.join(caseDir, 'case.json'), 'utf8'), origCaseJson);
  assert.equal(fs.readFileSync(path.join(caseDir, '.staged-digest'), 'utf8'), origDigest);
  const wsEntries = fs.readdirSync(ws);
  assert.equal(
    wsEntries.some((name) => name.startsWith('.stage-') || name.startsWith('.backup-')),
    false,
    'rollback must leave no temporary stage or backup directories behind',
  );
});

test('run.mjs includes judgeCostUsd alongside reviewer spend in manifest summary when chained judge runs', async () => {
  const root = makeTempRoot();
  const { repo, casesDir } = createSyntheticRepo(root);
  const ws = path.join(root, 'ws-chained-eval');
  const outReport = path.join(root, 'chained-report.md');

  const dualScript = path.join(root, 'mock-omp-dual.mjs');
  fs.writeFileSync(
    dualScript,
    `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const version = ${JSON.stringify(VERIFIED_OMP)};
if (args[0] === '--version') {
  console.log('omp/' + version);
  process.exit(0);
}
if (args[0] === 'models' && args[1] === 'find') {
  const selector = args[2];
  const slash = selector.indexOf('/');
  console.log(JSON.stringify({
    models: [{ selector, provider: selector.slice(0, slash), id: selector.slice(slash + 1), thinking: ['medium', 'high'] }],
  }));
  process.exit(0);
}
const getFlag = (flag) => {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : null;
};
const modelSelector = getFlag('--model') ?? 'openai-codex/gpt-6.3-astra';
const thinking = getFlag('--thinking') ?? 'medium';
const sessionDir = getFlag('--session-dir');
const cwd = getFlag('--cwd') ?? process.cwd();
const prompt = args[args.length - 1] ?? '';
const slash = modelSelector.indexOf('/');
const provider = modelSelector.slice(0, slash);
const modelId = modelSelector.slice(slash + 1);

const shardMatch = /Shard input file: ([^\\n]+)/.exec(prompt);
let replyText;
let costTotal;
if (shardMatch) {
  const shard = JSON.parse(fs.readFileSync(path.join(cwd, shardMatch[1].trim()), 'utf8'));
  const matches = [];
  for (const c of shard.cases) {
    for (const r of c.runs) {
      for (const pair of r.pairs) {
        matches.push({ finding: pair.finding, known: pair.known, verdict: 'match', reason: 'matched defect' });
      }
    }
  }
  replyText = JSON.stringify({ matches, reargued: [], adjudications: [] });
  costTotal = 0.025;
} else {
  replyText = ${JSON.stringify(CODE_BLOCK)};
  costTotal = 0.015;
}

const entries = [
  { type: 'session', version: 1 },
  { type: 'model_change', model: modelSelector, runtime: { version } },
  { type: 'thinking_level_change', thinkingLevel: thinking, runtime: { version } },
  { type: 'message', timestamp: '2026-12-23T12:00:00.000Z', runtime: { version }, message: { role: 'user', content: 'go' } },
  {
    type: 'message',
    timestamp: '2026-12-23T12:00:02.000Z',
    runtime: { version },
    message: {
      role: 'assistant',
      provider,
      model: modelId,
      serviceTier: 'default',
      usage: { input: 200, cacheRead: 0, cacheWrite: 0, output: 50, cost: { total: costTotal } },
      content: [{ type: 'text', text: replyText }],
    },
  },
];
if (sessionDir) {
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(path.join(sessionDir, 'run.jsonl'), entries.map((e) => JSON.stringify(e)).join('\\n') + '\\n');
}
console.log(JSON.stringify({ type: 'message_end', message: entries[4].message }));
`,
  );
  fs.chmodSync(dualScript, 0o755);

  const manifest = await runHeadlessBenchmark(
    parseRunArgs([
      '--out',
      ws,
      '--configs',
      'openai-codex/gpt-6.3-astra:medium',
      '--cases',
      'code-1',
      '--cases-dir',
      casesDir,
      '--skip-probe',
      '--judge-model',
      'anthropic/claude-opus-5-6',
      '--judge-effort',
      'high',
      '--out-report',
      outReport,
    ]),
    { repoRoot: repo, ompBin: dualScript },
  );
  assert.equal(manifest.status, 'completed');
  assert.equal(manifest.summary.reviewerCostUsd, 0.015);
  assert.equal(manifest.summary.judgeCostUsd, 0.025);
  assert.equal(manifest.summary.totalCostUsd, 0.04);
  assert.equal(fs.existsSync(outReport), true);
});

test('spawnProcessGroup kills SIGTERM-ignoring grandchild cleanly under standalone Node and Bun without premature exit 13', async () => {
  const root = makeTempRoot();
  const processModuleUrl = pathToFileURL(path.join(SKILL_DIR, 'scripts/lib/process.mjs')).href;
  const grandchildScript = path.join(root, 'stubborn-gc.mjs');
  fs.writeFileSync(grandchildScript, "process.on('SIGTERM', () => {}); setInterval(() => {}, 10000);\n");
  const parentScript = path.join(root, 'fast-parent.mjs');
  fs.writeFileSync(
    parentScript,
    `import { spawn } from 'node:child_process';
import fs from 'node:fs';
const pidFile = process.argv[2];
const gc = spawn(process.execPath, [${JSON.stringify(grandchildScript)}], { stdio: 'ignore' });
fs.writeFileSync(pidFile, String(gc.pid));
process.on('SIGTERM', () => process.exit(0));
setInterval(() => {}, 10000);
`,
  );

  for (const [label, runtimeBin] of [
    ['node', 'node'],
    ['bun', 'bun'],
  ]) {
    const pidFile = path.join(root, `${label}-gc.pid`);
    const harnessScript = path.join(root, `harness-${label}.mjs`);
    fs.writeFileSync(
      harnessScript,
      `import { spawnProcessGroup } from ${JSON.stringify(processModuleUrl)};
const res = await spawnProcessGroup(process.execPath, [${JSON.stringify(parentScript)}, ${JSON.stringify(pidFile)}], {
  timeoutMs: 200,
  terminationGraceMs: 150,
});
console.log(JSON.stringify({ timedOut: res.timedOut }));
`,
    );
    const run = spawnSync(runtimeBin, [harnessScript], { encoding: 'utf8', timeout: 10000 });
    assert.equal(run.status, 0, `${label} exited with ${run.status}: ${run.stderr}`);
    const parsed = JSON.parse(run.stdout.trim().split('\n').pop());
    assert.equal(parsed.timedOut, true);
    const gcPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    assert.ok(Number.isInteger(gcPid) && gcPid > 0);
    await new Promise((resolve) => setTimeout(resolve, 100));
    let alive = true;
    try {
      process.kill(gcPid, 0);
    } catch {
      alive = false;
    }
    assert.equal(alive, false, `${label}: SIGTERM-ignoring grandchild must be dead after grace`);
  }
});

test('evaluateHeadlessReadScope allows headless stem url-search grep results for allowed URLs and valid mixed targets while rejecting reads, forbidden URLs, invalid mixed targets, and symlinks', () => {
  const root = makeTempRoot();
  const caseDir = path.join(root, 'code-1');
  const runDir = path.join(caseDir, 'C1-gpt-6.3-astra-medium', 'run-1');
  const workDir = path.join(runDir, 'work');
  const sessionDir = path.join(runDir, 'session');
  const sessionFile = path.join(sessionDir, '2026-12-23T12-00-00Z_abc.jsonl');
  const stemCacheDir = path.join(sessionDir, '2026-12-23T12-00-00Z_abc', 'url-search');
  put(caseDir, 'snapshot/src/app.mjs', 'export const value = 1;\n');
  put(caseDir, 'full.diff', 'diff --git a/src/app.mjs b/src/app.mjs\n');
  put(workDir, 'snapshot/src/app.mjs', 'export const value = 1;\n');
  fs.mkdirSync(stemCacheDir, { recursive: true });
  fs.writeFileSync(sessionFile, '{"type":"session","version":1}\n');

  const redirectedCacheFile = path.join(stemCacheDir, '1k9z0a2b.md');
  fs.writeFileSync(redirectedCacheFile, '# Fast mode docs\n');
  const negotiatedCacheFile = path.join(stemCacheDir, '9x8y7z6w.txt');
  fs.writeFileSync(negotiatedCacheFile, '# Bun check docs\n');

  const makeEntries = (toolCalls, toolResults) => [
    { type: 'session', version: 1, cwd: workDir },
    {
      type: 'message',
      timestamp: '2026-12-23T12:00:01.000Z',
      runtime: { version: VERIFIED_OMP },
      message: {
        role: 'assistant',
        provider: 'openai-codex',
        model: 'gpt-6.3-astra',
        usage: { input: 10, cacheRead: 0, cacheWrite: 0, output: 10 },
        content: toolCalls,
      },
    },
    ...toolResults.map((result) => ({
      type: 'message',
      timestamp: '2026-12-23T12:00:02.000Z',
      runtime: { version: VERIFIED_OMP },
      message: { role: 'toolResult', isError: false, ...result },
    })),
  ];

  const allowedEntries = makeEntries(
    [
      {
        type: 'toolCall',
        id: 'g-redirect',
        name: 'grep',
        arguments: { path: 'https://docs.example.com/priority-processing/#pricing', pattern: 'fast' },
      },
      {
        type: 'toolCall',
        id: 'g-negotiate',
        name: 'grep',
        arguments: { path: 'https://bun.com/docs/runtime/check#flags', pattern: 'check' },
      },
    ],
    [
      {
        toolCallId: 'g-redirect',
        details: { cwd: workDir, files: [redirectedCacheFile] },
        content: [{ type: 'text', text: 'matched' }],
      },
      {
        toolCallId: 'g-negotiate',
        details: { cwd: workDir, files: [negotiatedCacheFile] },
        content: [{ type: 'text', text: 'matched' }],
      },
    ],
  );
  const allowedScope = score.evaluateHeadlessReadScope(allowedEntries, {
    runDir,
    workDir,
    caseDir,
    family: 'code',
    sessionFile,
  });
  assert.deepEqual(allowedScope.outside, []);

  const directReadEntries = makeEntries(
    [{ type: 'toolCall', id: 'r1', name: 'read', arguments: { path: redirectedCacheFile } }],
    [{ toolCallId: 'r1', content: [{ type: 'text', text: '# Fast mode docs' }] }],
  );
  const directReadScope = score.evaluateHeadlessReadScope(directReadEntries, {
    runDir,
    workDir,
    caseDir,
    family: 'code',
    sessionFile,
  });
  assert.ok(directReadScope.outside.includes(redirectedCacheFile));

  const forbiddenUrlEntries = makeEntries(
    [
      {
        type: 'toolCall',
        id: 'g-forbid',
        name: 'grep',
        arguments: { path: 'https://github.com/DocksDocks/docks-kit/blob/main/README.md', pattern: 'docks' },
      },
    ],
    [
      {
        toolCallId: 'g-forbid',
        details: { cwd: workDir, files: [redirectedCacheFile] },
        content: [{ type: 'text', text: 'matched' }],
      },
    ],
  );
  const forbiddenScope = score.evaluateHeadlessReadScope(forbiddenUrlEntries, {
    runDir,
    workDir,
    caseDir,
    family: 'code',
    sessionFile,
  });
  assert.ok(forbiddenScope.outside.some((entry) => entry.includes('grep result:')));
  assert.ok(forbiddenScope.outside.some((entry) => entry.includes('DocksDocks/docks-kit')));

  const localAppPath = path.join(workDir, 'snapshot', 'src', 'app.mjs');
  const mixedTargetEntries = makeEntries(
    [
      {
        type: 'toolCall',
        id: 'g-mixed',
        name: 'grep',
        arguments: {
          path: `${localAppPath};https://bun.com/docs/runtime/check`,
          pattern: 'value',
        },
      },
    ],
    [
      {
        toolCallId: 'g-mixed',
        details: { cwd: workDir, files: [redirectedCacheFile, localAppPath] },
        content: [{ type: 'text', text: 'matched' }],
      },
    ],
  );
  const mixedScope = score.evaluateHeadlessReadScope(mixedTargetEntries, {
    runDir,
    workDir,
    caseDir,
    family: 'code',
    sessionFile,
  });
  assert.deepEqual(mixedScope.outside, []);

  const outsideSecret = path.join(root, 'secret.txt');
  fs.writeFileSync(outsideSecret, 'secret\n');
  const missingOutside = path.join(root, 'missing-outside.txt');

  const rejectedMixedCases = [
    {
      label: 'outside local path plus allowed URL',
      entries: makeEntries(
        [
          {
            type: 'toolCall',
            id: 'g-mixed-outside',
            name: 'grep',
            arguments: {
              path: `${outsideSecret};https://bun.com/docs/runtime/check`,
              pattern: 'secret',
            },
          },
        ],
        [
          {
            toolCallId: 'g-mixed-outside',
            details: { cwd: workDir, files: [redirectedCacheFile] },
            content: [{ type: 'text', text: 'matched' }],
          },
        ],
      ),
    },
    {
      label: 'direct url-search path plus allowed URL',
      entries: makeEntries(
        [
          {
            type: 'toolCall',
            id: 'g-mixed-cache',
            name: 'grep',
            arguments: {
              path: `${redirectedCacheFile};https://bun.com/docs/runtime/check`,
              pattern: 'fast',
            },
          },
        ],
        [
          {
            toolCallId: 'g-mixed-cache',
            details: { cwd: workDir, files: [redirectedCacheFile] },
            content: [{ type: 'text', text: 'matched' }],
          },
        ],
      ),
    },
    {
      label: 'forbidden URL plus allowed URL',
      entries: makeEntries(
        [
          {
            type: 'toolCall',
            id: 'g-mixed-forbid-url',
            name: 'grep',
            arguments: {
              path: 'https://github.com/DocksDocks/docks-kit/blob/main/README.md;https://bun.com/docs/runtime/check',
              pattern: 'docks',
            },
          },
        ],
        [
          {
            toolCallId: 'g-mixed-forbid-url',
            details: { cwd: workDir, files: [redirectedCacheFile] },
            content: [{ type: 'text', text: 'matched' }],
          },
        ],
      ),
    },
    {
      label: 'failed call with missing outside local path plus allowed URL',
      entries: makeEntries(
        [
          {
            type: 'toolCall',
            id: 'g-mixed-missing',
            name: 'grep',
            arguments: {
              path: `${missingOutside};https://bun.com/docs/runtime/check`,
              pattern: 'missing',
            },
          },
        ],
        [
          {
            toolCallId: 'g-mixed-missing',
            isError: true,
            details: { cwd: workDir, files: [redirectedCacheFile] },
            content: [{ type: 'text', text: 'not found' }],
          },
        ],
      ),
    },
    {
      label: 'repeat outside violation across two calls',
      entries: makeEntries(
        [
          {
            type: 'toolCall',
            id: 'g-outside-1',
            name: 'grep',
            arguments: {
              path: outsideSecret,
              pattern: 'secret',
            },
          },
          {
            type: 'toolCall',
            id: 'g-outside-2',
            name: 'grep',
            arguments: {
              path: `${outsideSecret};https://bun.com/docs/runtime/check`,
              pattern: 'secret',
            },
          },
        ],
        [
          {
            toolCallId: 'g-outside-1',
            details: { cwd: workDir, files: [] },
            content: [{ type: 'text', text: 'none' }],
          },
          {
            toolCallId: 'g-outside-2',
            details: { cwd: workDir, files: [redirectedCacheFile] },
            content: [{ type: 'text', text: 'matched' }],
          },
        ],
      ),
    },
    {
      label: 'local-only path returning url-search file',
      entries: makeEntries(
        [
          {
            type: 'toolCall',
            id: 'g-local-cache',
            name: 'grep',
            arguments: {
              path: localAppPath,
              pattern: 'value',
            },
          },
        ],
        [
          {
            toolCallId: 'g-local-cache',
            details: { cwd: workDir, files: [redirectedCacheFile] },
            content: [{ type: 'text', text: 'matched' }],
          },
        ],
      ),
    },
  ];
  for (const { label, entries } of rejectedMixedCases) {
    const scope = score.evaluateHeadlessReadScope(entries, {
      runDir,
      workDir,
      caseDir,
      family: 'code',
      sessionFile,
    });
    assert.ok(
      scope.outside.includes(`grep result: ${redirectedCacheFile}`),
      `${label}: expected grep result violation in ${JSON.stringify(scope.outside)}`,
    );
  }

  const mixedDisallowedGlobEntries = makeEntries(
    [
      {
        type: 'toolCall',
        id: 'g-mixed-bad-glob',
        name: 'grep',
        arguments: {
          path: `${localAppPath};https://bun.com/docs/runtime/check`,
          glob: '../**',
          pattern: 'value',
        },
      },
    ],
    [
      {
        toolCallId: 'g-mixed-bad-glob',
        details: { cwd: workDir, files: [redirectedCacheFile] },
        content: [{ type: 'text', text: 'matched' }],
      },
    ],
  );
  const mixedDisallowedGlobScope = score.evaluateHeadlessReadScope(mixedDisallowedGlobEntries, {
    runDir,
    workDir,
    caseDir,
    family: 'code',
    sessionFile,
  });
  assert.ok(
    mixedDisallowedGlobScope.outside.includes(`grep result: ${redirectedCacheFile}`),
    `disallowed glob: expected grep result violation in ${JSON.stringify(mixedDisallowedGlobScope.outside)}`,
  );
  assert.ok(
    mixedDisallowedGlobScope.outside.includes('grep glob: ../**'),
    `disallowed glob: expected grep glob violation in ${JSON.stringify(mixedDisallowedGlobScope.outside)}`,
  );

  const mixedDotDotPatternEntries = makeEntries(
    [
      {
        type: 'toolCall',
        id: 'g-mixed-dotdot-pattern',
        name: 'grep',
        arguments: {
          path: `${localAppPath};https://bun.com/docs/runtime/check`,
          pattern: '..',
        },
      },
    ],
    [
      {
        toolCallId: 'g-mixed-dotdot-pattern',
        details: { cwd: workDir, files: [redirectedCacheFile] },
        content: [{ type: 'text', text: 'matched' }],
      },
    ],
  );
  const mixedDotDotPatternScope = score.evaluateHeadlessReadScope(mixedDotDotPatternEntries, {
    runDir,
    workDir,
    caseDir,
    family: 'code',
    sessionFile,
  });
  assert.deepEqual(mixedDotDotPatternScope.outside, []);

  const linkedFile = path.join(stemCacheDir, 'abcd1234.md');
  fs.symlinkSync(outsideSecret, linkedFile);
  const linkedFileEntries = makeEntries(
    [
      {
        type: 'toolCall',
        id: 'g-link-file',
        name: 'grep',
        arguments: { path: 'https://bun.com/docs/runtime/check', pattern: 'secret' },
      },
    ],
    [
      {
        toolCallId: 'g-link-file',
        details: { cwd: workDir, files: [linkedFile] },
        content: [{ type: 'text', text: 'matched' }],
      },
    ],
  );
  const linkedFileScope = score.evaluateHeadlessReadScope(linkedFileEntries, {
    runDir,
    workDir,
    caseDir,
    family: 'code',
    sessionFile,
  });
  assert.ok(linkedFileScope.outside.includes(`grep result: ${linkedFile}`));

  const linkedSessionDir = path.join(root, 'linked-session');
  const linkedSessionFile = path.join(linkedSessionDir, 'run.jsonl');
  const externalCacheDir = path.join(root, 'external-cache');
  fs.mkdirSync(path.join(linkedSessionDir, 'run'), { recursive: true });
  fs.mkdirSync(externalCacheDir, { recursive: true });
  fs.writeFileSync(linkedSessionFile, '{"type":"session","version":1}\n');
  fs.writeFileSync(path.join(externalCacheDir, '1k9z0a2b.md'), 'cached\n');
  const linkedUrlSearchDir = path.join(linkedSessionDir, 'run', 'url-search');
  fs.symlinkSync(externalCacheDir, linkedUrlSearchDir);
  assert.equal(score.headlessUrlCacheForSession(linkedSessionFile), null);
  const linkedDirFile = path.join(linkedUrlSearchDir, '1k9z0a2b.md');
  const linkedDirEntries = makeEntries(
    [
      {
        type: 'toolCall',
        id: 'g-link-dir',
        name: 'grep',
        arguments: { path: 'https://bun.com/docs/runtime/check', pattern: 'cached' },
      },
    ],
    [
      {
        toolCallId: 'g-link-dir',
        details: { cwd: workDir, files: [linkedDirFile] },
        content: [{ type: 'text', text: 'matched' }],
      },
    ],
  );
  const linkedDirScope = score.evaluateHeadlessReadScope(linkedDirEntries, {
    runDir,
    workDir,
    caseDir,
    family: 'code',
    sessionFile: linkedSessionFile,
  });
  assert.ok(linkedDirScope.outside.includes(`grep result: ${linkedDirFile}`));
});

function writeMockVerifierOmp(
  root,
  {
    verifierMode = 'keep',
    verifierReply = null,
    verifierExitCode = 0,
    judgeExitCode = 0,
    reviewerServedModel = null,
    verifierCorruptSession = false,
    codeBlock = CODE_BLOCK,
    verifierReadOutside = null,
    logFile = null,
    servedTier = 'default',
  } = {},
) {
  const script = path.join(root, `mock-verifier-omp-${Math.random().toString(36).slice(2, 8)}.mjs`);
  const code = `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const version = ${JSON.stringify(VERIFIED_OMP)};
const verifierMode = ${JSON.stringify(verifierMode)};
const verifierReply = ${JSON.stringify(verifierReply)};
const verifierExitCode = ${JSON.stringify(verifierExitCode)};
const judgeExitCode = ${JSON.stringify(judgeExitCode)};
const reviewerServedModel = ${JSON.stringify(reviewerServedModel)};
const verifierCorruptSession = ${JSON.stringify(verifierCorruptSession)};
const codeBlock = ${JSON.stringify(codeBlock)};
const verifierReadOutside = ${JSON.stringify(verifierReadOutside)};
const logFile = ${JSON.stringify(logFile)};
const servedTier = ${JSON.stringify(servedTier)};

if (args[0] === '--version') {
  console.log('omp/' + version);
  process.exit(0);
}
if (args[0] === 'models' && args[1] === 'find') {
  const selector = args[2];
  const slash = selector.indexOf('/');
  console.log(JSON.stringify({
    models: [{ selector, provider: selector.slice(0, slash), id: selector.slice(slash + 1), thinking: ['low', 'medium', 'high'] }],
  }));
  process.exit(0);
}
const getFlag = (flag) => {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : null;
};
const modelSelector = getFlag('--model') ?? 'openai-codex/gpt-6.3-astra';
const thinking = getFlag('--thinking') ?? 'medium';
const sessionDir = getFlag('--session-dir');
const cwd = getFlag('--cwd') ?? process.cwd();
const toolsArg = getFlag('--tools');
const configArg = getFlag('--config');
const prompt = args[args.length - 1] ?? '';
const slash = modelSelector.indexOf('/');
const provider = modelSelector.slice(0, slash);
const modelId = modelSelector.slice(slash + 1);

const isProbe = prompt.trim() === 'Reply with ok.';
const isVerifier = !isProbe && prompt.includes('Verify each candidate finding of review round');
const isJudge = !isProbe && !isVerifier && /Shard input file: ([^\\n]+)/.test(prompt);
const effectiveModelSelector = !isProbe && !isVerifier && !isJudge && reviewerServedModel ? reviewerServedModel : modelSelector;
const effSlash = effectiveModelSelector.indexOf('/');
const servedProvider = effectiveModelSelector.slice(0, effSlash);
const servedModelId = effectiveModelSelector.slice(effSlash + 1);

if (logFile) {
  fs.appendFileSync(
    logFile,
    JSON.stringify({
      role: isProbe ? 'probe' : isVerifier ? 'verifier' : isJudge ? 'judge' : 'reviewer',
      modelSelector,
      thinking,
      toolsArg,
      configArg: configArg ? path.basename(configArg) : null,
      cwd,
      sessionDir,
      prompt,
      promptHasVerifierHeader: prompt.includes('# Review Verifier Agent') || prompt.includes('# Review Verifier'),
    }) + '\\n',
  );
}

if (isVerifier && verifierExitCode !== 0) {
  console.error('simulated verifier exit failure');
  process.exit(verifierExitCode);
}

let replyText;
let costTotal;
const toolCalls = [];
if (isProbe) {
  replyText = 'ok';
  costTotal = 0.001;
} else if (isJudge) {
  const shardMatch = /Shard input file: ([^\\n]+)/.exec(prompt);
  const shard = JSON.parse(fs.readFileSync(path.join(cwd, shardMatch[1].trim()), 'utf8'));
  const matches = [];
  for (const c of shard.cases) {
    for (const r of c.runs) {
      for (const pair of r.pairs) {
        matches.push({ finding: pair.finding, known: pair.known, verdict: 'match', reason: 'matched defect' });
      }
    }
  }
  replyText = JSON.stringify({ matches, reargued: [], adjudications: [] });
  costTotal = 0.02;
} else if (isVerifier) {
  const findingIds = [...prompt.matchAll(/^Finding ([^\\s:]+):/gm)].map((match) => match[1]);
  toolCalls.push({ type: 'toolCall', id: 'vtc1', name: 'read', arguments: { path: path.join(cwd, 'snapshot', 'src', 'app.mjs') } });
  if (verifierReadOutside) {
    toolCalls.push({ type: 'toolCall', id: 'vtc2', name: 'read', arguments: { path: verifierReadOutside } });
  }
  if (verifierReply !== null) {
    replyText = verifierReply.replace(/\\$(\\d+)/g, (_match, num) => findingIds[Number(num) - 1] ?? '');
  } else if (verifierMode === 'missing') {
    replyText = '### Review verification';
  } else if (verifierMode === 'keep') {
    replyText = [
      '### Review verification',
      '',
      ...findingIds.map((id) => '- \`' + id + '\`: keep - snapshot/src/app.mjs:1 returns 1 instead of 2.'),
    ].join('\\n');
  } else {
    replyText = [
      '### Review verification',
      '',
      ...findingIds.map((id) => '- \`' + id + '\`: ' + verifierMode + ' - snapshot/src/app.mjs:1 checked.'),
    ].join('\\n');
  }
  costTotal = 0.008;
} else {
  const isPlan = prompt.includes('Plan review of plan issue');
  toolCalls.push({ type: 'toolCall', id: 'rtc1', name: 'read', arguments: { path: path.join(cwd, 'plan.md') } });
  replyText = isPlan ? ${JSON.stringify(PLAN_BLOCK)} : codeBlock;
  costTotal = 0.015;
}

const assistantEntries = [];
const stdoutMessages = [];
if (toolCalls.length > 0) {
  const toolTurnMsg = {
    role: 'assistant',
    provider: servedProvider,
    model: servedModelId,
    serviceTier: servedTier,
    stopReason: 'toolUse',
    usage: { input: 100, cacheRead: 0, cacheWrite: 0, output: 20, cost: { total: 0.002 } },
    content: toolCalls,
  };
  assistantEntries.push({ type: 'message', timestamp: '2026-12-23T12:00:01.000Z', runtime: { version }, message: toolTurnMsg });
  for (const call of toolCalls) {
    assistantEntries.push({
      type: 'message',
      timestamp: '2026-12-23T12:00:02.000Z',
      runtime: { version },
      message: { role: 'toolResult', toolCallId: call.id, isError: false, content: [{ type: 'text', text: 'ok' }] },
    });
  }
  stdoutMessages.push(toolTurnMsg);
  costTotal = Number((costTotal - 0.002).toFixed(6));
}
const finalMsg = {
  role: 'assistant',
  provider: servedProvider,
  model: servedModelId,
  serviceTier: servedTier,
  stopReason: 'stop',
  usage: { input: 200, cacheRead: 0, cacheWrite: 0, output: 40, cost: { total: costTotal } },
  content: [{ type: 'text', text: replyText }],
};
assistantEntries.push({ type: 'message', timestamp: '2026-12-23T12:00:04.000Z', runtime: { version }, message: finalMsg });
stdoutMessages.push(finalMsg);

const entries = [
  { type: 'session', version: 1, cwd },
  { type: 'model_change', model: modelSelector, runtime: { version } },
  { type: 'thinking_level_change', thinkingLevel: thinking, runtime: { version } },
  { type: 'message', timestamp: '2026-12-23T12:00:00.000Z', runtime: { version }, message: { role: 'user', content: prompt } },
  ...assistantEntries,
];
if (sessionDir) {
  fs.mkdirSync(sessionDir, { recursive: true });
  const content =
    isVerifier && verifierCorruptSession
      ? '{not valid json\\n'
      : entries.map((e) => JSON.stringify(e)).join('\\n') + '\\n';
  fs.writeFileSync(path.join(sessionDir, 'run.jsonl'), content);
}
for (const message of stdoutMessages) {
  console.log(JSON.stringify({ type: 'message_end', message }));
}
if (isJudge && judgeExitCode !== 0) {
  console.error('simulated judge exit failure');
  process.exit(judgeExitCode);
}
`;
  fs.writeFileSync(script, code);
  fs.chmodSync(script, 0o755);
  return script;
}

test('run.mjs validates --verifier selector arguments', () => {
  const root = makeTempRoot();
  const ws = path.join(root, 'ws-verifier-args');

  assert.throws(
    () =>
      parseRunArgs([
        '--out',
        ws,
        '--configs',
        'openai-codex/gpt-6.3-astra:medium',
        '--cases',
        'code-1',
        '--verifier',
        'openai-codex/gpt-6.3-astra:medium,openai-codex/gpt-6.2-sol:medium',
      ]),
    /--verifier takes exactly one/,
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
        '--verifier',
        'openai-codex/gpt-6.3-astra:bogus',
      ]),
    /unknown effort bogus/,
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
        '--verifier',
        'openai-codex/gpt-6.3-astra:medium',
        '--verifier',
        'openai-codex/gpt-6.2-sol:high',
      ]),
    /--verifier may only be passed once/,
  );

  const valid = parseRunArgs([
    '--out',
    ws,
    '--configs',
    'openai-codex/gpt-6.3-astra:medium',
    '--cases',
    'code-1',
    '--verifier',
    'openai-codex/gpt-6.2-sol:high@default',
  ]);
  assert.deepEqual(valid.verifier, {
    name: 'gpt-6.2-sol-high',
    model: 'openai-codex/gpt-6.2-sol',
    effort: 'high',
    tier: 'default',
  });
});

test('run.mjs probes verifier with VERIFIER_TOOLS, runs fresh and cached Stage 2 verifier, and skips 0-finding runs', async () => {
  const root = makeTempRoot();
  const { repo, casesDir } = createSyntheticRepo(root, { includePlanCase: true, includePlugin: true });
  const ws = path.join(root, 'ws-verifier-e2e');
  const logFile = path.join(root, 'verifier-e2e.log');
  const mockOmp = writeMockVerifierOmp(root, { logFile, servedTier: 'default' });

  const options = parseRunArgs([
    '--out',
    ws,
    '--configs',
    'openai-codex/gpt-6.3-astra:medium@default',
    '--cases',
    'code-1,plan-1',
    '--cases-dir',
    casesDir,
    '--verifier',
    'openai-codex/gpt-6.3-astra:medium@default',
    '--concurrency',
    '2',
  ]);

  const planRunManagerDir = path.join(ws, 'plan-1', 'P1-gpt-6.3-astra-medium', 'run-1', 'manager');
  put(planRunManagerDir, 'verdicts.md', 'stale verdict\n');

  const first = await runHeadlessBenchmark(options, { repoRoot: repo, ompBin: mockOmp });
  assert.equal(first.status, 'completed');
  assert.deepEqual(first.verifier, {
    name: 'gpt-6.3-astra-medium',
    model: 'openai-codex/gpt-6.3-astra',
    effort: 'medium',
    tier: 'default',
  });
  assert.equal(first.summary.reviewerCostUsd, 0.03);
  assert.equal(first.summary.verifierCostUsd, 0.008);
  assert.equal(first.summary.totalCostUsd, 0.038);

  const logs = fs
    .readFileSync(logFile, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  const probeLogs = logs.filter((entry) => entry.role === 'probe');
  const verifierLogs = logs.filter((entry) => entry.role === 'verifier');
  assert.equal(probeLogs.length, 2);
  assert.equal(probeLogs[0].configArg, 'config-gpt-6.3-astra-medium.yml');
  assert.equal(probeLogs[1].configArg, 'config-verifier-gpt-6.3-astra-medium.yml');
  assert.equal(probeLogs[1].toolsArg, 'read,grep,glob,ast_grep,web_search');

  assert.equal(verifierLogs.length, 1, 'only code-1 has findings; 0-finding plan-1 must skip verifier');
  assert.equal(verifierLogs[0].toolsArg, 'read,grep,glob,ast_grep,web_search');
  assert.equal(verifierLogs[0].configArg, 'config-verifier-gpt-6.3-astra-medium.yml');
  assert.equal(verifierLogs[0].promptHasVerifierHeader, true);

  const codeRunDir = path.join(ws, 'code-1', 'C1-gpt-6.3-astra-medium', 'run-1');
  const codeVerdicts = fs.readFileSync(path.join(codeRunDir, 'manager', 'verdicts.md'), 'utf8');
  assert.match(codeVerdicts, /`code-1\/C1-gpt-6\.3-astra-medium\/run-1\/full#1`: keep - /);
  const codeMeta = readJson(path.join(codeRunDir, 'meta.json'));
  assert.deepEqual(codeMeta.managerConfig, {
    model: 'openai-codex/gpt-6.3-astra',
    effort: 'medium',
    tier: 'default',
  });
  assert.equal(codeMeta.manager.agents['manager-1'].ompVersion, VERIFIED_OMP);
  assert.deepEqual(codeMeta.manager.agents['manager-1'].readScope.outside, []);

  const planRunDir = path.join(ws, 'plan-1', 'P1-gpt-6.3-astra-medium', 'run-1');
  const planMeta = readJson(path.join(planRunDir, 'meta.json'));
  assert.deepEqual(planMeta.managerConfig, {
    model: 'openai-codex/gpt-6.3-astra',
    effort: 'medium',
    tier: 'default',
  });
  assert.equal(fs.existsSync(path.join(planRunDir, 'manager')), false, 'stale manager files must be cleaned on 0-finding run');

  const findingsDoc = score.findingsCommand(ws);
  const pairsDoc = score.pairsCommand(ws, casesDir);
  const judgments = {
    matches: [{ finding: findingsDoc.findings[0].blind, known: 'D101', verdict: 'match', reason: 'matched' }],
    adjudications: [],
  };
  const metas = {
    'code-1/C1-gpt-6.3-astra-medium/run-1': {
      ...codeMeta,
      managerVerdicts: score.managerVerdicts(codeVerdicts),
    },
    'plan-1/P1-gpt-6.3-astra-medium/run-1': planMeta,
  };
  const scored = score.scoreRuns({ findings: findingsDoc, pairs: pairsDoc, judgments, metas });
  for (const run of scored.runs) {
    assert.equal(run.manager.status, 'complete', `${run.case} manager stage must be complete`);
  }

  fs.rmSync(path.join(codeRunDir, 'manager'), { recursive: true, force: true });
  const beforeSecondCalls = logs.length;
  const second = await runHeadlessBenchmark({ ...options, skipProbe: true }, { repoRoot: repo, ompBin: mockOmp });
  const afterLogs = fs
    .readFileSync(logFile, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(afterLogs.length, beforeSecondCalls, 'cache hit must restore verdicts and meta without spawning omp');
  assert.equal(fs.existsSync(path.join(codeRunDir, 'manager', 'verdicts.md')), true);
  assert.equal(readJson(path.join(codeRunDir, 'meta.json')).manager.agents['manager-1'].ompVersion, VERIFIED_OMP);
  assert.equal(second.summary.verifierCostUsd, 0.008);
  assert.equal(second.summary.totalCostUsd, 0.038);
});

test('run.mjs fails cleanly when verifier misses finding IDs and refuses to cache out-of-scope verifier reads', async () => {
  const root = makeTempRoot();
  const { repo, casesDir } = createSyntheticRepo(root, { includePlugin: true });

  const wsMissing = path.join(root, 'ws-verifier-missing');
  const missingOmp = writeMockVerifierOmp(root, { verifierMode: 'missing' });
  await assert.rejects(
    () =>
      runHeadlessBenchmark(
        parseRunArgs([
          '--out',
          wsMissing,
          '--configs',
          'openai-codex/gpt-6.3-astra:medium',
          '--cases',
          'code-1',
          '--cases-dir',
          casesDir,
          '--verifier',
          'openai-codex/gpt-6.2-sol:high',
          '--skip-probe',
        ]),
        { repoRoot: repo, ompBin: missingOmp },
      ),
    /headless verifier missed verdicts.*code-1\/C1-gpt-6\.3-astra-medium\/run-1\/full#1/,
  );
  assert.equal(fs.existsSync(path.join(wsMissing, '.cache', 'verifier')), false);

  const wsEscape = path.join(root, 'ws-verifier-escape');
  const escapeOmp = writeMockVerifierOmp(root, { verifierReadOutside: '../../../case.json' });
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
      '--verifier',
      'openai-codex/gpt-6.2-sol:high',
      '--skip-probe',
    ]),
    { repoRoot: repo, ompBin: escapeOmp },
  );
  assert.equal(
    fs.existsSync(path.join(wsEscape, '.cache', 'verifier')),
    false,
    'out-of-scope verifier read must not be cached',
  );
  const runDir = path.join(wsEscape, 'code-1', 'C1-gpt-6.3-astra-medium', 'run-1');
  const meta = readJson(path.join(runDir, 'meta.json'));
  assert.ok(meta.manager.agents['manager-1'].readScope.outside.length > 0);
  const findingsDoc = score.findingsCommand(wsEscape);
  const pairsDoc = score.pairsCommand(wsEscape, casesDir);
  const verdicts = score.managerVerdicts(fs.readFileSync(path.join(runDir, 'manager', 'verdicts.md'), 'utf8'));
  const scored = score.scoreRuns({
    findings: findingsDoc,
    pairs: pairsDoc,
    judgments: {
      matches: [{ finding: findingsDoc.findings[0].blind, known: 'D101', verdict: 'match', reason: 'matched' }],
      adjudications: [],
    },
    metas: { 'code-1/C1-gpt-6.3-astra-medium/run-1': { ...meta, managerVerdicts: verdicts } },
  });
  assert.equal(scored.runs[0].manager.status, 'incomplete');
  assert.ok(scored.runs[0].manager.reasons.some((reason) => reason.includes('read outside its inputs')));
});

test('run.mjs allows judge and verifier to share a model family with a stderr note', async () => {
  const root = makeTempRoot();
  const { repo, casesDir } = createSyntheticRepo(root, { includePlugin: true });
  const ws = path.join(root, 'ws-shared-family');
  const outReport = path.join(root, 'shared-family-report.md');
  const mockOmp = writeMockVerifierOmp(root);

  const stderrLines = [];
  const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    stderrLines.push(String(chunk));
    return true;
  });

  try {
    const manifest = await runHeadlessBenchmark(
      parseRunArgs([
        '--out',
        ws,
        '--configs',
        'openai-codex/gpt-6.3-astra:medium',
        '--cases',
        'code-1',
        '--cases-dir',
        casesDir,
        '--verifier',
        'anthropic/claude-sonnet-5-5:high',
        '--judge-model',
        'anthropic/claude-opus-5-6',
        '--judge-effort',
        'high',
        '--out-report',
        outReport,
        '--skip-probe',
      ]),
      { repoRoot: repo, ompBin: mockOmp },
    );
    assert.equal(manifest.status, 'completed');
    assert.equal(manifest.summary.reviewerCostUsd, 0.015);
    assert.equal(manifest.summary.verifierCostUsd, 0.008);
    assert.equal(manifest.summary.judgeCostUsd, 0.02);
    assert.equal(manifest.summary.totalCostUsd, 0.043);
    assert.equal(fs.existsSync(outReport), true);
  } finally {
    stderrSpy.mockRestore();
  }

  const combined = stderrLines.join('');
  assert.match(
    combined,
    /\[note\] judge anthropic\/claude-opus-5-6 shares family anthropic with verifier anthropic\/claude-sonnet-5-5; judge evaluates blinded Stage 1 findings only/,
  );
});

test('run.mjs clears stale manager artifacts on rerun without --verifier and on failed verifier reruns', async () => {
  const root = makeTempRoot();
  const { repo, casesDir } = createSyntheticRepo(root, { includePlugin: true });
  const ws = path.join(root, 'ws-stale-manager');
  const goodOmp = writeMockVerifierOmp(root, { servedTier: 'default' });
  const failingOmp = writeMockVerifierOmp(root, { verifierExitCode: 1, servedTier: 'default' });

  const withVerifier = parseRunArgs([
    '--out',
    ws,
    '--configs',
    'openai-codex/gpt-6.3-astra:medium@default',
    '--cases',
    'code-1',
    '--cases-dir',
    casesDir,
    '--verifier',
    'openai-codex/gpt-6.3-astra:medium@default',
    '--skip-probe',
  ]);
  await runHeadlessBenchmark(withVerifier, { repoRoot: repo, ompBin: goodOmp });
  const runDir = path.join(ws, 'code-1', 'C1-gpt-6.3-astra-medium', 'run-1');
  assert.equal(fs.existsSync(path.join(runDir, 'manager', 'verdicts.md')), true);
  assert.ok(readJson(path.join(runDir, 'meta.json')).managerConfig);
  assert.ok(readJson(path.join(runDir, 'meta.json')).manager);

  const withoutVerifier = parseRunArgs([
    '--out',
    ws,
    '--configs',
    'openai-codex/gpt-6.3-astra:medium@default',
    '--cases',
    'code-1',
    '--cases-dir',
    casesDir,
    '--skip-probe',
  ]);
  await runHeadlessBenchmark(withoutVerifier, { repoRoot: repo, ompBin: goodOmp });
  assert.equal(fs.existsSync(path.join(runDir, 'manager')), false);
  const metaAfterNoVerifier = readJson(path.join(runDir, 'meta.json'));
  assert.equal(metaAfterNoVerifier.manager, undefined);
  assert.equal(metaAfterNoVerifier.managerConfig, undefined);
  const findingsNoVerifier = score.findingsCommand(ws);
  const pairsNoVerifier = score.pairsCommand(ws, casesDir);
  const scoredNoVerifier = score.scoreRuns({
    findings: findingsNoVerifier,
    pairs: pairsNoVerifier,
    judgments: {
      matches: [{ finding: findingsNoVerifier.findings[0].blind, known: 'D101', verdict: 'match', reason: 'matched' }],
      adjudications: [],
    },
    metas: { 'code-1/C1-gpt-6.3-astra-medium/run-1': metaAfterNoVerifier },
  });
  assert.equal(scoredNoVerifier.runs[0].manager.status, 'none');

  await runHeadlessBenchmark(withVerifier, { repoRoot: repo, ompBin: goodOmp });
  assert.equal(fs.existsSync(path.join(runDir, 'manager', 'verdicts.md')), true);

  await assert.rejects(
    () => runHeadlessBenchmark({ ...withVerifier, noCache: true }, { repoRoot: repo, ompBin: failingOmp }),
    /headless verifier failed/,
  );
  assert.equal(fs.existsSync(path.join(runDir, 'manager', 'verdicts.md')), false);
  const metaAfterFailure = readJson(path.join(runDir, 'meta.json'));
  assert.equal(metaAfterFailure.manager, undefined);
  assert.equal(metaAfterFailure.managerConfig, undefined);
  const failedManifest = readJson(path.join(ws, 'manifest.json'));
  assert.equal(failedManifest.status, 'failed');
  assert.ok(failedManifest.summary.failedTasks >= 1);
  const scoredAfterFailure = score.scoreRuns({
    findings: findingsNoVerifier,
    pairs: pairsNoVerifier,
    judgments: {
      matches: [{ finding: findingsNoVerifier.findings[0].blind, known: 'D101', verdict: 'match', reason: 'matched' }],
      adjudications: [],
    },
    metas: { 'code-1/C1-gpt-6.3-astra-medium/run-1': metaAfterFailure },
  });
  assert.notEqual(scoredAfterFailure.runs[0].manager.status, 'complete');
});

test('run.mjs includes tools in reviewer and verifier cache keys and ignores legacy entries without tools or with read,grep,glob', async () => {
  const root = makeTempRoot();
  const { repo, casesDir } = createSyntheticRepo(root, { includePlugin: true });
  const ws = path.join(root, 'ws-cache-tools');
  const logFile = path.join(root, 'cache-tools.log');
  const mockOmp = writeMockVerifierOmp(root, { logFile, servedTier: 'default' });
  const options = parseRunArgs([
    '--out',
    ws,
    '--configs',
    'openai-codex/gpt-6.3-astra:medium@default',
    '--cases',
    'code-1',
    '--cases-dir',
    casesDir,
    '--verifier',
    'openai-codex/gpt-6.3-astra:medium@default',
    '--skip-probe',
  ]);

  const first = await runHeadlessBenchmark(options, { repoRoot: repo, ompBin: mockOmp });
  assert.equal(first.summary.cachedTasks, 0);

  const logs = fs
    .readFileSync(logFile, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  const reviewerLog = logs.find((entry) => entry.role === 'reviewer');
  const verifierLog = logs.find((entry) => entry.role === 'verifier');

  const caseDir = path.join(ws, 'code-1');
  const focusParts = Object.fromEntries(
    ['correctness', 'spec-and-tests', 'text-and-safety']
      .map((lens) => [lens, path.join(caseDir, `focus-${lens}.diff`)])
      .filter(([, file]) => fs.existsSync(file))
      .map(([lens, file]) => [`focus:${lens}`, sha256Hex(fs.readFileSync(file))]),
  );
  const inputsHash = sha256Hex({
    caseFile: sha256Hex(fs.readFileSync(path.join(caseDir, 'case.json'))),
    plan: sha256Hex(fs.readFileSync(path.join(caseDir, 'plan.md'))),
    fullDiff: sha256Hex(fs.readFileSync(path.join(caseDir, 'full.diff'))),
    ...focusParts,
    snapshot: hashDirectoryTree(path.join(caseDir, 'snapshot')),
    baseInstructions: hashDirectoryTree(path.join(caseDir, 'base-instructions')),
  });
  const pluginRoot = path.join(repo, 'SoT/.omp/plugin');
  const reviewerInstructionsHash = sha256Hex({
    'agents/code-reviewer.md': sha256Hex(fs.readFileSync(path.join(pluginRoot, 'agents/code-reviewer.md'), 'utf8')),
    'skills/code-reviewer/SKILL.md': sha256Hex(
      fs.readFileSync(path.join(pluginRoot, 'skills/code-reviewer/SKILL.md'), 'utf8'),
    ),
    'skills/code-reviewer/references/correctness.md': sha256Hex(
      fs.readFileSync(path.join(pluginRoot, 'skills/code-reviewer/references/correctness.md'), 'utf8'),
    ),
    'skills/code-reviewer/references/spec-and-tests.md': sha256Hex(
      fs.readFileSync(path.join(pluginRoot, 'skills/code-reviewer/references/spec-and-tests.md'), 'utf8'),
    ),
    'skills/code-reviewer/references/text-and-safety.md': sha256Hex(
      fs.readFileSync(path.join(pluginRoot, 'skills/code-reviewer/references/text-and-safety.md'), 'utf8'),
    ),
  });
  const baseRunIdentity = {
    caseId: 'code-1',
    arm: 'C1',
    reviewer: 'full',
    runIndex: 1,
    config: { model: 'openai-codex/gpt-6.3-astra', effort: 'medium', tier: 'default' },
    ompVersion: VERIFIED_OMP,
    inputsHash,
    instructionsHash: reviewerInstructionsHash,
    promptHash: sha256Hex(reviewerLog.prompt),
  };
  const currentRunKey = runCacheKey({ ...baseRunIdentity, tools: 'read,grep,glob,ast_grep,web_search' });
  const legacyNoToolsKey = runCacheKey(baseRunIdentity);
  const legacyOldToolsKey = runCacheKey({ ...baseRunIdentity, tools: 'read,grep,glob' });
  assert.notEqual(currentRunKey, legacyNoToolsKey);
  assert.notEqual(currentRunKey, legacyOldToolsKey);

  const runsCacheDir = path.join(ws, '.cache', 'runs');
  const currentRunFile = path.join(runsCacheDir, `${currentRunKey}.json`);
  assert.equal(fs.existsSync(currentRunFile), true);
  const cachedRunPayload = readJson(currentRunFile);

  const verifierCacheDir = path.join(ws, '.cache', 'verifier');
  const verifierCacheFiles = fs.readdirSync(verifierCacheDir).filter((name) => name.endsWith('.json'));
  assert.equal(verifierCacheFiles.length, 1);
  const currentVerifierKey = verifierCacheFiles[0].replace(/\.json$/, '');
  const cachedVerifierPayload = readJson(path.join(verifierCacheDir, verifierCacheFiles[0]));
  const findingsDoc = score.findingsCommand(ws);
  const verifierIdentityBase = {
    caseId: 'code-1',
    arm: 'C1',
    runIndex: 1,
    verifier: { model: 'openai-codex/gpt-6.3-astra', effort: 'medium', tier: 'default' },
    ompVersion: VERIFIED_OMP,
    inputsHash,
    instructionsHash: sha256Hex({
      'agents/review-verifier.md': sha256Hex(fs.readFileSync(path.join(pluginRoot, 'agents/review-verifier.md'), 'utf8')),
    }),
    findingsHash: sha256Hex(
      findingsDoc.findings.map(({ id, severity, category, locator, text }) => ({
        id,
        severity: severity ?? null,
        category: category ?? null,
        locator: locator ?? null,
        text: text ?? null,
      })),
    ),
    promptHash: sha256Hex(verifierLog.prompt),
  };
  assert.equal(
    currentVerifierKey,
    verifierCacheKey({ ...verifierIdentityBase, tools: 'read,grep,glob,ast_grep,web_search' }),
  );

  fs.rmSync(runsCacheDir, { recursive: true, force: true });
  fs.rmSync(verifierCacheDir, { recursive: true, force: true });
  writeCacheEntry(ws, 'runs', legacyNoToolsKey, { ...cachedRunPayload, cacheKey: legacyNoToolsKey });
  writeCacheEntry(ws, 'runs', legacyOldToolsKey, { ...cachedRunPayload, cacheKey: legacyOldToolsKey });
  writeCacheEntry(ws, 'verifier', verifierCacheKey(verifierIdentityBase), cachedVerifierPayload);
  writeCacheEntry(ws, 'verifier', verifierCacheKey({ ...verifierIdentityBase, tools: 'read,grep,glob' }), cachedVerifierPayload);

  const callsBeforeSecond = logs.length;
  const second = await runHeadlessBenchmark(options, { repoRoot: repo, ompBin: mockOmp });
  assert.equal(second.summary.cachedTasks, 0);
  assert.equal(second.summary.freshTasks, 1);
  const logsAfterSecond = fs
    .readFileSync(logFile, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  const newVerifierCalls = logsAfterSecond.slice(callsBeforeSecond).filter((entry) => entry.role === 'verifier');
  assert.equal(newVerifierCalls.length, 1);
});

test('run.mjs refuses to cache invalid served verifier tier and ignores invalid cached verifier entries on disk', async () => {
  const root = makeTempRoot();
  const { repo, casesDir } = createSyntheticRepo(root, { includePlugin: true });

  const wsMismatch = path.join(root, 'ws-verifier-bad-tier');
  const mismatchOmp = writeMockVerifierOmp(root, { servedTier: 'default' });
  await runHeadlessBenchmark(
    parseRunArgs([
      '--out',
      wsMismatch,
      '--configs',
      'openai-codex/gpt-6.3-astra:medium@default',
      '--cases',
      'code-1',
      '--cases-dir',
      casesDir,
      '--verifier',
      'openai-codex/gpt-6.3-astra:medium@priority',
      '--skip-probe',
    ]),
    { repoRoot: repo, ompBin: mismatchOmp },
  );
  assert.equal(fs.existsSync(path.join(wsMismatch, '.cache', 'verifier')), false);

  const wsTampered = path.join(root, 'ws-verifier-tampered-cache');
  const logFile = path.join(root, 'tampered-cache.log');
  const validOmp = writeMockVerifierOmp(root, { logFile, servedTier: 'default' });
  const validOpts = parseRunArgs([
    '--out',
    wsTampered,
    '--configs',
    'openai-codex/gpt-6.3-astra:medium@default',
    '--cases',
    'code-1',
    '--cases-dir',
    casesDir,
    '--verifier',
    'openai-codex/gpt-6.3-astra:medium@default',
    '--skip-probe',
  ]);
  await runHeadlessBenchmark(validOpts, { repoRoot: repo, ompBin: validOmp });
  const verifierCacheDir = path.join(wsTampered, '.cache', 'verifier');
  const cacheFile = path.join(
    verifierCacheDir,
    fs.readdirSync(verifierCacheDir).find((name) => name.endsWith('.json')),
  );
  const original = readJson(cacheFile);
  for (const mutate of [
    (entry) => {
      entry.messages[0].servedTier = 'priority';
    },
    (entry) => {
      entry.ompVersion = '19.0.0';
    },
    (entry) => {
      entry.revived = true;
    },
    (entry) => {
      delete entry.readScope;
    },
    (entry) => {
      entry.readScope = {};
    },
    (entry) => {
      entry.readScope = { outside: 'nope' };
    },
    (entry) => {
      entry.messages = [null];
    },
  ]) {
    const poisoned = structuredClone(original);
    mutate(poisoned.entry);
    fs.writeFileSync(cacheFile, `${JSON.stringify(poisoned, null, 2)}\n`);
    const beforeCount = fs
      .readFileSync(logFile, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
      .filter((entry) => entry.role === 'verifier').length;
    const manifest = await runHeadlessBenchmark(validOpts, { repoRoot: repo, ompBin: validOmp });
    assert.equal(manifest.status, 'completed');
    const afterCount = fs
      .readFileSync(logFile, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
      .filter((entry) => entry.role === 'verifier').length;
    assert.equal(afterCount, beforeCount + 1);
  }

  const failingVerifierOmp = writeMockVerifierOmp(root, { verifierExitCode: 1, servedTier: 'default' });
  const poisonedNoScope = structuredClone(original);
  delete poisonedNoScope.entry.readScope;
  fs.writeFileSync(cacheFile, `${JSON.stringify(poisonedNoScope, null, 2)}\n`);
  await assert.rejects(
    () => runHeadlessBenchmark(validOpts, { repoRoot: repo, ompBin: failingVerifierOmp }),
    /headless verifier failed/,
  );
  const runDir = path.join(wsTampered, 'code-1', 'C1-gpt-6.3-astra-medium', 'run-1');
  assert.equal(fs.existsSync(path.join(runDir, 'manager', 'verdicts.md')), false);
  const findingsDoc = score.findingsCommand(wsTampered);
  const pairsDoc = score.pairsCommand(wsTampered, casesDir);
  const scored = score.scoreRuns({
    findings: findingsDoc,
    pairs: pairsDoc,
    judgments: {
      matches: [{ finding: findingsDoc.findings[0].blind, known: 'D101', verdict: 'match', reason: 'matched' }],
      adjudications: [],
    },
    metas: { 'code-1/C1-gpt-6.3-astra-medium/run-1': readJson(path.join(runDir, 'meta.json')) },
  });
  assert.notEqual(scored.runs[0].manager.status, 'complete');
});

test('run.mjs records failed manifest on truncated meta.json before rerun and rolls back verifier artifacts on malformed JSONL or cache-write failure', async () => {
  const root = makeTempRoot();
  const { repo, casesDir } = createSyntheticRepo(root, { includePlugin: true });
  const goodOmp = writeMockVerifierOmp(root, { servedTier: 'default' });

  const wsTruncated = path.join(root, 'ws-truncated-meta');
  const truncatedOpts = parseRunArgs([
    '--out',
    wsTruncated,
    '--configs',
    'openai-codex/gpt-6.3-astra:medium@default',
    '--cases',
    'code-1',
    '--cases-dir',
    casesDir,
    '--skip-probe',
  ]);
  const truncatedRunDir = path.join(wsTruncated, 'code-1', 'C1-gpt-6.3-astra-medium', 'run-1');
  put(truncatedRunDir, 'manager/verdicts.md', 'stale\n');
  put(truncatedRunDir, 'meta.json', '{"config": ');
  await assert.rejects(() => runHeadlessBenchmark(truncatedOpts, { repoRoot: repo, ompBin: goodOmp }));
  const truncatedManifest = readJson(path.join(wsTruncated, 'manifest.json'));
  assert.equal(truncatedManifest.status, 'failed');
  assert.equal(fs.existsSync(path.join(truncatedRunDir, 'manager')), false);

  const wsCorruptJsonl = path.join(root, 'ws-corrupt-verifier-jsonl');
  const corruptOmp = writeMockVerifierOmp(root, { verifierCorruptSession: true, servedTier: 'default' });
  const corruptOpts = parseRunArgs([
    '--out',
    wsCorruptJsonl,
    '--configs',
    'openai-codex/gpt-6.3-astra:medium@default',
    '--cases',
    'code-1',
    '--cases-dir',
    casesDir,
    '--verifier',
    'openai-codex/gpt-6.3-astra:medium@default',
    '--skip-probe',
  ]);
  await assert.rejects(() => runHeadlessBenchmark(corruptOpts, { repoRoot: repo, ompBin: corruptOmp }));
  const corruptRunDir = path.join(wsCorruptJsonl, 'code-1', 'C1-gpt-6.3-astra-medium', 'run-1');
  const corruptManifest = readJson(path.join(wsCorruptJsonl, 'manifest.json'));
  assert.equal(corruptManifest.status, 'failed');
  assert.equal(corruptManifest.summary.failedTasks, 1);
  assert.equal(fs.existsSync(path.join(corruptRunDir, 'manager', 'verdicts.md')), false);
  const corruptMeta = readJson(path.join(corruptRunDir, 'meta.json'));
  assert.equal(corruptMeta.manager, undefined);
  assert.equal(corruptMeta.managerConfig, undefined);
  const corruptFindings = score.findingsCommand(wsCorruptJsonl);
  const corruptPairs = score.pairsCommand(wsCorruptJsonl, casesDir);
  const corruptScored = score.scoreRuns({
    findings: corruptFindings,
    pairs: corruptPairs,
    judgments: {
      matches: [{ finding: corruptFindings.findings[0].blind, known: 'D101', verdict: 'match', reason: 'matched' }],
      adjudications: [],
    },
    metas: { 'code-1/C1-gpt-6.3-astra-medium/run-1': corruptMeta },
  });
  assert.notEqual(corruptScored.runs[0].manager.status, 'complete');

  const wsCacheFail = path.join(root, 'ws-verifier-cache-write-fail');
  const cacheFailOpts = parseRunArgs([
    '--out',
    wsCacheFail,
    '--configs',
    'openai-codex/gpt-6.3-astra:medium@default',
    '--cases',
    'code-1',
    '--cases-dir',
    casesDir,
    '--verifier',
    'openai-codex/gpt-6.3-astra:medium@default',
    '--skip-probe',
  ]);
  const realWriteFileSync = fs.writeFileSync.bind(fs);
  const verifierCachePrefix = `${path.join(wsCacheFail, '.cache', 'verifier')}${path.sep}`;
  const writeSpy = vi.spyOn(fs, 'writeFileSync').mockImplementation((file, data, options) => {
    if (String(file).startsWith(verifierCachePrefix)) {
      throw new Error('ENOSPC: injected verifier cache write failure');
    }
    return realWriteFileSync(file, data, options);
  });
  try {
    await assert.rejects(
      () => runHeadlessBenchmark(cacheFailOpts, { repoRoot: repo, ompBin: goodOmp }),
      /injected verifier cache write failure/,
    );
  } finally {
    writeSpy.mockRestore();
  }
  const cacheFailRunDir = path.join(wsCacheFail, 'code-1', 'C1-gpt-6.3-astra-medium', 'run-1');
  const cacheFailManifest = readJson(path.join(wsCacheFail, 'manifest.json'));
  assert.equal(cacheFailManifest.status, 'failed');
  assert.equal(cacheFailManifest.summary.failedTasks, 1);
  assert.equal(fs.existsSync(path.join(cacheFailRunDir, 'manager', 'verdicts.md')), false);
  const cacheFailMeta = readJson(path.join(cacheFailRunDir, 'meta.json'));
  assert.equal(cacheFailMeta.manager, undefined);
  assert.equal(cacheFailMeta.managerConfig, undefined);
  const cacheFailFindings = score.findingsCommand(wsCacheFail);
  const cacheFailPairs = score.pairsCommand(wsCacheFail, casesDir);
  const cacheFailScored = score.scoreRuns({
    findings: cacheFailFindings,
    pairs: cacheFailPairs,
    judgments: {
      matches: [{ finding: cacheFailFindings.findings[0].blind, known: 'D101', verdict: 'match', reason: 'matched' }],
      adjudications: [],
    },
    metas: { 'code-1/C1-gpt-6.3-astra-medium/run-1': cacheFailMeta },
  });
  assert.notEqual(cacheFailScored.runs[0].manager.status, 'complete');
});

test('run.mjs strictly rejects duplicate, invented, out-of-order, hyphenated, and mismatched-backtick verifier outputs', async () => {
  const id1 = 'code-1/C1-gpt-6.3-astra-medium/run-1/full#1';
  const id2 = 'code-1/C1-gpt-6.3-astra-medium/run-1/full#2';
  const id3 = 'code-1/C1-gpt-6.3-astra-medium/run-1/full#3';

  const ok = parseStrictVerifierVerdicts(
    [
      '### Review verification',
      `- \`${id1}\`: keep - confirmed; relates to \`${id2}\` at src/app.mjs:1.`,
      `- \`${id2}\`: \`reject\` - duplicate of \`${id1}\`.`,
    ].join('\n'),
    [id1, id2],
  );
  assert.equal(ok.valid, true);
  assert.deepEqual(ok.verdicts, { [id1]: 'keep', [id2]: 'reject' });

  const okNoHeading = parseStrictVerifierVerdicts(
    [`- \`${id1}\`: keep. confirmed.`, `- \`${id2}\`: downgrade - nit referencing \`${id1}\`.`].join('\n'),
    [id1, id2],
  );
  assert.equal(okNoHeading.valid, true);
  assert.deepEqual(okNoHeading.verdicts, { [id1]: 'keep', [id2]: 'downgrade' });

  const invalidCases = [
    ['conflicting duplicate', `- \`${id1}\`: keep - a\n- \`${id1}\`: reject - b\n- \`${id2}\`: keep - c`],
    ['repeated duplicate', `- \`${id1}\`: keep - a\n- \`${id1}\`: keep - b\n- \`${id2}\`: keep - c`],
    ['invented id', `- \`${id1}\`: keep - a\n- \`${id2}\`: keep - b\n- \`${id3}\`: keep - c`],
    ['out of order', `- \`${id2}\`: keep - b\n- \`${id1}\`: keep - a`],
    ['keep-alive', `- \`${id1}\`: keep-alive - a\n- \`${id2}\`: keep - b`],
    ['keep.alive', `- \`${id1}\`: keep.alive - a\n- \`${id2}\`: keep - b`],
    ['mismatched opening backtick on id', `- \`${id1}: keep - a\n- \`${id2}\`: keep - b`],
    ['mismatched closing backtick on id', `- ${id1}\`: keep - a\n- \`${id2}\`: keep - b`],
    ['mismatched opening backtick on verdict', `- \`${id1}\`: \`keep - a\n- \`${id2}\`: keep - b`],
    ['mismatched closing backtick on verdict', `- \`${id1}\`: keep\` - a\n- \`${id2}\`: keep - b`],
    ['bogus id line', `- \`bogus\`: reject - evidence\n- \`${id1}\`: keep - a\n- \`${id2}\`: keep - b`],
    ['bold id line', `- **${id1}**: reject - z\n- \`${id2}\`: keep - b`],
    ['blockquote line', `> \`${id1}\`: reject - z\n- \`${id2}\`: keep - b`],
    ['double backticks line', `- \`\`${id1}\`\`: reject\n- \`${id2}\`: keep - b`],
    ['numbered list line', `3. \`${id1}\`: keep - z\n- \`${id2}\`: keep - b`],
    ['missing colon line', `- \`${id1}\` keep - z\n- \`${id2}\`: keep - b`],
    ['empty evidence plain', `- \`${id1}\`: keep\n- \`${id2}\`: keep - b`],
    ['empty evidence dash', `- \`${id1}\`: keep -\n- \`${id2}\`: keep - b`],
    ['punctuation only evidence dot', `- \`${id1}\`: keep - .\n- \`${id2}\`: keep - b`],
    ['punctuation only evidence dash', `- \`${id1}\`: keep - -\n- \`${id2}\`: keep - b`],
    ['punctuation only evidence ellipsis', `- \`${id1}\`: keep - ...\n- \`${id2}\`: keep - b`],
    ['duplicate heading', `### Review verification\n### Review verification\n- \`${id1}\`: keep - a\n- \`${id2}\`: keep - b`],
    ['trailing prose', `### Review verification\n- \`${id1}\`: keep - a\n- \`${id2}\`: keep - b\nSummary complete.`],
  ];
  for (const [label, reply] of invalidCases) {
    const parsed = parseStrictVerifierVerdicts(reply, [id1, id2]);
    assert.equal(parsed.valid, false, `${label} must be rejected`);
  }

  for (const [sepName, sep] of [
    ['CR', '\r'],
    ['LS', '\u2028'],
    ['PS', '\u2029'],
  ]) {
    const contradictoryEmpty = parseStrictVerifierVerdicts(
      `- \`${id1}\`: keep -${sep}- \`${id1}\`: reject - contradicted by src:1`,
      [id1],
    );
    assert.equal(contradictoryEmpty.valid, false, `${sepName} contradictory with empty first evidence must be rejected`);
    assert.match(contradictoryEmpty.reason, /missing verdict evidence/);

    const contradictoryDuplicate = parseStrictVerifierVerdicts(
      `- \`${id1}\`: keep - confirmed at src:1${sep}- \`${id1}\`: reject - contradicted by src:1`,
      [id1],
    );
    assert.equal(contradictoryDuplicate.valid, false, `${sepName} contradictory duplicate must be rejected`);
    assert.match(contradictoryDuplicate.reason, /duplicate verdict IDs/);

    const emptyEvidenceBeforeNext = parseStrictVerifierVerdicts(
      `- \`${id1}\`: keep -${sep}- \`${id2}\`: keep - confirmed at src:2`,
      [id1, id2],
    );
    assert.equal(emptyEvidenceBeforeNext.valid, false, `${sepName} empty evidence before next line must be rejected`);
    assert.match(emptyEvidenceBeforeNext.reason, /missing verdict evidence/);

    const validSeparated = parseStrictVerifierVerdicts(
      `- \`${id1}\`: keep - confirmed at src:1${sep}- \`${id2}\`: reject - contradicted by src:2`,
      [id1, id2],
    );
    assert.equal(validSeparated.valid, true, `${sepName} separated valid verdicts must be accepted`);
    assert.deepEqual(validSeparated.verdicts, { [id1]: 'keep', [id2]: 'reject' });
  }

  for (const [label, reply] of [
    ['punctuation dot', `- \`${id1}\`: keep - .`],
    ['punctuation dash', `- \`${id1}\`: keep - -`],
  ]) {
    const parsed = parseStrictVerifierVerdicts(reply, [id1]);
    assert.equal(parsed.valid, false, `${label} must be rejected`);
    assert.match(parsed.reason, /missing verdict evidence/);
  }

  const twoFindingBlock = [
    '### Code review round 1',
    '',
    'Code-review: fixes-required',
    '',
    '## Standards',
    '',
    '- [HIGH] Bug - src/app.mjs:1 - returns wrong constant - return 2 instead of 1',
    '- [MEDIUM] Bug - src/app.mjs:1 - second finding - fix second',
    '',
    '## Spec',
    '',
    'None.',
  ].join('\n');

  const root = makeTempRoot();
  const { repo, casesDir } = createSyntheticRepo(root, { includePlugin: true });
  const endToEndTemplates = [
    '- `$1`: keep - a\n- `$1`: reject - b\n- `$2`: keep - c',
    '- `$1`: keep - a\n- `$1`: keep - b\n- `$2`: keep - c',
    '- `$1`: keep - a\n- `$2`: keep - b\n- `code-1/C1-gpt-6.3-astra-medium/run-1/full#99`: keep - c',
    '- `$2`: keep - b\n- `$1`: keep - a',
    '- `$1`: keep-alive - a\n- `$2`: keep - b',
    '- `$1: keep - a\n- `$2`: keep - b',
    '- `$1`: `keep - a\n- `$2`: keep - b',
  ];
  for (const [idx, template] of endToEndTemplates.entries()) {
    const ws = path.join(root, `ws-bad-verdict-${idx}`);
    const badOmp = writeMockVerifierOmp(root, { codeBlock: twoFindingBlock, verifierReply: template });
    await assert.rejects(
      () =>
        runHeadlessBenchmark(
          parseRunArgs([
            '--out',
            ws,
            '--configs',
            'openai-codex/gpt-6.3-astra:medium',
            '--cases',
            'code-1',
            '--cases-dir',
            casesDir,
            '--verifier',
            'openai-codex/gpt-6.2-sol:high',
            '--skip-probe',
          ]),
          { repoRoot: repo, ompBin: badOmp },
        ),
      /headless verifier returned invalid verdicts/,
    );
    assert.equal(fs.existsSync(path.join(ws, '.cache', 'verifier')), false);
    const manifest = readJson(path.join(ws, 'manifest.json'));
    assert.equal(manifest.status, 'failed');
    assert.ok(manifest.summary.failedTasks >= 1);
  }
});

test('run.mjs records diffCoverage on full and delta code runs, preserves it across cache, handles legacy cache without diffCoverage, and omits it on plan runs', async () => {
  const root = makeTempRoot();
  const { repo, casesDir, base, head } = createSyntheticRepo(root, { includePlanCase: true, includePlugin: true });

  put(repo, 'src/app.mjs', 'export const value = 3;\n');
  gitIn(repo, 'add', '-A');
  gitIn(repo, 'commit', '-q', '-m', 'delta-head');
  const deltaHead = gitIn(repo, 'rev-parse', 'HEAD').trim();

  put(casesDir, 'dev/code-delta-1-plan.md', '# Plan 103\n\n## Goal\nReturn 3.\n');
  put(casesDir, 'dev/code-delta-1-prev.md', '### Code review round 1\n\nCode-review: fixes-required\n');
  put(casesDir, 'dev/code-delta-1.json', {
    id: 'code-delta-1',
    kind: 'code-delta',
    split: 'dev',
    issue: 103,
    round: 2,
    base,
    head: deltaHead,
    delta_base: head,
    plan: 'code-delta-1-plan.md',
    previous_review: 'code-delta-1-prev.md',
    known: [{ id: 'D103', locator: 'src/app.mjs:1', severity: 'HIGH', title: 'wrong constant' }],
  });

  const ws = path.join(root, 'ws-diff-cov');
  const readDiffOmp = writeMockOmp(root, { readOwnDiff: true });
  const options = parseRunArgs([
    '--out',
    ws,
    '--configs',
    'openai-codex/gpt-6.3-astra:medium',
    '--cases',
    'code-1,code-delta-1,plan-1',
    '--cases-dir',
    casesDir,
    '--skip-probe',
  ]);

  const firstManifest = await runHeadlessBenchmark(options, { repoRoot: repo, ompBin: readDiffOmp });
  assert.equal(firstManifest.status, 'completed');

  const fullMeta = readJson(path.join(ws, 'code-1', 'C1-gpt-6.3-astra-medium', 'run-1', 'meta.json'));
  assert.equal(fullMeta.reviewers.full.diffCoverage, 1);

  const deltaMeta = readJson(path.join(ws, 'code-delta-1', 'Cd-gpt-6.3-astra-medium', 'run-1', 'meta.json'));
  assert.equal(deltaMeta.reviewers.delta.diffCoverage, 1);

  const planMeta = readJson(path.join(ws, 'plan-1', 'P1-gpt-6.3-astra-medium', 'run-1', 'meta.json'));
  assert.equal(Object.hasOwn(planMeta.reviewers.plan, 'diffCoverage'), false);

  const cachedManifest = await runHeadlessBenchmark(options, { repoRoot: repo, ompBin: readDiffOmp });
  assert.equal(cachedManifest.summary.cachedTasks, 3);
  assert.equal(
    readJson(path.join(ws, 'code-1', 'C1-gpt-6.3-astra-medium', 'run-1', 'meta.json')).reviewers.full.diffCoverage,
    1,
  );
  assert.equal(
    readJson(path.join(ws, 'code-delta-1', 'Cd-gpt-6.3-astra-medium', 'run-1', 'meta.json')).reviewers.delta
      .diffCoverage,
    1,
  );
  assert.equal(
    Object.hasOwn(
      readJson(path.join(ws, 'plan-1', 'P1-gpt-6.3-astra-medium', 'run-1', 'meta.json')).reviewers.plan,
      'diffCoverage',
    ),
    false,
  );

  const runsCacheDir = path.join(ws, '.cache', 'runs');
  const fullCacheFile = fs
    .readdirSync(runsCacheDir)
    .map((name) => path.join(runsCacheDir, name))
    .find((file) => readJson(file).caseId === 'code-1');
  assert.ok(fullCacheFile);
  const legacyCached = readJson(fullCacheFile);
  delete legacyCached.diffCoverage;
  delete legacyCached.entry.diffCoverage;
  fs.writeFileSync(fullCacheFile, `${JSON.stringify(legacyCached, null, 2)}\n`);

  const legacyManifest = await runHeadlessBenchmark(options, { repoRoot: repo, ompBin: readDiffOmp });
  assert.equal(legacyManifest.summary.cachedTasks, 3);
  const restoredLegacyMeta = readJson(path.join(ws, 'code-1', 'C1-gpt-6.3-astra-medium', 'run-1', 'meta.json'));
  assert.equal(Object.hasOwn(restoredLegacyMeta.reviewers.full, 'diffCoverage'), false);
});

test('run.mjs records current-pass-only judgeCostUsd on failed chained judge and omits prior judge-meta spend on pre-shard refusal', async () => {
  const root = makeTempRoot();
  const { repo, casesDir } = createSyntheticRepo(root, { includePlugin: true });
  const priorJudgeMeta = {
    status: 'complete',
    model: 'anthropic/claude-opus-5-6',
    family: 'claude',
    effort: 'high',
    servedModels: ['anthropic/claude-opus-5-6'],
    servedEfforts: ['high'],
    reviewerModels: ['openai-codex/gpt-6.3-astra'],
    shards: 1,
    totalBundles: 1,
    cachedBundles: 0,
    freshBundles: 1,
    retries: 0,
    tokens: 900,
    seconds: 4.5,
    costUsd: 0.1,
    discardedShards: 1,
    discardedTokens: 400,
    discardedCostUsd: 0.05,
    cumulativeTokens: 1300,
    cumulativeCostUsd: 0.15,
    completedAt: '2026-12-23T12:00:00.000Z',
    passes: [
      {
        status: 'complete',
        model: 'anthropic/claude-opus-5-6',
        family: 'claude',
        effort: 'high',
        servedModels: ['anthropic/claude-opus-5-6'],
        servedEfforts: ['high'],
        shards: 1,
        completedShards: 1,
        totalBundles: 1,
        cachedBundles: 0,
        freshBundles: 1,
        retries: 0,
        tokens: 900,
        seconds: 4.5,
        costUsd: 0.1,
        discardedShards: 1,
        discardedTokens: 400,
        discardedCostUsd: 0.05,
        completedAt: '2026-12-23T12:00:00.000Z',
      },
    ],
  };

  const wsFailedJudge = path.join(root, 'ws-failed-chained-eval');
  put(wsFailedJudge, 'judge-meta.json', priorJudgeMeta);
  const failingJudgeOmp = writeMockVerifierOmp(root, { judgeExitCode: 1 });
  await assert.rejects(
    () =>
      runHeadlessBenchmark(
        parseRunArgs([
          '--out',
          wsFailedJudge,
          '--configs',
          'openai-codex/gpt-6.3-astra:medium',
          '--cases',
          'code-1',
          '--cases-dir',
          casesDir,
          '--verifier',
          'openai-codex/gpt-6.2-sol:high',
          '--judge-model',
          'anthropic/claude-opus-5-6',
          '--judge-effort',
          'high',
          '--skip-probe',
        ]),
        { repoRoot: repo, ompBin: failingJudgeOmp },
      ),
    /exit 1/,
  );

  const failedManifest = readJson(path.join(wsFailedJudge, 'manifest.json'));
  assert.equal(failedManifest.status, 'failed');
  assert.equal(failedManifest.summary.reviewerCostUsd, 0.015);
  assert.equal(failedManifest.summary.verifierCostUsd, 0.008);
  assert.equal(failedManifest.summary.judgeCostUsd, 0.02);
  assert.equal(
    failedManifest.summary.totalCostUsd,
    Number(
      (
        failedManifest.summary.reviewerCostUsd +
        failedManifest.summary.verifierCostUsd +
        failedManifest.summary.judgeCostUsd
      ).toFixed(6),
    ),
  );
  assert.equal(failedManifest.judgeSummary.status, 'failed');
  assert.equal(failedManifest.judgeSummary.discardedCostUsd, 0.02);
  assert.equal(failedManifest.judgeSummary.cumulativeCostUsd, 0.17);

  const wsPreShard = path.join(root, 'ws-pre-shard-refusal');
  put(wsPreShard, 'judge-meta.json', priorJudgeMeta);
  const crossFamilyRefusalOmp = writeMockVerifierOmp(root, {
    reviewerServedModel: 'anthropic/claude-sonnet-5-5',
  });
  await assert.rejects(
    () =>
      runHeadlessBenchmark(
        parseRunArgs([
          '--out',
          wsPreShard,
          '--configs',
          'openai-codex/gpt-6.3-astra:medium',
          '--cases',
          'code-1',
          '--cases-dir',
          casesDir,
          '--verifier',
          'openai-codex/gpt-6.2-sol:high',
          '--judge-model',
          'anthropic/claude-opus-5-6',
          '--judge-effort',
          'high',
          '--skip-probe',
        ]),
        { repoRoot: repo, ompBin: crossFamilyRefusalOmp },
      ),
    /shares model family/,
  );

  const refusalManifest = readJson(path.join(wsPreShard, 'manifest.json'));
  assert.equal(refusalManifest.status, 'failed');
  assert.equal(Object.hasOwn(refusalManifest.summary, 'judgeCostUsd'), false);
  assert.equal(Object.hasOwn(refusalManifest, 'judgeSummary'), false);
  assert.equal(refusalManifest.summary.reviewerCostUsd, 0.015);
  assert.equal(refusalManifest.summary.verifierCostUsd, 0.008);
  assert.equal(refusalManifest.summary.totalCostUsd, 0.023);
});

test('evaluateHeadlessReadScope allows omp docs URIs and clean isolated work root searches while failing closed on escapes and dirty work dirs', () => {
  const root = makeTempRoot();
  const makeFixture = (name, family = 'code') => {
    const caseDir = path.join(root, name);
    const runDir = path.join(caseDir, 'C1-gpt-6.3-astra-medium', 'run-1');
    const workDir = path.join(runDir, 'work');
    put(caseDir, 'snapshot/src/app.mjs', 'export const value = 1;\n');
    put(caseDir, 'full.diff', 'diff --git a/src/app.mjs b/src/app.mjs\n');
    put(
      caseDir,
      'plan.md',
      [
        '# Plan 89',
        '',
        '## Goal',
        'Return 2.',
        '',
        '## Steps',
        '| Id | Step | Task | Files | Depends | Effect | Status | Done when |',
        '| --- | --- | --- | --- | --- | --- | --- | --- |',
        '| S1 | 1 | Update value | `src/app.mjs` | - | code | planned | returns 2 |',
        '',
        '## Acceptance',
        '- Check app.',
        '',
      ].join('\n'),
    );
    put(workDir, 'snapshot/src/app.mjs', 'export const value = 1;\n');
    put(workDir, 'base-instructions/AGENTS.md', '# Base rules\n');
    put(workDir, 'plan.md', '# Plan\n');
    put(workDir, 'full.diff', 'diff --git a/src/app.mjs b/src/app.mjs\n');
    put(workDir, 'plan-contract.md', '# Plan contract\n');
    return { caseDir, runDir, workDir, family };
  };

  const makeEntries = (cwd, toolCalls, toolResults = []) => [
    { type: 'session', version: 1, cwd },
    {
      type: 'message',
      timestamp: '2026-12-23T12:00:01.000Z',
      runtime: { version: VERIFIED_OMP },
      message: {
        role: 'assistant',
        provider: 'openai-codex',
        model: 'gpt-6.3-astra',
        usage: { input: 10, cacheRead: 0, cacheWrite: 0, output: 10 },
        content: toolCalls,
      },
    },
    ...toolResults.map((result) => ({
      type: 'message',
      timestamp: '2026-12-23T12:00:02.000Z',
      runtime: { version: VERIFIED_OMP },
      message: { role: 'toolResult', isError: false, ...result },
    })),
  ];

  const evalScope = (fixture, toolCalls, toolResults = []) =>
    score.evaluateHeadlessReadScope(makeEntries(fixture.workDir, toolCalls, toolResults), {
      runDir: fixture.runDir,
      workDir: fixture.workDir,
      caseDir: fixture.caseDir,
      family: fixture.family,
      sessionFile: null,
    });

  const docsFixture = makeFixture('ud-100-r1', 'code');
  const docsAllowed = evalScope(
    docsFixture,
    [
      { type: 'toolCall', id: 'd1', name: 'read', arguments: { path: 'omp://tools/read.md' } },
      { type: 'toolCall', id: 'd2', name: 'grep', arguments: { path: 'omp://**/*.md', pattern: 'cli' } },
      { type: 'toolCall', id: 'd3', name: 'read', arguments: { path: 'omp://cli-reference.md' } },
      { type: 'toolCall', id: 'd4', name: 'read', arguments: { path: 'omp://settings.md?q=1' } },
      { type: 'toolCall', id: 'd5', name: 'read', arguments: { path: 'help://read/sources' } },
      { type: 'toolCall', id: 'd6', name: 'read', arguments: { path: 'help://read/sources:1-20:raw' } },
      { type: 'toolCall', id: 'd7', name: 'read', arguments: { path: 'omp://tools/read.md:1-20:raw' } },
      {
        type: 'toolCall',
        id: 'd8',
        name: 'read',
        arguments: { path: 'help://read/sources:raw;omp://tools/read.md:1-10' },
      },
    ],
    [
      {
        toolCallId: 'd2',
        details: { cwd: docsFixture.workDir, files: ['omp://settings.md', 'omp://cli-reference.md'] },
        content: [{ type: 'text', text: 'matched' }],
      },
    ],
  );
  assert.deepEqual(docsAllowed.outside, []);

  const docsBad = evalScope(
    docsFixture,
    [
      { type: 'toolCall', id: 'b1', name: 'read', arguments: { path: 'omp://../secret.md' } },
      { type: 'toolCall', id: 'b2', name: 'read', arguments: { path: 'omp://%2e%2e/secret.md' } },
      { type: 'toolCall', id: 'b3', name: 'read', arguments: { path: 'omp://%zz/bad.md' } },
      { type: 'toolCall', id: 'b4', name: 'read', arguments: { path: 'omp:foo' } },
      { type: 'toolCall', id: 'b5', name: 'grep', arguments: { path: 'omp://**/*.md', pattern: 'x' } },
      { type: 'toolCall', id: 'b6', name: 'read', arguments: { path: 'omp://cli-reference.md;/etc/passwd' } },
      {
        type: 'toolCall',
        id: 'b7',
        name: 'read',
        arguments: { path: 'omp://cli-reference.md;/etc/passwd;https://github.com/DocksDocks/docks-kit' },
      },
      { type: 'toolCall', id: 'b8', name: 'read', arguments: { path: 'omp://cli-reference.md%3b/etc/passwd' } },
      { type: 'toolCall', id: 'b9', name: 'read', arguments: { path: 'omp://..?q=1' } },
      { type: 'toolCall', id: 'b10', name: 'read', arguments: { path: 'omp://a/..#read' } },
      { type: 'toolCall', id: 'b11', name: 'read', arguments: { path: 'omp://%2e%2e?x' } },
      { type: 'toolCall', id: 'b12', name: 'read', arguments: { path: 'omp://%252e%252e/secret.md' } },
      { type: 'toolCall', id: 'b13', name: 'read', arguments: { path: 'omp://' } },
      { type: 'toolCall', id: 'b14', name: 'read', arguments: { path: 'help://' } },
      { type: 'toolCall', id: 'b15', name: 'read', arguments: { path: 'help:///' } },
      { type: 'toolCall', id: 'b16', name: 'read', arguments: { path: 'help://../secret' } },
      { type: 'toolCall', id: 'b17', name: 'read', arguments: { path: 'help://read/sources;/etc/passwd' } },
      { type: 'toolCall', id: 'b18', name: 'read', arguments: { path: 'help:foo' } },
      { type: 'toolCall', id: 'b20', name: 'read', arguments: { path: 'help://read/sources:raw;help:foo' } },
      { type: 'toolCall', id: 'b21', name: 'read', arguments: { path: 'help://read/sources:1-5;omp:foo' } },
      { type: 'toolCall', id: 'b22', name: 'read', arguments: { path: 'help://read/sources:raw%3B..%2Fother' } },
      { type: 'toolCall', id: 'b23', name: 'read', arguments: { path: 'help://read/sources:raw;..' } },
      { type: 'toolCall', id: 'b24', name: 'read', arguments: { path: 'omp://tools/read.md:raw%3B..%2Fother' } },
    ],
    [
      {
        toolCallId: 'b5',
        details: { cwd: docsFixture.workDir, files: ['omp://../secret.md', 'help://:raw'] },
        content: [{ type: 'text', text: 'matched' }],
      },
    ],
  );
  assert.ok(docsBad.outside.includes('omp://../secret.md'));
  assert.ok(docsBad.outside.includes('omp://%2e%2e/secret.md'));
  assert.ok(docsBad.outside.includes('omp://%zz/bad.md'));
  assert.ok(docsBad.outside.includes('omp:foo'));
  assert.ok(docsBad.outside.includes('grep result: omp://../secret.md'));
  assert.ok(docsBad.outside.includes('grep result: help://:raw'));
  assert.ok(docsBad.outside.includes('omp://cli-reference.md;/etc/passwd'));
  assert.ok(docsBad.outside.includes('omp://cli-reference.md;/etc/passwd;https://github.com/DocksDocks/docks-kit'));
  assert.ok(docsBad.outside.includes('omp://cli-reference.md%3b/etc/passwd'));
  assert.ok(docsBad.outside.includes('omp://..?q=1'));
  assert.ok(docsBad.outside.includes('omp://a/..#read'));
  assert.ok(docsBad.outside.includes('omp://%2e%2e?x'));
  assert.ok(docsBad.outside.includes('omp://%252e%252e/secret.md'));
  assert.ok(docsBad.outside.includes('omp://'));
  assert.ok(docsBad.outside.includes('help://'));
  assert.ok(docsBad.outside.includes('help:///'));
  assert.ok(docsBad.outside.includes('help://../secret'));
  assert.ok(docsBad.outside.includes('help://read/sources;/etc/passwd'));
  assert.ok(docsBad.outside.includes('help:foo'));
  assert.ok(docsBad.outside.includes('help://read/sources:raw;help:foo'));
  assert.ok(docsBad.outside.includes('help://read/sources:1-5;omp:foo'));
  assert.ok(docsBad.outside.includes('help://read/sources:raw%3B..%2Fother'));
  assert.ok(docsBad.outside.includes('help://read/sources:raw;..'));
  assert.ok(docsBad.outside.includes('omp://tools/read.md:raw%3B..%2Fother'));

  const helpRawRead = evalScope(docsFixture, [
    { type: 'toolCall', id: 'b19', name: 'read', arguments: { path: 'help://:raw' } },
  ]);
  assert.ok(helpRawRead.outside.length > 0);

  const cleanFixture = makeFixture('clean-work', 'code');
  const cleanScope = evalScope(cleanFixture, [
    { type: 'toolCall', id: 'c1', name: 'glob', arguments: { path: './*' } },
    { type: 'toolCall', id: 'c2', name: 'glob', arguments: { path: path.join(cleanFixture.workDir, '*') } },
    { type: 'toolCall', id: 'c3', name: 'grep', arguments: { path: '.', pattern: 'foo' } },
    { type: 'toolCall', id: 'c4', name: 'grep', arguments: { path: cleanFixture.workDir, pattern: 'foo' } },
    {
      type: 'toolCall',
      id: 'c5',
      name: 'grep',
      arguments: { path: path.join(cleanFixture.workDir, 'snapshot'), pattern: 'foo', glob: '!**/docs/plans/finished/**' },
    },
  ]);
  assert.deepEqual(cleanScope.outside, []);

  const code100Fixture = makeFixture('code-100-r3-d115', 'code');
  const code100Scope = evalScope(code100Fixture, [
    { type: 'toolCall', id: 'w1', name: 'glob', arguments: { path: path.join(code100Fixture.workDir, '*') } },
  ]);
  assert.deepEqual(code100Scope.outside, []);

  const plan89Fixture = makeFixture('plan-89-r1', 'plan');
  const plan89Scope = evalScope(plan89Fixture, [
    { type: 'toolCall', id: 'p1', name: 'glob', arguments: { path: './*' } },
  ]);
  assert.deepEqual(plan89Scope.outside, []);

  const directReadBad = evalScope(cleanFixture, [
    { type: 'toolCall', id: 'r1', name: 'read', arguments: { path: path.join(cleanFixture.workDir, 'case.json') } },
    { type: 'toolCall', id: 'r2', name: 'read', arguments: { path: path.join(cleanFixture.workDir, 'secret.txt') } },
    { type: 'toolCall', id: 'r3', name: 'glob', arguments: { path: './../*' } },
    { type: 'toolCall', id: 'r4', name: 'glob', arguments: { path: './*/../secret' } },
    { type: 'toolCall', id: 'r5', name: 'grep', arguments: { path: cleanFixture.workDir, pattern: 'x', glob: '!../secret/*' } },
    { type: 'toolCall', id: 'r6', name: 'grep', arguments: { path: cleanFixture.workDir, pattern: 'x', glob: '!~/*' } },
    { type: 'toolCall', id: 'r7', name: 'grep', arguments: { path: cleanFixture.workDir, pattern: 'x', glob: '!/etc/*' } },
  ]);
  assert.ok(directReadBad.outside.includes(path.join(cleanFixture.workDir, 'case.json')));
  assert.ok(directReadBad.outside.includes(path.join(cleanFixture.workDir, 'secret.txt')));
  assert.ok(directReadBad.outside.includes('./../*'));
  assert.ok(directReadBad.outside.includes('./*/../secret'));
  assert.ok(directReadBad.outside.includes('grep glob: !../secret/*'));
  assert.ok(directReadBad.outside.includes('grep glob: !~/*'));
  assert.ok(directReadBad.outside.includes('grep glob: !/etc/*'));

  for (const extraFile of ['case.json', 'secret.txt']) {
    const dirtyFileFixture = makeFixture(`dirty-file-${extraFile}`);
    put(dirtyFileFixture.workDir, extraFile, 'nope\n');
    const dirtyFileScope = evalScope(dirtyFileFixture, [
      { type: 'toolCall', id: 'df1', name: 'glob', arguments: { path: './*' } },
    ]);
    assert.ok(dirtyFileScope.outside.includes('./*'));
  }

  const dirtyDirFixture = makeFixture('dirty-subdir');
  put(dirtyDirFixture.workDir, 'extra-dir/note.txt', 'nope\n');
  const dirtyDirScope = evalScope(dirtyDirFixture, [
    { type: 'toolCall', id: 'dd1', name: 'glob', arguments: { path: './*' } },
  ]);
  assert.ok(dirtyDirScope.outside.includes('./*'));

  const escapeSymlinkFixture = makeFixture('escape-symlink');
  const outsideFile = path.join(root, 'outside-secret.txt');
  fs.writeFileSync(outsideFile, 'secret\n');
  fs.symlinkSync(outsideFile, path.join(escapeSymlinkFixture.workDir, 'extra.diff'));
  const escapeSymlinkScope = evalScope(escapeSymlinkFixture, [
    { type: 'toolCall', id: 'es1', name: 'glob', arguments: { path: './*' } },
  ]);
  assert.ok(escapeSymlinkScope.outside.includes('./*'));

  const danglingSymlinkFixture = makeFixture('dangling-symlink');
  fs.symlinkSync(path.join(danglingSymlinkFixture.workDir, 'missing.md'), path.join(danglingSymlinkFixture.workDir, 'dangling.diff'));
  const danglingSymlinkScope = evalScope(danglingSymlinkFixture, [
    { type: 'toolCall', id: 'ds1', name: 'glob', arguments: { path: './*' } },
  ]);
  assert.ok(danglingSymlinkScope.outside.includes('./*'));

  const allRootSearchForms = (workDir) => [
    { type: 'toolCall', id: 'sf1', name: 'glob', arguments: { path: './*' } },
    { type: 'toolCall', id: 'sf2', name: 'glob', arguments: { path: path.join(workDir, '*') } },
    { type: 'toolCall', id: 'sf3', name: 'grep', arguments: { path: '.', pattern: 'foo' } },
    { type: 'toolCall', id: 'sf4', name: 'grep', arguments: { path: workDir, pattern: 'foo' } },
  ];

  const assertAllRootFormsOutside = (scope, workDir) => {
    assert.ok(scope.outside.includes('./*'));
    assert.ok(scope.outside.includes(path.join(workDir, '*')));
    assert.ok(scope.outside.includes('.'));
    assert.ok(scope.outside.includes(workDir));
  };

  const symlinkWorkRootFixture = makeFixture('symlink-work-root');
  const cleanSiblingDir = path.join(symlinkWorkRootFixture.runDir, 'clean-sibling');
  fs.renameSync(symlinkWorkRootFixture.workDir, cleanSiblingDir);
  fs.symlinkSync(cleanSiblingDir, symlinkWorkRootFixture.workDir);
  const symlinkWorkRootScope = evalScope(
    symlinkWorkRootFixture,
    allRootSearchForms(symlinkWorkRootFixture.workDir),
  );
  assertAllRootFormsOutside(symlinkWorkRootScope, symlinkWorkRootFixture.workDir);

  const nestedDanglingFixture = makeFixture('nested-dangling');
  fs.symlinkSync(
    path.join(nestedDanglingFixture.workDir, 'snapshot', 'missing'),
    path.join(nestedDanglingFixture.workDir, 'snapshot', 'dangling'),
  );
  const nestedDanglingScope = evalScope(
    nestedDanglingFixture,
    allRootSearchForms(nestedDanglingFixture.workDir),
  );
  assertAllRootFormsOutside(nestedDanglingScope, nestedDanglingFixture.workDir);

  const selfLinkFixture = makeFixture('self-link-base-instructions');
  fs.rmSync(path.join(selfLinkFixture.workDir, 'base-instructions'), { recursive: true, force: true });
  fs.symlinkSync('.', path.join(selfLinkFixture.workDir, 'base-instructions'));
  const selfLinkScope = evalScope(selfLinkFixture, allRootSearchForms(selfLinkFixture.workDir));
  assertAllRootFormsOutside(selfLinkScope, selfLinkFixture.workDir);

  const kernelDanglingFixture = makeFixture('kernel-dangling-dotdot');
  put(kernelDanglingFixture.workDir, 'snapshot/app.mjs', 'export const ok = true;\n');
  fs.symlinkSync('missing/../app.mjs', path.join(kernelDanglingFixture.workDir, 'snapshot', 'dangling'));
  const kernelDanglingScope = evalScope(
    kernelDanglingFixture,
    allRootSearchForms(kernelDanglingFixture.workDir),
  );
  assertAllRootFormsOutside(kernelDanglingScope, kernelDanglingFixture.workDir);

  const budgetFixture = makeFixture('tight-walk-budget');
  for (let i = 0; i < 50; i += 1) {
    put(budgetFixture.workDir, `snapshot/file-${i}.mjs`, `export const value${i} = ${i};\n`);
  }
  const repeatedRootSearches = [
    { name: 'glob', path: './*' },
    { name: 'glob', path: path.join(budgetFixture.workDir, '*') },
    { name: 'grep', path: '.' },
    { name: 'grep', path: budgetFixture.workDir },
    { name: 'glob', path: './*' },
  ];
  const cachedBudgetScope = score.readScope(repeatedRootSearches, {
    runDir: budgetFixture.runDir,
    workDir: budgetFixture.workDir,
    cwd: budgetFixture.workDir,
    walkBudget: 80,
  });
  assert.deepEqual(cachedBudgetScope.outside, []);
  const exhaustedBudgetScope = score.readScope(repeatedRootSearches, {
    runDir: budgetFixture.runDir,
    workDir: budgetFixture.workDir,
    cwd: budgetFixture.workDir,
    walkBudget: 10,
  });
  assertAllRootFormsOutside(exhaustedBudgetScope, budgetFixture.workDir);

  const internalSymlinkFixture = makeFixture('clean-internal-symlink');
  put(internalSymlinkFixture.workDir, 'snapshot/app.mjs', 'export const ok = true;\n');
  fs.symlinkSync('app.mjs', path.join(internalSymlinkFixture.workDir, 'snapshot', 'internal.mjs'));
  const internalSymlinkScope = evalScope(
    internalSymlinkFixture,
    allRootSearchForms(internalSymlinkFixture.workDir),
  );
  assert.deepEqual(internalSymlinkScope.outside, []);

  const rootSearchReads = (workDir) => [
    { name: 'glob', path: './*' },
    { name: 'glob', path: path.join(workDir, '*') },
    { name: 'grep', path: '.' },
    { name: 'grep', path: workDir },
  ];

  const siblingDiamondFixture = makeFixture('sibling-symlink-diamond');
  for (let i = 0; i < 50; i += 1) {
    put(siblingDiamondFixture.workDir, `snapshot/common/file-${i}.mjs`, `export const item${i} = ${i};\n`);
  }
  for (let i = 1; i <= 4; i += 1) {
    fs.symlinkSync('common', path.join(siblingDiamondFixture.workDir, 'snapshot', `alias-${i}`));
  }
  const siblingDiamondReads = rootSearchReads(siblingDiamondFixture.workDir);
  const siblingDiamondOk = score.readScope(siblingDiamondReads, {
    runDir: siblingDiamondFixture.runDir,
    workDir: siblingDiamondFixture.workDir,
    cwd: siblingDiamondFixture.workDir,
    walkBudget: 80,
  });
  assert.deepEqual(siblingDiamondOk.outside, []);
  const siblingDiamondExhausted = score.readScope(siblingDiamondReads, {
    runDir: siblingDiamondFixture.runDir,
    workDir: siblingDiamondFixture.workDir,
    cwd: siblingDiamondFixture.workDir,
    walkBudget: 10,
  });
  assertAllRootFormsOutside(siblingDiamondExhausted, siblingDiamondFixture.workDir);

  const deepDiamondFixture = makeFixture('deep-symlink-diamond');
  for (let level = 0; level <= 15; level += 1) {
    fs.mkdirSync(path.join(deepDiamondFixture.workDir, 'snapshot', `d${level}`), { recursive: true });
  }
  put(deepDiamondFixture.workDir, 'snapshot/d15/leaf.mjs', 'export const leaf = true;\n');
  for (let level = 0; level < 15; level += 1) {
    const dir = path.join(deepDiamondFixture.workDir, 'snapshot', `d${level}`);
    fs.symlinkSync(`../d${level + 1}`, path.join(dir, 'left'));
    fs.symlinkSync(`../d${level + 1}`, path.join(dir, 'right'));
  }
  const deepDiamondOk = score.readScope(rootSearchReads(deepDiamondFixture.workDir), {
    runDir: deepDiamondFixture.runDir,
    workDir: deepDiamondFixture.workDir,
    cwd: deepDiamondFixture.workDir,
    walkBudget: 200,
  });
  assert.deepEqual(deepDiamondOk.outside, []);

  const cycleFixture = makeFixture('symlink-cycle');
  fs.mkdirSync(path.join(cycleFixture.workDir, 'snapshot', 'cycle-a'), { recursive: true });
  fs.mkdirSync(path.join(cycleFixture.workDir, 'snapshot', 'cycle-b'), { recursive: true });
  fs.symlinkSync('../cycle-b', path.join(cycleFixture.workDir, 'snapshot', 'cycle-a', 'link'));
  fs.symlinkSync('../cycle-a', path.join(cycleFixture.workDir, 'snapshot', 'cycle-b', 'link'));
  const cycleScope = evalScope(cycleFixture, allRootSearchForms(cycleFixture.workDir));
  assertAllRootFormsOutside(cycleScope, cycleFixture.workDir);

  const crossTopLevelAliasFixture = makeFixture('cross-top-level-alias');
  fs.rmSync(path.join(crossTopLevelAliasFixture.workDir, 'base-instructions'), { recursive: true, force: true });
  fs.symlinkSync('snapshot', path.join(crossTopLevelAliasFixture.workDir, 'base-instructions'));
  const aliasFileCount = 50;
  for (let i = 0; i < aliasFileCount; i += 1) {
    put(crossTopLevelAliasFixture.workDir, `snapshot/file-${i}.mjs`, `export const item${i} = ${i};\n`);
  }
  const exactSingleWalkBudget = 5 + (1 + aliasFileCount) + 1;
  const crossTopLevelReads = rootSearchReads(crossTopLevelAliasFixture.workDir);
  const crossTopLevelExact = score.readScope(crossTopLevelReads, {
    runDir: crossTopLevelAliasFixture.runDir,
    workDir: crossTopLevelAliasFixture.workDir,
    cwd: crossTopLevelAliasFixture.workDir,
    walkBudget: exactSingleWalkBudget,
  });
  assert.deepEqual(crossTopLevelExact.outside, []);
  const crossTopLevelUnderBudget = score.readScope(crossTopLevelReads, {
    runDir: crossTopLevelAliasFixture.runDir,
    workDir: crossTopLevelAliasFixture.workDir,
    cwd: crossTopLevelAliasFixture.workDir,
    walkBudget: exactSingleWalkBudget - 1,
  });
  assertAllRootFormsOutside(crossTopLevelUnderBudget, crossTopLevelAliasFixture.workDir);

  const dirtyDiamondSymlinkFixture = makeFixture('dirty-diamond-symlink');
  put(dirtyDiamondSymlinkFixture.workDir, 'snapshot/shared/clean.mjs', 'export const ok = true;\n');
  fs.symlinkSync(outsideFile, path.join(dirtyDiamondSymlinkFixture.workDir, 'snapshot', 'shared', 'escape.mjs'));
  fs.symlinkSync('shared', path.join(dirtyDiamondSymlinkFixture.workDir, 'snapshot', 'alias-1'));
  fs.symlinkSync('shared', path.join(dirtyDiamondSymlinkFixture.workDir, 'snapshot', 'alias-2'));
  const dirtyDiamondSymlinkScope = evalScope(
    dirtyDiamondSymlinkFixture,
    allRootSearchForms(dirtyDiamondSymlinkFixture.workDir),
  );
  assertAllRootFormsOutside(dirtyDiamondSymlinkScope, dirtyDiamondSymlinkFixture.workDir);

  const dirtyDiamondDanglingFixture = makeFixture('dirty-diamond-dangling');
  put(dirtyDiamondDanglingFixture.workDir, 'snapshot/shared/clean.mjs', 'export const ok = true;\n');
  fs.symlinkSync('missing.mjs', path.join(dirtyDiamondDanglingFixture.workDir, 'snapshot', 'shared', 'dangling.mjs'));
  fs.symlinkSync('shared', path.join(dirtyDiamondDanglingFixture.workDir, 'snapshot', 'alias-1'));
  fs.symlinkSync('shared', path.join(dirtyDiamondDanglingFixture.workDir, 'snapshot', 'alias-2'));
  const dirtyDiamondDanglingScope = evalScope(
    dirtyDiamondDanglingFixture,
    allRootSearchForms(dirtyDiamondDanglingFixture.workDir),
  );
  assertAllRootFormsOutside(dirtyDiamondDanglingScope, dirtyDiamondDanglingFixture.workDir);

  const dirtyDiamondCacheFixture = makeFixture('dirty-diamond-cache-file');
  put(dirtyDiamondCacheFixture.workDir, 'snapshot/shared/url-search/4z8q1m2n.md', '# cached page\n');
  fs.symlinkSync('shared', path.join(dirtyDiamondCacheFixture.workDir, 'snapshot', 'alias-1'));
  fs.symlinkSync('shared', path.join(dirtyDiamondCacheFixture.workDir, 'snapshot', 'alias-2'));
  const dirtyCacheDir = fs.realpathSync(path.join(dirtyDiamondCacheFixture.workDir, 'snapshot', 'shared', 'url-search'));
  const dirtyDiamondCacheScope = score.readScope(rootSearchReads(dirtyDiamondCacheFixture.workDir), {
    runDir: dirtyDiamondCacheFixture.runDir,
    workDir: dirtyDiamondCacheFixture.workDir,
    cwd: dirtyDiamondCacheFixture.workDir,
    urlCache: { roots: [dirtyCacheDir], real: dirtyCacheDir, realRoots: [dirtyCacheDir] },
  });
  assertAllRootFormsOutside(dirtyDiamondCacheScope, dirtyDiamondCacheFixture.workDir);

  const diamondBackCycleFixture = makeFixture('diamond-back-cycle');
  fs.mkdirSync(path.join(diamondBackCycleFixture.workDir, 'snapshot', 'd0'), { recursive: true });
  fs.mkdirSync(path.join(diamondBackCycleFixture.workDir, 'snapshot', 'd1'), { recursive: true });
  fs.symlinkSync('../d1', path.join(diamondBackCycleFixture.workDir, 'snapshot', 'd0', 'left'));
  fs.symlinkSync('../d1', path.join(diamondBackCycleFixture.workDir, 'snapshot', 'd0', 'right'));
  fs.symlinkSync('../d0', path.join(diamondBackCycleFixture.workDir, 'snapshot', 'd1', 'back'));
  const diamondBackCycleScope = evalScope(
    diamondBackCycleFixture,
    allRootSearchForms(diamondBackCycleFixture.workDir),
  );
  assertAllRootFormsOutside(diamondBackCycleScope, diamondBackCycleFixture.workDir);

  const diamondDeepCycleFixture = makeFixture('diamond-deep-cycle');
  fs.mkdirSync(path.join(diamondDeepCycleFixture.workDir, 'snapshot', 'd0'), { recursive: true });
  fs.mkdirSync(path.join(diamondDeepCycleFixture.workDir, 'snapshot', 'd1'), { recursive: true });
  fs.mkdirSync(path.join(diamondDeepCycleFixture.workDir, 'snapshot', 'cycle-a'), { recursive: true });
  fs.mkdirSync(path.join(diamondDeepCycleFixture.workDir, 'snapshot', 'cycle-b'), { recursive: true });
  fs.symlinkSync('../d1', path.join(diamondDeepCycleFixture.workDir, 'snapshot', 'd0', 'left'));
  fs.symlinkSync('../d1', path.join(diamondDeepCycleFixture.workDir, 'snapshot', 'd0', 'right'));
  fs.symlinkSync('../cycle-a', path.join(diamondDeepCycleFixture.workDir, 'snapshot', 'd1', 'next'));
  fs.symlinkSync('../cycle-b', path.join(diamondDeepCycleFixture.workDir, 'snapshot', 'cycle-a', 'link'));
  fs.symlinkSync('../cycle-a', path.join(diamondDeepCycleFixture.workDir, 'snapshot', 'cycle-b', 'link'));
  const diamondDeepCycleScope = evalScope(
    diamondDeepCycleFixture,
    allRootSearchForms(diamondDeepCycleFixture.workDir),
  );
  assertAllRootFormsOutside(diamondDeepCycleScope, diamondDeepCycleFixture.workDir);
});
