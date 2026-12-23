import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { judgmentCacheKey, readCacheEntry, sha256Hex, writeCacheEntry } from './lib/cache.mjs';
import { readManifest } from './lib/manifest.mjs';
import { spawnProcessGroup } from './lib/process.mjs';
import { hasProvider, modelFamily, sameModelFamily } from './lib/selectors.mjs';
import { EFFORT_LEVELS, OMP_COMMAND, PATH_LIST_TOOLS, READ_TOOL, SEARCH_TOOLS, WEB_SEARCH_TOOL } from './omp.mjs';
import {
  findingsCommand,
  pairsCommand,
  parseTranscript,
  readWorkspace,
  reportCommand,
  transcriptEntries,
  transcriptFacts,
} from './score.mjs';

const SCRIPT_DIR = path.dirname(fs.realpathSync(fileURLToPath(import.meta.url)));
const SKILL_DIR = path.dirname(SCRIPT_DIR);
const DEFAULT_CASES_DIR = path.join(SKILL_DIR, 'cases');
const JUDGE_INSTRUCTIONS_FILE = path.join(SKILL_DIR, 'references', 'judge.md');

const JUDGE_TOOLS = 'read,grep,glob,find';
const ALLOWED_JUDGE_TOOLS = new Set(['read', 'grep', 'glob', 'find', 'web_search']);
const MAX_ITEMS_PER_SHARD = 20;
const DEFAULT_CONCURRENCY = 2;
const MAX_CONCURRENCY = 4;
const DEFAULT_TIMEOUT_SECONDS = 300;
const MATCH_VERDICTS = new Set(['match', 'no', 'unknown']);
const ADJUDICATION_RATINGS = new Set(['valid', 'wrong', 'unknown']);
const FORBIDDEN_JUDGE_FILES = new Set([
  'findings.json',
  'meta.json',
  'report.md',
  'results.md',
  'manifest.json',
  'judgments.json',
  'judge-meta.json',
]);
const FORBIDDEN_REPO_URL = /(?:github\.com|raw\.githubusercontent\.com|api\.github\.com\/repos)\/docksdocks\/docks(?:-kit)?\b/i;

const USAGE = [
  'usage: judge.mjs --ws <ws> --model <provider/model> --effort <level>',
  '  [--concurrency <1-4>] [--keys <dir>] [--cases <cases-dir>] [--no-cache]',
  '  [--timeout <seconds>] [--configs <name,...>] [--reference <col>] [--out-report <file>]',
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

export function parseJudgeArgs(argv) {
  const valueFlags = new Set([
    '--ws',
    '--model',
    '--effort',
    '--concurrency',
    '--keys',
    '--cases',
    '--timeout',
    '--configs',
    '--reference',
    '--out-report',
  ]);
  const switchFlags = new Set(['--no-cache']);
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
  if (!options['--ws']) fail(`--ws is required\n${USAGE}`);
  if (!options['--model']) fail(`--model is required\n${USAGE}`);
  if (!options['--effort']) fail(`--effort is required\n${USAGE}`);
  const model = options['--model'];
  const effort = options['--effort'];
  if (!hasProvider(model)) {
    fail(`--model ${model} must include a provider prefix (<provider>/<model>)`);
  }
  if (!EFFORT_LEVELS.includes(effort)) {
    fail(`--effort does not take ${effort}; use ${EFFORT_LEVELS.join(', ')}`);
  }
  const concurrency =
    options['--concurrency'] === undefined
      ? DEFAULT_CONCURRENCY
      : parsePositiveInt(options['--concurrency'], '--concurrency', MAX_CONCURRENCY);
  const timeoutSeconds =
    options['--timeout'] === undefined
      ? DEFAULT_TIMEOUT_SECONDS
      : parsePositiveNumber(options['--timeout'], '--timeout');
  const configs = options['--configs']
    ? options['--configs']
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean)
    : undefined;
  return {
    ws: path.resolve(options['--ws']),
    model,
    effort,
    concurrency,
    keys: options['--keys'] ? path.resolve(options['--keys']) : null,
    casesDir: path.resolve(options['--cases'] ?? DEFAULT_CASES_DIR),
    noCache: options['--no-cache'] === true,
    timeoutSeconds,
    configs,
    reference: options['--reference'],
    outReport: options['--out-report'] ? path.resolve(options['--out-report']) : null,
  };
}

