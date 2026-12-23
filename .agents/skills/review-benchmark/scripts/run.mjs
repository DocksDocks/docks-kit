import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { hashDirectoryTree, readCacheEntry, runCacheKey, sha256Hex, writeCacheEntry } from './lib/cache.mjs';
import { createManifest, redactSensitiveText, updateManifest, writeManifest } from './lib/manifest.mjs';
import { resolveCaseSelection } from './lib/presets.mjs';
import { runPool, spawnProcessGroup } from './lib/process.mjs';
import { hasProvider, modelFamily, parseConfigSelectors, sameModelFamily } from './lib/selectors.mjs';
import { stringifyYaml } from './lib/yaml.mjs';
import {
  DISPATCH_CAP,
  EFFORT_LEVELS,
  OMP_COMMAND,
  OMP_VERSION_OUTPUT,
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
import {
  caseFamily,
  evaluateHeadlessReadScope,
  findingsCommand,
  linkedPath,
  parseTranscript,
  reportCommand,
  transcriptEntries,
  transcriptFacts,
} from './score.mjs';

const SCRIPT_DIR = path.dirname(fs.realpathSync(fileURLToPath(import.meta.url)));
const SKILL_DIR = path.dirname(SCRIPT_DIR);
const REPO_ROOT = path.resolve(SKILL_DIR, '../../..');
const DEFAULT_CASES_DIR = path.join(SKILL_DIR, 'cases');
const PLUGIN_ROOT = path.join(REPO_ROOT, 'SoT/.omp/plugin');

const CODE_REVIEWER_TOOLS = 'read,grep,glob';
const PLAN_REVIEWER_TOOLS = 'read,grep,glob,web_search';
const CODE_LENS_REFS = ['correctness.md', 'spec-and-tests.md', 'text-and-safety.md'];
const DEFAULT_RUNS = 1;
const DEFAULT_CONCURRENCY = 4;
const DEFAULT_TIMEOUT_SECONDS = 300;
const PROBE_TIMEOUT_MS = 60_000;
const RESERVED_CASE_DIRS = new Set(['snapshot', 'base-instructions']);
const RUN_INDEX_DIR = /^run-(\d+)$/;
const KNOWN_ARM_PREFIXES = new Set(
  Object.values(ARMS).flatMap((kindArms) => Object.keys(kindArms).flatMap((arm) => [arm, `A${arm}`])),
);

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

function reviewerToolsForKind(kind) {
  return kind.startsWith('plan') ? PLAN_REVIEWER_TOOLS : CODE_REVIEWER_TOOLS;
}

function isInsideDir(candidate, parent) {
  const rel = path.relative(path.resolve(parent), path.resolve(candidate));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function isInsideDirReal(candidate, parent) {
  const resolvedCandidate = path.resolve(candidate);
  const resolvedParent = path.resolve(parent);
  if (isInsideDir(resolvedCandidate, resolvedParent)) return true;
  const realCandidate = linkedPath(resolvedCandidate);
  const realParent = linkedPath(resolvedParent);
  if (realCandidate === null || realParent === null) return false;
  return isInsideDir(realCandidate, realParent);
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
    keysRaw: options['--keys'] ?? null,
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

function checkWorkspaceOutPath(ws, repoRoot) {
  const gitCommonDir = resolveGitValue(repoRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const gitDir = resolveGitValue(repoRoot, ['rev-parse', '--path-format=absolute', '--git-dir']);
  const allowedGitReviewDirs = [gitCommonDir, gitDir]
    .filter(Boolean)
    .map((dir) => path.join(path.resolve(dir), 'docks-review'));
  const inAllowedGitReviewDir = allowedGitReviewDirs.some((dir) => isInsideDirReal(ws, dir));
  if (isInsideDirReal(ws, repoRoot) && !inAllowedGitReviewDir) {
    fail(`--out ${ws} must be outside the repository checkout ${repoRoot} (or under <git-common-dir>/docks-review/)`);
  }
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

function hasToolCallContent(content) {
  return Array.isArray(content) && content.some((part) => part && typeof part === 'object' && part.type === 'toolCall');
}

function parseJsonStreamOutput(stdout) {
  let finalText = '';
  let hasAssistantMessageEnd = false;
  let lastMessageEndText = '';
  let lastMessageEndIsToolUse = false;
  let tokens = 0;
  let costUsd = 0;
  let hasCost = false;
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let event;
    try {
      event = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const message = event.type === 'message_end' ? event.message : event.type === 'message' ? event.message : null;
    if (!message || message.role !== 'assistant') continue;
    const text = extractTextFromContent(message.content).trim();
    const isToolUse = message.stopReason === 'toolUse' || hasToolCallContent(message.content);
    finalText = isToolUse ? '' : text;
    if (event.type === 'message_end') {
      hasAssistantMessageEnd = true;
      lastMessageEndText = text;
      lastMessageEndIsToolUse = isToolUse;
    }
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
  const hasEmptyFinalMessageEnd = hasAssistantMessageEnd && (lastMessageEndText.length === 0 || lastMessageEndIsToolUse);
  return {
    finalText: hasEmptyFinalMessageEnd ? '' : finalText,
    hasEmptyFinalMessageEnd,
    tokens,
    costUsd: hasCost ? Number(costUsd.toFixed(6)) : null,
  };
}

function unwrapFencedMarkdown(text) {
  const trimmed = text.trim();
  const match = /^```(?:markdown|md)?\n([\s\S]*?)\n```$/.exec(trimmed);
  return match ? match[1].trim() : trimmed;
}

function copyContainedTree(srcDir, destDir, srcRootReal = fs.realpathSync(srcDir), visitedDirs = new Set()) {
  const currentReal = fs.realpathSync(srcDir);
  if (visitedDirs.has(currentReal)) return;
  visitedDirs.add(currentReal);
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isSymbolicLink()) {
      let targetReal;
      try {
        targetReal = fs.realpathSync(srcPath);
      } catch {
        continue;
      }
      if (!isInsideDir(targetReal, srcRootReal)) continue;
      const stat = fs.statSync(targetReal);
      if (stat.isDirectory()) {
        copyContainedTree(targetReal, destPath, srcRootReal, visitedDirs);
      } else if (stat.isFile()) {
        fs.copyFileSync(targetReal, destPath, fs.constants.COPYFILE_FICLONE);
        fs.chmodSync(destPath, stat.mode & 0o777);
      }
    } else if (entry.isDirectory()) {
      copyContainedTree(srcPath, destPath, srcRootReal, visitedDirs);
    } else if (entry.isFile()) {
      const stat = fs.lstatSync(srcPath);
      fs.copyFileSync(srcPath, destPath, fs.constants.COPYFILE_FICLONE);
      fs.chmodSync(destPath, stat.mode & 0o777);
    }
  }
  visitedDirs.delete(currentReal);
}

function buildWorkPaths(workDir, casePaths, contractCopy) {
  const focus = casePaths.focus
    ? Object.fromEntries(
        Object.entries(casePaths.focus).map(([lens, file]) => [lens, path.join(workDir, path.basename(file))]),
      )
    : undefined;
  return {
    snapshot: path.join(workDir, 'snapshot'),
    plan: path.join(workDir, 'plan.md'),
    baseInstructions: casePaths.baseInstructions ? path.join(workDir, 'base-instructions') : undefined,
    fullDiff: casePaths.fullDiff ? path.join(workDir, path.basename(casePaths.fullDiff)) : undefined,
    deltaDiff: casePaths.deltaDiff ? path.join(workDir, path.basename(casePaths.deltaDiff)) : undefined,
    planDiff: casePaths.planDiff ? path.join(workDir, path.basename(casePaths.planDiff)) : undefined,
    focus,
    previousReview: casePaths.previousReview ? path.join(workDir, path.basename(casePaths.previousReview)) : undefined,
    rejection: casePaths.rejection ? path.join(workDir, path.basename(casePaths.rejection)) : undefined,
    contract: contractCopy ? path.join(workDir, 'plan-contract.md') : undefined,
  };
}

function stageIsolatedRunWorkDir(runDir, prepared) {
  const workDir = path.join(runDir, 'work');
  const contractCopy = path.join(runDir, 'plan-contract.md');
  const hasContract = fs.existsSync(contractCopy);
  const tempDir = path.join(runDir, `.work-${process.pid}-${randomBytes(4).toString('hex')}`);
  fs.mkdirSync(tempDir, { recursive: true });
  try {
    copyContainedTree(prepared.paths.snapshot, path.join(tempDir, 'snapshot'));
    fs.copyFileSync(prepared.paths.plan, path.join(tempDir, 'plan.md'), fs.constants.COPYFILE_FICLONE);
    if (prepared.paths.baseInstructions && fs.existsSync(prepared.paths.baseInstructions)) {
      copyContainedTree(prepared.paths.baseInstructions, path.join(tempDir, 'base-instructions'));
    }
    const optionalFiles = [
      prepared.paths.fullDiff,
      prepared.paths.deltaDiff,
      prepared.paths.planDiff,
      prepared.paths.previousReview,
      prepared.paths.rejection,
      ...Object.values(prepared.paths.focus ?? {}),
    ];
    for (const file of optionalFiles) {
      if (file && fs.existsSync(file)) {
        fs.copyFileSync(file, path.join(tempDir, path.basename(file)), fs.constants.COPYFILE_FICLONE);
      }
    }
    if (hasContract) {
      fs.copyFileSync(contractCopy, path.join(tempDir, 'plan-contract.md'), fs.constants.COPYFILE_FICLONE);
    }
    const oldDir = path.join(runDir, `.work-old-${process.pid}-${randomBytes(4).toString('hex')}`);
    if (fs.existsSync(workDir)) fs.renameSync(workDir, oldDir);
    fs.renameSync(tempDir, workDir);
    if (fs.existsSync(oldDir)) fs.rmSync(oldDir, { recursive: true, force: true });
  } catch (error) {
    fs.rmSync(tempDir, { recursive: true, force: true });
    throw error;
  }
  return { workDir, workPaths: buildWorkPaths(workDir, prepared.paths, hasContract ? contractCopy : null) };
}

function extractHeadlessResult({ sessionDir, stdout, durationMs, config, runDir, workDir, caseDir, kind }) {
  const sessionFile = findLatestSessionJsonl(sessionDir);
  const stream = parseJsonStreamOutput(stdout);
  if (sessionFile) {
    const raw = fs.readFileSync(sessionFile, 'utf8');
    const entries = transcriptEntries(raw, sessionFile);
    const { toolCalls: _toolCalls, ...facts } = transcriptFacts(entries);
    let timing = { seconds: Math.round(durationMs / 100) / 10, tokens: 0 };
    try {
      timing = parseTranscript(entries, sessionFile, config.model);
    } catch {}
    let lastAssistantIndex = -1;
    let lastAssistantMessage = null;
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index];
      if (entry.type === 'message' && entry.message?.role === 'assistant') {
        lastAssistantIndex = index;
        lastAssistantMessage = entry.message;
      }
    }
    const hasDiscardedTurnAfterLastAssistant =
      lastAssistantIndex >= 0
        ? entries
            .slice(lastAssistantIndex + 1)
            .some((entry) => entry.type === 'model_usage' && entry.purpose === 'discarded-turn')
        : entries.some((entry) => entry.type === 'model_usage' && entry.purpose === 'discarded-turn');
    const lastAssistantIsToolUse =
      lastAssistantMessage !== null &&
      (lastAssistantMessage.stopReason === 'toolUse' || hasToolCallContent(lastAssistantMessage.content));
    const resolvedFinalText =
      stream.hasEmptyFinalMessageEnd || lastAssistantIsToolUse || hasDiscardedTurnAfterLastAssistant
        ? ''
        : lastAssistantMessage !== null
          ? extractTextFromContent(lastAssistantMessage.content).trim()
          : stream.finalText;
    const blockText = unwrapFencedMarkdown(resolvedFinalText);
    const readScope =
      runDir && workDir && caseDir && kind
        ? evaluateHeadlessReadScope(entries, {
            runDir,
            workDir,
            caseDir,
            family: caseFamily(kind),
            sessionFile,
          })
        : { outside: [] };
    const entry = {
      seconds: timing.seconds ?? Math.round(durationMs / 100) / 10,
      tokens: timing.tokens,
      ...facts,
      readScope,
    };
    if (entry.costUsd === undefined && stream.costUsd !== null) {
      entry.costUsd = stream.costUsd;
    }
    return { blockText, entry, sessionFile };
  }
  const blockText = unwrapFencedMarkdown(stream.finalText);
  const entry = {
    seconds: Math.round(durationMs / 100) / 10,
    tokens: stream.tokens,
    readScope: { outside: ['missing session transcript'] },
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

function resolvePluginRoot(repoRoot) {
  const candidate = path.join(repoRoot, 'SoT/.omp/plugin');
  return fs.existsSync(path.join(candidate, 'agents', 'code-reviewer.md')) ? candidate : PLUGIN_ROOT;
}

function buildReviewerInstructions(kind, mode, pluginRoot) {
  const role = kind.startsWith('plan') ? 'plan-reviewer' : 'code-reviewer';
  const agentRel = path.join('agents', `${role}.md`);
  const skillRel = path.join('skills', role, 'SKILL.md');
  const injectedFiles = {};
  const sections = [];

  const loadFile = (relPath, stripFm = false) => {
    const full = path.join(pluginRoot, relPath);
    if (!fs.existsSync(full)) return;
    const raw = fs.readFileSync(full, 'utf8');
    injectedFiles[relPath] = sha256Hex(raw);
    const text = stripFm ? stripFrontmatter(raw) : raw.trim();
    if (text) sections.push(text);
  };

  loadFile(agentRel, true);
  loadFile(skillRel, true);

  if (role === 'code-reviewer') {
    for (const refName of CODE_LENS_REFS) {
      loadFile(path.join('skills', role, 'references', refName), false);
    }
    if (mode === 'delta') {
      loadFile(path.join('skills', role, 'references', 'delta.md'), false);
    }
  } else if (mode === 'delta') {
    loadFile(path.join('skills', role, 'references', 'delta.md'), false);
  } else {
    loadFile(path.join('skills', role, 'references', 'checklist.md'), false);
  }

  return {
    text: sections.join('\n\n'),
    hash: sha256Hex(injectedFiles),
  };
}

function hashCaseInputs(paths, contractFile = null) {
  const parts = {};
  for (const [label, file] of Object.entries({
    caseFile: paths.caseFile,
    plan: paths.plan,
    fullDiff: paths.fullDiff,
    deltaDiff: paths.deltaDiff,
    planDiff: paths.planDiff,
    previousReview: paths.previousReview,
    rejection: paths.rejection,
    contract: contractFile,
    ...Object.fromEntries(Object.entries(paths.focus ?? {}).map(([lens, focusFile]) => [`focus:${lens}`, focusFile])),
  })) {
    if (file && fs.existsSync(file)) {
      parts[label] = sha256Hex(fs.readFileSync(file));
    }
  }
  const snapshotHash = hashDirectoryTree(paths.snapshot);
  if (snapshotHash !== null) parts.snapshot = snapshotHash;
  if (paths.baseInstructions) {
    const baseHash = hashDirectoryTree(paths.baseInstructions);
    if (baseHash !== null) parts.baseInstructions = baseHash;
  }
  return sha256Hex(parts);
}

async function runProbe({ ompBin, ws, configs, probeTools, signal }) {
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
      '--tools',
      probeTools,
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
    const result = await spawnProcessGroup(ompBin, args, {
      cwd: probeSessionDir,
      timeoutMs: PROBE_TIMEOUT_MS,
      signal,
    });
    if (result.timedOut) fail(`probe timed out for ${config.name}`);
    if (result.aborted) fail(`probe aborted for ${config.name}`);
    if (result.exitCode !== 0) {
      fail(`probe failed for ${config.name} (exit ${result.exitCode}): ${(result.stderr || result.stdout).trim()}`);
    }
    const extracted = extractHeadlessResult({
      sessionDir: probeSessionDir,
      stdout: result.stdout,
      durationMs: result.durationMs,
      config,
    });
    if (!extracted.sessionFile) {
      fail(`probe for ${config.name} wrote no session transcript; cannot verify served model or thinking level`);
    }
    const messages = Array.isArray(extracted.entry.messages) ? extracted.entry.messages : [];
    const served = messages.filter((message) => !message.failed && !message.aborted);
    if (served.length === 0) fail(`probe for ${config.name} returned no served assistant message`);
    const badModel = served.find((message) => message.model !== config.model);
    if (badModel) fail(`probe for ${config.name} served model ${badModel.model}, expected ${config.model}`);
    const badEffort = messages.find((message) => message.effort !== config.effort);
    if (badEffort) fail(`probe for ${config.name} served thinking level ${badEffort.effort}, expected ${config.effort}`);
    if (config.tier !== null) {
      const badTier = served.find((message) => message.servedTier !== config.tier);
      if (badTier) fail(`probe for ${config.name} served tier ${badTier.servedTier}, expected ${config.tier}`);
    }
  }
}

function validateHeldoutKeys(selectedCases, keys, redactPaths) {
  for (const item of selectedCases) {
    const caseData = item.caseData;
    const external = Array.isArray(caseData?.external) ? caseData.external : [];
    if (item.split !== 'heldout' && external.length === 0) continue;
    if (!keys) {
      const detail = item.split === 'heldout' ? ` containing ${item.id}.key.json` : '';
      fail(`case ${item.id} requires --keys <dir>${detail}`);
    }
    if (item.split === 'heldout') {
      const keyFile = path.join(keys, `${item.id}.key.json`);
      if (!fs.existsSync(keyFile) || !fs.statSync(keyFile).isFile()) {
        fail(redactSensitiveText(`held-out case ${item.id} is missing key file ${keyFile}`, redactPaths));
      }
      let parsed;
      try {
        parsed = JSON.parse(fs.readFileSync(keyFile, 'utf8'));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        fail(redactSensitiveText(`held-out key file ${keyFile} is not valid JSON: ${message}`, redactPaths));
      }
      if (!Array.isArray(parsed) && !Array.isArray(parsed?.known)) {
        fail(redactSensitiveText(`held-out key file ${keyFile} must contain a known defect list`, redactPaths));
      }
    }
    for (const field of external) {
      const fileName = caseData[field];
      if (typeof fileName !== 'string' || !fileName) continue;
      const extFile = path.join(keys, fileName);
      if (!fs.existsSync(extFile) || !fs.statSync(extFile).isFile()) {
        fail(
          redactSensitiveText(
            `case ${item.id} external file ${field} (${fileName}) is missing from ${extFile}`,
            redactPaths,
          ),
        );
      }
    }
  }
}

function isManagedRunDir(dirPath) {
  return fs.existsSync(path.join(dirPath, 'meta.json')) || fs.existsSync(path.join(dirPath, 'prompts'));
}

function isManagedArmDir(dirPath, dirName) {
  const dash = dirName.indexOf('-');
  if (dash <= 0) return false;
  const prefix = dirName.slice(0, dash);
  if (!KNOWN_ARM_PREFIXES.has(prefix)) return false;
  let entries;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return false;
  }
  return entries.some(
    (entry) => entry.isDirectory() && RUN_INDEX_DIR.test(entry.name) && isManagedRunDir(path.join(dirPath, entry.name)),
  );
}

function isManagedCaseDir(dirPath) {
  try {
    return (
      fs.statSync(path.join(dirPath, 'case.json')).isFile() &&
      fs.statSync(path.join(dirPath, '.staged-digest')).isFile()
    );
  } catch {
    return false;
  }
}

function pruneStaleRuns(ws, preparedCases, configs, runs) {
  if (fs.existsSync(ws)) {
    for (const entry of fs.readdirSync(ws, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith('.') || entry.name === 'runtime' || entry.name === 'trees' || entry.name === 'contracts') {
        continue;
      }
      if (preparedCases.has(entry.name)) continue;
      const candidateCaseDir = path.join(ws, entry.name);
      if (isManagedCaseDir(candidateCaseDir)) {
        fs.rmSync(candidateCaseDir, { recursive: true, force: true });
      }
    }
  }
  for (const prepared of preparedCases.values()) {
    if (!fs.existsSync(prepared.caseDir)) continue;
    const expectedArmFolders = new Set(configs.map((config) => `${prepared.arm}-${config.name}`));
    for (const entry of fs.readdirSync(prepared.caseDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith('.') || RESERVED_CASE_DIRS.has(entry.name)) continue;
      const armDir = path.join(prepared.caseDir, entry.name);
      if (!expectedArmFolders.has(entry.name)) {
        if (isManagedArmDir(armDir, entry.name)) {
          fs.rmSync(armDir, { recursive: true, force: true });
        }
        continue;
      }
      for (const runEntry of fs.readdirSync(armDir, { withFileTypes: true })) {
        if (!runEntry.isDirectory()) continue;
        const match = RUN_INDEX_DIR.exec(runEntry.name);
        if (!match) continue;
        const runIndex = Number(match[1]);
        if (runIndex < 1 || runIndex > runs) {
          const staleRunDir = path.join(armDir, runEntry.name);
          if (isManagedRunDir(staleRunDir)) {
            fs.rmSync(staleRunDir, { recursive: true, force: true });
          }
        }
      }
    }
  }
}

export async function runHeadlessBenchmark(options, deps = {}) {
  const repoRoot = path.resolve(deps.repoRoot ?? REPO_ROOT);
  const pluginRoot = resolvePluginRoot(repoRoot);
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
    keysRaw,
    keys,
    skipProbe,
    noCache,
    judge,
    outReport,
  } = options;
  const redactPaths = [keysRaw, keys].filter(Boolean);

  checkWorkspaceOutPath(ws, repoRoot);

  if (outReport && !judge && !fs.existsSync(path.join(ws, 'judgments.json'))) {
    fail(
      `--out-report without --judge-model requires an existing ${path.join(ws, 'judgments.json')}; pass --judge-model and --judge-effort or supply judgments.json first`,
    );
  }
  if (keys && (!fs.existsSync(keys) || !fs.statSync(keys).isDirectory())) {
    fail('--keys directory does not exist');
  }

  const selectedCases = resolveCaseSelection({ preset, cases, split }, casesDir);
  if (selectedCases.length === 0) fail('case selection resolved 0 cases');

  validateHeldoutKeys(selectedCases, keys, redactPaths);

  const ompVersion = checkVerifiedOmpVersion(ompBin, repoRoot);

  const preparedCases = new Map();
  for (const item of selectedCases) {
    try {
      const prepared = prepareStandaloneCaseWorkspace({
        repo: repoRoot,
        casePath: item.file,
        keys,
        ws,
      });
      preparedCases.set(item.id, {
        ...item,
        ...prepared,
      });
    } catch (error) {
      const message = redactSensitiveText(error instanceof Error ? error.message : String(error), redactPaths);
      fail(message);
    }
  }

  const runController = new AbortController();
  const onSigint = () => runController.abort(new Error('Interrupted by SIGINT'));
  const onSigterm = () => runController.abort(new Error('Interrupted by SIGTERM'));
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);

  try {
    if (!skipProbe) {
      const checkTargets = [...configs, ...(judge ? [{ model: judge.model, effort: judge.effort }] : [])];
      checkModelEfforts(checkTargets, {
        cwd: repoRoot,
        run: (args, opts) => runOmpSync(ompBin, args, typeof opts === 'string' ? opts : opts?.cwd),
      });
      const probeTools = selectedCases.some((item) => item.kind.startsWith('plan'))
        ? PLAN_REVIEWER_TOOLS
        : CODE_REVIEWER_TOOLS;
      await runProbe({ ompBin, ws, configs, probeTools, signal: runController.signal });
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
    writeManifest(ws, manifest, { redactPaths });
    pruneStaleRuns(ws, preparedCases, configs, runs);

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

    const stagedWorkDirs = new Map();
    const ensureWorkDir = (runDir, prepared) => {
      if (!stagedWorkDirs.has(runDir)) {
        stagedWorkDirs.set(runDir, stageIsolatedRunWorkDir(runDir, prepared));
      }
      return stagedWorkDirs.get(runDir);
    };

    let completedCount = 0;
    let cachedCount = 0;
    let failedCount = 0;
    let freshCostUsd = 0;
    let cachedCostUsd = 0;
    let judgeSummary = null;

    const buildSummary = () => {
      const reviewerCostUsd = Number((freshCostUsd + cachedCostUsd).toFixed(6));
      const judgeCostUsd =
        typeof judgeSummary?.costUsd === 'number' && Number.isFinite(judgeSummary.costUsd)
          ? Number(judgeSummary.costUsd.toFixed(6))
          : 0;
      return {
        totalTasks: tasks.length,
        completedTasks: completedCount,
        freshTasks: completedCount - cachedCount,
        cachedTasks: cachedCount,
        failedTasks: failedCount,
        reviewerCostUsd,
        ...(judgeSummary !== null ? { judgeCostUsd } : {}),
        totalCostUsd: Number((reviewerCostUsd + judgeCostUsd).toFixed(6)),
        freshCostUsd: Number(freshCostUsd.toFixed(6)),
        cachedCostUsd: Number(cachedCostUsd.toFixed(6)),
      };
    };

    try {
      await runPool(
        tasks,
        concurrency,
        async (task, _index, signal) => {
          if (signal.aborted) throw signal.reason ?? new Error('Aborted');
          const { caseId, arm, spec, config, runIndex, reviewer, prepared } = task;
          const folderName = `${arm}-${config.name}`;
          const runDir = path.join(prepared.caseDir, folderName, `run-${runIndex}`);
          const promptsDir = path.join(runDir, 'prompts');
          const blocksDir = path.join(runDir, 'blocks');
          const sessionDir = path.join(runDir, 'session');
          fs.mkdirSync(promptsDir, { recursive: true });
          fs.mkdirSync(blocksDir, { recursive: true });

          const { workDir, workPaths } = ensureWorkDir(runDir, prepared);
          const contractFile = workPaths.contract && fs.existsSync(workPaths.contract) ? workPaths.contract : null;
          const inputsHash = hashCaseInputs(prepared.paths, contractFile);

          const promptFileText = buildPromptFile({
            caseData: prepared.caseData,
            arm,
            spec,
            config: config.name,
            reviewer,
            paths: workPaths,
            mode: spec.mode,
          });
          fs.writeFileSync(path.join(promptsDir, `${reviewer}.txt`), promptFileText);

          const opening = buildOpening(prepared.caseData, workPaths, prepared.caseData.round);
          const tail = buildTail({
            caseData: prepared.caseData,
            side: spec.side,
            mode: spec.mode,
            round: prepared.caseData.round,
            reviewer,
            paths: workPaths,
          });
          const instructions = buildReviewerInstructions(prepared.caseData.kind, spec.mode, pluginRoot);
          const headlessPrompt = `${instructions.text}\n\n${opening}\n\n${tail}`;
          const cacheKey = runCacheKey({
            caseId,
            arm,
            reviewer,
            runIndex,
            config: { model: config.model, effort: config.effort, tier: config.tier ?? null },
            ompVersion,
            inputsHash,
            instructionsHash: instructions.hash,
            promptHash: sha256Hex(headlessPrompt),
          });

          const metaFile = path.join(runDir, 'meta.json');
          const blockFile = path.join(blocksDir, `${reviewer}.md`);

          if (!noCache) {
            const cached = readCacheEntry(ws, 'runs', cacheKey);
            if (
              cached &&
              typeof cached.blockText === 'string' &&
              cached.blockText.trim().length > 0 &&
              cached.entry &&
              typeof cached.entry === 'object' &&
              Array.isArray(cached.entry.messages) &&
              cached.entry.messages.length > 0
            ) {
              fs.writeFileSync(blockFile, `${cached.blockText.trimEnd()}\n`);
              const meta = fs.existsSync(metaFile) ? JSON.parse(fs.readFileSync(metaFile, 'utf8')) : {};
              meta.config = { name: config.name, model: config.model, effort: config.effort, tier: config.tier ?? null };
              meta.reviewers = { ...meta.reviewers, [reviewer]: cached.entry };
              fs.writeFileSync(metaFile, `${JSON.stringify(meta, null, 2)}\n`);
              completedCount += 1;
              cachedCount += 1;
              if (typeof cached.entry.costUsd === 'number') cachedCostUsd += cached.entry.costUsd;
              logStderr(`[cache ${completedCount}/${tasks.length}] ${caseId}/${folderName}/run-${runIndex}/${reviewer}`);
              return { cached: true, task };
            }
          }

          fs.rmSync(sessionDir, { recursive: true, force: true });
          fs.mkdirSync(sessionDir, { recursive: true });
          const tierConfigFile = ensureTierConfigFile(ws, config);
          const args = [
            '--cwd',
            workDir,
            '--session-dir',
            sessionDir,
            '--model',
            config.model,
            '--thinking',
            config.effort,
            '--tools',
            reviewerToolsForKind(prepared.caseData.kind),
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
            cwd: workDir,
            timeoutMs: Math.round(timeoutSeconds * 1000),
            signal,
          });

          if (proc.aborted && signal.aborted) {
            throw signal.reason ?? new Error('Aborted');
          }
          if (proc.timedOut || proc.exitCode !== 0) {
            failedCount += 1;
            const reason = proc.timedOut ? `timed out after ${timeoutSeconds}s` : `exit ${proc.exitCode}`;
            fail(
              `headless review failed for ${caseId}/${folderName}/run-${runIndex}/${reviewer} (${reason}): ${(proc.stderr || proc.stdout).trim().slice(0, 400)}`,
            );
          }

          const extracted = extractHeadlessResult({
            sessionDir,
            stdout: proc.stdout,
            durationMs: proc.durationMs,
            config,
            runDir,
            workDir,
            caseDir: prepared.caseDir,
            kind: prepared.caseData.kind,
          });

          if (typeof extracted.entry.costUsd === 'number') freshCostUsd += extracted.entry.costUsd;

          if (!extracted.blockText.trim()) {
            failedCount += 1;
            fail(
              `headless review returned an empty assistant reply for ${caseId}/${folderName}/run-${runIndex}/${reviewer}`,
            );
          }

          fs.writeFileSync(blockFile, `${extracted.blockText.trimEnd()}\n`);
          const meta = fs.existsSync(metaFile) ? JSON.parse(fs.readFileSync(metaFile, 'utf8')) : {};
          meta.config = { name: config.name, model: config.model, effort: config.effort, tier: config.tier ?? null };
          meta.reviewers = { ...meta.reviewers, [reviewer]: extracted.entry };
          fs.writeFileSync(metaFile, `${JSON.stringify(meta, null, 2)}\n`);

          const canCache =
            extracted.sessionFile !== null &&
            Array.isArray(extracted.entry.messages) &&
            extracted.entry.messages.length > 0 &&
            (extracted.entry.readScope?.outside?.length ?? 0) === 0;
          if (canCache) {
            writeCacheEntry(ws, 'runs', cacheKey, {
              cacheKey,
              caseId,
              arm,
              config: meta.config,
              reviewer,
              blockText: extracted.blockText,
              entry: extracted.entry,
            });
          }

          completedCount += 1;
          const costText = typeof extracted.entry.costUsd === 'number' ? `, $${extracted.entry.costUsd.toFixed(4)}` : '';
          logStderr(
            `[done ${completedCount}/${tasks.length}] ${caseId}/${folderName}/run-${runIndex}/${reviewer} (${extracted.entry.seconds}s, ${extracted.entry.tokens} tok${costText})`,
          );
          return { cached: false, task };
        },
        { signal: runController.signal },
      );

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
            keysRaw,
            noCache,
            outReport,
            timeoutSeconds,
            maxCostUsd,
            configs: configs.map((config) => config.name),
            reference: configs[0]?.name,
          },
          deps,
        );
      } else if (outReport) {
        findingsCommand(ws);
        reportCommand(ws, {
          keys: keys ?? undefined,
          configs: configs.map((config) => config.name),
          reference: configs[0]?.name,
          out: outReport,
        });
      }

      const finalManifest = updateManifest(
        ws,
        {
          status: 'completed',
          endedAt: new Date().toISOString(),
          summary: buildSummary(),
          judgeSummary,
        },
        { redactPaths },
      );
      return finalManifest;
    } catch (error) {
      const safeMessage = redactSensitiveText(error instanceof Error ? error.message : String(error), redactPaths);
      updateManifest(
        ws,
        {
          status: 'failed',
          endedAt: new Date().toISOString(),
          error: safeMessage,
          summary: buildSummary(),
        },
        { redactPaths },
      );
      if (error instanceof Error && error.message !== safeMessage) {
        fail(safeMessage);
      }
      throw error;
    }
  } finally {
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigterm);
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
