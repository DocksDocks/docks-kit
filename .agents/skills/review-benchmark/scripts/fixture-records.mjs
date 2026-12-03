// fixture-records.mjs holds the records that each fixture kind of tests/fixtures/omp/ must have, and the path check
// of a redacted fixture. capture.mjs checks the redacted copy of each transcript with it before it writes the
// transcripts to `--out`, and the fixture tests check each fixture with it, so a capture that misses a record that a
// fixture test reads stops with the kind.

// The provider and the models of the fake provider of capture.mjs. Each kind has its own models, so the provider can
// tell the requests apart.
export const PROVIDER = 'capture';
export const MODELS = {
  main: 'main',
  tiny: 'tiny',
  judge: 'judge',
  review: 'review',
  manager: 'manager',
  reviewer: 'reviewer',
  nest: 'nest',
  scout: 'scout',
  failA: 'fail-a',
  failB: 'fail-b',
  ok: 'ok',
};
export const selector = (id) => `${PROVIDER}/${id}`;

// The files that the code reviewer reads in the project of the capture.
export const WIDE_FILE = 'wide.txt';
export const LONG_FILE = 'long.diff';
export const END_FILE = 'end.txt';
// The skill:// reads of the code reviewer.
export const SKILL_READS = ['skill://code-reviewer/SKILL.md', 'skill://unslop'];
// The reply of the probe reviewer and manager.
export const PROBE_REPLY = 'ready';
// The skill that the probe reviewer reads, relative to the checkout: the code-reviewer skill of its plugin root.
export const PROBE_SKILL = 'SoT/.omp/plugin/skills/code-reviewer/SKILL.md';
// The kind of each fixture file, relative to tests/fixtures/omp/.
export const FIXTURE_KINDS = {
  'CodeReviewFixture.jsonl': 'code-reviewer',
  'FailProbe.jsonl': 'failed-request',
  'PinRaise194/PinRaise194.NestedFixtureScout.jsonl': 'nested',
  'ProbeC1LowR1Full.jsonl': 'probe-reviewer',
  'ProbeC1LowR1Manager1.jsonl': 'probe-manager',
  'main-session.jsonl': 'main-session',
};
// The fixed roots of redact.mjs: the fake home folder, and under it the checkout and the scratch root of a capture.
export const FIXTURE_HOME = '/fixture-home';
export const FIXTURE_CHECKOUT = `${FIXTURE_HOME}/checkout`;
export const FIXTURE_SCRATCH = `${FIXTURE_HOME}/scratch`;
// The project folder of a capture below its scratch root; the code reviewer reads its files.
export const PROJECT_DIR = 'project';
// The fixed moved paths that each scripted capture writes in a required call (capture.mjs): the read of PROBE_SKILL
// by the probe reviewer and the reads of the code reviewer. movedPaths of capture-flow.mjs adds to them each complete
// path under FIXTURE_HOME of the tracked fixtures (fixtureHomePaths), as the scripted capture writes the same paths.
export const SCRIPTED_PATHS = [
  `${FIXTURE_CHECKOUT}/${PROBE_SKILL}`,
  ...[WIDE_FILE, LONG_FILE, END_FILE].map((file) => `${FIXTURE_SCRATCH}/${PROJECT_DIR}/${file}`),
];

