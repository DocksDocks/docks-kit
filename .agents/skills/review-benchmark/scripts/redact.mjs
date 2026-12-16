#!/usr/bin/env bun
// redact.mjs turns an omp session transcript into a test fixture of the suite (tests/fixtures/omp/):
//
//   bun redact.mjs <in.jsonl> <out.jsonl> [--lines <n>[-<m>][,...]] [--home <dir>] [--checkout <dir>] [--scratch <dir>]
//     [--keep-reply] [--require-reply] [--stdin-control]
//
// The fixture keeps the line order, the `type` and the key set of each record, and each value that score.mjs and
// omp.mjs read: the record types and field paths of omp.mjs TRANSCRIPT_RECORDS, `runtime.version`, the times, the
// model, effort, and tier records, the usage token counts, the tool call names, ids, `path` and `query` arguments, the
// tool result ids, error marks, and read details (line numbers, total lines, truncation ranges and causes, read
// targets, notes), and the paths under a moved root that the system prompt and the task name (see rootPaths). Each
// other string becomes REDACTED, and the script removes the keys of DROPPED_KEYS (credentials, provider payloads,
// context snapshots, cost). Each path under a moved root moves to the fixed root of FIXTURE_HOME with the same structure
// below it, so the read scope rules still see the same folders: the checkout `--checkout` to FIXTURE_CHECKOUT, the
// scratch root `--scratch` of the capture to FIXTURE_SCRATCH, and the home folder `--home` (default: the home folder
// of the user) to FIXTURE_HOME. A root moves only at whole path components, by the rules of fixture-records.mjs (see
// PATH_KEYS): a path field, a list item, or a quoted path moves only as the root or under it, and in other text a root
// also ends at white space, a quote, a bracket, or punctuation. The script reads no file URI: it stops before any
// redaction when a key or a string of its input records holds `file:/`, except a value of PATH_KEYS or a list item
// that is a complete absolute path (it starts with `/`), and it checks its redacted records the same way before it
// writes them: a complete path that it puts in backticks, such as a `task` item, fails there (fileUriProblem). The
// message names only the input line or the redacted record and the marker `file:/`, and no key or other text.
// capture.mjs prints the `--checkout`, `--scratch`, and `--home` options of its transcripts.
//
// - `--lines` keeps only the listed transcript lines (from 1), for example `1-12,40-60`, so a long main session
//   gives a small fixture.
// - `--keep-reply` keeps the text of the last assistant message with text: the reply of the agent (see score.mjs
//   fixerReplies). Use it only when that reply holds no private text.
// - `--require-reply` stops before any redaction when the last assistant message of the kept lines has no text.
// - `--stdin-control` reads without blocking the process and stops with exit 2 when stdin ends first: the caller
//   (capture.mjs) ends stdin to stop the redaction.
//
// `--checkout`, `--scratch`, and `--home` must pass rootsProblem of fixture-records.mjs, the rule that capture also
// checks: each a normalized absolute path below `/` that holds only `/` and the POSIX portable file name characters
// (PORTABLE_PATH; a bare path in prose ends at white space or punctuation, so such a root would move only in part),
// outside `/fixture-home`, not in a moved path of each capture (movedPaths of capture-flow.mjs: the fixed calls and the
// tracked fixtures, such as the root `/checkout`: the final check would stop on it), and no two the same folder (each
// root has one fixed root).
// The output must be a new path with no `.` or `..` part (hasDotPart) in a folder that no other user can change
// (untrustedFolder of capture-flow.mjs, the rules of the capture `--out`), and it holds at most MAX_OUTPUT_BYTES
// (1 MiB). After the final check, the script creates the file (mode 0600), writes it, and closes it in one
// synchronous block: the end of the control input (`--stdin-control`) comes before the open (exit 2, no file) or after
// the close (exit 0, the whole file). A signal to the script itself, such as Ctrl+C on a standalone run, can end it
// during the write and leave a part of the file. A failed write removes the file and gives exit 2. The bound keeps
// the block short; the fixtures are 2.6 to 14.8 KB.
//
// The script stops when the fixture would hold no `runtime.version`: the fixture test compares it with the omp pins of
// SoT/toolchain.json. It also stops when a key or a string of the fixture, after repeated `/` count as one, still
// holds a moved root anywhere that does not continue as a sibling name (anyFolderPattern), such as the second target
// of a `glob` path `/work/project/a;/work/project/b` or `see /work/project.` in a key; and on a path with a carriage
// return in a system prompt, a task, or a user message, which score.mjs cannot read. Read the fixture for leftover
// secrets, private paths, or message text before you commit it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { hasDotPart, movedPaths, untrustedFolder, unverifiedFolder } from './capture-flow.mjs';
import {
  anyFolderPattern,
  completePathFolder,
  fileUriProblem,
  FIXTURE_CHECKOUT,
  FIXTURE_HOME,
  FIXTURE_SCRATCH,
  isCompletePath,
  mapOtherText,
  PATH_END,
  PATH_KEYS,
  PATH_TEXT_KEYS,
  proseFolderPattern,
  rootsProblem,
  singleSlashes,
  visitStrings,
} from './fixture-records.mjs';

