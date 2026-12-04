// The locator grammar of the benchmark, one for the draw (escapes.mjs) and for scoring (score.mjs): the code spans of a
// line, the field separators outside them, the items of a locator, whole-item emphasis, and the path grammar that reads
// one file with its line range. It imports nothing, so the draw code and a copy of the scoring scripts carry it whole.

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
// code spans `spans` of `text`. The draw keys and the scored files of a locator read the same items.
export function locatorItems(text, spans = codeSpans(text)) {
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

// `text` without a `**`, `*`, or `_` pair that wraps all of it as one emphasis: the opening mark has no white space after
// it, the closing mark has no white space and no escaping backslash before it, and no unescaped mark of the same
// character outside code spans stands between them, so the opener pairs with the closer. `*D4\*` and `*D4* and *D5*`
// stay as they are; `**`src/*/a.ts`**` gives its code span.
export function unwrapEmphasis(text) {
  const match = /^(\*\*|\*|_)(?=\S)([\s\S]*\S)\1$/.exec(text);
  if (!match) return text;
  const [, marks, inner] = match;
  const spans = codeSpans(inner);
  let span = 0;
  let slashes = 0;
  for (let i = 0; i < inner.length; i += 1) {
    if (span < spans.length && spans[span].start === i) {
      i = spans[span].end - 1;
      span += 1;
      slashes = 0;
      continue;
    }
    if (inner[i] === marks[0] && slashes % 2 === 0) return text;
    slashes = inner[i] === '\\' ? slashes + 1 : 0;
  }
  return slashes % 2 === 0 ? inner : text;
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

// A path with a folder, or a root file name with an extension, such as `.env`, `a.test.ts`, or, quoted, `A - B.ts`.
function isFilePath(value, quoted) {
  if (!(quoted ? /^[\w@.+~/ -]+$/ : /^[\w@.+~/-]+$/).test(value) || /^[\d.]+$/.test(value)) return false;
  const base = value.split('/').filter(Boolean).at(-1) ?? '';
  if (value.includes('/')) return base !== '';
  return (quoted ? /^[\w@+~ .-]*\.[A-Za-z][\w-]*$/ : /^[\w@+~.-]*\.[A-Za-z][\w-]*$/).test(base);
}

// The file and line range that `token` names whole, or undefined when it names no file. A quoted token, the text of a
// code span, can hold spaces.
export function pathLocation(token, quoted = false) {
  if (!token || token.includes('://')) return undefined;
  const [, candidate, start, end] = LOCATION.exec(token);
  const file = normalizeFile(candidate);
  if (!isFilePath(file, quoted)) return undefined;
  const startLine = start === undefined ? null : Number(start);
  return { file, start: startLine, end: end === undefined ? startLine : Number(end) };
}

// The text of the code span that is all of `item`, or undefined.
export function wholeSpan(item) {
  const spans = codeSpans(item);
  return spans.length === 1 && spans[0].start === 0 && spans[0].end === item.length ? spans[0].text : undefined;
}

// The text of the code span that is all of `item` when it reads, also without its backticks, as one path with its
// range: the unquoted grammar takes no white space, so `src/a.ts:9` matches its quoted form, while `src/a.ts src/b.ts`,
// several paths unquoted, and a padded span keep their backticks. Otherwise undefined.
export function quotedPath(item) {
  const text = wholeSpan(item);
  return text !== undefined && pathLocation(text) ? text : undefined;
}