// Where a folder ends in the text of a transcript, the one rule of the root moves of redact.mjs and of the source
// checks of pathRootProblems; the residual check reads each whole string (see anyFolderPattern). A string is one of
// three sources:
// - a complete path: a value of PATH_KEYS or a list item that starts with `/`, or a quoted path (QUOTED_PATH) in other
//   text. It names a folder only as the folder or a `<folder>/` prefix (completePathFolder);
// - other text, outside its quoted paths: a folder counts when no path character or `/` comes before it and `/` or
//   PATH_END comes after it (proseFolderPattern);
// - a key: other text.
// mapOtherText is the one scanner that splits other text into its quoted paths and the prose between them. No rule
// reads a file URI: a fixture transcript holds none outside its complete-path fields (see fileUriProblem).
export const PATH_KEYS = new Set(['cwd', 'path', 'resolvedPath', 'value']);
// The end of a folder in other text: an optional `.`, `!`, or `?`, then white space, a quote, a backtick, a bracket,
// `,`, `;`, `:`, `=`, a backslash, or the end of the text. A regular expression source, for a lookahead.
export const PATH_END = String.raw`[.!?]?(?:[\s'"\x60()[\]{}<>,;:=\\]|$)`;
// A path in backticks or quotes in other text: a `/` path up to the delimiter that opened it, on one line; it can hold
// a space and the other delimiters. The groups are the delimiter and the path.
export const QUOTED_PATH = /([`'"])(\/(?:(?!\1)[^\n])*)\1/g;
// The scheme of a file URI (RFC 8089), `file:/` in any case. The check finds it anywhere in a key or a string, also
// inside a word or a quoted path, except in a PATH_KEYS value or a list item that is a complete absolute path (it starts
// with `/`): such a value is a plain path and never a URI.
const FILE_URI = /file:\//i;
// A character that continues a file name.
export const PATH_CHAR = String.raw`[\w.~+@-]`;
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const byLength = (folders) => [...folders].sort((a, b) => b.length - a.length);

/** True when the string `text` of a PATH_KEYS value or a list item is a complete path. */
export const isCompletePath = (text) => text.startsWith('/');

/** The longest folder of `folders` that the complete path `text` names, or undefined. */
export function completePathFolder(text, folders) {
  return byLength(folders).find((folder) => text === folder || text.startsWith(`${folder}/`));
}

/** A global pattern that matches each folder of `folders` where it counts in other text, the longest first. */
export function proseFolderPattern(folders) {
  const alternatives = byLength(folders).map(escapeRegExp).join('|');
  return new RegExp(`(?<!${PATH_CHAR}|/)(?:${alternatives})(?=/|${PATH_END})`, 'g');
}

/** The text `text` with each run of `/` as one `/`: Linux reads `//work/project` as `/work/project`. */
export const singleSlashes = (text) => text.replace(/\/{2,}/g, '/');

// A character that continues a file name: a letter, a digit, `.`, `_`, or `-`.
const NAME_CHAR = '[A-Za-z0-9._-]';
// The name characters of the component after a folder, at the start of the rest of a text.
const NEXT_COMPONENT = new RegExp(`^/(${NAME_CHAR}*)`);
// What makes a folder name continue as a sibling name in the residual check: a letter, a digit, `_`, or `-`, or a `.`
// with one of these after it. A `.` alone, as at the end of a sentence, ends the folder.
const SIBLING_NAME = String.raw`[A-Za-z0-9_-]|\.[A-Za-z0-9_-]`;

/**
 * A global pattern that matches each folder of `folders` anywhere in a text, unless SIBLING_NAME comes after it: the
 * one fail-closed residual check of redact.mjs and pathRootProblems, for a text after singleSlashes. It needs no path
 * boundary before the folder and reads no list, so it finds a folder after `;`, after `//`, before a closing quote,
 * before `:`, and before a `.` at the end of a sentence. Sibling folders such as `/work/project-old` and
 * `/work/project.old` do not match; a file name under the folder that holds the folder after such a character, such
 * as `a;/work/project/b`, is refused too.
 */
export function anyFolderPattern(folders) {
  const alternatives = byLength(folders).map(escapeRegExp).join('|');
  return new RegExp(`(?:${alternatives})(?!${SIBLING_NAME})`, 'g');
}

// A path that holds only `/` and the POSIX portable file name characters. Capture and redact.mjs take only such a
// checkout, scratch root, and home folder: a bare path in prose ends at white space or punctuation (PATH_END), so the
// end of a root with another character is unclear.
export const PORTABLE_PATH = /^[A-Za-z0-9._/-]+$/;
// The problem of a root that is not a PORTABLE_PATH, after its name.
export const NOT_PORTABLE = 'holds a character other than a letter, a digit, ".", "_", "-", or "/"';

/**
 * The problem of the first root of `roots` (a name, such as `--checkout`, to a path; an undefined path is left out)
 * that redact.mjs cannot move, or undefined. Each root must be a normalized absolute path below `/` without a trailing
 * `/`, a PORTABLE_PATH, outside FIXTURE_HOME (the moved paths are there), and not found by the residual check in a
 * path of `moved` (by default SCRIPTED_PATHS; capture and redact.mjs give movedPaths of capture-flow.mjs, such as for
 * the root `/checkout`, `/SoT`, or `/no-such-file.txt`); no two roots may be the same folder, because each root moves
 * to its own fixed root. capture checks its roots before it makes the scratch root, and again with that root before
 * the worker runs. A root in a moved path that no tracked fixture holds still stops the final check (fail closed).
 */
export function rootsProblem(roots, moved = SCRIPTED_PATHS) {
  const named = Object.entries(roots).filter(([, root]) => root !== undefined);
  // The final check reads each string after singleSlashes, so the moved paths are read the same way.
  const candidates = moved.map(singleSlashes);
  for (const [name, root] of named) {
    const parts = root.split('/');
    if (!root.startsWith('/') || parts.slice(1).some((part) => part === '' || part === '.' || part === '..')) {
      return `${name} ${root} is not a normalized absolute path of a folder below /, without a trailing /`;
    }
    if (!PORTABLE_PATH.test(root)) return `${name} ${JSON.stringify(root)} ${NOT_PORTABLE}`;
    if (root === FIXTURE_HOME || root.startsWith(`${FIXTURE_HOME}/`)) {
      return `${name} ${root} is in ${FIXTURE_HOME}, the folder of the moved paths`;
    }
    // One matcher of the residual check for the root, without the global flag, so `test` keeps no state.
    const matcher = new RegExp(anyFolderPattern([root]).source);
    const found = candidates.find((movedPath) => matcher.test(movedPath));
    if (found !== undefined) {
      return `${name} ${root} is in the moved path ${found} of each capture, so the final check would stop on it; name another folder`;
    }
  }
  for (const [index, [name, root]] of named.entries()) {
    const same = named.slice(index + 1).find(([, other]) => other === root);
    if (same !== undefined) return `${name} and ${same[0]} are the same folder ${root}; name different folders`;
  }
  return undefined;
}

/**
 * The problem of the first file URI scheme (FILE_URI) in a key or a string of the records `records`, or undefined. A
 * PATH_KEYS value or a list item that is a complete path is a plain path, so the check skips it; it splits no other
 * string into tokens. The rules of the root moves read no file URI, so a fixture transcript must hold none: redact.mjs
 * checks its input records before any redaction and its redacted records before it writes them, and the record check
 * checks each fixture. A quoted or a prose path that holds `file:/` fails too, a known limit; so does a complete path
 * that redaction puts in backticks. The problem names only the record (`where(index)`, by default `record <n>` from 1)
 * and the marker `file:/`: no key, no key path, and no other text of the transcript.
 */
export function fileUriProblem(records, where = (index) => `record ${index + 1}`) {
  const index = records.findIndex((record) => {
    let found = false;
    visitStrings(record, (text, complete) => {
      if (!found && !complete && FILE_URI.test(text)) found = true;
    });
    return found;
  });
  return index === -1 ? undefined : `a file URI is not supported in a fixture transcript: ${where(index)}, marker file:/`;
}

/**
 * The other text `text` with each part replaced: `prose(part)` for each part outside the quoted paths, and
 * `quoted(path)` for the path of each quoted path, which keeps its quotes.
 */
export function mapOtherText(text, { prose, quoted }) {
  let result = '';
  let last = 0;
  for (const match of text.matchAll(QUOTED_PATH)) {
    const [whole, delimiter, found] = match;
    result += `${prose(text.slice(last, match.index))}${delimiter}${quoted(found)}${delimiter}`;
    last = match.index + whole.length;
  }
  return result + prose(text.slice(last));
}

/**
 * Calls `visit(text, complete)` for each key and string value of the parsed record `value`: `complete` is true for a
 * complete path. `pathSource` is true for a value of PATH_KEYS or a list item.
 */
export function visitStrings(value, visit, pathSource = false) {
  if (typeof value === 'string') visit(value, pathSource && isCompletePath(value));
  else if (Array.isArray(value)) for (const item of value) visitStrings(item, visit, true);
  else if (value !== null && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      visit(key, false);
      visitStrings(item, visit, PATH_KEYS.has(key));
    }
  }
}

/**
 * The complete paths under FIXTURE_HOME of the parsed records `records`, each once: PATH_KEYS values and list items
 * that are complete paths, and quoted paths in other text (the complete paths of the root moves).
 */
export function fixtureHomePaths(records) {
  const found = new Set();
  const add = (target) => {
    if (completePathFolder(target, [FIXTURE_HOME]) !== undefined) found.add(target);
    return target;
  };
  for (const record of records) {
    visitStrings(record, (text, complete) => {
      const string = singleSlashes(text);
      if (complete) add(string);
      else mapOtherText(string, { prose: (part) => part, quoted: add });
    });
  }
  return [...found];
}

// The assistant messages of a failed-request transcript, each as its model and its stop reason, in their order: two
// failed requests and the completed reply of the last fallback model, which also has text.
export const FAILED_REQUESTS = [
  `${selector(MODELS.failA)} error`,
  `${selector(MODELS.failB)} error`,
  `${selector(MODELS.ok)} stop`,
];
// The models of the fallback model_change records of a failed-request transcript, in their order.
export const FALLBACKS = [selector(MODELS.failB), selector(MODELS.ok)];

const objects = (value) => (Array.isArray(value) ? value.filter((item) => item && typeof item === 'object') : []);
const messages = (entries) => entries.filter((entry) => entry.type === 'message').map((entry) => entry.message ?? {});
const toolResults = (entries) => messages(entries).filter((message) => message.role === 'toolResult');
const usages = (entries, purpose) => entries.filter((entry) => entry.type === 'model_usage' && entry.purpose === purpose);

// The text parts of the last assistant message with text.
function lastReply(entries) {
  return messages(entries)
    .filter((message) => message.role === 'assistant')
    .map((message) => objects(message.content).filter((part) => part.type === 'text').map((part) => part.text))
    .filter((texts) => texts.length)
    .at(-1);
}

// The problems of the `find` side calls: none when the transcript has one and each is of the judge model. A `find`
// side call of another model is a fallback after a judge answer that omp refused.
function findProblems(entries) {
  const finds = usages(entries, 'find');
  if (!finds.length) return ['no find model_usage record'];
  const others = finds.map((entry) => `${entry.provider}/${entry.model}`).filter((model) => model !== selector(MODELS.judge));
  return others.length ? [`find side calls of ${[...new Set(others)].join(', ')}, not only of the judge`] : [];
}

// The tool calls of the assistant messages of `entries`.
const toolCalls = (entries) =>
  messages(entries)
    .flatMap((message) => (message.role === 'assistant' ? objects(message.content) : []))
    .filter((part) => part.type === 'toolCall');

// The problems of the read results of the code reviewer: each skill:// read call has a result that is not an error, a
// read of WIDE_FILE records the column cut, the read of LONG_FILE records a cut at the byte limit (`truncatedBy:
// "bytes"`), and the read of END_FILE records a cut; each cut has a shown range. The read call that the byte-cut result
// answers (matched by call id) has an `arguments.path` under FIXTURE_SCRATCH whose file part, before a `:` line
// selector, is LONG_FILE; this holds for a redacted transcript, whose paths are under the fixed roots. The skill reads
// and the call of the byte cut count only as `read` calls; the column and end cuts are checked by their results.
function codeReviewerProblems(entries) {
  const problems = [];
  const calls = toolCalls(entries).filter((part) => part.name === 'read');
  const results = toolResults(entries);
  for (const uri of SKILL_READS) {
    const call = calls.find((part) => part.arguments?.path === uri);
    const result = results.find((message) => message.toolCallId === call?.id);
    if (result === undefined) problems.push(`no tool result of the read of ${uri}`);
    else if (result.isError === true) problems.push(`an error result of the read of ${uri}`);
  }
  const read = (file) => results.filter((message) => String(message.details?.meta?.source?.value ?? '').endsWith(`/${file}`));
  if (!read(WIDE_FILE).some((message) => Number.isInteger(message.details.meta.limits?.columnTruncated?.maxColumn))) {
    problems.push(`no column cut record of the read of ${WIDE_FILE}`);
  }
  const cuts = (file, by) =>
    read(file).filter(({ details }) => {
      const truncation = details.meta.truncation;
      return (
        Number.isInteger(truncation?.shownRange?.end) &&
        truncation.shownRange.end < truncation.totalLines &&
        (by === undefined || truncation.truncatedBy === by)
      );
    });
  const byteCuts = cuts(LONG_FILE, 'bytes');
  if (!byteCuts.length) problems.push(`no truncation record at the byte limit of the read of ${LONG_FILE}`);
  else {
    const scratchPath = byteCuts.some((result) => {
      const target = calls.find((part) => part.id === result.toolCallId)?.arguments?.path;
      return (
        typeof target === 'string' &&
        target.startsWith(`${FIXTURE_SCRATCH}/`) &&
        target.slice(target.lastIndexOf('/') + 1).split(':')[0] === LONG_FILE
      );
    });
    if (!scratchPath) problems.push(`no read call of ${LONG_FILE} with a path under ${FIXTURE_SCRATCH}/`);
  }
  if (!cuts(END_FILE).length) problems.push(`no truncation record of the read of ${END_FILE}`);
  return problems;
}

// The problems of a probe transcript: the reply PROBE_REPLY, and an `arguments.path` under FIXTURE_CHECKOUT on each
// read call. The reviewer (`reviewer` true) also needs a read of PROBE_SKILL under FIXTURE_CHECKOUT whose result is not
// an error; the manager reads nothing.
function probeProblems(entries, reviewer) {
  const reply = lastReply(entries);
  const reads = toolCalls(entries).filter((part) => part.name === 'read');
  const skill = `${FIXTURE_CHECKOUT}/${PROBE_SKILL}`;
  const skillRead = reads
    .filter((part) => part.arguments?.path === skill)
    .some((part) => toolResults(entries).some((message) => message.toolCallId === part.id && message.isError !== true));
  return [
    ...(reply?.length === 1 && reply[0] === PROBE_REPLY ? [] : [`no reply \`${PROBE_REPLY}\``]),
    ...reads
      .filter((part) => !String(part.arguments?.path ?? '').startsWith(`${FIXTURE_CHECKOUT}/`))
      .map((part) => `a read call ${part.id} without a path under ${FIXTURE_CHECKOUT}/`),
    ...(reviewer && !skillRead ? [`no successful read call of ${skill}`] : []),
  ];
}

// The problem of the list `actual` of the records `what`: none when it equals `expected`.
const sequenceProblems = (what, actual, expected) =>
  actual.join('\n') === expected.join('\n')
    ? []
    : [`not the ${what} ${expected.join(', ')} (it has ${actual.join(', ') || 'none'})`];

// The keys whose text redact.mjs keeps as root paths (rootPaths), one path in backticks per line, at any depth:
// score.mjs finds the plugin roots and the agent files in the system prompt, and the case folder in the task.
export const PATH_TEXT_KEYS = new Set(['systemPrompt', 'task']);

// The strings of `value`, also in a nested list, added to `texts`.
function addStrings(value, texts) {
  if (typeof value === 'string') texts.push(value);
  else if (Array.isArray(value)) for (const item of value) addStrings(item, texts);
}

// The texts of `value` that redact.mjs keeps as root paths: the values of PATH_TEXT_KEYS, and the text parts of a user
// message.
function pathTexts(value, texts = []) {
  if (Array.isArray(value)) for (const item of value) pathTexts(item, texts);
  else if (value !== null && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (PATH_TEXT_KEYS.has(key)) addStrings(item, texts);
      else pathTexts(item, texts);
    }
    if (value.type === 'message' && value.message?.role === 'user') {
      for (const part of objects(value.message.content)) if (part.type === 'text') addStrings(part.text, texts);
    }
  }
  return texts;
}

