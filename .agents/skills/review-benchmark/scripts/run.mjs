import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readCacheEntry, runCacheKey, sha256Hex, writeCacheEntry } from './lib/cache.mjs';
import { createManifest, updateManifest, writeManifest } from './lib/manifest.mjs';
import { resolveCaseSelection } from './lib/presets.mjs';
import { spawnProcessGroup } from './lib/process.mjs';
import { hasProvider, modelFamily, parseConfigSelectors, sameModelFamily } from './lib/selectors.mjs';
import { stringifyYaml } from './lib/yaml.mjs';
import {
  DISPATCH_CAP,
  EFFORT_LEVELS,
  OMP_COMMAND,
  OMP_VERSION_OUTPUT,
  PATH_LIST_TOOLS,
  READ_TOOL,
  ompPins,
  tierFamily,
  verifiedPinAdvice,
} from './omp.mjs';
import {
  ARMS,
  buildOpening,
  buildPromptFile,
  buildTail,
  checkModelEfforts,
  prepareStandaloneCaseWorkspace,
} from './prepare.mjs';
import { parseTranscript, reportCommand, transcriptEntries, transcriptFacts } from './score.mjs';

const SCRIPT_DIR = path.dirname(fs.realpathSync(fileURLToPath(import.meta.url)));
const SKILL_DIR = path.dirname(SCRIPT_DIR);
const REPO_ROOT = path.resolve(SKILL_DIR, '../../..');
const DEFAULT_CASES_DIR = path.join(SKILL_DIR, 'cases');
const PLUGIN_ROOT = path.join(REPO_ROOT, 'SoT/.omp/plugin');

const REVIEWER_TOOLS = 'read,grep,glob,find';
const DEFAULT_RUNS = 1;
const DEFAULT_CONCURRENCY = 4;
const DEFAULT_TIMEOUT_SECONDS = 300;
const PROBE_TIMEOUT_MS = 60_000;

const USAGE = [
  'usage: run.mjs --out <ws> --configs <provider/model:effort[@tier],...> (--preset <dev-smoke-16|dev-smoke-code-8|dev-smoke-plan-8> | --cases <id,...> | --split <dev|heldout>)',
  '  [--runs <n>] [--concurrency <1-8>] [--timeout <seconds>] [--max-cost <usd>] [--baseline-ref <ref>]',
  '  [--keys <dir>] [--cases-dir <dir>] [--skip-probe] [--no-cache]',
  '  [--judge-model <provider/model> --judge-effort <level> [--judge-concurrency <1-4>] [--out-report <file>]]',
].join('\n');

function fail(message) {
  throw new Error(message);
}

function logStderr(line) {
  process.stderr.write(`${line}\n`);
}

function resolveOmpBin(override) {
  return override ?? process.env.OMP_BENCH_OMP_BIN ?? OMP_COMMAND;
}

function isInsideDir(candidate, parent) {
  const rel = path.relative(path.resolve(parent), path.resolve(candidate));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function parsePositiveInt(value, flag, max = Infinity) {
  const num = Number(value);
  if (!Number.isInteger(num) || num < 1 || num > max) {
    const range = Number.isFinite(max) ? `an integer between 1 and ${max}` : 'a positive integer';
    fail(`${flag} must be ${range}, not ${value}`);
  }
  return num;
}

function parsePositiveNumber(value, flag) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) {
    fail(`${flag} must be a positive number, not ${value}`);
  }
  return num;
}

