import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { hashDirectoryTree, judgmentCacheKey, readCacheEntry, sha256Hex, writeCacheEntry } from './lib/cache.mjs';
import { readManifest, redactSensitiveText } from './lib/manifest.mjs';
import { runPool, spawnProcessGroup } from './lib/process.mjs';
import { hasProvider, modelFamily, sameModelFamily } from './lib/selectors.mjs';
import {
  BUILTIN_DOCS_SCHEMES,
  EFFORT_LEVELS,
  GREP_TOOL,
  OMP_COMMAND,
  PATH_LIST_TOOLS,
  READ_TOOL,
  SEARCH_TOOLS,
  WEB_SEARCH_TOOL,
} from './omp.mjs';
import {
  findingsCommand,
  globParts,
  headlessUrlCacheForSession,
  isAllowedHeadlessUrlCacheResult,
  linkedPath,
  ompEmbeddedUrlSelector,
  pairsCommand,
  parseTranscript,
  readWorkspace,
  reportCommand,
  splitSelector,
  targetsBenchmark,
  transcriptEntries,
  transcriptFacts,
  webPageAllowed,
} from './score.mjs';

const SCRIPT_DIR = path.dirname(fs.realpathSync(fileURLToPath(import.meta.url)));
const SKILL_DIR = path.dirname(SCRIPT_DIR);
const DEFAULT_CASES_DIR = path.join(SKILL_DIR, 'cases');
const JUDGE_INSTRUCTIONS_FILE = path.join(SKILL_DIR, 'references', 'judge.md');

const JUDGE_TOOLS = 'read,grep,glob';
const ALLOWED_JUDGE_TOOLS = new Set(['read', 'grep', 'glob', 'web_search']);
const MAX_ITEMS_PER_SHARD = 100;
const MAX_FINDINGS_PER_SHARD = 12;
const DEFAULT_CONCURRENCY = 2;
const MAX_CONCURRENCY = 4;
const DEFAULT_TIMEOUT_SECONDS = 300;
const MATCH_VERDICTS = new Set(['match', 'no', 'unknown']);
const ADJUDICATION_RATINGS = new Set(['valid', 'wrong', 'unknown']);
const ADJUDICATION_QUALITIES = new Set(['defect', 'plausible', 'nit']);
const FORBIDDEN_JUDGE_FILES = new Set([
  'findings.json',
  'meta.json',
  'report.md',
  'results.md',
  'manifest.json',
  'judgments.json',
  'judge-meta.json',
  'case.json',
]);
const STRIPPED_SNAPSHOT_RESULTS = '.agents/skills/review-benchmark/results.md';
const STRIPPED_SNAPSHOT_CASES = '.agents/skills/review-benchmark/cases';
const JSON_QUERY_SUFFIX = /\?(?:[^&,;\s?]*&)*q=.*$/s;
const LINE_HASH_SUFFIX = /#L\d+(?:-L?\d+)?$/i;

const USAGE = [
  'usage: judge.mjs --ws <ws> --model <provider/model> --effort <level>',
  '  [--concurrency <1-4>] [--keys <dir>] [--cases <cases-dir>] [--no-cache]',
  '  [--timeout <seconds>] [--max-cost <usd>] [--configs <name,...>] [--reference <col>] [--out-report <file>]',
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
    '--max-cost',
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
  const maxCostUsd =
    options['--max-cost'] === undefined ? null : parsePositiveNumber(options['--max-cost'], '--max-cost');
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
    keysRaw: options['--keys'] ?? null,
    keys: options['--keys'] ? path.resolve(options['--keys']) : null,
    casesDir: path.resolve(options['--cases'] ?? DEFAULT_CASES_DIR),
    noCache: options['--no-cache'] === true,
    timeoutSeconds,
    maxCostUsd,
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

function isUnderDir(root, candidate) {
  const rel = path.relative(path.resolve(root), path.resolve(candidate));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function isStrippedBenchmarkRel(relPosix) {
  return (
    relPosix === STRIPPED_SNAPSHOT_RESULTS ||
    relPosix === STRIPPED_SNAPSHOT_CASES ||
    relPosix.startsWith(`${STRIPPED_SNAPSHOT_CASES}/`)
  );
}

function copyTreeFiltered(
  srcDir,
  destDir,
  { rootReal = fs.realpathSync(srcDir), relPrefix = '', stripBenchmark = false, visitedDirs = new Set() } = {},
) {
  const currentReal = fs.realpathSync(srcDir);
  if (visitedDirs.has(currentReal)) return;
  visitedDirs.add(currentReal);
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const relPosix = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (stripBenchmark && isStrippedBenchmarkRel(relPosix)) continue;
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isSymbolicLink()) {
      let targetReal;
      try {
        targetReal = fs.realpathSync(srcPath);
      } catch {
        continue;
      }
      if (!isUnderDir(rootReal, targetReal)) continue;
      const targetRelPosix = path.relative(rootReal, targetReal).split(path.sep).join('/');
      if (stripBenchmark && isStrippedBenchmarkRel(targetRelPosix)) continue;
      const stat = fs.statSync(targetReal);
      if (stat.isDirectory()) {
        copyTreeFiltered(targetReal, destPath, {
          rootReal,
          relPrefix: targetRelPosix,
          stripBenchmark,
          visitedDirs,
        });
      } else if (stat.isFile()) {
        fs.copyFileSync(targetReal, destPath, fs.constants.COPYFILE_FICLONE);
        fs.chmodSync(destPath, stat.mode & 0o777);
      }
    } else if (entry.isDirectory()) {
      copyTreeFiltered(srcPath, destPath, {
        rootReal,
        relPrefix: relPosix,
        stripBenchmark,
        visitedDirs,
      });
    } else if (entry.isFile()) {
      const stat = fs.lstatSync(srcPath);
      fs.copyFileSync(srcPath, destPath, fs.constants.COPYFILE_FICLONE);
      fs.chmodSync(destPath, stat.mode & 0o777);
    }
  }
  visitedDirs.delete(currentReal);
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
      if (entry.isDirectory() && entry.name === 'snapshot') {
        copyTreeFiltered(srcPath, destPath, { stripBenchmark: true });
      } else if (entry.isDirectory() && entry.name === 'base-instructions') {
        copyTreeFiltered(srcPath, destPath, { stripBenchmark: false });
      } else if (entry.isFile() && (allowedFiles.has(entry.name) || entry.name.endsWith('.diff'))) {
        fs.copyFileSync(srcPath, destPath, fs.constants.COPYFILE_FICLONE);
      }
    }
  }
  const srcTrees = path.join(ws, 'trees');
  if (fs.existsSync(srcTrees) && fs.statSync(srcTrees).isDirectory()) {
    const destTrees = path.join(viewDir, 'trees');
    fs.mkdirSync(destTrees, { recursive: true });
    for (const entry of fs.readdirSync(srcTrees, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        copyTreeFiltered(path.join(srcTrees, entry.name), path.join(destTrees, entry.name), {
          stripBenchmark: true,
        });
      }
    }
  }
  const srcContracts = path.join(ws, 'contracts');
  if (fs.existsSync(srcContracts) && fs.statSync(srcContracts).isDirectory()) {
    copyTreeFiltered(srcContracts, path.join(viewDir, 'contracts'), { stripBenchmark: false });
  }
  fs.mkdirSync(path.join(viewDir, 'shards'), { recursive: true });
  return viewDir;
}

function isInsideRoot(targetPath, realRoot) {
  const resolved = path.resolve(targetPath);
  const lexicalRel = path.relative(realRoot, resolved);
  if (lexicalRel.startsWith('..') || path.isAbsolute(lexicalRel)) return false;
  const reached = linkedPath(resolved);
  if (reached === null) return false;
  const realRel = path.relative(realRoot, reached);
  if (realRel.startsWith('..') || path.isAbsolute(realRel)) return false;
  return true;
}

function isForbiddenJudgeViewPath(resolvedPath, realRoot) {
  const relPosix = path.relative(realRoot, resolvedPath).split(path.sep).join('/');
  const segments = relPosix.split('/').filter(Boolean);
  if (segments.length === 0) return false;
  if (segments[0] === 'trees' && segments.length >= 2) {
    const inner = segments.slice(2).join('/');
    return isStrippedBenchmarkRel(inner);
  }
  if (segments.length >= 2 && segments[1] === 'snapshot') {
    const inner = segments.slice(2).join('/');
    return isStrippedBenchmarkRel(inner);
  }
  if (segments[0] === 'contracts' || segments[0] === 'shards') return false;
  if (segments.length >= 2 && segments[1] === 'base-instructions') return false;
  return FORBIDDEN_JUDGE_FILES.has(path.basename(resolvedPath));
}