// The problems of the paths in backticks of the texts of pathTexts. score.mjs reads a path in backticks only up to the
// next backtick, so a line that starts with a backtick must be one path in backticks; a line that holds `file:/` shows
// as `<a line with file:/>`, so this problem shows no text that fileUriProblem keeps out. score.mjs also ends a quoted
// path at a carriage return, so a line in backticks must hold none; that problem shows no line.
function backtickPathProblems(entries) {
  const lines = pathTexts(entries)
    .flatMap((text) => text.split('\n'))
    .filter((line) => line.startsWith('`'));
  const split = lines
    .filter((line) => !/^`[^`]*`$/.test(line))
    .map((line) => (FILE_URI.test(line) ? '<a line with file:/>' : line));
  return [
    ...(split.length ? [`a path with a backtick: ${split.join(', ')}`] : []),
    ...(lines.some((line) => line.includes('\r')) ? ['a path in backticks with a carriage return'] : []),
  ];
}

/**
 * The records that the transcript records `entries` of the fixture kind `kind` miss, as a list of problems; an empty
 * list when it has each record of its kind. The kinds are `probe-reviewer`, `probe-manager`, `code-reviewer`, `nested`,
 * `failed-request`, and `main-session`. A path that holds a backtick (see backtickPathProblems) and a file URI (see
 * fileUriProblem) are problems of each kind.
 */
export function recordProblems(kind, entries) {
  const fileUri = fileUriProblem(entries);
  return [...kindProblems(kind, entries), ...backtickPathProblems(entries), ...(fileUri ? [fileUri] : [])];
}

function kindProblems(kind, entries) {
  switch (kind) {
    case 'probe-reviewer':
      return probeProblems(entries, true);
    case 'probe-manager':
      return probeProblems(entries, false);
    case 'code-reviewer':
      return codeReviewerProblems(entries);
    case 'nested':
      return [
        ...(toolResults(entries).some((message) => message.isError === true) ? [] : ['no failed tool call']),
        ...findProblems(entries),
      ];
    case 'failed-request': {
      const replies = messages(entries).filter((message) => message.role === 'assistant');
      const requests = replies.map(({ provider, model, stopReason }) => `${provider}/${model} ${stopReason}`);
      const fallbacks = entries
        .filter((entry) => entry.type === 'model_change' && entry.role === 'fallback')
        .map((entry) => entry.model);
      const last = replies.at(-1);
      const text = objects(last?.content).some((part) => part.type === 'text' && typeof part.text === 'string' && part.text !== '');
      return [
        ...sequenceProblems('assistant messages', requests, FAILED_REQUESTS),
        ...(text ? [] : [`no text in the last assistant message`]),
        ...sequenceProblems('fallback models', fallbacks, FALLBACKS),
      ];
    }
    case 'main-session':
      return [
        ...(messages(entries).filter((message) => message.role === 'user').length === 2 ? [] : ['not two user messages']),
        ...(usages(entries, 'task-label').length ? [] : ['no task-label model_usage record']),
        ...findProblems(entries),
      ];
    default:
      throw new Error(`fixture-records.mjs: no fixture kind ${kind}`);
  }
}

/** The records of the JSONL text `text`. */
export const jsonlRecords = (text) =>
  text
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));

/**
 * The path problems of the redacted fixture text `text`, a JSONL text, with its parsed records `records`: a home folder
 * that redact.mjs did not move (`/home/` or `/Users/`), and a path under FIXTURE_HOME that is not FIXTURE_CHECKOUT or
 * FIXTURE_SCRATCH or under one of them. Each key and string, after singleSlashes, is read by the rule of its source
 * (see PATH_KEYS) and by the residual rule (see anyFolderPattern): FIXTURE_HOME anywhere, where the next component,
 * its name characters without a trailing `.`, is not `checkout` or `scratch`. A problem names FIXTURE_HOME and the
 * next component. An empty list when it has none.
 */
export function pathRootProblems(text, records = jsonlRecords(text)) {
  const problems = [];
  if (/\/home\/|\/Users\//.test(text)) problems.push('a home folder that redact.mjs did not move');
  const fixed = [FIXTURE_CHECKOUT, FIXTURE_SCRATCH];
  const fixedNames = fixed.map((folder) => folder.slice(FIXTURE_HOME.length + 1));
  const others = new Set();
  const completePath = (target) => {
    if (completePathFolder(target, [FIXTURE_HOME]) === undefined || completePathFolder(target, fixed) !== undefined) return;
    const rest = target.slice(FIXTURE_HOME.length);
    others.add(`${FIXTURE_HOME}${rest === '' ? '' : `/${rest.slice(1).split('/')[0]}`}`);
  };
  // In other text, FIXTURE_HOME and its next component, which ends at `/` or PATH_END.
  const prose = new RegExp(
    `(?<!${PATH_CHAR}|/)${escapeRegExp(FIXTURE_HOME)}(?:/([^/]*?))?(?=/|${PATH_END})`,
    'g',
  );
  const otherText = (part) => {
    for (const [found, component] of part.matchAll(prose)) {
      if (!fixed.includes(found)) others.add(component === undefined ? FIXTURE_HOME : `${FIXTURE_HOME}/${component}`);
    }
    return part;
  };
  const home = anyFolderPattern([FIXTURE_HOME]);
  const residual = (string) => {
    for (const { index } of string.matchAll(home)) {
      const component = NEXT_COMPONENT.exec(string.slice(index + FIXTURE_HOME.length))?.[1].replace(/\.+$/, '');
      if (!fixedNames.includes(component)) others.add(component === undefined ? FIXTURE_HOME : `${FIXTURE_HOME}/${component}`);
    }
  };
  for (const record of records) {
    visitStrings(record, (original, complete) => {
      const string = singleSlashes(original);
      if (complete) completePath(string);
      else mapOtherText(string, { prose: otherText, quoted: (found) => (completePath(found), found) });
      residual(string);
    });
  }
  if (others.size) problems.push(`the paths under ${[...others].join(', ')}, not the checkout or the scratch root`);
  return problems;
}