const REDACTED = 'redacted';
// Removed wherever they occur: they hold credentials, the raw provider request or response, the context of a
// request, or the price of a request, and score.mjs reads none of them.
const DROPPED_KEYS = new Set(['credentialId', 'providerPayload', 'contextSnapshot', 'cost']);
// The string values of these keys are ids, names, enumerations, times, paths, and URIs that score.mjs reads or that a
// test can name. They stay, with each root moved (see moveString).
const KEPT_STRING_KEYS = new Set([
  'type',
  'name',
  'role',
  'timestamp',
  'updatedAt',
  'id',
  'parentId',
  'toolCallId',
  'toolName',
  'customType',
  'provider',
  'model',
  'resolvedModel',
  'modelRole',
  'api',
  'stopReason',
  'thinkingLevel',
  'configured',
  'purpose',
  'version',
  'cwd',
  'agent',
  'attribution',
  'path',
  'query',
  'resolvedPath',
  'value',
  'contentType',
  'unit',
  'selectorBase',
  'truncatedBy',
]);
// Arrays whose strings stay whole: tool names, the read targets of a list read, and the notes of a read result. An
// object item, such as a tool definition of a `committed-head` record (omp 19.7), gets the recursive redaction.
const KEPT_STRING_LISTS = new Set(['tools', 'mountedTools', 'spawns', 'displayReadTargets', 'notes']);
// The service tier of a message, or the requested tiers per tier family of a `service_tier_change`: it stays whole.
const TIER_KEY = 'serviceTier';
// The rest of a bare path after its root, from the sticky position: `/` and the characters up to white space, a
// quote, a bracket, or PATH_END, so `;next` after a path is no part of it.
const PATH_REST = new RegExp(String.raw`\/(?:(?!${PATH_END})[^\s\x60'"()<>[\]])*`, 'y');
// The largest output that the synchronous write takes: a larger fixture stops the script before the open.
const MAX_OUTPUT_BYTES = 1024 * 1024;
// The output once this run created it, and true once its write ended and the file closed: fail removes only a file
// that this run created and did not complete, and the stop of --stdin-control does nothing after the close.
let owned;
let committed = false;

function fail(message) {
  if (owned !== undefined && !committed) fs.rmSync(owned, { force: true });
  console.error(`redact.mjs: ${message}`);
  process.exit(2);
}

// The line numbers of a `--lines` value, as a predicate, or null to keep every line.
function lineFilter(spec) {
  if (spec === undefined) return null;
  const ranges = spec.split(',').map((part) => {
    const match = /^(\d+)(?:-(\d+))?$/.exec(part.trim());
    if (!match) fail(`--lines takes <n>[-<m>][,...], not ${spec}`);
    return [Number(match[1]), Number(match[2] ?? match[1])];
  });
  return (number) => ranges.some(([first, last]) => number >= first && number <= last);
}