function normalizeJudgeTargetInput(raw) {
  let value = raw.trim();
  for (;;) {
    let next = value;
    if (next.startsWith('@')) next = next.slice(1).trim();
    if (
      next.length >= 2 &&
      ((next.startsWith('"') && next.endsWith('"')) || (next.startsWith("'") && next.endsWith("'")))
    ) {
      next = next.slice(1, -1).trim();
    }
    if (/^:(?=[/\\~]|\.\.?[/\\])/.test(next)) {
      next = next.slice(1).trim();
    }
    if (next === value) return value;
    value = next;
  }
}

function stripJudgeReadSelectors(rawPath, toolName) {
  let candidate = rawPath.trim();
  if (candidate.startsWith('@')) candidate = candidate.slice(1);
  if (toolName === READ_TOOL) {
    candidate = candidate.replace(JSON_QUERY_SUFFIX, '');
  }
  candidate = candidate.replace(LINE_HASH_SUFFIX, '');
  const stripped = splitSelector(candidate).path;
  const unfolded = splitSelector(candidate, false).path;
  const forms = new Set([stripped, unfolded]);
  if (rawPath.trim().startsWith('@')) {
    forms.add(rawPath.trim());
  }
  return [...forms];
}

function splitBraceList(raw, isDelimiter) {
  const parts = [];
  let depth = 0;
  let escaped = false;
  let start = 0;
  let hasDelimiter = false;
  for (let index = 0; index < raw.length; index += 1) {
    const ch = raw[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth = Math.max(0, depth - 1);
    } else if (depth === 0 && isDelimiter(ch)) {
      hasDelimiter = true;
      parts.push(raw.slice(start, index).trim());
      start = index + 1;
    }
  }
  parts.push(raw.slice(start).trim());
  return { hasDelimiter, parts: parts.filter(Boolean) };
}

function splitToolPathList(raw) {
  return splitBraceList(raw, (ch) => ch === ';').parts.filter((item) => !item.startsWith('!'));
}

function hasClosingQuote(raw, startIndex, quoteChar) {
  let escaped = false;
  for (let index = startIndex; index < raw.length; index += 1) {
    const ch = raw[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
    } else if (ch === quoteChar) {
      return true;
    }
  }
  return false;
}