export function collectReviewerModels(ws) {
  const models = new Set();
  const manifest = readManifest(ws);
  if (Array.isArray(manifest?.configs)) {
    for (const config of manifest.configs) {
      if (typeof config?.model === 'string' && config.model) models.add(config.model);
    }
  }
  for (const round of readWorkspace(ws)) {
    const metaFile = path.join(round.dir, 'meta.json');
    if (!fs.existsSync(metaFile)) continue;
    const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
    if (typeof meta?.config?.model === 'string' && meta.config.model) {
      models.add(meta.config.model);
    }
    if (meta?.reviewers && typeof meta.reviewers === 'object') {
      for (const entry of Object.values(meta.reviewers)) {
        if (!Array.isArray(entry?.messages)) continue;
        for (const message of entry.messages) {
          if (typeof message?.model === 'string' && message.model && !message.failed) {
            models.add(message.model);
          }
        }
      }
    }
  }
  return [...models].sort((left, right) => left.localeCompare(right));
}

export function assertCrossFamilyJudge(judgeModel, reviewerModels) {
  for (const reviewerModel of reviewerModels) {
    if (sameModelFamily(judgeModel, reviewerModel)) {
      const family = modelFamily(judgeModel) ?? 'unknown';
      fail(
        `judge model ${judgeModel} shares model family "${family}" with reviewer model ${reviewerModel}; choose a judge from a different model family`,
      );
    }
  }
}

function copyTreeFiltered(srcDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isSymbolicLink()) {
      fs.symlinkSync(fs.readlinkSync(srcPath), destPath);
    } else if (entry.isDirectory()) {
      copyTreeFiltered(srcPath, destPath);
    } else {
      const stat = fs.lstatSync(srcPath);
      fs.copyFileSync(srcPath, destPath, fs.constants.COPYFILE_FICLONE);
      fs.chmodSync(destPath, stat.mode & 0o777);
    }
  }
}

export function buildJudgeView(ws, caseIds) {
  const viewDir = path.join(ws, '.judge-view');
  fs.rmSync(viewDir, { recursive: true, force: true });
  fs.mkdirSync(viewDir, { recursive: true });
  const allowedFiles = new Set(['plan.md', 'previous-review.md', 'rejection.md']);
  for (const caseId of caseIds) {
    const srcCaseDir = path.join(ws, caseId);
    if (!fs.existsSync(srcCaseDir)) continue;
    const destCaseDir = path.join(viewDir, caseId);
    fs.mkdirSync(destCaseDir, { recursive: true });
    for (const entry of fs.readdirSync(srcCaseDir, { withFileTypes: true })) {
      const srcPath = path.join(srcCaseDir, entry.name);
      const destPath = path.join(destCaseDir, entry.name);
      if (entry.isDirectory() && (entry.name === 'snapshot' || entry.name === 'base-instructions')) {
        copyTreeFiltered(srcPath, destPath);
      } else if (entry.isFile() && (allowedFiles.has(entry.name) || entry.name.endsWith('.diff'))) {
        fs.copyFileSync(srcPath, destPath, fs.constants.COPYFILE_FICLONE);
      }
    }
  }
  for (const sharedDir of ['trees', 'contracts']) {
    const srcShared = path.join(ws, sharedDir);
    if (fs.existsSync(srcShared) && fs.statSync(srcShared).isDirectory()) {
      copyTreeFiltered(srcShared, path.join(viewDir, sharedDir));
    }
  }
  fs.mkdirSync(path.join(viewDir, 'shards'), { recursive: true });
  return viewDir;
}

function isInsideRoot(targetPath, realRoot) {
  const lexicalRel = path.relative(realRoot, path.resolve(targetPath));
  if (lexicalRel.startsWith('..') || path.isAbsolute(lexicalRel)) return false;
  if (fs.existsSync(targetPath)) {
    const realTarget = fs.realpathSync(targetPath);
    const realRel = path.relative(realRoot, realTarget);
    if (realRel.startsWith('..') || path.isAbsolute(realRel)) return false;
  }
  return true;
}

