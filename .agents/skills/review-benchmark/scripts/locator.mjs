// The locator grammar of the benchmark, one for the draw (escapes.mjs) and for scoring (score.mjs): the code spans of a
// line, the field separators outside them, the path grammar that reads one file with its line range, and the one
// reader of a locator (`readLocator`) whose files scoring pairs and the draw keys. It imports nothing, so the draw code
// and a copy of the scoring scripts carry it whole.

// The backtick runs of a line, in order, with their start, their length, and whether an odd number of backslashes right
// before the run escapes its first tick. Each character is read once.
function backtickRuns(text) {
  const runs = [];
  let slashes = 0;
  for (let i = 0; i < text.length; ) {
    if (text[i] !== '`') {
      slashes = text[i] === '\\' ? slashes + 1 : 0;
      i += 1;
      continue;
    }
    let end = i;
    while (text[end] === '`') end += 1;
    runs.push({ start: i, length: end - i, escaped: slashes % 2 === 1 });
    slashes = 0;
    i = end;
  }
  return runs;
}

// The code spans of a line, as in CommonMark: a run opens a span with the ticks that no backslash escapes, and the next
// run of the same length closes it; a backslash inside a span is literal. One pass over the runs, with one cursor into
// the runs of each length, finds every span.
export function codeSpans(text) {
  const runs = backtickRuns(text);
  const byLength = new Map();
  runs.forEach((run, index) => {
    if (!byLength.has(run.length)) byLength.set(run.length, []);
    byLength.get(run.length).push(index);
  });
  const cursors = new Map();
  const spans = [];
  for (let index = 0; index < runs.length; ) {
    const run = runs[index];
    const length = run.escaped ? run.length - 1 : run.length;
    const closers = byLength.get(length) ?? [];
    let cursor = cursors.get(length) ?? 0;
    while (cursor < closers.length && closers[cursor] <= index) cursor += 1;
    cursors.set(length, cursor);
    if (length === 0 || cursor === closers.length) {
      index += 1;
      continue;
    }
    const close = runs[closers[cursor]];
    const start = run.start + run.length - length;
    spans.push({ start, end: close.start + close.length, text: text.slice(start + length, close.start) });
    index = closers[cursor] + 1;
  }
  return spans;
}

// The separators of a line that stand outside its code spans, in order: where a finding line splits into fields. A
// separator is a dash with white space around it, so `plan-reviewer` and `12-30` stay whole, and `Research, `A - B``
// keeps its dash; it starts at the start of its run of white space, so each run is tried once.
export function fieldSeparators(text) {
  const spans = codeSpans(text);
  const separators = [];
  let span = 0;
  for (const match of text.matchAll(/(?<!\s)\s+[-–—]\s+/g)) {
    while (span < spans.length && spans[span].end <= match.index) span += 1;
    if (span < spans.length && spans[span].start < match.index + match[0].length) continue;
    separators.push({ index: match.index, length: match[0].length });
  }
  return separators;
}

// The [start, end) ranges of the items of a locator: the text between the commas and semicolons that stand outside the
// code spans `spans` of `text`.
function locatorItems(text, spans = codeSpans(text)) {
  const items = [];
  let start = 0;
  let span = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] !== ',' && text[i] !== ';') continue;
    while (span < spans.length && spans[span].end <= i) span += 1;
    if (span < spans.length && spans[span].start <= i) continue;
    items.push([start, i]);
    start = i + 1;
  }
  items.push([start, text.length]);
  return items;
}

// `text` without a matching `**`, `*`, or `_` at both ends, such as the bold around `` **`src/a.ts`** ``.
function unwrapMarks(text) {
  return /^(\*\*|\*|_)(?=\S)([\s\S]*\S)\1$/.exec(text)?.[2] ?? text;
}