export function parseRunArgs(argv) {
  const valueFlags = new Set([
    '--out',
    '--configs',
    '--preset',
    '--cases',
    '--split',
    '--cases-dir',
    '--runs',
    '--concurrency',
    '--timeout',
    '--max-cost',
    '--baseline-ref',
    '--keys',
    '--judge-model',
    '--judge-effort',
    '--judge-concurrency',
    '--out-report',
  ]);
  const switchFlags = new Set(['--skip-probe', '--no-cache']);
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (switchFlags.has(flag)) {
      options[flag] = true;
      continue;
    }
    if (!valueFlags.has(flag)) fail(`unknown option ${flag}\n${USAGE}`);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) fail(`${flag} requires a value\n${USAGE}`);
    options[flag] = value;
    index += 1;
  }
  if (!options['--out']) fail(`--out is required\n${USAGE}`);
  if (!options['--configs']) fail(`--configs is required\n${USAGE}`);
  const configs = parseConfigSelectors(options['--configs']);
  const runs = options['--runs'] === undefined ? DEFAULT_RUNS : parsePositiveInt(options['--runs'], '--runs');
  const concurrency =
    options['--concurrency'] === undefined
      ? DEFAULT_CONCURRENCY
      : parsePositiveInt(options['--concurrency'], '--concurrency', DISPATCH_CAP);
  const timeoutSeconds =
    options['--timeout'] === undefined
      ? DEFAULT_TIMEOUT_SECONDS
      : parsePositiveNumber(options['--timeout'], '--timeout');
  const maxCostUsd =
    options['--max-cost'] === undefined ? null : parsePositiveNumber(options['--max-cost'], '--max-cost');

  const judgeModel = options['--judge-model'] ?? null;
  const judgeEffort = options['--judge-effort'] ?? null;
  if ((judgeModel !== null) !== (judgeEffort !== null)) {
    fail('--judge-model and --judge-effort must be passed together');
  }
  if (judgeModel !== null) {
    if (!hasProvider(judgeModel)) {
      fail(`--judge-model ${judgeModel} must include a provider prefix (<provider>/<model>)`);
    }
    if (!EFFORT_LEVELS.includes(judgeEffort)) {
      fail(`--judge-effort does not take ${judgeEffort}; use ${EFFORT_LEVELS.join(', ')}`);
    }
    for (const config of configs) {
      if (sameModelFamily(judgeModel, config.model)) {
        fail(
          `--judge-model ${judgeModel} shares family ${modelFamily(judgeModel) ?? 'unknown'} with reviewer ${config.model}; pick a judge from another model family`,
        );
      }
    }
  }
  const judgeConcurrency =
    options['--judge-concurrency'] === undefined
      ? 2
      : parsePositiveInt(options['--judge-concurrency'], '--judge-concurrency', 4);

  return {
    out: path.resolve(options['--out']),
    configs,
    preset: options['--preset'],
    cases: options['--cases'],
    split: options['--split'],
    casesDir: path.resolve(options['--cases-dir'] ?? DEFAULT_CASES_DIR),
    runs,
    concurrency,
    timeoutSeconds,
    maxCostUsd,
    baselineRef: options['--baseline-ref'] ?? null,
    keys: options['--keys'] ? path.resolve(options['--keys']) : null,
    skipProbe: options['--skip-probe'] === true,
    noCache: options['--no-cache'] === true,
    judge: judgeModel ? { model: judgeModel, effort: judgeEffort, concurrency: judgeConcurrency } : null,
    outReport: options['--out-report'] ? path.resolve(options['--out-report']) : null,
  };
}

function runOmpSync(ompBin, args, cwd) {
  return spawnSync(ompBin, args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
}

function checkVerifiedOmpVersion(ompBin, repoRoot) {
  const pins = ompPins(repoRoot);
  const result = runOmpSync(ompBin, ['--version'], repoRoot);
  if (result.error) fail(`failed to launch ${ompBin}: ${result.error.message}`);
  if (result.status !== 0) {
    fail(`${ompBin} --version exited with ${result.status}: ${(result.stderr || result.stdout).trim()}`);
  }
  const output = (result.stdout || '').trim();
  const version = OMP_VERSION_OUTPUT.exec(output)?.[1];
  if (!version) fail(`${ompBin} --version printed ${JSON.stringify(output)}, not omp/<version>`);
  if (version !== pins.verified) {
    fail(`omp ${version} is installed, but ${verifiedPinAdvice(pins.verified)}`);
  }
  return version;
}

function resolveGitValue(repoRoot, args, fallback = null) {
  const result = spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8' });
  if (result.status !== 0) return fallback;
  const text = (result.stdout || '').trim();
  return text || fallback;
}

function ensureTierConfigFile(ws, config) {
  if (!config.tier) return null;
  const family = tierFamily(config.model);
  if (!family) return null;
  const configDir = path.join(ws, 'runtime');
  fs.mkdirSync(configDir, { recursive: true });
  const file = path.join(configDir, `config-${config.name}.yml`);
  fs.writeFileSync(file, stringifyYaml({ tier: { [family]: config.tier } }));
  return file;
}

function findLatestSessionJsonl(sessionDir) {
  if (!fs.existsSync(sessionDir)) return null;
  const candidates = [];
  const stack = [sessionDir];
  while (stack.length > 0) {
    const dir = stack.pop();
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        candidates.push({ file: full, mtimeMs: fs.statSync(full).mtimeMs });
      }
    }
  }
  candidates.sort((left, right) => right.mtimeMs - left.mtimeMs || right.file.localeCompare(left.file));
  return candidates[0]?.file ?? null;
}

function extractTextFromContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((part) => part && typeof part === 'object' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n');
}

function parseJsonStreamOutput(stdout) {
  let finalText = '';
  const messages = [];
  let tokens = 0;
  let costUsd = 0;
  let hasCost = false;
  let thinkingLevel = null;
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let event;
    try {
      event = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (event.type === 'thinking_level_change' && typeof event.thinkingLevel === 'string') {
      thinkingLevel = event.thinkingLevel;
      continue;
    }
    const message = event.type === 'message_end' ? event.message : event.type === 'message' ? event.message : null;
    if (!message || message.role !== 'assistant') continue;
    const text = extractTextFromContent(message.content).trim();
    if (text) finalText = text;
    const provider = typeof message.provider === 'string' ? message.provider : '';
    const model = typeof message.model === 'string' ? (provider ? `${provider}/${message.model}` : message.model) : null;
    const servedTier = message.serviceTier ?? null;
    const effort = message.thinkingLevel ?? thinkingLevel;
    messages.push({ model, effort, servedTier });
    if (message.usage && typeof message.usage === 'object') {
      for (const key of ['input', 'cacheRead', 'cacheWrite', 'output']) {
        if (typeof message.usage[key] === 'number' && Number.isFinite(message.usage[key])) {
          tokens += message.usage[key];
        }
      }
      const turnCost = message.usage.cost?.total;
      if (typeof turnCost === 'number' && Number.isFinite(turnCost)) {
        costUsd += turnCost;
        hasCost = true;
      }
    }
  }
  return { finalText, messages, tokens, costUsd: hasCost ? Number(costUsd.toFixed(6)) : null };
}

function unwrapFencedMarkdown(text) {
  const trimmed = text.trim();
  const match = /^```(?:markdown|md)?\n([\s\S]*?)\n```$/.exec(trimmed);
  return match ? match[1].trim() : trimmed;
}