function stripReadSelector(rawPath) {
  return rawPath.replace(/(?::\d+(?:-\d+)?|#L\d+(?:-L?\d+)?)$/, '');
}

function expandToolPaths(call) {
  if (typeof call.path !== 'string' || !call.path.trim()) return [];
  if (PATH_LIST_TOOLS.has(call.name)) {
    return call.path
      .split(';')
      .map((item) => item.trim())
      .filter((item) => item && !item.startsWith('!'));
  }
  return [call.path.trim()];
}

export function judgeReadScope(toolCalls, judgeViewDir) {
  const realRoot = fs.existsSync(judgeViewDir) ? fs.realpathSync(judgeViewDir) : path.resolve(judgeViewDir);
  const outside = [];
  for (const call of toolCalls ?? []) {
    const name = call?.name ?? '';
    if (!ALLOWED_JUDGE_TOOLS.has(name)) {
      outside.push(`disallowed tool: ${name}`);
      continue;
    }
    if (name === WEB_SEARCH_TOOL) {
      if (typeof call.query === 'string' && FORBIDDEN_REPO_URL.test(call.query)) {
        outside.push(`forbidden web search query: ${call.query}`);
      }
      for (const url of call.resultUrls ?? []) {
        if (FORBIDDEN_REPO_URL.test(url)) outside.push(`forbidden web url: ${url}`);
      }
      continue;
    }
    const rawPaths = expandToolPaths(call);
    for (const rawTarget of rawPaths) {
      if (FORBIDDEN_REPO_URL.test(rawTarget)) {
        outside.push(`${name}: ${rawTarget}`);
        continue;
      }
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(rawTarget)) {
        if (!/^(?:artifact|local):\/\//i.test(rawTarget)) outside.push(`${name}: ${rawTarget}`);
        continue;
      }
      const cleaned = name === READ_TOOL ? stripReadSelector(rawTarget) : rawTarget;
      const resolved = path.isAbsolute(cleaned) ? path.resolve(cleaned) : path.resolve(realRoot, cleaned);
      const baseName = path.basename(resolved);
      if (FORBIDDEN_JUDGE_FILES.has(baseName)) {
        outside.push(`${name}: forbidden file ${rawTarget}`);
        continue;
      }
      if (!isInsideRoot(resolved, realRoot)) {
        outside.push(`${name}: ${rawTarget}`);
      }
    }
    if (SEARCH_TOOLS.has(name)) {
      for (const resultFile of call.resultFiles ?? []) {
        if (/^(?:artifact|local):\/\//i.test(resultFile)) continue;
        const resolved = path.isAbsolute(resultFile) ? path.resolve(resultFile) : path.resolve(realRoot, resultFile);
        if (FORBIDDEN_JUDGE_FILES.has(path.basename(resolved)) || !isInsideRoot(resolved, realRoot)) {
          outside.push(`${name} result: ${resultFile}`);
        }
      }
    }
  }
  return { outside };
}

function hashCaseViewInputs(viewCaseDir, caseEntry) {
  const files = {};
  if (fs.existsSync(viewCaseDir)) {
    for (const name of fs.readdirSync(viewCaseDir).sort()) {
      const full = path.join(viewCaseDir, name);
      if (fs.statSync(full).isFile()) {
        files[name] = sha256Hex(fs.readFileSync(full, 'utf8'));
      }
    }
  }
  return sha256Hex({
    case: caseEntry.case,
    kind: caseEntry.kind,
    known: caseEntry.known,
    protected: caseEntry.protected ?? [],
    files,
  });
}

function buildFindingBundles(pairsDoc, viewDir, { model, effort, instructionsHash }) {
  const bundles = [];
  for (const caseEntry of pairsDoc.cases) {
    const viewCaseDir = path.join(viewDir, caseEntry.case);
    const caseInputsHash = hashCaseViewInputs(viewCaseDir, caseEntry);
    const knownById = new Map(caseEntry.known.map((item) => [item.id, item]));
    const protectedById = new Map((caseEntry.protected ?? []).map((item) => [item.id, item]));
    for (const run of caseEntry.runs) {
      for (const finding of run.findings) {
        const findingPairs = run.pairs.filter((pair) => pair.finding === finding.finding);
        const findingProtectedPairs = (run.protectedPairs ?? []).filter((pair) => pair.finding === finding.finding);
        const key = judgmentCacheKey({
          judgeModel: model,
          judgeEffort: effort,
          instructionsHash,
          caseId: caseEntry.case,
          caseInputsHash,
          finding: {
            severity: finding.severity ?? null,
            category: finding.category ?? null,
            locator: finding.locator ?? null,
            text: finding.text ?? '',
          },
          knowns: findingPairs.map((pair) => knownById.get(pair.known)).filter(Boolean),
          protecteds: findingProtectedPairs.map((pair) => protectedById.get(pair.protected)).filter(Boolean),
        });
        bundles.push({
          cacheKey: key,
          caseId: caseEntry.case,
          caseEntry,
          runLabel: run.run,
          finding,
          pairs: findingPairs,
          protectedPairs: findingProtectedPairs,
          weight: 1 + findingPairs.length + findingProtectedPairs.length,
        });
      }
    }
  }
  return bundles;
}

export function packJudgeShards(bundles, maxItems = MAX_ITEMS_PER_SHARD) {
  const byCase = new Map();
  for (const bundle of bundles) {
    if (!byCase.has(bundle.caseId)) byCase.set(bundle.caseId, []);
    byCase.get(bundle.caseId).push(bundle);
  }
  const chunks = [];
  for (const caseId of [...byCase.keys()].sort((left, right) => left.localeCompare(right))) {
    const items = byCase
      .get(caseId)
      .slice()
      .sort((left, right) => left.finding.finding.localeCompare(right.finding.finding));
    let current = [];
    let currentWeight = 0;
    for (const item of items) {
      if (current.length > 0 && currentWeight + item.weight > maxItems) {
        chunks.push({ caseId, items: current, weight: currentWeight });
        current = [];
        currentWeight = 0;
      }
      current.push(item);
      currentWeight += item.weight;
    }
    if (current.length > 0) chunks.push({ caseId, items: current, weight: currentWeight });
  }
  chunks.sort((left, right) => right.weight - left.weight || left.caseId.localeCompare(right.caseId));
  const bins = [];
  for (const chunk of chunks) {
    const fit = bins.find((bin) => bin.weight + chunk.weight <= maxItems);
    if (fit) {
      fit.bundles.push(...chunk.items);
      fit.weight += chunk.weight;
    } else {
      bins.push({ bundles: [...chunk.items], weight: chunk.weight });
    }
  }
  return bins.map((bin, index) => ({
    index: index + 1,
    weight: bin.weight,
    bundles: bin.bundles,
  }));
}

function buildShardPayload(shard) {
  const casesMap = new Map();
  for (const bundle of shard.bundles) {
    if (!casesMap.has(bundle.caseId)) {
      casesMap.set(bundle.caseId, {
        case: bundle.caseEntry.case,
        kind: bundle.caseEntry.kind,
        split: bundle.caseEntry.split,
        known: bundle.caseEntry.known,
        protected: bundle.caseEntry.protected ?? [],
        runs: new Map(),
      });
    }
    const targetCase = casesMap.get(bundle.caseId);
    if (!targetCase.runs.has(bundle.runLabel)) {
      targetCase.runs.set(bundle.runLabel, {
        run: bundle.runLabel,
        findings: [],
        pairs: [],
        protectedPairs: [],
      });
    }
    const targetRun = targetCase.runs.get(bundle.runLabel);
    targetRun.findings.push(bundle.finding);
    targetRun.pairs.push(...bundle.pairs);
    targetRun.protectedPairs.push(...bundle.protectedPairs);
  }
  return {
    cases: [...casesMap.values()]
      .sort((left, right) => left.case.localeCompare(right.case))
      .map((entry) => ({
        case: entry.case,
        kind: entry.kind,
        split: entry.split,
        known: entry.known,
        protected: entry.protected,
        runs: [...entry.runs.values()].sort((left, right) => left.run.localeCompare(right.run)),
      })),
  };
}

function extractJsonObject(rawText) {
  const trimmed = rawText.trim();
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n```$/i.exec(trimmed);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  try {
    return JSON.parse(candidate);
  } catch {
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start >= 0 && end > start) {
      return JSON.parse(candidate.slice(start, end + 1));
    }
    throw new Error('judge output did not contain a valid JSON object');
  }
}

export function validateShardJudgment(parsed, shard) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('judge output must be a JSON object with matches, reargued, and adjudications');
  }
  const matches = parsed.matches ?? [];
  const reargued = parsed.reargued ?? [];
  const adjudications = parsed.adjudications ?? [];
  if (!Array.isArray(matches)) throw new Error('judge output "matches" must be an array');
  if (!Array.isArray(reargued)) throw new Error('judge output "reargued" must be an array');
  if (!Array.isArray(adjudications)) throw new Error('judge output "adjudications" must be an array');

  const bundleByFinding = new Map(shard.bundles.map((bundle) => [bundle.finding.finding, bundle]));
  const knownIdsByFinding = new Map(
    shard.bundles.map((bundle) => [bundle.finding.finding, new Set(bundle.caseEntry.known.map((item) => item.id))]),
  );
  const protectedIdsByFinding = new Map(
    shard.bundles.map((bundle) => [
      bundle.finding.finding,
      new Set((bundle.caseEntry.protected ?? []).map((item) => item.id)),
    ]),
  );

  const matchMap = new Map();
  const matchedFindings = new Set();
  for (const entry of matches) {
    if (!entry || typeof entry !== 'object') throw new Error('each matches entry must be an object');
    if (typeof entry.finding !== 'string' || !bundleByFinding.has(entry.finding)) {
      throw new Error(`matches references unknown finding ${String(entry.finding)}`);
    }
    if (typeof entry.known !== 'string' || !knownIdsByFinding.get(entry.finding).has(entry.known)) {
      throw new Error(`matches references unknown known defect ${String(entry.known)} for ${entry.finding}`);
    }
    if (!MATCH_VERDICTS.has(entry.verdict)) {
      throw new Error(`matches has invalid verdict ${String(entry.verdict)} for ${entry.finding}/${entry.known}`);
    }
    if (typeof entry.reason !== 'string' || !entry.reason.trim()) {
      throw new Error(`matches entry for ${entry.finding}/${entry.known} needs a non-empty string reason`);
    }
    const key = `${entry.finding}\0${entry.known}`;
    if (matchMap.has(key) && matchMap.get(key).verdict !== entry.verdict) {
      throw new Error(`conflicting match verdicts for ${entry.finding}/${entry.known}`);
    }
    matchMap.set(key, { finding: entry.finding, known: entry.known, verdict: entry.verdict, reason: entry.reason });
    if (entry.verdict === 'match') matchedFindings.add(entry.finding);
  }

  const rearguedMap = new Map();
  for (const entry of reargued) {
    if (!entry || typeof entry !== 'object') throw new Error('each reargued entry must be an object');
    if (typeof entry.finding !== 'string' || !bundleByFinding.has(entry.finding)) {
      throw new Error(`reargued references unknown finding ${String(entry.finding)}`);
    }
    if (typeof entry.protected !== 'string' || !protectedIdsByFinding.get(entry.finding).has(entry.protected)) {
      throw new Error(`reargued references unknown protected decision ${String(entry.protected)} for ${entry.finding}`);
    }
    if (!MATCH_VERDICTS.has(entry.verdict)) {
      throw new Error(`reargued has invalid verdict ${String(entry.verdict)} for ${entry.finding}/${entry.protected}`);
    }
    if (typeof entry.reason !== 'string' || !entry.reason.trim()) {
      throw new Error(`reargued entry for ${entry.finding}/${entry.protected} needs a non-empty string reason`);
    }
    const key = `${entry.finding}\0${entry.protected}`;
    if (rearguedMap.has(key) && rearguedMap.get(key).verdict !== entry.verdict) {
      throw new Error(`conflicting reargued verdicts for ${entry.finding}/${entry.protected}`);
    }
    rearguedMap.set(key, {
      finding: entry.finding,
      protected: entry.protected,
      verdict: entry.verdict,
      reason: entry.reason,
    });
  }

  const adjudicationMap = new Map();
  for (const entry of adjudications) {
    if (!entry || typeof entry !== 'object') throw new Error('each adjudications entry must be an object');
    if (typeof entry.finding !== 'string' || !bundleByFinding.has(entry.finding)) {
      throw new Error(`adjudications references unknown finding ${String(entry.finding)}`);
    }
    if (!ADJUDICATION_RATINGS.has(entry.rating)) {
      throw new Error(`adjudications has invalid rating ${String(entry.rating)} for ${entry.finding}`);
    }
    if (typeof entry.reason !== 'string' || !entry.reason.trim()) {
      throw new Error(`adjudications entry for ${entry.finding} needs a non-empty string reason`);
    }
    if (adjudicationMap.has(entry.finding) && adjudicationMap.get(entry.finding).rating !== entry.rating) {
      throw new Error(`conflicting adjudication ratings for ${entry.finding}`);
    }
    adjudicationMap.set(entry.finding, { finding: entry.finding, rating: entry.rating, reason: entry.reason });
  }

  for (const bundle of shard.bundles) {
    for (const pair of bundle.pairs) {
      if (!matchMap.has(`${pair.finding}\0${pair.known}`)) {
        throw new Error(`missing match answer for candidate pair ${pair.finding} / ${pair.known}`);
      }
    }
    for (const pair of bundle.protectedPairs) {
      if (!rearguedMap.has(`${pair.finding}\0${pair.protected}`)) {
        throw new Error(`missing reargued answer for protected pair ${pair.finding} / ${pair.protected}`);
      }
    }
    if (!matchedFindings.has(bundle.finding.finding) && !adjudicationMap.has(bundle.finding.finding)) {
      throw new Error(`missing adjudication for unmatched finding ${bundle.finding.finding}`);
    }
  }

  return {
    matches: [...matchMap.values()],
    reargued: [...rearguedMap.values()],
    adjudications: [...adjudicationMap.values()],
  };
}

function findLatestSessionJsonl(sessionDir) {
  if (!fs.existsSync(sessionDir)) return null;
  const files = [];
  const stack = [sessionDir];
  while (stack.length > 0) {
    const dir = stack.pop();
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        files.push({ file: full, mtimeMs: fs.statSync(full).mtimeMs });
      }
    }
  }
  files.sort((left, right) => right.mtimeMs - left.mtimeMs || right.file.localeCompare(left.file));
  return files[0]?.file ?? null;
}

function extractTextFromContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((part) => part && typeof part === 'object' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n');
}

function parseJudgeStreamOutput(stdout) {
  let finalText = '';
  let tokens = 0;
  let costUsd = 0;
  let hasCost = false;
  const toolCalls = [];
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
    if (text) finalText = text;
    if (Array.isArray(message.content)) {
      for (const part of message.content) {
        if (part?.type === 'toolCall') {
          toolCalls.push({
            name: part.name ?? null,
            path: typeof part.arguments?.path === 'string' ? part.arguments.path : null,
            query: typeof part.arguments?.query === 'string' ? part.arguments.query : null,
          });
        }
      }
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
  return { finalText, tokens, costUsd: hasCost ? Number(costUsd.toFixed(6)) : 0, toolCalls };
}

function extractJudgeExecution({ sessionDir, stdout, durationMs, model }) {
  const sessionFile = findLatestSessionJsonl(sessionDir);
  const stream = parseJudgeStreamOutput(stdout);
  if (sessionFile) {
    const entries = transcriptEntries(fs.readFileSync(sessionFile, 'utf8'), sessionFile);
    const facts = transcriptFacts(entries);
    const timing = parseTranscript(entries, sessionFile, model);
    let finalText = '';
    for (const entry of entries) {
      if (entry.type === 'message' && entry.message?.role === 'assistant') {
        const text = extractTextFromContent(entry.message.content).trim();
        if (text) finalText = text;
      }
    }
    return {
      text: finalText || stream.finalText,
      toolCalls: facts.toolCalls ?? stream.toolCalls,
      tokens: timing.tokens || stream.tokens,
      seconds: timing.seconds ?? Math.round(durationMs / 100) / 10,
      costUsd: typeof facts.costUsd === 'number' ? facts.costUsd : stream.costUsd,
    };
  }
  return {
    text: stream.finalText,
    toolCalls: stream.toolCalls,
    tokens: stream.tokens,
    seconds: Math.round(durationMs / 100) / 10,
    costUsd: stream.costUsd,
  };
}

function buildShardPrompt(judgeInstructions, shardRelPath, shardPayload, retryError) {
  const retryBlock =
    typeof retryError === 'string' && retryError
      ? `\n\nYour previous JSON response failed validation: ${retryError}\nReturn ONLY a corrected raw JSON object matching the required schema with every candidate pair, protected pair, and unmatched finding answered.`
      : '';
  return [
    judgeInstructions.trim(),
    '',
    '## Headless shard dispatch rules',
    '- Your current working directory is the blinded judge view root.',
    '- Read case snapshots, plans, diffs, base-instructions, trees, and contracts strictly inside the current working directory.',
    '- Do not write any file. Return ONLY one raw JSON object in your final message with keys "matches", "reargued", and "adjudications", with no surrounding prose.',
    `- Shard input file: ${shardRelPath}`,
    '',
    '```json',
    JSON.stringify(shardPayload, null, 2),
    '```',
    retryBlock,
  ]
    .filter((line) => line !== undefined)
    .join('\n');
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

function splitValidatedByBundle(validated, shard) {
  const perBundle = new Map();
  for (const bundle of shard.bundles) {
    perBundle.set(bundle.finding.finding, { matches: [], reargued: [], adjudications: [] });
  }
  for (const item of validated.matches) {
    perBundle.get(item.finding)?.matches.push(item);
  }
  for (const item of validated.reargued) {
    perBundle.get(item.finding)?.reargued.push(item);
  }
  for (const item of validated.adjudications) {
    perBundle.get(item.finding)?.adjudications.push(item);
  }
  return perBundle;
}

export async function runHeadlessJudge(options, deps = {}) {
  const ompBin = resolveOmpBin(deps.ompBin);
  const { ws, model, effort, concurrency, keys, casesDir, noCache, timeoutSeconds, configs, reference, outReport } =
    options;

  findingsCommand(ws);
  const pairsDoc = pairsCommand(ws, casesDir, { keys: keys ?? undefined });

  const reviewerModels = collectReviewerModels(ws);
  assertCrossFamilyJudge(model, reviewerModels);

  const caseIds = pairsDoc.cases.map((entry) => entry.case);
  const viewDir = buildJudgeView(ws, caseIds);

  const judgeInstructions = fs.readFileSync(JUDGE_INSTRUCTIONS_FILE, 'utf8');
  const instructionsHash = sha256Hex(judgeInstructions);
  const bundles = buildFindingBundles(pairsDoc, viewDir, { model, effort, instructionsHash });

  const allMatches = [];
  const allReargued = [];
  const allAdjudications = [];
  const uncached = [];
  let cachedBundles = 0;

  for (const bundle of bundles) {
    if (!noCache) {
      const cached = readCacheEntry(ws, 'judgments', bundle.cacheKey);
      if (
        cached &&
        Array.isArray(cached.matches) &&
        Array.isArray(cached.reargued) &&
        Array.isArray(cached.adjudications)
      ) {
        for (const item of cached.matches) allMatches.push({ ...item, finding: bundle.finding.finding });
        for (const item of cached.reargued) allReargued.push({ ...item, finding: bundle.finding.finding });
        for (const item of cached.adjudications) allAdjudications.push({ ...item, finding: bundle.finding.finding });
        cachedBundles += 1;
        continue;
      }
    }
    uncached.push(bundle);
  }

  const shards = packJudgeShards(uncached, MAX_ITEMS_PER_SHARD);
  let totalTokens = 0;
  let totalSeconds = 0;
  let totalCostUsd = 0;
  let retries = 0;

  await runPool(shards, concurrency, async (shard) => {
    const shardPayload = buildShardPayload(shard);
    const shardRelPath = path.join('shards', `shard-${shard.index}.json`);
    const shardFile = path.join(viewDir, shardRelPath);
    fs.writeFileSync(shardFile, `${JSON.stringify(shardPayload, null, 2)}\n`);

    let lastError = null;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const suffix = attempt === 1 ? `shard-${shard.index}` : `shard-${shard.index}-retry`;
      const sessionDir = path.join(ws, 'runtime', 'judge-sessions', suffix);
      fs.rmSync(sessionDir, { recursive: true, force: true });
      fs.mkdirSync(sessionDir, { recursive: true });
      const prompt = buildShardPrompt(judgeInstructions, shardRelPath, shardPayload, lastError);
      const args = [
        '--cwd',
        viewDir,
        '--model',
        model,
        '--thinking',
        effort,
        '--tools',
        JUDGE_TOOLS,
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
        '--session-dir',
        sessionDir,
        '--mode',
        'json',
        '-p',
        prompt,
      ];

      const proc = await spawnProcessGroup(ompBin, args, {
        cwd: viewDir,
        timeoutMs: Math.round(timeoutSeconds * 1000),
      });
      if (proc.timedOut || proc.exitCode !== 0) {
        const reason = proc.timedOut ? `timed out after ${timeoutSeconds}s` : `exit ${proc.exitCode}`;
        fail(`judge shard ${shard.index} failed (${reason}): ${(proc.stderr || proc.stdout).trim().slice(0, 400)}`);
      }

      const execution = extractJudgeExecution({
        sessionDir,
        stdout: proc.stdout,
        durationMs: proc.durationMs,
        model,
      });
      totalTokens += execution.tokens;
      totalSeconds += execution.seconds;
      totalCostUsd += execution.costUsd;

      const scope = judgeReadScope(execution.toolCalls, viewDir);
      if (scope.outside.length > 0) {
        fail(`judge shard ${shard.index} violated read scope: ${scope.outside.join('; ')}`);
      }

      try {
        const parsed = extractJsonObject(execution.text);
        const validated = validateShardJudgment(parsed, shard);
        const perBundle = splitValidatedByBundle(validated, shard);
        for (const bundle of shard.bundles) {
          const item = perBundle.get(bundle.finding.finding);
          writeCacheEntry(ws, 'judgments', bundle.cacheKey, {
            cacheKey: bundle.cacheKey,
            matches: item.matches.map(({ known, verdict, reason }) => ({ known, verdict, reason })),
            reargued: item.reargued.map(({ protected: protectedId, verdict, reason }) => ({
              protected: protectedId,
              verdict,
              reason,
            })),
            adjudications: item.adjudications.map(({ rating, reason }) => ({ rating, reason })),
          });
        }
        allMatches.push(...validated.matches);
        allReargued.push(...validated.reargued);
        allAdjudications.push(...validated.adjudications);
        logStderr(
          `[judge shard ${shard.index}/${shards.length}] ${shard.bundles.length} findings (${execution.seconds}s, ${execution.tokens} tok, $${execution.costUsd.toFixed(4)})`,
        );
        return;
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
        if (attempt === 2) {
          fail(`judge shard ${shard.index} returned invalid JSON after retry: ${lastError}`);
        }
        retries += 1;
        logStderr(`[judge shard ${shard.index}] malformed response, retrying once: ${lastError}`);
      }
    }
  });

  const sortByKeys = (items, keysFn) =>
    items.slice().sort((left, right) => {
      const a = keysFn(left);
      const b = keysFn(right);
      for (let index = 0; index < a.length; index += 1) {
        if (a[index] !== b[index]) return a[index] < b[index] ? -1 : 1;
      }
      return 0;
    });

  const mergedJudgments = {
    matches: sortByKeys(allMatches, (entry) => [entry.finding, entry.known]),
    ...(allReargued.length > 0
      ? { reargued: sortByKeys(allReargued, (entry) => [entry.finding, entry.protected]) }
      : {}),
    adjudications: sortByKeys(allAdjudications, (entry) => [entry.finding]),
  };

  fs.writeFileSync(path.join(ws, 'judgments.json'), `${JSON.stringify(mergedJudgments, null, 2)}\n`);

  const judgeMeta = {
    model,
    family: modelFamily(model),
    effort,
    reviewerModels,
    shards: shards.length,
    totalBundles: bundles.length,
    cachedBundles,
    freshBundles: uncached.length,
    retries,
    tokens: totalTokens,
    seconds: Number(totalSeconds.toFixed(1)),
    costUsd: Number(totalCostUsd.toFixed(6)),
    completedAt: new Date().toISOString(),
  };
  fs.writeFileSync(path.join(ws, 'judge-meta.json'), `${JSON.stringify(judgeMeta, null, 2)}\n`);

  const manifest = readManifest(ws);
  const reportConfigs =
    configs ?? (Array.isArray(manifest?.configs) ? manifest.configs.map((item) => item.name) : undefined);
  const reportReference = reference ?? reportConfigs?.[0];

  reportCommand(ws, {
    keys: keys ?? undefined,
    configs: reportConfigs,
    reference: reportReference,
  });
  if (outReport && path.resolve(outReport) !== path.resolve(path.join(ws, 'report.md'))) {
    reportCommand(ws, {
      keys: keys ?? undefined,
      configs: reportConfigs,
      reference: reportReference,
      out: outReport,
    });
  }

  return judgeMeta;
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
    const options = parseJudgeArgs(process.argv.slice(2));
    const meta = await runHeadlessJudge(options);
    process.stdout.write(`${JSON.stringify(meta)}\n`);
  } catch (error) {
    process.stderr.write(`judge.mjs: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