// `path`, `path:12`, `path:12-30`, `path:12:5`, `path#L12`, and `path#L12-L30`.
const LOCATION = /^(.*?)(?:(?::|#L)(\d+)(?:[-–]L?(\d+))?(?::\d+)?)?$/;

// A path as the benchmark compares it: without a leading `./` or a trailing `/`, and relative to the snapshot folder.
export function normalizeFile(value) {
  let file = value.replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
  const snapshot = file.lastIndexOf('/snapshot/');
  if (file.startsWith('/') && snapshot !== -1) file = file.slice(snapshot + '/snapshot/'.length);
  return file;
}

// A path with a folder, or a root file name with an extension, such as `.env`, `a.test.ts`, or, quoted, `A - B.ts`,
// `src/cache*.ts`, or `cache.ts*`: a quoted path can hold spaces and literal stars.
function isFilePath(value, quoted) {
  if (!(quoted ? /^[\w@.+~/ *-]+$/ : /^[\w@.+~/-]+$/).test(value) || /^[\d.]+$/.test(value)) return false;
  const base = value.split('/').filter(Boolean).at(-1) ?? '';
  if (value.includes('/')) return base !== '';
  return (quoted ? /^[\w@+~ .*-]*\.[A-Za-z][\w*-]*$/ : /^[\w@+~.-]*\.[A-Za-z][\w-]*$/).test(base);
}

// The file and line range that `token` names whole, or undefined when it names no file, also when `LOCATION` does not
// match it (a line separator inside it). A quoted token, the text of a code span or one word of it, can hold spaces and
// literal stars.
export function pathLocation(token, quoted = false) {
  if (!token || token.includes('://')) return undefined;
  const match = LOCATION.exec(token);
  if (!match) return undefined;
  const [, candidate, start, end] = match;
  const file = normalizeFile(candidate);
  if (!isFilePath(file, quoted)) return undefined;
  const startLine = start === undefined ? null : Number(start);
  return { file, start: startLine, end: end === undefined ? startLine : Number(end) };
}

// The text of the code span that is all of `item`, or undefined.
function wholeSpan(item) {
  const spans = codeSpans(item);
  return spans.length === 1 && spans[0].start === 0 && spans[0].end === item.length ? spans[0].text : undefined;
}

// A path word, without the quotes and punctuation around it. In prose (`prose`), emphasis goes too: the reviewer output
// uses `**`, and an underscore pair goes only when both ends wrap a path, so `_src/cache_key.ts_` gives
// `src/cache_key.ts`, while `_config.ts`, `src/stamp_`, and `__init__.py` keep theirs. A word of a code span keeps its
// `*` and `_` and reads as a quoted path, so `_cache.ts_` and `src/cache*.ts` are files.
const PROSE_EDGES = [/^[`'"<*]+/, /[`'".:>*!?]+$/];
const CODE_EDGES = [/^[`'"<]+/, /[`'".:>!?]+$/];
function wordFile(raw, prose) {
  if (!prose) return pathLocation(raw.replace(CODE_EDGES[0], '').replace(CODE_EDGES[1], ''), true);
  const token = raw.replace(PROSE_EDGES[0], '').replace(PROSE_EDGES[1], '');
  const inner = unwrapMarks(token);
  return (inner !== token && pathLocation(inner)) || pathLocation(token);
}

// A word that names no file, as the draw folds it: without backticks, `*`, `_`, and its final periods.
function foldWord(raw) {
  const word = raw.replace(/[`*_]+/g, '');
  let end = word.length;
  while (end > 0 && word[end - 1] === '.') end -= 1;
  return word.slice(0, end);
}

// What scoring reads from a locator: `files`, every file with its line range, and `words`, the other words, folded
// (`foldWord`). In an explicit locator field (`field`), an item, the text between commas and semicolons outside code
// spans, that is one code span, also inside emphasis, whose text without its padding the path grammar reads as one path
// is one file, also when the path holds spaces. Other text, and all of a continuation line, is read word by word, the
// prose and the text of each code span apart: `cat src/b.ts` gives `src/b.ts`, and `src/b.ts` followed by `!` gives
// `src/b.ts`. Scoring (`parseLocator`) and the draw key of escapes.mjs read locators only through this function.
export function readLocator(locator, field = true) {
  const text = String(locator ?? '');
  const files = new Map();
  const words = [];
  const add = (found) => files.set(`${found.file}:${found.start}:${found.end}`, found);
  const addWords = (part, prose = true) => {
    for (const raw of part.split(/[\s,;()[\]]+/)) {
      const found = wordFile(raw, prose);
      const word = found ? '' : foldWord(raw);
      if (found) add(found);
      else if (word) words.push(word);
    }
  };
  const spans = codeSpans(text);
  let span = 0;
  const read = (start, end) => {
    let last = start;
    for (; span < spans.length && spans[span].end <= end; span += 1) {
      addWords(text.slice(last, spans[span].start));
      addWords(spans[span].text, false);
      last = spans[span].end;
    }
    addWords(text.slice(last, end));
  };
  if (!field) read(0, text.length);
  else {
    for (const [start, end] of locatorItems(text, spans)) {
      const found = pathLocation(wholeSpan(unwrapMarks(text.slice(start, end).trim()))?.trim(), true);
      if (found === undefined) read(start, end);
      else {
        add(found);
        while (span < spans.length && spans[span].end <= end) span += 1;
      }
    }
  }
  return { files: [...files.values()], words };
}

// Every file of a locator with its line range (`readLocator`); a locator without a file, such as a plan section, gives
// none.
export const parseLocator = (locator, field = true) => readLocator(locator, field).files;