function checkHeadlessReadScope(toolCalls, caseDir) {
  const realRoot = fs.existsSync(caseDir) ? fs.realpathSync(caseDir) : path.resolve(caseDir);
  const outside = [];
  const missing = [];
  for (const call of toolCalls ?? []) {
    if (typeof call?.path !== 'string' || !call.path.trim()) continue;
    const rawPaths = PATH_LIST_TOOLS.has(call.name)
      ? call.path
          .split(';')
          .map((item) => item.trim())
          .filter((item) => item && !item.startsWith('!'))
      : [call.path.trim()];
    for (const rawTarget of rawPaths) {
      if (/^(?:artifact|local):\/\//i.test(rawTarget)) continue;
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(rawTarget)) {
        outside.push(`${call.name}: ${rawTarget}`);
        continue;
      }
      const cleaned = call.name === READ_TOOL ? rawTarget.replace(/(?::\d+(?:-\d+)?|#L\d+(?:-L?\d+)?)$/, '') : rawTarget;
      const resolved = path.isAbsolute(cleaned) ? path.resolve(cleaned) : path.resolve(realRoot, cleaned);
      const lexicalRel = path.relative(realRoot, resolved);
      if (lexicalRel.startsWith('..') || path.isAbsolute(lexicalRel)) {
        if (call.error && !fs.existsSync(resolved)) missing.push(rawTarget);
        else outside.push(`${call.name}: ${rawTarget}`);
        continue;
      }
      if (fs.existsSync(resolved)) {
        const realRel = path.relative(realRoot, fs.realpathSync(resolved));
        if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
          outside.push(`${call.name}: ${rawTarget}`);
        }
      } else if (call.error) {
        missing.push(rawTarget);
      }
    }
  }
  return { outside, missing };
}

function extractHeadlessResult({ sessionDir, stdout, durationMs, config, ompVersion, caseDir }) {
  const sessionFile = findLatestSessionJsonl(sessionDir);
  const stream = parseJsonStreamOutput(stdout);
  if (sessionFile) {
    const raw = fs.readFileSync(sessionFile, 'utf8');
    const entries = transcriptEntries(raw, sessionFile);
    const { toolCalls, ...facts } = transcriptFacts(entries);
    const timing = parseTranscript(entries, sessionFile, config.model);
    let finalText = '';
    for (const entry of entries) {
      if (entry.type === 'message' && entry.message?.role === 'assistant') {
        const text = extractTextFromContent(entry.message.content).trim();
        if (text) finalText = text;
      }
    }
    const blockText = unwrapFencedMarkdown(finalText || stream.finalText);
    const entry = {
      seconds: timing.seconds ?? Math.round(durationMs / 100) / 10,
      tokens: timing.tokens,
      ...facts,
      ompVersion: facts.ompVersion ?? ompVersion,
      readScope: caseDir ? checkHeadlessReadScope(toolCalls, caseDir) : { outside: [], missing: [] },
    };
    if (entry.costUsd === undefined && stream.costUsd !== null) {
      entry.costUsd = stream.costUsd;
    }
    return { blockText, entry, sessionFile };
  }
  const blockText = unwrapFencedMarkdown(stream.finalText);
  const messages = stream.messages.map((message) => ({
    model: message.model ?? config.model,
    effort: message.effort ?? config.effort,
    servedTier: message.servedTier ?? config.tier ?? null,
  }));
  const entry = {
    seconds: Math.round(durationMs / 100) / 10,
    tokens: stream.tokens,
    requestedTier: config.tier ?? null,
    messages,
    sideCalls: [],
    ompVersion,
    readScope: { outside: [], missing: [] },
  };
  if (stream.costUsd !== null) entry.costUsd = stream.costUsd;
  return { blockText, entry, sessionFile: null };
}

function stripFrontmatter(text) {
  const lf = text.replace(/\r\n?/g, '\n');
  if (!lf.startsWith('---\n')) return lf.trim();
  const end = lf.indexOf('\n---', 3);
  if (end === -1) return lf.trim();
  return lf.slice(end + 4).trim();
}

function readOptionalFile(file) {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim() : '';
}

function buildReviewerInstructions(kind, mode) {
  const role = kind.startsWith('plan') ? 'plan-reviewer' : 'code-reviewer';
  const agentFile = path.join(PLUGIN_ROOT, 'agents', `${role}.md`);
  const skillFile = path.join(PLUGIN_ROOT, 'skills', role, 'SKILL.md');
  const sections = [stripFrontmatter(fs.readFileSync(agentFile, 'utf8'))];
  const skillText = readOptionalFile(skillFile);
  if (skillText) sections.push(stripFrontmatter(skillText));
  const refsDir = path.join(PLUGIN_ROOT, 'skills', role, 'references');
  if (mode === 'delta') {
    const deltaRef = readOptionalFile(path.join(refsDir, 'delta.md'));
    if (deltaRef) sections.push(deltaRef);
  } else if (role === 'plan-reviewer') {
    const checklistRef = readOptionalFile(path.join(refsDir, 'checklist.md'));
    if (checklistRef) sections.push(checklistRef);
  }
  return sections.join('\n\n');
}

function hashCaseInputs(caseDir, paths) {
  const parts = {};
  for (const [label, file] of Object.entries({
    caseFile: paths.caseFile,
    plan: paths.plan,
    fullDiff: paths.fullDiff,
    deltaDiff: paths.deltaDiff,
    planDiff: paths.planDiff,
    previousReview: paths.previousReview,
    rejection: paths.rejection,
  })) {
    if (file && fs.existsSync(file)) {
      parts[label] = sha256Hex(fs.readFileSync(file, 'utf8'));
    }
  }
  const manifestPath = path.join(caseDir, 'base-instructions', 'MANIFEST');
  if (fs.existsSync(manifestPath)) {
    parts.baseInstructions = sha256Hex(fs.readFileSync(manifestPath, 'utf8'));
  }
  return sha256Hex(parts);
}

async function runProbe({ ompBin, ws, configs, ompVersion }) {
  const seen = new Set();
  for (const config of configs) {
    const key = `${config.model}|${config.effort}|${config.tier ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const probeSessionDir = path.join(ws, 'runtime', 'probe', config.name);
    fs.rmSync(probeSessionDir, { recursive: true, force: true });
    fs.mkdirSync(probeSessionDir, { recursive: true });
    const tierConfigFile = ensureTierConfigFile(ws, config);
    const args = [
      '-p',
      '--mode',
      'json',
      '--no-tools',
      '--no-extensions',
      '--no-skills',
      '--no-rules',
      '--no-context-files',
      '--no-lsp',
      '--no-title',
      '--session-dir',
      probeSessionDir,
      '--model',
      config.model,
      '--thinking',
      config.effort,
      ...(tierConfigFile ? ['--config', tierConfigFile] : []),
      'Reply with ok.',
    ];
    logStderr(`[probe] ${config.name} (${config.model}:${config.effort}${config.tier ? `@${config.tier}` : ''})`);
    const result = await spawnProcessGroup(ompBin, args, { cwd: probeSessionDir, timeoutMs: PROBE_TIMEOUT_MS });
    if (result.timedOut) fail(`probe timed out for ${config.name}`);
    if (result.exitCode !== 0) {
      fail(`probe failed for ${config.name} (exit ${result.exitCode}): ${(result.stderr || result.stdout).trim()}`);
    }
    const extracted = extractHeadlessResult({
      sessionDir: probeSessionDir,
      stdout: result.stdout,
      durationMs: result.durationMs,
      config,
      ompVersion,
    });
    const served = extracted.entry.messages.filter((message) => !message.failed && !message.aborted);
    if (served.length === 0) fail(`probe for ${config.name} returned no served assistant message`);
    const badModel = served.find((message) => message.model !== config.model);
    if (badModel) fail(`probe for ${config.name} served model ${badModel.model}, expected ${config.model}`);
    const badEffort = served.find((message) => message.effort !== config.effort);
    if (badEffort) fail(`probe for ${config.name} served effort ${badEffort.effort}, expected ${config.effort}`);
    if (config.tier !== null) {
      const badTier = served.find((message) => message.servedTier !== config.tier);
      if (badTier) fail(`probe for ${config.name} served tier ${badTier.servedTier}, expected ${config.tier}`);
    }
  }
}

async function runPool(items, concurrency, worker) {
  let cursor = 0;
  const results = Array.from({ length: items.length });
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(runners);
  return results;
}

export async function runHeadlessBenchmark(options, deps = {}) {
  const repoRoot = path.resolve(deps.repoRoot ?? REPO_ROOT);
  const ompBin = resolveOmpBin(deps.ompBin);
  const {
    out: ws,
    configs,
    preset,
    cases,
    split,
    casesDir,
    runs,
    concurrency,
    timeoutSeconds,
    maxCostUsd,
    baselineRef,
    keys,
    skipProbe,
    noCache,
    judge,
    outReport,
  } = options;

  if (isInsideDir(ws, repoRoot)) {
    fail(`--out ${ws} must be outside the repository checkout ${repoRoot}`);
  }
  const selectedCases = resolveCaseSelection({ preset, cases, split }, casesDir);
  if (selectedCases.length === 0) fail('case selection resolved 0 cases');

  const ompVersion = checkVerifiedOmpVersion(ompBin, repoRoot);

  if (!skipProbe) {
    const checkTargets = [...configs, ...(judge ? [{ model: judge.model, effort: judge.effort }] : [])];
    checkModelEfforts(checkTargets, {
      cwd: repoRoot,
      run: (args, opts) => runOmpSync(ompBin, args, typeof opts === 'string' ? opts : opts?.cwd),
    });
    await runProbe({ ompBin, ws, configs, ompVersion });
  }

  const repoCommit = resolveGitValue(repoRoot, ['rev-parse', 'HEAD'], 'unknown');
  const resolvedBaseline =
    baselineRef ??
    resolveGitValue(repoRoot, ['describe', '--tags', '--match', 'cli-v*', '--abbrev=0', 'origin/main']) ??
    repoCommit;

  const manifest = createManifest({
    repoCommit,
    ompVersion,
    preset: preset ?? null,
    cases: selectedCases.map(({ id, arm, kind, split: caseSplit }) => ({ id, arm, kind, split: caseSplit })),
    configs,
    runs,
    concurrency,
    timeoutSeconds,
    maxCostUsd,
    baselineRef: resolvedBaseline,
    judge,
    hasExternalKeys: Boolean(keys),
  });
  writeManifest(ws, manifest);

  const preparedCases = new Map();
  for (const item of selectedCases) {
    const prepared = prepareStandaloneCaseWorkspace({
      repo: repoRoot,
      casePath: item.file,
      keys,
      ws,
    });
    preparedCases.set(item.id, {
      ...item,
      ...prepared,
      inputsHash: hashCaseInputs(prepared.caseDir, prepared.paths),
    });
  }

  const tasks = [];
  for (let runIndex = 1; runIndex <= runs; runIndex += 1) {
    for (const item of selectedCases) {
      const prepared = preparedCases.get(item.id);
      const spec = ARMS[prepared.caseData.kind][item.arm];
      for (const config of configs) {
        for (const reviewer of spec.reviewers) {
          tasks.push({
            caseId: item.id,
            arm: item.arm,
            spec,
            config,
            runIndex,
            reviewer,
            prepared,
          });
        }
      }
    }
  }

  let completedCount = 0;
  let cachedCount = 0;
  let failedCount = 0;
  let totalCostUsd = 0;

  try {
    await runPool(tasks, concurrency, async (task) => {
      const { caseId, arm, spec, config, runIndex, reviewer, prepared } = task;
      const folderName = `${arm}-${config.name}`;
      const runDir = path.join(prepared.caseDir, folderName, `run-${runIndex}`);
      const promptsDir = path.join(runDir, 'prompts');
      const blocksDir = path.join(runDir, 'blocks');
      const sessionDir = path.join(runDir, 'session');
      fs.mkdirSync(promptsDir, { recursive: true });
      fs.mkdirSync(blocksDir, { recursive: true });

      const promptFileText = buildPromptFile({
        caseData: prepared.caseData,
        arm,
        spec,
        config: config.name,
        reviewer,
        paths: prepared.paths,
        mode: spec.mode,
      });
      fs.writeFileSync(path.join(promptsDir, `${reviewer}.txt`), promptFileText);

      const opening = buildOpening(prepared.caseData, prepared.paths, prepared.caseData.round);
      const tail = buildTail({
        caseData: prepared.caseData,
        side: spec.side,
        mode: spec.mode,
        round: prepared.caseData.round,
        reviewer,
        paths: prepared.paths,
      });
      const instructions = buildReviewerInstructions(prepared.caseData.kind, spec.mode);
      const headlessPrompt = `${instructions}\n\n${opening}\n\n${tail}`;
      const cacheKey = runCacheKey({
        caseId,
        arm,
        reviewer,
        runIndex,
        config: { model: config.model, effort: config.effort, tier: config.tier ?? null },
        ompVersion,
        inputsHash: prepared.inputsHash,
        promptHash: sha256Hex(headlessPrompt),
      });

      const metaFile = path.join(runDir, 'meta.json');
      const blockFile = path.join(blocksDir, `${reviewer}.md`);

      if (!noCache) {
        const cached = readCacheEntry(ws, 'runs', cacheKey);
        if (cached && typeof cached.blockText === 'string' && cached.entry && typeof cached.entry === 'object') {
          fs.writeFileSync(blockFile, `${cached.blockText.trimEnd()}\n`);
          const meta = fs.existsSync(metaFile) ? JSON.parse(fs.readFileSync(metaFile, 'utf8')) : {};
          meta.config = { name: config.name, model: config.model, effort: config.effort, tier: config.tier ?? null };
          meta.reviewers = { ...meta.reviewers, [reviewer]: cached.entry };
          fs.writeFileSync(metaFile, `${JSON.stringify(meta, null, 2)}\n`);
          completedCount += 1;
          cachedCount += 1;
          if (typeof cached.entry.costUsd === 'number') totalCostUsd += cached.entry.costUsd;
          logStderr(`[cache ${completedCount}/${tasks.length}] ${caseId}/${folderName}/run-${runIndex}/${reviewer}`);
          return { cached: true, task };
        }
      }

      fs.rmSync(sessionDir, { recursive: true, force: true });
      fs.mkdirSync(sessionDir, { recursive: true });
      const tierConfigFile = ensureTierConfigFile(ws, config);
      const args = [
        '--cwd',
        prepared.caseDir,
        '--session-dir',
        sessionDir,
        '--model',
        config.model,
        '--thinking',
        config.effort,
        '--tools',
        REVIEWER_TOOLS,
        '--no-extensions',
        '--no-skills',
        '--no-rules',
        '--no-context-files',
        '--no-lsp',
        '--no-title',
        '--approval-mode',
        'yolo',
        '--max-time',
        `${timeoutSeconds}s`,
        ...(maxCostUsd !== null ? ['--max-cost', String(maxCostUsd)] : []),
        ...(tierConfigFile ? ['--config', tierConfigFile] : []),
        '--mode',
        'json',
        '-p',
        headlessPrompt,
      ];

      const proc = await spawnProcessGroup(ompBin, args, {
        cwd: prepared.caseDir,
        timeoutMs: Math.round(timeoutSeconds * 1000),
      });

      if (proc.timedOut || proc.exitCode !== 0) {
        failedCount += 1;
        const reason = proc.timedOut ? `timed out after ${timeoutSeconds}s` : `exit ${proc.exitCode}`;
        fail(`headless review failed for ${caseId}/${folderName}/run-${runIndex}/${reviewer} (${reason}): ${(proc.stderr || proc.stdout).trim().slice(0, 400)}`);
      }

      const extracted = extractHeadlessResult({
        sessionDir,
        stdout: proc.stdout,
        durationMs: proc.durationMs,
        config,
        ompVersion,
        caseDir: prepared.caseDir,
      });

      fs.writeFileSync(blockFile, `${extracted.blockText.trimEnd()}\n`);
      const meta = fs.existsSync(metaFile) ? JSON.parse(fs.readFileSync(metaFile, 'utf8')) : {};
      meta.config = { name: config.name, model: config.model, effort: config.effort, tier: config.tier ?? null };
      meta.reviewers = { ...meta.reviewers, [reviewer]: extracted.entry };
      fs.writeFileSync(metaFile, `${JSON.stringify(meta, null, 2)}\n`);

      writeCacheEntry(ws, 'runs', cacheKey, {
        cacheKey,
        caseId,
        arm,
        config: meta.config,
        reviewer,
        blockText: extracted.blockText,
        entry: extracted.entry,
      });

      completedCount += 1;
      if (typeof extracted.entry.costUsd === 'number') totalCostUsd += extracted.entry.costUsd;
      const costText = typeof extracted.entry.costUsd === 'number' ? `, $${extracted.entry.costUsd.toFixed(4)}` : '';
      logStderr(
        `[done ${completedCount}/${tasks.length}] ${caseId}/${folderName}/run-${runIndex}/${reviewer} (${extracted.entry.seconds}s, ${extracted.entry.tokens} tok${costText})`,
      );
      return { cached: false, task };
    });

    let judgeSummary = null;
    if (judge) {
      const { runHeadlessJudge } = await import('./judge.mjs');
      judgeSummary = await runHeadlessJudge(
        {
          ws,
          model: judge.model,
          effort: judge.effort,
          concurrency: judge.concurrency,
          casesDir,
          keys,
          noCache,
          outReport,
          timeoutSeconds,
          configs: configs.map((config) => config.name),
          reference: configs[0]?.name,
        },
        deps,
      );
    } else if (outReport) {
      reportCommand(ws, {
        keys: keys ?? undefined,
        configs: configs.map((config) => config.name),
        reference: configs[0]?.name,
        out: outReport,
      });
    }

    const finalManifest = updateManifest(ws, {
      status: 'completed',
      endedAt: new Date().toISOString(),
      summary: {
        totalTasks: tasks.length,
        completedTasks: completedCount,
        cachedTasks: cachedCount,
        failedTasks: failedCount,
        totalCostUsd: Number(totalCostUsd.toFixed(6)),
      },
      judgeSummary,
    });
    return finalManifest;
  } catch (error) {
    updateManifest(ws, {
      status: 'failed',
      endedAt: new Date().toISOString(),
      error: error instanceof Error ? error.message : String(error),
      summary: {
        totalTasks: tasks.length,
        completedTasks: completedCount,
        cachedTasks: cachedCount,
        failedTasks: failedCount,
        totalCostUsd: Number(totalCostUsd.toFixed(6)),
      },
    });
    throw error;
  }
}

function invokedDirectly() {
  try {
    return import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  try {
    const options = parseRunArgs(process.argv.slice(2));
    const manifest = await runHeadlessBenchmark(options);
    process.stdout.write(`${JSON.stringify(manifest.summary)}\n`);
  } catch (error) {
    process.stderr.write(`run.mjs: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