// The moved roots of the [root, fixed root] pairs `pairs`: `fixed` maps each root to its fixed root, `prose` matches a
// root where it counts in other text, and `any` matches a root anywhere (the residual check, see anyFolderPattern).
// The longest root comes first, so a root inside another moves to its own fixed root.
function movedRoots(pairs) {
  const fixed = new Map(pairs);
  return { fixed, prose: proseFolderPattern(fixed.keys()), any: anyFolderPattern(fixed.keys()) };
}

// The complete path `text` with the root of `roots` that it names moved under its fixed root.
function moveCompletePath(text, roots) {
  const root = completePathFolder(text, roots.fixed.keys());
  return root === undefined ? text : `${roots.fixed.get(root)}${text.slice(root.length)}`;
}

// The other text `text` with each root that it names moved: each quoted path as a complete path, the rest as prose.
const moveText = (text, roots) =>
  mapOtherText(text, {
    prose: (part) => part.replace(roots.prose, (root) => roots.fixed.get(root)),
    quoted: (found) => moveCompletePath(found, roots),
  });

// A kept string with each root moved: a complete path when it is the value of a path source (a PATH_KEYS value or a
// list item), else other text.
const moveString = (text, roots, pathSource) =>
  pathSource && isCompletePath(text) ? moveCompletePath(text, roots) : moveText(text, roots);

// The list `value` with each string, also in a nested list, mapped by `string`, and each other item mapped by `other`.
const mapList = (value, string, other) =>
  value.map((item) =>
    typeof item === 'string' ? string(item) : Array.isArray(item) ? mapList(item, string, other) : other(item),
  );

// The complete path `found` in backticks and moved, when it names a root of `roots`; else undefined. score.mjs ends a
// quoted path at a carriage return, so such a path stops the redaction.
function rootPath(found, roots) {
  if (completePathFolder(found, roots.fixed.keys()) === undefined) return undefined;
  if (found.includes('\r')) fail('a path in a system prompt, a task, or a user message holds a carriage return');
  return `\`${moveCompletePath(found, roots)}\``;
}

// The paths under a root of `roots` that `text` names, each once, in backticks on a line of its own, and moved (see
// rootPath). A quoted path is whole. Outside the quoted paths the root comes first: each root where it counts in prose
// (roots.prose, the longest root first, so a root that ends with `.` keeps it), and then the rest of its path
// (PATH_REST) without trailing sentence punctuation. score.mjs reads a path in backticks as one path, also with a
// space, and a path at the start of a line as a path of the task; a path that holds a backtick fails the record check
// of fixture-records.mjs.
function rootPaths(text, roots) {
  const quoted = [];
  // The text with each quoted path blanked out, so that no bare path starts inside one.
  const prose = mapOtherText(text, {
    prose: (part) => part,
    quoted: (found) => {
      quoted.push(found);
      return ' '.repeat(found.length);
    },
  });
  const bare = [...prose.matchAll(roots.prose)].map((match) => {
    PATH_REST.lastIndex = match.index + match[0].length;
    return `${match[0]}${(PATH_REST.exec(prose)?.[0] ?? '').replace(/[.,;:!?]+$/, '')}`;
  });
  const paths = [...quoted, ...bare].map((found) => rootPath(found, roots)).filter((found) => found !== undefined);
  return [...new Set(paths)].join('\n');
}

// A string item of a PATH_TEXT_KEYS list: a complete path (see PATH_KEYS) gives its path when it names a root, else
// `""`; other text gives its root paths (see rootPaths).
const pathTextItem = (item, roots) => (isCompletePath(item) ? (rootPath(item, roots) ?? '') : rootPaths(item, roots));

// The first root of `roots` that a key or a string of the records `records` still holds after singleSlashes, by the
// residual check (see anyFolderPattern), or undefined.
function leftRoot(records, roots) {
  let left;
  for (const record of records) {
    visitStrings(record, (text) => {
      left ??= singleSlashes(text).match(roots.any)?.[0];
    });
  }
  return left;
}