function splitQuotedBraceList(raw, isDelimiter) {
  const parts = [];
  let depth = 0;
  let quote = null;
  let escaped = false;
  let start = 0;
  let hasDelimiter = false;
  for (let index = 0; index < raw.length; index += 1) {
    const ch = raw[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (quote !== null) {
      if (ch === quote) quote = null;
      continue;
    }
    if ((ch === '"' || ch === "'") && hasClosingQuote(raw, index + 1, ch)) {
      quote = ch;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth = Math.max(0, depth - 1);
    } else if (depth === 0 && isDelimiter(ch)) {
      hasDelimiter = true;
      parts.push(raw.slice(start, index).trim());
      start = index + 1;
    }
  }
  parts.push(raw.slice(start).trim());
  return { hasDelimiter, parts: parts.filter(Boolean) };
}

function stripEdgeQuotes(raw) {
  let value = raw.trim();
  while (value.length > 0 && (value.startsWith('"') || value.startsWith("'"))) {
    value = value.slice(1).trim();
  }
  while (value.length > 0 && (value.endsWith('"') || value.endsWith("'"))) {
    value = value.slice(0, -1).trim();
  }
  return value;
}

function stripQuotesAndAt(raw) {
  let current = raw;
  for (;;) {
    const next = normalizeJudgeTargetInput(stripEdgeQuotes(current));
    if (next === current) return current;
    current = next;
  }
}

function stripEdgeQuotesAndPrefixes(raw) {
  let value = normalizeJudgeTargetInput(raw);
  for (;;) {
    let next = stripQuotesAndAt(value);
    if (next.startsWith(':')) {
      const afterColon = stripQuotesAndAt(next.slice(1));
      if (/^(:|[/\\~]|\.\.?[/\\]|www\.|[a-zA-Z][a-zA-Z0-9+.-]*:)/i.test(afterColon)) {
        next = afterColon;
      }
    }
    if (next === value) return value;
    value = next;
  }
}

function isQuotedExistingLocalList(raw, realRoot) {
  if (!realRoot) return false;
  const delimiters = [(ch) => ch === ';', (ch) => ch === ',', (ch) => /\s/.test(ch)];
  for (const isDelimiter of delimiters) {
    const split = splitQuotedBraceList(raw, isDelimiter);
    if (
      split.parts.length > 1 &&
      split.parts.every((part) => hasExistingLocalTargetInsideRoot(normalizeJudgeTargetInput(part), realRoot))
    ) {
      return true;
    }
  }
  return false;
}

function collectReadListForms(raw, realRoot = null) {
  const forms = [];
  let current = raw.trim();
  for (let steps = 0; steps < 8; steps += 1) {
    if (!current) break;
    const quote = current[0];
    const hasOuterQuotes =
      current.length >= 2 && (quote === '"' || quote === "'") && current[current.length - 1] === quote;
    if (!hasOuterQuotes) {
      forms.push(current);
      break;
    }
    const inner = current.slice(1, -1).trim();
    if (!inner.includes(quote)) {
      current = inner;
      continue;
    }
    if (isQuotedExistingLocalList(current, realRoot)) {
      forms.push(current);
      return forms;
    }
    forms.push(current);
    current = inner;
  }
  if (current && !forms.includes(current)) {
    forms.push(current);
  }
  return forms;
}

function builtinDocsAllowed(target, { allowRoot = false } = {}) {
  if (typeof target !== 'string') return false;
  const match = /^([a-z][a-z0-9+.-]*):\/\//i.exec(target);
  if (!match || !BUILTIN_DOCS_SCHEMES.has(match[1].toLowerCase())) return false;
  const body = target.slice(match[0].length);
  if (!body) return allowRoot;
  let current = body;
  for (let pass = 0; pass < 5; pass += 1) {
    if (/[;,\s"']/.test(current)) return false;
    const pathPart = current.split(/[?#]/, 1)[0].replace(/(?::[^:/\\]*)+$/, '');
    if (!allowRoot && /^[/\\]*$/.test(pathPart)) return false;
    if (pathPart.split(/[\\/]/).includes('..')) return false;
    let next;
    try {
      next = decodeURIComponent(current);
    } catch {
      return false;
    }
    if (next === current) return true;
    current = next;
  }
  return false;
}

function isMalformedBuiltinDocsTarget(value) {
  const match = /^([a-z][a-z0-9+.-]*):/i.exec(value);
  return Boolean(
    match && BUILTIN_DOCS_SCHEMES.has(match[1].toLowerCase()) && !value.slice(match[0].length).startsWith('//'),
  );
}

function isJudgeUrlTarget(norm) {
  const docMatch = /^([a-z][a-z0-9+.-]*):\/\//i.exec(norm);
  return (
    (/^(?:https?:\/\/|www\.|artifact:\/\/|local:\/\/)/i.test(norm) && !/\s/.test(norm)) ||
    (Boolean(docMatch && BUILTIN_DOCS_SCHEMES.has(docMatch[1].toLowerCase())) && !/[;,\s"']/.test(norm))
  );
}

function unwrapSemicolonBareUrl(segment) {
  const trimmed = segment.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    const inner = trimmed.slice(1, -1);
    if (!inner.includes('"')) return inner;
  }
  return trimmed;
}

function hasExistingLocalTargetInsideRoot(norm, realRoot) {
  if (!realRoot || !norm) return false;
  const probe = (candidate) => {
    const checkVal = normalizeJudgeTargetInput(candidate);
    if (!checkVal) return false;
    const resolved = path.isAbsolute(checkVal) ? path.resolve(checkVal) : path.resolve(realRoot, checkVal);
    return isInsideRoot(resolved, realRoot) && fs.existsSync(resolved);
  };
  if (probe(norm)) return true;
  for (const candidate of stripJudgeReadSelectors(norm, READ_TOOL)) {
    if (probe(candidate)) return true;
  }
  return false;
}

function existingLocalTargetPath(raw, realRoot) {
  const norm = normalizeJudgeTargetInput(raw);
  if (hasExistingLocalTargetInsideRoot(norm, realRoot)) return norm;
  const edgeStripped = normalizeJudgeTargetInput(stripEdgeQuotes(norm));
  if (edgeStripped && edgeStripped !== norm && hasExistingLocalTargetInsideRoot(edgeStripped, realRoot)) {
    return edgeStripped;
  }
  return null;
}

function expandReadToolPaths(rawPath, realRoot) {
  const trimmed = rawPath.trim();
  const isSemi = (ch) => ch === ';';
  const isComma = (ch) => ch === ',';
  const isSpace = (ch) => /\s/.test(ch);
  const semiParts = new Set();
  let hasSemiSplit = false;
  for (const form of collectReadListForms(trimmed, realRoot)) {
    const quotedSemi = splitQuotedBraceList(form, isSemi);
    const braceSemi = splitBraceList(form, isSemi);
    const hasPlainSemi = form.includes(';');
    if (quotedSemi.hasDelimiter) {
      hasSemiSplit = true;
      for (const item of quotedSemi.parts) semiParts.add(item);
    }
    if (braceSemi.hasDelimiter) {
      hasSemiSplit = true;
      for (const item of braceSemi.parts) semiParts.add(item);
    }
    if (hasPlainSemi) {
      hasSemiSplit = true;
      for (const item of form
        .split(';')
        .map((piece) => piece.trim())
        .filter(Boolean)) {
        semiParts.add(item);
      }
      if (!quotedSemi.hasDelimiter && !braceSemi.hasDelimiter) {
        semiParts.add(form);
      }
    }
  }
  const segments = hasSemiSplit ? [...semiParts] : [rawPath];
  const queryHead = rawPath.replace(/\?.*$/s, '');
  if (hasSemiSplit && queryHead !== rawPath && !queryHead.includes(';')) segments.push(queryHead);
  const expanded = new Set();
  for (const segment of segments) {
    const urlCheckTarget = hasSemiSplit && segment !== queryHead ? unwrapSemicolonBareUrl(segment) : segment;
    if (isJudgeUrlTarget(urlCheckTarget) || existingLocalTargetPath(segment, realRoot) !== null) {
      expanded.add(segment);
      continue;
    }
    let splitSegment = false;
    const unsplitForms = [];
    for (const form of collectReadListForms(segment, realRoot)) {
      const comma = splitBraceList(form, isComma);
      if (comma.hasDelimiter) {
        splitSegment = true;
        let allCommaPartsKnown = true;
        for (const cpart of comma.parts) {
          const cnorm = normalizeJudgeTargetInput(cpart);
          const existingLocal = existingLocalTargetPath(cpart, realRoot);
          if (existingLocal !== null) {
            expanded.add(cpart);
          } else if (isJudgeUrlTarget(cnorm)) {
            expanded.add(cpart);
          } else {
            allCommaPartsKnown = false;
            expanded.add(cpart);
            const cspaces = splitBraceList(cpart, isSpace);
            if (cspaces.hasDelimiter) {
              for (const piece of cspaces.parts) {
                expanded.add(piece);
              }
            }
            const cquotedSpaces = splitQuotedBraceList(cpart, isSpace);
            if (cquotedSpaces.hasDelimiter) {
              for (const piece of cquotedSpaces.parts) {
                expanded.add(piece);
              }
            }
          }
        }
        if (!allCommaPartsKnown) {
          const quoteFallbackParts = comma.parts.filter(
            (part) => !(existingLocalTargetPath(stripEdgeQuotes(part), realRoot) !== null && /\s/.test(part)),
          );
          const quoteFallbackTarget = quoteFallbackParts.join(',');
          if (/["']/.test(quoteFallbackTarget)) {
            const quotedSpace = splitQuotedBraceList(quoteFallbackTarget, isSpace);
            if (quotedSpace.hasDelimiter) {
              for (const piece of quotedSpace.parts) {
                const strippedPiece = piece.replace(/,+$/, '').trim();
                if (!strippedPiece || existingLocalTargetPath(strippedPiece, realRoot) !== null) {
                  continue;
                }
                for (const pform of collectReadListForms(piece, realRoot)) {
                  const pcomma = splitBraceList(pform, isComma);
                  if (pcomma.hasDelimiter) {
                    for (const pc of pcomma.parts) {
                      expanded.add(pc);
                    }
                  } else {
                    expanded.add(piece);
                  }
                }
              }
            }
          }
        }
        continue;
      }
      const quotedSpace = splitQuotedBraceList(form, isSpace);
      if (
        quotedSpace.hasDelimiter &&
        quotedSpace.parts.length > 0 &&
        quotedSpace.parts.every((piece) => existingLocalTargetPath(piece, realRoot) !== null)
      ) {
        splitSegment = true;
        for (const piece of quotedSpace.parts) {
          expanded.add(piece);
        }
        continue;
      }
      const space = splitBraceList(form, isSpace);
      if (space.hasDelimiter || quotedSpace.hasDelimiter) {
        splitSegment = true;
        if (space.hasDelimiter) {
          for (const piece of space.parts) {
            expanded.add(piece);
          }
        }
        if (quotedSpace.hasDelimiter) {
          for (const piece of quotedSpace.parts) {
            expanded.add(piece);
          }
        }
      } else {
        unsplitForms.push(form);
      }
    }
    if (splitSegment) {
      for (const form of unsplitForms) expanded.add(form);
    } else {
      expanded.add(segment);
    }
  }
  return expanded.size ? [...expanded] : [trimmed];
}

function unwrapWholeListQuotes(raw) {
  let current = raw.trim();
  let unambiguous = true;
  const peeledForms = [];
  while (true) {
    if (current.startsWith('@')) current = current.slice(1).trim();
    if (
      current.length >= 2 &&
      (current[0] === '"' || current[0] === "'") &&
      current[current.length - 1] === current[0]
    ) {
      const q = current[0];
      const inner = current.slice(1, -1).trim();
      if (inner.includes(q)) unambiguous = false;
      current = inner;
      if (current) peeledForms.push(current);
      continue;
    }
    break;
  }
  return { unwrapped: current, unambiguous, peeledForms };
}

function expandJudgeCallPaths(call, realRoot = null) {
  if (typeof call.path !== 'string' || !call.path.trim()) {
    return { rawPaths: [], extraCheckPaths: [] };
  }
  const trimmed = call.path.trim();
  if (PATH_LIST_TOOLS.has(call.name)) {
    const { unwrapped, unambiguous, peeledForms } = unwrapWholeListQuotes(trimmed);
    const source = unwrapped !== trimmed && unambiguous ? unwrapped : trimmed;
    const items = splitToolPathList(source);
    const rawPaths = items.length ? items : [source];
    const rawNormalized = new Set(rawPaths.map((item) => normalizeJudgeTargetInput(item)));
    const seenExtra = new Set();
    const extraCheckPaths = [];
    const addExtra = (candidate) => {
      if (!candidate) return;
      const normalized = normalizeJudgeTargetInput(candidate);
      const edgeNormalized = stripEdgeQuotesAndPrefixes(normalized);
      if (
        !normalized ||
        rawNormalized.has(normalized) ||
        (edgeNormalized && rawNormalized.has(edgeNormalized)) ||
        seenExtra.has(normalized)
      ) {
        return;
      }
      seenExtra.add(normalized);
      extraCheckPaths.push(candidate);
    };
    const peeledItems = peeledForms.flatMap((form) => splitToolPathList(form));
    for (const item of peeledItems) {
      addExtra(item);
    }
    for (const item of [...rawPaths, ...peeledItems]) {
      const stripped = stripEdgeQuotesAndPrefixes(item);
      if (stripped && stripped !== item) addExtra(stripped);
    }
    return { rawPaths, extraCheckPaths };
  }
  if (call.name === READ_TOOL) {
    return { rawPaths: expandReadToolPaths(call.path, realRoot), extraCheckPaths: [] };
  }
  return { rawPaths: [trimmed], extraCheckPaths: [] };
}

function braceBranches(text) {
  const branches = [];
  const stack = [];
  let escaped = false;
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (ch === '{') {
      stack.push({ start: index + 1 });
    } else if (ch === ',' && stack.length > 0) {
      const top = stack[stack.length - 1];
      branches.push(text.slice(top.start, index));
      top.start = index + 1;
    } else if (ch === '}' && stack.length > 0) {
      const top = stack.pop();
      branches.push(text.slice(top.start, index));
    }
  }
  while (stack.length > 0) {
    const top = stack.pop();
    branches.push(text.slice(top.start));
  }
  return branches;
}

function hasDisallowedBraceBranch(text, realRoot) {
  for (const rawBranch of braceBranches(text)) {
    const branch = rawBranch.trim();
    if (!branch) continue;
    if (branch.includes('..')) return true;
    if (branch === '~' || branch.startsWith('~/')) return true;
    if (path.isAbsolute(branch)) {
      const resolved = path.resolve(branch);
      if (!isInsideRoot(resolved, realRoot) || isForbiddenJudgeViewPath(resolved, realRoot)) return true;
      const reached = linkedPath(resolved);
      if (reached !== null && isForbiddenJudgeViewPath(reached, realRoot)) return true;
    }
  }
  return false;
}

function isInsideUrlCache(resolved, urlCache) {
  if (!urlCache) return false;
  const under = (item) => urlCache.roots.some((root) => item === root || item.startsWith(`${root}${path.sep}`));
  const reached = linkedPath(resolved);
  return reached === null || under(resolved) || under(reached);
}

function validateJudgeWebUrl(unprefixed, name, rawTarget) {
  if (unprefixed.includes(';')) return `${name}: ${rawTarget}`;
  const parseAndCheck = (candidate) => {
    const parsed = ompEmbeddedUrlSelector(candidate);
    const fullUrl = /^https?:\/\//i.test(parsed.path) ? parsed.path : `https://${parsed.path}`;
    return { ok: webPageAllowed(fullUrl), tokens: parsed.tokens, path: parsed.path };
  };
  const direct = parseAndCheck(unprefixed);
  if (direct.ok) return null;
  if (direct.tokens.length === 0) {
    const stripped = splitSelector(unprefixed);
    if (stripped.sel !== undefined && stripped.path !== unprefixed) {
      const probed = parseAndCheck(`${stripped.path}/:${stripped.sel}`);
      if (probed.ok && probed.tokens.length > 0 && probed.path === `${stripped.path}/`) return null;
    }
  }
  return `${name}: forbidden url ${rawTarget}`;
}

function isDisallowedWindowsPath(value) {
  return value.startsWith('\\') || /^[a-z]:[\\/]/i.test(value) || /(?:^|\\)\.\.(?:\\|\/|$)/.test(value);
}

function isConfirmedMissingPath(resolved) {
  try {
    return fs.lstatSync(resolved, { throwIfNoEntry: false }) === undefined;
  } catch {
    return false;
  }
}

function areAllTargetPathsMissingInView(targets, name, realRoot, urlCache = null) {
  for (const target of targets) {
    const checkVal = normalizeJudgeTargetInput(target);
    if (!checkVal) return false;
    const { base, rest } = globParts(checkVal);
    const checkPath = name !== READ_TOOL && rest.length > 0 ? base : checkVal;
    const resolved = path.isAbsolute(checkPath) ? path.resolve(checkPath) : path.resolve(realRoot, checkPath);
    if (!isInsideRoot(resolved, realRoot) || isInsideUrlCache(resolved, urlCache)) return false;
    if (!isConfirmedMissingPath(resolved)) return false;
    const reached = linkedPath(resolved);
    if (reached !== null && !isConfirmedMissingPath(reached)) return false;
  }
  return true;
}

function checkJudgeLocalTarget(rawTarget, name, realRoot, urlCache = null, { allowMissingInView = false } = {}) {
  const unprefixed = normalizeJudgeTargetInput(rawTarget);
  if (unprefixed === '~' || unprefixed.startsWith('~/')) {
    return { violation: `${name}: home path ${rawTarget}` };
  }
  if (isDisallowedWindowsPath(unprefixed)) {
    return { violation: `${name}: ${rawTarget}` };
  }
  if (/^https?:\/(?!\/)/i.test(unprefixed) || isMalformedBuiltinDocsTarget(unprefixed)) {
    return { violation: `${name}: ${rawTarget}` };
  }
  if (/^www\./i.test(unprefixed)) {
    const urlViolation = validateJudgeWebUrl(unprefixed, name, rawTarget);
    return urlViolation ? { violation: urlViolation } : null;
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(unprefixed)) {
    if (/^(?:artifact|local):\/\//i.test(unprefixed)) return null;
    if (builtinDocsAllowed(unprefixed, { allowRoot: SEARCH_TOOLS.has(name) })) return null;
    if (/^https?:\/\//i.test(unprefixed)) {
      const urlViolation = validateJudgeWebUrl(unprefixed, name, rawTarget);
      return urlViolation ? { violation: urlViolation } : null;
    }
    return { violation: `${name}: ${rawTarget}` };
  }

  const candidates = stripJudgeReadSelectors(unprefixed, name);
  if (name === READ_TOOL && unprefixed.includes('?')) {
    const queryBase = unprefixed.slice(0, unprefixed.indexOf('?'));
    if (queryBase) candidates.push(queryBase);
  }
  let missingProbe = null;
  for (const candidate of candidates) {
    const checkVal = normalizeJudgeTargetInput(candidate);
    if (checkVal === '~' || checkVal.startsWith('~/')) {
      return { violation: `${name}: home path ${rawTarget}` };
    }
    if (isDisallowedWindowsPath(checkVal)) {
      return { violation: `${name}: ${rawTarget}` };
    }
    if (/^https?:\/(?!\/)/i.test(checkVal) || isMalformedBuiltinDocsTarget(checkVal)) {
      return { violation: `${name}: ${rawTarget}` };
    }
    if (/^(?:https?:\/\/|www\.)/i.test(checkVal)) {
      const urlViolation = validateJudgeWebUrl(checkVal, name, rawTarget);
      if (urlViolation) return { violation: urlViolation };
      continue;
    }
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(checkVal)) {
      if (/^(?:artifact|local):\/\//i.test(checkVal)) continue;
      if (builtinDocsAllowed(checkVal, { allowRoot: SEARCH_TOOLS.has(name) })) continue;
      return { violation: `${name}: ${rawTarget}` };
    }
    if (hasDisallowedBraceBranch(checkVal, realRoot)) {
      return { violation: `${name}: disallowed brace path ${rawTarget}` };
    }
    const { base, rest } = globParts(checkVal);
    if (rest.some((segment) => segment.includes('..'))) {
      return { violation: `${name}: traversal glob ${rawTarget}` };
    }
    const checkPath = rest.length > 0 ? base : checkVal;
    const resolved = path.isAbsolute(checkPath) ? path.resolve(checkPath) : path.resolve(realRoot, checkPath);
    if (!isInsideRoot(resolved, realRoot) || isInsideUrlCache(resolved, urlCache)) {
      return { violation: `${name}: ${rawTarget}` };
    }
    const reached = linkedPath(resolved);
    if (
      isForbiddenJudgeViewPath(resolved, realRoot) ||
      (reached !== null && isForbiddenJudgeViewPath(reached, realRoot))
    ) {
      if (
        allowMissingInView &&
        isConfirmedMissingPath(resolved) &&
        (reached === null || isConfirmedMissingPath(reached)) &&
        areAllTargetPathsMissingInView([unprefixed, ...candidates], name, realRoot, urlCache)
      ) {
        missingProbe = `${name}: ${rawTarget}`;
        continue;
      }
      return { violation: `${name}: forbidden file ${rawTarget}` };
    }
  }
  return missingProbe !== null ? { missing: missingProbe } : null;
}

function normalizeRootAlias(candidatePath, suppliedRoot, realRoot) {
  if (suppliedRoot === realRoot) return candidatePath;
  const rel = path.relative(suppliedRoot, candidatePath);
  if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
    return path.resolve(realRoot, rel);
  }
  return candidatePath;
}

function collectSkippedMissingTargets(call, name, realRoot, suppliedRoot = realRoot) {
  const source =
    SEARCH_TOOLS.has(name) && Array.isArray(call.missingPaths)
      ? call.missingPaths
      : name === READ_TOOL && Array.isArray(call.unread)
        ? call.unread
        : [];
  const exact = new Set();
  const resolvedPaths = new Set();
  for (const item of source) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    const norm = normalizeJudgeTargetInput(trimmed);
    if (
      !norm ||
      /[,\s"']/.test(norm) ||
      /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(norm) ||
      isDisallowedWindowsPath(norm) ||
      /^(?:~(?:\/|$)|[a-z][a-z0-9+.-]*:\/\/|www\.)/i.test(norm)
    ) {
      continue;
    }
    const rawResolved = path.isAbsolute(norm) ? path.resolve(norm) : path.resolve(realRoot, norm);
    const resolved = normalizeRootAlias(rawResolved, suppliedRoot, realRoot);
    if (!isInsideRoot(resolved, realRoot)) continue;
    exact.add(trimmed);
    exact.add(norm);
    const reached = linkedPath(resolved);
    if (reached !== null) resolvedPaths.add(reached);
  }
  return { exact, resolvedPaths };
}

function isSkippedMissingTarget(rawTarget, normalizedTarget, skipped, realRoot) {
  if (skipped.exact.size === 0) return false;
  if (skipped.exact.has(rawTarget.trim()) || skipped.exact.has(normalizedTarget)) return true;
  if (
    !normalizedTarget ||
    /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(normalizedTarget) ||
    isDisallowedWindowsPath(normalizedTarget) ||
    /^(?:~(?:\/|$)|[a-z][a-z0-9+.-]*:\/\/|www\.)/i.test(normalizedTarget)
  ) {
    return false;
  }
  const resolved = path.isAbsolute(normalizedTarget)
    ? path.resolve(normalizedTarget)
    : path.resolve(realRoot, normalizedTarget);
  if (!isInsideRoot(resolved, realRoot)) return false;
  const reached = linkedPath(resolved);
  return reached !== null && skipped.resolvedPaths.has(reached);
}

export function judgeReadScope(toolCalls, judgeViewDir, { sessionFile = null } = {}) {
  const suppliedRoot = path.resolve(judgeViewDir);
  const realRoot = fs.existsSync(judgeViewDir) ? fs.realpathSync(judgeViewDir) : suppliedRoot;
  const urlCache = sessionFile ? headlessUrlCacheForSession(sessionFile) : null;
  const outside = [];
  const missing = [];
  for (const call of toolCalls ?? []) {
    let callViolated = false;
    const name = call?.name ?? '';
    if (!ALLOWED_JUDGE_TOOLS.has(name)) {
      outside.push(`disallowed tool: ${name}`);
      continue;
    }
    if (name === WEB_SEARCH_TOOL) {
      if (typeof call.query === 'string' && targetsBenchmark(call.query)) {
        outside.push(`forbidden web search query: ${call.query}`);
      }
      for (const url of call.resultUrls ?? []) {
        if (!webPageAllowed(url, { cited: true })) outside.push(`forbidden web url: ${url}`);
      }
      continue;
    }
    const patternKeys = name === GREP_TOOL ? ['glob'] : ['pattern', 'glob'];
    for (const patternKey of patternKeys) {
      const value = call?.[patternKey];
      if (typeof value !== 'string' || !value.trim()) continue;
      const trimmed = value.trim();
      const unprefixed = trimmed.startsWith('@') ? trimmed.slice(1) : trimmed;
      if (
        unprefixed.includes('..') ||
        unprefixed === '~' ||
        unprefixed.startsWith('~/') ||
        hasDisallowedBraceBranch(unprefixed, realRoot) ||
        (path.isAbsolute(unprefixed) && !isInsideRoot(unprefixed, realRoot))
      ) {
        callViolated = true;
        outside.push(`${name} ${patternKey}: ${trimmed}`);
      }
    }
    const failedCall = call.error === true && (call.resultFiles?.length ?? 0) === 0;
    const skippedMissing = collectSkippedMissingTargets(call, name, realRoot, suppliedRoot);
    const { rawPaths, extraCheckPaths } = expandJudgeCallPaths(call, realRoot);
    for (const rawTarget of rawPaths) {
      const normalizedTarget = normalizeJudgeTargetInput(rawTarget);
      const allowMissingInView =
        !/[,\s"']/.test(normalizedTarget) &&
        (failedCall || isSkippedMissingTarget(rawTarget, normalizedTarget, skippedMissing, realRoot));
      const result = checkJudgeLocalTarget(rawTarget, name, realRoot, urlCache, { allowMissingInView });
      if (result?.violation) {
        callViolated = true;
        outside.push(result.violation);
      } else if (result?.missing) missing.push(result.missing);
    }
    for (const extraTarget of extraCheckPaths) {
      const result = checkJudgeLocalTarget(extraTarget, name, realRoot, urlCache, { allowMissingInView: false });
      if (result?.violation) {
        callViolated = true;
        outside.push(result.violation);
      }
    }
    const webTargets = name === GREP_TOOL ? rawPaths.filter((target) => /^https?:\/\//i.test(target)) : [];
    if (SEARCH_TOOLS.has(name)) {
      for (const resultFile of call.resultFiles ?? []) {
        if (/^(?:artifact|local):\/\//i.test(resultFile)) continue;
        if (builtinDocsAllowed(resultFile)) continue;
        if (
          name === GREP_TOOL &&
          urlCache !== null &&
          !callViolated &&
          webTargets.length > 0 &&
          isAllowedHeadlessUrlCacheResult(resultFile, webTargets, urlCache)
        ) {
          continue;
        }
        const result = checkJudgeLocalTarget(resultFile, `${name} result`, realRoot, urlCache);
        if (result?.violation) outside.push(result.violation);
      }
    }
  }
  return { outside, ...(missing.length ? { missing } : {}) };
}

function hashCaseViewInputs(viewCaseDir, caseEntry) {
  return sha256Hex({
    case: caseEntry.case,
    kind: caseEntry.kind,
    known: caseEntry.known,
    protected: caseEntry.protected ?? [],
    treeHash: hashDirectoryTree(viewCaseDir),
  });
}

function hashRunViewOverlay(viewDir, runLabel) {
  const treeDir = path.join(viewDir, 'trees', runLabel);
  const contractFile = path.join(viewDir, 'contracts', `${runLabel}.md`);
  return sha256Hex({
    treeHash: fs.existsSync(treeDir) ? hashDirectoryTree(treeDir) : null,
    contractHash: fs.existsSync(contractFile) ? sha256Hex(fs.readFileSync(contractFile)) : null,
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
      const runOverlayHash = hashRunViewOverlay(viewDir, run.run);
      for (const finding of run.findings) {
        const findingPairs = run.pairs.filter((pair) => pair.finding === finding.finding);
        const findingProtectedPairs = (run.protectedPairs ?? []).filter((pair) => pair.finding === finding.finding);
        const key = judgmentCacheKey({
          judgeModel: model,
          judgeEffort: effort,
          instructionsHash,
          caseId: caseEntry.case,
          caseInputsHash,
          runOverlayHash,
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

export function packJudgeShards(
  bundles,
  maxItems = MAX_ITEMS_PER_SHARD,
  maxFindings = MAX_FINDINGS_PER_SHARD,
) {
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
      if (
        current.length > 0 &&
        (currentWeight + item.weight > maxItems || current.length + 1 > maxFindings)
      ) {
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
    const fit = bins.find(
      (bin) => bin.weight + chunk.weight <= maxItems && bin.bundles.length + chunk.items.length <= maxFindings,
    );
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
    if (typeof entry.verdict !== 'string' || !MATCH_VERDICTS.has(entry.verdict)) {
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
    if (typeof entry.verdict !== 'string' || !MATCH_VERDICTS.has(entry.verdict)) {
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
    if (typeof entry.rating !== 'string' || !ADJUDICATION_RATINGS.has(entry.rating)) {
      throw new Error(`adjudications has invalid rating ${String(entry.rating)} for ${entry.finding}`);
    }
    if (entry.rating === 'valid') {
      if (typeof entry.quality !== 'string' || !ADJUDICATION_QUALITIES.has(entry.quality)) {
        throw new Error(
          `adjudications has invalid or missing quality ${String(entry.quality)} for valid finding ${entry.finding}`,
        );
      }
    } else if (entry.quality !== undefined && entry.quality !== null) {
      throw new Error(`adjudications sets quality ${String(entry.quality)} on non-valid finding ${entry.finding}`);
    }
    if (typeof entry.reason !== 'string' || !entry.reason.trim()) {
      throw new Error(`adjudications entry for ${entry.finding} needs a non-empty string reason`);
    }
    const quality = entry.rating === 'valid' ? entry.quality : undefined;
    if (
      adjudicationMap.has(entry.finding) &&
      (adjudicationMap.get(entry.finding).rating !== entry.rating ||
        adjudicationMap.get(entry.finding).quality !== quality)
    ) {
      throw new Error(`conflicting adjudication rating or quality for ${entry.finding}`);
    }
    adjudicationMap.set(entry.finding, {
      finding: entry.finding,
      rating: entry.rating,
      ...(quality !== undefined ? { quality } : {}),
      reason: entry.reason,
    });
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

function enrichToolCallsWithPatterns(entries, baseToolCalls) {
  const rawCalls = [];
  const resultsByIndex = new Map();
  const activeCallIndexById = new Map();
  for (const entry of entries) {
    if (entry.type !== 'message') continue;
    const message = entry.message;
    if (message?.role === 'assistant' && Array.isArray(message.content)) {
      for (const part of message.content) {
        if (part?.type !== 'toolCall') continue;
        const callIndex = rawCalls.length;
        rawCalls.push(part);
        if (typeof part.id === 'string') activeCallIndexById.set(part.id, callIndex);
      }
    } else if (message?.role === 'toolResult' && typeof message.toolCallId === 'string') {
      const callIndex = activeCallIndexById.get(message.toolCallId);
      if (callIndex !== undefined) {
        resultsByIndex.set(callIndex, message);
        activeCallIndexById.delete(message.toolCallId);
      }
    }
  }
  return (baseToolCalls ?? []).map((call, index) => {
    const raw = rawCalls[index];
    const pattern = typeof raw?.arguments?.pattern === 'string' ? raw.arguments.pattern : null;
    const glob = typeof raw?.arguments?.glob === 'string' ? raw.arguments.glob : null;
    const toolResult = resultsByIndex.get(index);
    const missingPaths =
      SEARCH_TOOLS.has(call?.name) && Array.isArray(toolResult?.details?.missingPaths)
        ? toolResult.details.missingPaths.filter((item) => typeof item === 'string' && item.trim())
        : [];
    return {
      ...call,
      ...(pattern !== null ? { pattern } : {}),
      ...(glob !== null ? { glob } : {}),
      ...(missingPaths.length > 0 ? { missingPaths } : {}),
    };
  });
}

function hasToolCallContent(content) {
  return Array.isArray(content) && content.some((part) => part && typeof part === 'object' && part.type === 'toolCall');
}

function sumUsageTokens(usage) {
  if (!usage || typeof usage !== 'object') return 0;
  let total = 0;
  for (const key of ['input', 'cacheRead', 'cacheWrite', 'output']) {
    const value = usage[key];
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      total += value;
    }
  }
  return total;
}

function sumTranscriptTokens(entries, facts) {
  let total = 0;
  for (const entry of entries) {
    if (entry?.type === 'message' && entry.message?.role === 'assistant') {
      total += sumUsageTokens(entry.message.usage);
    }
  }
  for (const item of facts?.sideCalls ?? []) {
    if (typeof item?.tokens === 'number' && Number.isFinite(item.tokens) && item.tokens > 0) {
      total += item.tokens;
    }
  }
  return total;
}

function parseJudgeStreamOutput(stdout) {
  const text = typeof stdout === 'string' ? stdout : '';
  let finalText = '';
  let hasAssistantMessageEnd = false;
  let lastMessageEndText = '';
  let lastMessageEndIsToolUse = false;
  let tokens = 0;
  let costUsd = 0;
  let hasCost = false;
  const toolCalls = [];
  const servedModels = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let event;
    try {
      event = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!event || typeof event !== 'object' || Array.isArray(event)) continue;
    const message = event.type === 'message_end' ? event.message : event.type === 'message' ? event.message : null;
    if (!message || message.role !== 'assistant') continue;
    const messageText = extractTextFromContent(message.content).trim();
    const isToolUse = message.stopReason === 'toolUse' || hasToolCallContent(message.content);
    finalText = isToolUse ? '' : messageText;
    if (event.type === 'message_end') {
      hasAssistantMessageEnd = true;
      lastMessageEndText = messageText;
      lastMessageEndIsToolUse = isToolUse;
    }
    const provider = typeof message.provider === 'string' ? message.provider : '';
    const model = typeof message.model === 'string' ? (provider ? `${provider}/${message.model}` : message.model) : null;
    if (model) servedModels.push(model);
    if (Array.isArray(message.content)) {
      for (const part of message.content) {
        if (part?.type === 'toolCall') {
          toolCalls.push({
            name: part.name ?? null,
            path: typeof part.arguments?.path === 'string' ? part.arguments.path : null,
            pattern: typeof part.arguments?.pattern === 'string' ? part.arguments.pattern : null,
            glob: typeof part.arguments?.glob === 'string' ? part.arguments.glob : null,
            query: typeof part.arguments?.query === 'string' ? part.arguments.query : null,
          });
        }
      }
    }
    if (message.usage && typeof message.usage === 'object') {
      tokens += sumUsageTokens(message.usage);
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
    costUsd: hasCost ? Number(costUsd.toFixed(6)) : 0,
    toolCalls,
    servedModels,
  };
}

function extractJudgeExecution({ sessionDir, stdout, durationMs }) {
  const sessionFile = findLatestSessionJsonl(sessionDir);
  const stream = parseJudgeStreamOutput(stdout);
  if (sessionFile) {
    const entries = transcriptEntries(fs.readFileSync(sessionFile, 'utf8'), sessionFile);
    const facts = transcriptFacts(entries);
    let timing = { seconds: Math.round(durationMs / 100) / 10, tokens: 0 };
    try {
      timing = parseTranscript(entries, sessionFile);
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
    const resolvedText =
      stream.hasEmptyFinalMessageEnd || lastAssistantIsToolUse || hasDiscardedTurnAfterLastAssistant
        ? ''
        : lastAssistantMessage !== null
          ? extractTextFromContent(lastAssistantMessage.content).trim()
          : stream.finalText;
    const servedMessages = (facts.messages ?? []).filter((message) => !message.failed);
    const servedModels = [...new Set(servedMessages.map((message) => message.model).filter(Boolean))];
    const servedEfforts = [...new Set(servedMessages.map((message) => message.effort).filter(Boolean))];
    const toolCalls = facts.toolCalls ? enrichToolCallsWithPatterns(entries, facts.toolCalls) : stream.toolCalls;
    const transcriptTokens = sumTranscriptTokens(entries, facts);
    return {
      sessionFile,
      text: resolvedText,
      toolCalls,
      servedModels,
      servedEfforts,
      tokens: Math.max(transcriptTokens, stream.tokens || 0),
      seconds: timing.seconds ?? Math.round(durationMs / 100) / 10,
      costUsd:
        typeof facts.costUsd === 'number' && Number.isFinite(facts.costUsd)
          ? Number(Math.max(facts.costUsd, stream.costUsd || 0).toFixed(6))
          : stream.costUsd,
    };
  }
  return {
    sessionFile: null,
    text: stream.finalText,
    toolCalls: stream.toolCalls,
    servedModels: [...new Set(stream.servedModels)],
    servedEfforts: [],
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
    '- The blinded judge view omits the workspace and case-level case.json, findings.json, meta.json, report.md, manifest.json, judgments.json, judge-meta.json, and any snapshot review-benchmark/results.md or review-benchmark/cases/; all known defects and protected decisions are already inline in the shard JSON below, so do not read or search those omitted files.',
    '- Do not write any file. Return ONLY one raw JSON object in your final message with keys "matches", "reargued", and "adjudications", with no surrounding prose. Every "valid" adjudication must set "quality" to "defect", "plausible", or "nit"; omit "quality" on "wrong" and "unknown".',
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

function isValidCachedAdjudication(item) {
  return Boolean(
    item &&
      typeof item === 'object' &&
      typeof item.rating === 'string' &&
      ADJUDICATION_RATINGS.has(item.rating) &&
      typeof item.reason === 'string' &&
      item.reason.trim().length > 0 &&
      (item.rating === 'valid'
        ? typeof item.quality === 'string' && ADJUDICATION_QUALITIES.has(item.quality)
        : item.quality === undefined || item.quality === null),
  );
}

function compactPassRecord(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
  if (typeof record.costUsd !== 'number' && typeof record.discardedCostUsd !== 'number') return null;
  const num = (value, fallback = 0) =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
  const int = (value, fallback = 0) =>
    typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : fallback;
  const sortedStrings = (value) =>
    Array.isArray(value)
      ? [...new Set(value.filter((item) => typeof item === 'string' && item.trim().length > 0))].sort((left, right) =>
          left.localeCompare(right),
        )
      : [];
  const status = record.status === 'failed' ? 'failed' : 'complete';
  return {
    status,
    model: typeof record.model === 'string' ? record.model : null,
    family: typeof record.family === 'string' ? record.family : null,
    effort: typeof record.effort === 'string' ? record.effort : null,
    servedModels: sortedStrings(record.servedModels),
    servedEfforts: sortedStrings(record.servedEfforts),
    shards: int(record.shards),
    completedShards: int(record.completedShards, status === 'complete' ? int(record.shards) : 0),
    totalBundles: int(record.totalBundles),
    cachedBundles: int(record.cachedBundles),
    freshBundles: int(record.freshBundles),
    retries: int(record.retries),
    tokens: num(record.tokens),
    seconds: Number(num(record.seconds).toFixed(1)),
    costUsd: Number(num(record.costUsd).toFixed(6)),
    discardedShards: int(record.discardedShards),
    discardedTokens: num(record.discardedTokens),
    discardedCostUsd: Number(num(record.discardedCostUsd).toFixed(6)),
    completedAt: typeof record.completedAt === 'string' ? record.completedAt : null,
    ...(status === 'failed' && typeof record.error === 'string' && record.error ? { error: record.error } : {}),
  };
}

function readPriorJudgePasses(ws) {
  const metaFile = path.join(ws, 'judge-meta.json');
  if (!fs.existsSync(metaFile)) return [];
  let existing;
  try {
    existing = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
  } catch {
    return [];
  }
  if (!existing || typeof existing !== 'object' || Array.isArray(existing)) return [];
  if (Array.isArray(existing.passes)) {
    return existing.passes.map(compactPassRecord).filter(Boolean);
  }
  if (typeof existing.costUsd === 'number' && Number.isFinite(existing.costUsd)) {
    const legacy = compactPassRecord(existing);
    return legacy ? [legacy] : [];
  }
  return [];
}

function safeExtractShardUsage({ sessionDir, stdout = '', durationMs = 0 }) {
  try {
    const execution = extractJudgeExecution({ sessionDir, stdout, durationMs });
    return {
      tokens: typeof execution.tokens === 'number' && Number.isFinite(execution.tokens) ? execution.tokens : 0,
      seconds: typeof execution.seconds === 'number' && Number.isFinite(execution.seconds) ? execution.seconds : 0,
      costUsd: typeof execution.costUsd === 'number' && Number.isFinite(execution.costUsd) ? execution.costUsd : 0,
      hasSession: Boolean(execution.sessionFile),
    };
  } catch {
    const sessionFile = findLatestSessionJsonl(sessionDir);
    const stream = parseJudgeStreamOutput(stdout);
    let validTokens = 0;
    let validCostUsd = 0;
    if (sessionFile) {
      try {
        const validEntries = [];
        for (const line of fs.readFileSync(sessionFile, 'utf8').split('\n')) {
          if (!line.trim()) continue;
          try {
            const parsed = JSON.parse(line);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) validEntries.push(parsed);
          } catch {}
        }
        if (validEntries.length > 0) {
          const facts = transcriptFacts(validEntries);
          validTokens = sumTranscriptTokens(validEntries, facts);
          if (typeof facts.costUsd === 'number' && Number.isFinite(facts.costUsd)) {
            validCostUsd = facts.costUsd;
          }
        }
      } catch {}
    }
    return {
      tokens: Math.max(
        validTokens,
        typeof stream.tokens === 'number' && Number.isFinite(stream.tokens) ? stream.tokens : 0,
      ),
      seconds: Math.round(durationMs / 100) / 10,
      costUsd: Number(
        Math.max(
          validCostUsd,
          typeof stream.costUsd === 'number' && Number.isFinite(stream.costUsd) ? stream.costUsd : 0,
        ).toFixed(6),
      ),
      hasSession: Boolean(sessionFile),
    };
  }
}

export async function runHeadlessJudge(options, deps = {}) {
  const ompBin = resolveOmpBin(deps.ompBin);
  const {
    ws,
    model,
    effort,
    concurrency,
    keys,
    keysRaw,
    casesDir,
    noCache,
    timeoutSeconds,
    maxCostUsd = null,
    configs,
    reference,
    outReport,
  } = options;
  const redactPaths = [keysRaw, keys].filter(Boolean);
  const priorPasses = readPriorJudgePasses(ws);

  const judgeController = new AbortController();
  const onSigint = () => judgeController.abort(new Error('Interrupted by SIGINT'));
  const onSigterm = () => judgeController.abort(new Error('Interrupted by SIGTERM'));
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);

  let reviewerModels = [];
  let bundles = [];
  let uncached = [];
  let cachedBundles = 0;
  let shards = [];
  let completedShards = 0;
  let totalTokens = 0;
  let totalSeconds = 0;
  let totalCostUsd = 0;
  let discardedShards = 0;
  let discardedTokens = 0;
  let discardedCostUsd = 0;
  let retries = 0;
  let anyShardAttempted = false;
  let metaWritten = false;
  let currentPassMeta = null;
  const allServedModels = new Set();
  const allServedEfforts = new Set();

  const buildJudgeMeta = (status, errorMessage = null) => {
    const completedAt = new Date().toISOString();
    const roundedSeconds = Number(totalSeconds.toFixed(1));
    const roundedCostUsd = Number(totalCostUsd.toFixed(6));
    const roundedDiscardedCostUsd = Number(discardedCostUsd.toFixed(6));
    const servedModels = [...allServedModels].sort((left, right) => left.localeCompare(right));
    const servedEfforts = [...allServedEfforts].sort((left, right) => left.localeCompare(right));
    const passRecord = {
      status,
      model,
      family: modelFamily(model),
      effort,
      servedModels,
      servedEfforts,
      shards: shards.length,
      completedShards,
      totalBundles: bundles.length,
      cachedBundles,
      freshBundles: uncached.length,
      retries,
      tokens: totalTokens,
      seconds: roundedSeconds,
      costUsd: roundedCostUsd,
      discardedShards,
      discardedTokens,
      discardedCostUsd: roundedDiscardedCostUsd,
      completedAt,
      ...(status === 'failed' && errorMessage ? { error: errorMessage } : {}),
    };
    const passes = [...priorPasses, passRecord];
    const cumulativeCostUsd = Number(
      passes.reduce((acc, item) => acc + item.costUsd + (item.discardedCostUsd ?? 0), 0).toFixed(6),
    );
    const cumulativeTokens = passes.reduce((acc, item) => acc + item.tokens + (item.discardedTokens ?? 0), 0);
    return {
      status,
      model,
      family: modelFamily(model),
      effort,
      servedModels,
      servedEfforts,
      reviewerModels,
      shards: shards.length,
      totalBundles: bundles.length,
      cachedBundles,
      freshBundles: uncached.length,
      retries,
      tokens: totalTokens,
      seconds: roundedSeconds,
      costUsd: roundedCostUsd,
      discardedShards,
      discardedTokens,
      discardedCostUsd: roundedDiscardedCostUsd,
      cumulativeTokens,
      cumulativeCostUsd,
      completedAt,
      ...(status === 'failed' && errorMessage ? { error: errorMessage } : {}),
      passes,
    };
  };

  try {
    findingsCommand(ws);
    const pairsDoc = pairsCommand(ws, casesDir, { keys: keys ?? undefined });

    reviewerModels = collectReviewerModels(ws);
    assertCrossFamilyJudge(model, reviewerModels);

    const caseIds = pairsDoc.cases.map((entry) => entry.case);
    const viewDir = buildJudgeView(ws, caseIds);

    const judgeInstructions = fs.readFileSync(JUDGE_INSTRUCTIONS_FILE, 'utf8');
    const instructionsHash = sha256Hex(judgeInstructions);
    bundles = buildFindingBundles(pairsDoc, viewDir, { model, effort, instructionsHash });

    const allMatches = [];
    const allReargued = [];
    const allAdjudications = [];
    uncached = [];
    cachedBundles = 0;

    for (const bundle of bundles) {
      if (!noCache) {
        const cached = readCacheEntry(ws, 'judgments', bundle.cacheKey);
        const cachedServedModels = Array.isArray(cached?.servedModels)
          ? cached.servedModels.filter((item) => typeof item === 'string' && item.trim().length > 0)
          : [];
        const cachedServedEfforts = Array.isArray(cached?.servedEfforts)
          ? cached.servedEfforts.filter((item) => typeof item === 'string' && item.trim().length > 0)
          : [];
        const servedModelsValid =
          cachedServedModels.length > 0 &&
          cachedServedModels.every((servedModel) =>
            reviewerModels.every((reviewerModel) => !sameModelFamily(servedModel, reviewerModel)),
          );
        if (
          cached &&
          servedModelsValid &&
          Array.isArray(cached.matches) &&
          Array.isArray(cached.reargued) &&
          Array.isArray(cached.adjudications) &&
          cached.adjudications.every(isValidCachedAdjudication)
        ) {
          for (const servedModel of cachedServedModels) allServedModels.add(servedModel);
          for (const servedEffort of cachedServedEfforts) allServedEfforts.add(servedEffort);
          for (const item of cached.matches) allMatches.push({ ...item, finding: bundle.finding.finding });
          for (const item of cached.reargued) allReargued.push({ ...item, finding: bundle.finding.finding });
          for (const item of cached.adjudications) {
            allAdjudications.push({
              finding: bundle.finding.finding,
              rating: item.rating,
              ...(item.rating === 'valid' ? { quality: item.quality } : {}),
              reason: item.reason,
            });
          }
          cachedBundles += 1;
          continue;
        }
      }
      uncached.push(bundle);
    }

    shards = packJudgeShards(uncached, MAX_ITEMS_PER_SHARD, MAX_FINDINGS_PER_SHARD);

    await runPool(
      shards,
      concurrency,
      async (shard, _index, signal) => {
        if (signal.aborted) throw signal.reason ?? new Error('Aborted');
        const shardPayload = buildShardPayload(shard);
        const shardRelPath = path.join('shards', `shard-${shard.index}.json`);
        const shardFile = path.join(viewDir, shardRelPath);
        fs.writeFileSync(shardFile, `${JSON.stringify(shardPayload, null, 2)}\n`);

        let lastError = null;
        for (let attempt = 1; attempt <= 2; attempt += 1) {
          if (signal.aborted) throw signal.reason ?? new Error('Aborted');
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
            ...(maxCostUsd !== null ? ['--max-cost', String(maxCostUsd)] : []),
            '--session-dir',
            sessionDir,
            '--mode',
            'json',
            '-p',
            prompt,
          ];

          anyShardAttempted = true;
          const proc = await spawnProcessGroup(ompBin, args, {
            cwd: viewDir,
            timeoutMs: Math.round(timeoutSeconds * 1000),
            signal,
          });
          if (proc.aborted && signal.aborted) {
            const usage = safeExtractShardUsage({
              sessionDir,
              stdout: proc.stdout,
              durationMs: proc.durationMs,
            });
            if (usage.hasSession || usage.tokens > 0 || usage.costUsd > 0) {
              discardedShards += 1;
              discardedTokens += usage.tokens;
              discardedCostUsd += usage.costUsd;
              totalSeconds += usage.seconds;
            }
            throw signal.reason ?? new Error('Aborted');
          }
          if (proc.timedOut || proc.exitCode !== 0) {
            const usage = safeExtractShardUsage({
              sessionDir,
              stdout: proc.stdout,
              durationMs: proc.durationMs,
            });
            discardedShards += 1;
            discardedTokens += usage.tokens;
            discardedCostUsd += usage.costUsd;
            totalSeconds += usage.seconds;
            const reason = proc.timedOut ? `timed out after ${timeoutSeconds}s` : `exit ${proc.exitCode}`;
            fail(`judge shard ${shard.index} failed (${reason}): ${(proc.stderr || proc.stdout).trim().slice(0, 400)}`);
          }

          let execution;
          try {
            execution = extractJudgeExecution({
              sessionDir,
              stdout: proc.stdout,
              durationMs: proc.durationMs,
            });
          } catch (error) {
            const usage = safeExtractShardUsage({
              sessionDir,
              stdout: proc.stdout,
              durationMs: proc.durationMs,
            });
            discardedShards += 1;
            discardedTokens += usage.tokens;
            discardedCostUsd += usage.costUsd;
            totalSeconds += usage.seconds;
            throw error;
          }

          const recordDiscarded = () => {
            discardedShards += 1;
            discardedTokens += execution.tokens;
            discardedCostUsd += execution.costUsd;
            totalSeconds += execution.seconds;
          };

          if (!execution.sessionFile || execution.servedModels.length === 0) {
            recordDiscarded();
            fail(
              `judge shard ${shard.index} produced no session transcript with served model evidence; cannot verify cross-family execution`,
            );
          }
          try {
            for (const servedModel of execution.servedModels) {
              assertCrossFamilyJudge(servedModel, reviewerModels);
            }
          } catch (error) {
            recordDiscarded();
            throw error;
          }

          const scope = judgeReadScope(execution.toolCalls, viewDir, { sessionFile: execution.sessionFile });
          if (scope.outside.length > 0) {
            recordDiscarded();
            fail(`judge shard ${shard.index} violated read scope: ${scope.outside.join('; ')}`);
          }

          try {
            if (!execution.text.trim()) {
              throw new Error('judge returned an empty assistant reply');
            }
            const parsed = extractJsonObject(execution.text);
            const validated = validateShardJudgment(parsed, shard);
            const perBundle = splitValidatedByBundle(validated, shard);
            const sortedServedModels = [...new Set(execution.servedModels)].sort((left, right) =>
              left.localeCompare(right),
            );
            const sortedServedEfforts = [...new Set(execution.servedEfforts)].sort((left, right) =>
              left.localeCompare(right),
            );
            for (const bundle of shard.bundles) {
              const item = perBundle.get(bundle.finding.finding);
              writeCacheEntry(ws, 'judgments', bundle.cacheKey, {
                cacheKey: bundle.cacheKey,
                servedModels: sortedServedModels,
                servedEfforts: sortedServedEfforts,
                matches: item.matches.map(({ known, verdict, reason }) => ({ known, verdict, reason })),
                reargued: item.reargued.map(({ protected: protectedId, verdict, reason }) => ({
                  protected: protectedId,
                  verdict,
                  reason,
                })),
                adjudications: item.adjudications.map(({ rating, quality, reason }) => ({
                  rating,
                  ...(rating === 'valid' ? { quality } : {}),
                  reason,
                })),
              });
            }
            for (const servedModel of execution.servedModels) allServedModels.add(servedModel);
            for (const servedEffort of execution.servedEfforts) allServedEfforts.add(servedEffort);
            allMatches.push(...validated.matches);
            allReargued.push(...validated.reargued);
            allAdjudications.push(...validated.adjudications);
            completedShards += 1;
            totalTokens += execution.tokens;
            totalSeconds += execution.seconds;
            totalCostUsd += execution.costUsd;
            logStderr(
              `[judge shard ${shard.index}/${shards.length}] ${shard.bundles.length} findings (${execution.seconds}s, ${execution.tokens} tok, $${execution.costUsd.toFixed(4)})`,
            );
            return;
          } catch (error) {
            recordDiscarded();
            lastError = error instanceof Error ? error.message : String(error);
            if (attempt === 2) {
              fail(`judge shard ${shard.index} returned invalid JSON after retry: ${lastError}`);
            }
            retries += 1;
            logStderr(`[judge shard ${shard.index}] malformed response, retrying once: ${lastError}`);
          }
        }
      },
      { signal: judgeController.signal },
    );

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

    const judgeMeta = buildJudgeMeta('complete');
    currentPassMeta = judgeMeta;
    fs.writeFileSync(path.join(ws, 'judge-meta.json'), `${JSON.stringify(judgeMeta, null, 2)}\n`);
    metaWritten = true;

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
  } catch (error) {
    const safeMessage = redactSensitiveText(error instanceof Error ? error.message : String(error), redactPaths);
    if (!metaWritten && (anyShardAttempted || completedShards > 0 || discardedShards > 0)) {
      try {
        currentPassMeta = buildJudgeMeta('failed', safeMessage);
        fs.writeFileSync(path.join(ws, 'judge-meta.json'), `${JSON.stringify(currentPassMeta, null, 2)}\n`);
      } catch {}
    }
    const thrown = error instanceof Error && error.message !== safeMessage ? new Error(safeMessage) : error;
    if (currentPassMeta !== null && thrown && typeof thrown === 'object') {
      thrown.judgeSummary = currentPassMeta;
    }
    throw thrown;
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
    const options = parseJudgeArgs(process.argv.slice(2));
    const meta = await runHeadlessJudge(options);
    process.stdout.write(`${JSON.stringify(meta)}\n`);
  } catch (error) {
    process.stderr.write(`judge.mjs: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