// The http and https URLs of `text`, one per line: the web search results that score.mjs reads (resultUrls).
const urlsOf = (text) => (text.match(/https?:\/\/[^\s<>()[\]{}"'`]+/g) ?? []).join('\n');

// A copy of `value` with the redaction rules: `key` is the key of the value in its parent, `roots` are the moved
// roots (see movedRoots), `context` tells how to treat the text of a message content part, and `listItem` is true for
// an item of a list, whose string is a complete path when it starts with `/` (see PATH_KEYS).
function redactValue(value, key, roots, context, listItem = false) {
  if (key === TIER_KEY) return structuredClone(value);
  if (Array.isArray(value)) {
    const redactItem = (item) => redactValue(item, key, roots, context, true);
    if (KEPT_STRING_LISTS.has(key)) return mapList(value, (item) => moveString(item, roots, true), redactItem);
    if (PATH_TEXT_KEYS.has(key)) return mapList(value, (item) => pathTextItem(item, roots), redactItem);
    return value.map(redactItem);
  }
  if (value !== null && typeof value === 'object') return redactObject(value, roots, context);
  if (typeof value !== 'string') return value;
  if (PATH_TEXT_KEYS.has(key)) return rootPaths(value, roots);
  if (KEPT_STRING_KEYS.has(key)) return moveString(value, roots, listItem || PATH_KEYS.has(key));
  return REDACTED;
}

function redactObject(object, roots, context) {
  const result = {};
  for (const [key, value] of Object.entries(object)) {
    if (DROPPED_KEYS.has(key)) continue;
    result[key] = redactValue(value, key, roots, context);
  }
  // A text part of a message: the task of a user message keeps its paths (see rootPaths), the reply keeps its text on
  // request, and a web search result keeps its URLs.
  if (object.type === 'text' && typeof object.text === 'string') {
    if (context.role === 'user') result.text = rootPaths(object.text, roots);
    else if (context.keepText) result.text = moveText(object.text, roots);
    else if (context.toolName === 'web_search') result.text = urlsOf(object.text);
  }
  if (object.type === 'thinking' && typeof object.thinking === 'string') result.thinking = '';
  return result;
}

async function main(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      lines: { type: 'string' },
      home: { type: 'string' },
      checkout: { type: 'string' },
      scratch: { type: 'string' },
      'keep-reply': { type: 'boolean' },
      'require-reply': { type: 'boolean' },
      'stdin-control': { type: 'boolean' },
    },
  });
  const [input, output] = positionals;
  if (!input || !output || positionals.length > 2) {
    fail(
      'usage: redact.mjs <in.jsonl> <out.jsonl> [--lines <n>[-<m>][,...]] [--home <dir>] [--checkout <dir>] ' +
        '[--scratch <dir>] [--keep-reply] [--require-reply] [--stdin-control]',
    );
  }
  const control = values['stdin-control'] === true;
  if (control) {
    // The caller stops the redaction by ending stdin, also while a read waits; the write of the output is synchronous,
    // so the stop comes before the open or after the close, and the exit status tells whether the output exists.
    process.stdin.on('end', () => {
      if (!committed) fail('the control input closed');
    });
    process.stdin.resume();
  }
  const options = { '--checkout': values.checkout, '--scratch': values.scratch, '--home': values.home ?? os.homedir() };
  // A bare path ends at white space or punctuation, so another root would move only in part; two equal roots would
  // need a choice of fixed root, so the script refuses them (fail closed).
  // After the control listener, so a stop during these reads exits 2 with no output (T2).
  const problem = rootsProblem(options, await movedPaths());
  if (problem !== undefined) fail(problem);
  const fixedRoots = { '--checkout': FIXTURE_CHECKOUT, '--scratch': FIXTURE_SCRATCH, '--home': FIXTURE_HOME };
  const roots = movedRoots(
    Object.entries(options)
      .filter(([, root]) => root !== undefined)
      .map(([option, root]) => [root, fixedRoots[option]]),
  );
  const keep = lineFilter(values.lines);
  const lines = (await fs.promises.readFile(input, 'utf8'))
    .split('\n')
    .map((line, index) => ({ line, number: index + 1 }))
    .filter(({ line, number }) => line.trim() && (keep === null || keep(number)));
  const records = lines.map(({ line, number }) => {
    try {
      return JSON.parse(line);
    } catch {
      return fail(`${input} line ${number} is not JSON`);
    }
  });
  // Redaction drops most strings, so the file URI check reads the input records, before any redaction.
  const uri = fileUriProblem(records, (index) => `${input} line ${lines[index].number}`);
  if (uri !== undefined) fail(uri);
  if (values['require-reply']) {
    const last = records.findLast((record) => record.type === 'message' && record.message?.role === 'assistant');
    const content = Array.isArray(last?.message.content) ? last.message.content : [];
    if (!content.some((part) => part?.type === 'text' && typeof part.text === 'string' && part.text !== '')) {
      fail(`${input} has no text in the last assistant message`);
    }
  }
  // The reply of the agent: the last assistant message with a text part.
  const hasText = (record) =>
    record.type === 'message' &&
    record.message?.role === 'assistant' &&
    Array.isArray(record.message.content) &&
    record.message.content.some((part) => part?.type === 'text');
  const reply = values['keep-reply'] ? records.findLastIndex(hasText) : -1;
  const redacted = records.map((record, index) => {
    const message = record.type === 'message' ? record.message : undefined;
    const context = { role: message?.role, toolName: message?.toolName, keepText: index === reply };
    return redactObject(record, roots, context);
  });
  if (!redacted.some((record) => typeof record.runtime?.version === 'string')) {
    fail(`${input} gives no record with runtime.version; keep lines that omp 19 wrote`);
  }
  const root = leftRoot(redacted, roots);
  if (root !== undefined) fail(`the fixture still names ${root}`);
  // Redaction puts a complete path of a `systemPrompt` or `task` item in backticks, out of the exception of the check.
  const left = fileUriProblem(redacted, (index) => `redacted record ${index + 1}`);
  if (left !== undefined) fail(left);
  const text = `${redacted.map((record) => JSON.stringify(record)).join('\n')}\n`;
  const size = Buffer.byteLength(text);
  if (size > MAX_OUTPUT_BYTES) {
    fail(`the output would hold ${size} bytes, more than ${MAX_OUTPUT_BYTES}; keep fewer lines with --lines`);
  }
  // path.resolve drops a `.` or `..` part before untrustedFolder reads the parts, so such a path stops first.
  if (hasDotPart(output)) fail(`${output} has a . or .. part; name the path without them`);
  // The output folder: no other user can replace a part of its path, so the file that fail removes is the one that
  // this run created.
  const target = path.resolve(output);
  const folder = untrustedFolder(target);
  const unverified = unverifiedFolder(folder);
  if (unverified !== undefined) fail(`${unverified} for ${output}`);
  if (folder !== undefined) {
    fail(
      `another user can change the folder ${folder.part} of ${output}, or it is no folder; name an output path whose ` +
        'folders belong to root or to you and are not writable by their group or by others, or have the sticky bit',
    );
  }
  // One synchronous block from the open to the commit, so a stop of --stdin-control comes before or after it.
  let fd;
  try {
    fd = fs.openSync(target, 'wx', 0o600);
  } catch (error) {
    fail(error.code === 'EEXIST' ? `${output} exists; name a new output path` : `could not open ${output}: ${error.message}`);
  }
  owned = target;
  try {
    fs.writeFileSync(fd, text);
    fs.closeSync(fd);
  } catch (error) {
    fail(`could not write ${output}: ${error.message}`);
  }
  committed = true;
  console.log(`wrote ${redacted.length} records to ${output}`);
  // The stdin listener of --stdin-control keeps the process alive.
  if (control) process.exit(0);
}

await main(process.argv.slice(2));
