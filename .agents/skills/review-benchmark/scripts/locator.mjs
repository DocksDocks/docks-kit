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

// The first `separators` fields of a finding line and the rest. A separator inside a code span, such as the dash of
// `A - B`, is part of its field (`fieldSeparators`).
export function splitFields(text, separators) {
  const fields = [];
  let start = 0;
  for (const { index, length } of fieldSeparators(text).slice(0, separators)) {
    fields.push(text.slice(start, index).trim());
    start = index + length;
  }
  fields.push(text.slice(start).trim());
  return fields;
}

// A code finding line: a `-`, `*`, or `+` bullet, also indented, then the severity in brackets, also in bold, then
// text with a character other than white space and `*`, so a bare `- [HIGH]` or `- **[LOW]**` is no finding. Scoring
// and the draw recognize code findings only through this function; `rest` is the text after the severity.
const CODE_FINDING = /^\s*[-*+]\s+(?:\*\*)?\[(critical|high|medium|low)\](?:\*\*)?\s*(.*)$/i;
export function codeFindingLine(line) {
  const match = CODE_FINDING.exec(line);
  return match && /[^\s*]/.test(match[2]) ? { severity: match[1].toUpperCase(), rest: match[2] } : undefined;
}

// The category, the locator, and the text of a code finding, `rest` being its line after the severity:
// `Category - locator - defect`, with any dash glyph as the separator and the category in any marks, such as
// `**Bug** – src/a.ts:9 – ...`. Two fields whose second names no file are a category and a text. Scoring and the draw
// read code findings only through this function.
export function codeFindingFields(rest) {
  const fields = splitFields(rest, 2);
  let [category, locator, text] = fields;
  if (fields.length === 1) [category, locator, text] = ['', '', fields[0]];
  if (fields.length === 2 && parseLocator(locator).length === 0) [locator, text] = ['', locator];
  return { category: category.replace(/[*`]/g, '').trim(), locator, text: text ?? '' };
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

// `text` without every matched emphasis around all of it: `*`, `**`, `***`, `_`, `__`, or `___` at both ends, also
// nested, such as `***x***` or `**_x_**`. Marks inside the text, also in code spans, stay.
function unwrapEmphasis(text) {
  let inner = text;
  for (let match; (match = /^(\*{1,3}|_{1,3})(?=\S)([\s\S]*\S)\1$/.exec(inner)); ) inner = match[2];
  return inner;
}

// `text` without one pair of parentheses or square brackets around all of it, such as `` (`src/A - B.ts:9`) ``.
function unwrapBrackets(text) {
  const pair = text[0] === '(' ? ')' : text[0] === '[' ? ']' : '';
  return pair && text.length > 1 && text.at(-1) === pair ? text.slice(1, -1).trim() : text;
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
// `src/cache*.ts`, `cache.ts*`, or `cache.*ts`: a quoted path can hold spaces and literal stars.
function isFilePath(value, quoted) {
  if (!(quoted ? /^[\w@.+~/ *-]+$/ : /^[\w@.+~/-]+$/).test(value) || /^[\d.]+$/.test(value)) return false;
  const base = value.split('/').filter(Boolean).at(-1) ?? '';
  if (value.includes('/')) return base !== '';
  return (quoted ? /^[\w@+~ .*-]*\.\**[A-Za-z][\w*-]*$/ : /^[\w@+~.-]*\.[A-Za-z][\w-]*$/).test(base);
}

// The file and line range that `token` names whole, or undefined when it names no file, also when `LOCATION` does not
// match it (a line separator inside it). A quoted token, the text of a code span or one word of it, can hold spaces and
// literal stars.
function pathLocation(token, quoted = false) {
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

// `word` without the characters of `head` at its start and of `tail` at its end; each end is read once.
function trimEdges(word, head, tail) {
  let start = 0;
  while (start < word.length && head.includes(word[start])) start += 1;
  let end = word.length;
  while (end > start && tail.includes(word[end - 1])) end -= 1;
  return word.slice(start, end);
}

// A path word, without the quotes and punctuation around it. In prose (`prose`), emphasis goes too: the reviewer output
// uses `**`, and an underscore pair goes only when both ends wrap a path, so `_src/cache_key.ts_` gives
// `src/cache_key.ts`, while `_config.ts`, `src/stamp_`, and `__init__.py` keep theirs. A word of a code span keeps its
// `*` and `_` and reads as a quoted path, so `_cache.ts_` and `src/cache*.ts` are files.
const PROSE_EDGES = ['`\'"<*', '`\'".:>*!?'];
const CODE_EDGES = ['`\'"<', '`\'".:>!?'];
function wordFile(raw, prose) {
  if (!prose) return pathLocation(trimEdges(raw, ...CODE_EDGES), true);
  const token = trimEdges(raw, ...PROSE_EDGES);
  const inner = unwrapMarks(token);
  return (inner !== token && pathLocation(inner)) || pathLocation(token);
}

// A word that names no file, as the draw folds it, in one fold: without backticks, `*`, and `_` first, then without the
// quotes and punctuation that a path word loses (`PROSE_EDGES`), so `context.` and `_context._` fold alike, and `!` or
// `!_` after a quoted path is no word.
function foldWord(raw) {
  return trimEdges(raw.replace(/[`*_]+/g, ''), ...PROSE_EDGES);
}

// The white space and the punctuation of the emphasis rules of CommonMark.
const SPACE = /\s/;
const PUNCTUATION = /[\p{P}\p{S}]/u;

// The emphasis pairs of the delimiter runs `runs`, in order, by the delimiter processing of CommonMark: each closing run
// closes the nearest open run of its mark that the rule of 3 allows, two characters at a time when both runs have two
// left, else one, so a run splits between pairs and one closing run can close several openers, as `***` closes both
// `*` and `**` in `**a *b***`. The runs between a pair stop being delimiters. Returns a map from the first character of
// each opening part to the number of its characters (`use`) and the end of the closing part (`end`).
function emphasisPairs(runs) {
  const pairs = new Map();
  runs.forEach((run, index) => {
    run.prev = runs[index - 1] ?? null;
    run.next = runs[index + 1] ?? null;
  });
  const remove = (run) => {
    if (run.prev) run.prev.next = run.next;
    if (run.next) run.next.prev = run.prev;
  };
  // The run below which no opener can match a closer of the same kind, so each search starts where the last one ended.
  const bottoms = new Map();
  for (let closer = runs[0] ?? null; closer; ) {
    if (!closer.closes) {
      closer = closer.next;
      continue;
    }
    const kind = `${closer.mark}${closer.opens}${closer.length % 3}`;
    const bottom = bottoms.get(kind);
    let opener = closer.prev;
    for (; opener && opener !== bottom; opener = opener.prev) {
      if (opener.mark !== closer.mark || !opener.opens) continue;
      const sum = opener.length + closer.length;
      const ruleOf3 = (opener.closes || closer.opens) && sum % 3 === 0;
      if (!ruleOf3 || (opener.length % 3 === 0 && closer.length % 3 === 0)) break;
    }
    if (opener && opener !== bottom) {
      const use = opener.left >= 2 && closer.left >= 2 ? 2 : 1;
      opener.left -= use;
      closer.from += use;
      closer.left -= use;
      pairs.set(opener.start + opener.left, { use, end: closer.from });
      opener.next = closer;
      closer.prev = opener;
      if (opener.left === 0) remove(opener);
      if (closer.left === 0) {
        remove(closer);
        closer = closer.next;
      }
    } else {
      bottoms.set(kind, closer.prev);
      const next = closer.next;
      if (!closer.opens) remove(closer);
      closer = next;
    }
  }
  return pairs;
}

// The wrappers of `text` outside its code spans, from one pass: `brackets` maps each `(` or `[` to the closer that
// matches it, and `emphasis` holds the pairs of the `*` and `_` runs (`emphasisPairs`). A run opens or closes by the
// flanking rules of CommonMark, so the `_` inside `cache_key` neither opens nor closes, and in `**a**, **b**` the
// first run closes after `a`. A character after an odd number of backslashes is literal, as a CommonMark backslash
// escape, so the `\*` of `note\***` is no part of the closing `**`.
function wrapperPairs(text) {
  const brackets = new Map();
  const openBrackets = { '(': [], '[': [] };
  const runs = [];
  const spans = codeSpans(text);
  let span = 0;
  let slashes = 0;
  for (let i = 0; i < text.length; ) {
    if (span < spans.length && spans[span].start === i) {
      i = spans[span].end;
      span += 1;
      slashes = 0;
      continue;
    }
    const mark = text[i];
    const escaped = slashes % 2 === 1;
    slashes = mark === '\\' ? slashes + 1 : 0;
    if (escaped) {
      i += 1;
      continue;
    }
    if (mark === '(' || mark === '[') openBrackets[mark].push(i);
    else if (mark === ')' || mark === ']') {
      const open = openBrackets[mark === ')' ? '(' : '['].pop();
      if (open !== undefined) brackets.set(open, i);
    } else if (mark === '*' || mark === '_') {
      let end = i;
      while (text[end] === mark) end += 1;
      const before = text[i - 1] ?? ' ';
      const after = text[end] ?? ' ';
      const punctBefore = PUNCTUATION.test(before);
      const punctAfter = PUNCTUATION.test(after);
      const left = !SPACE.test(after) && (!punctAfter || SPACE.test(before) || punctBefore);
      const right = !SPACE.test(before) && (!punctBefore || SPACE.test(after) || punctAfter);
      const opens = mark === '*' ? left : left && (!right || punctBefore);
      const closes = mark === '*' ? right : right && (!left || punctAfter);
      if (opens || closes)
        runs.push({ mark, start: i, length: end - i, left: end - i, from: i, opens, closes });
      i = end;
      continue;
    }
    i += 1;
  }
  return { brackets, emphasis: emphasisPairs(runs) };
}

// `text` without every emphasis and balanced bracket pair that encloses all of it, in any order and nesting, such as
// `` __`A - B.ts:9`, `C - D.ts:10`__ ``, `` (**`src/A - B.ts:9`, `src/C - D.ts:10`**) ``,
// `` __(`src/A - B.ts:9`, src/cache_key.ts:10)__ ``, `` **`src/A - B.ts:9`, *src/cache_key.ts:10*** ``, or
// `` ***`src/A - B.ts:9`**, `src/C - D.ts:10`* ``: the pairs come from one pass (`wrapperPairs`), and each wrapper is
// peeled by offset, the characters of its own pair only. Separately emphasized items, marks inside a word or a code
// span stay; without such a wrapper, `text` stays as it is.
function unwrapList(text) {
  const { brackets, emphasis } = wrapperPairs(text);
  let start = 0;
  let end = text.length;
  const trim = () => {
    while (start < end && SPACE.test(text[start])) start += 1;
    while (end > start && SPACE.test(text[end - 1])) end -= 1;
  };
  trim();
  let unwrapped = false;
  for (;;) {
    const pair = emphasis.get(start);
    if (brackets.get(start) === end - 1) {
      start += 1;
      end -= 1;
    } else if (pair?.end === end) {
      start += pair.use;
      end -= pair.use;
    } else break;
    unwrapped = true;
    trim();
  }
  return unwrapped ? text.slice(start, end) : text;
}

// What scoring reads from a locator: `files`, every file with its line range, and `words`, the other words, folded
// (`foldWord`). An explicit locator field (`field`) first loses a balanced wrapper around all of it (`unwrapList`).
// There an item, the text between commas and semicolons outside code spans, that is one code span, also inside
// emphasis or brackets, whose text without its padding the path grammar reads as one path is one file, also when the
// path holds spaces; an item without a code span that loses such a wrapper, such as `__src/cache.ts:10__` or
// `**src/cache.ts.**`, is one file when it reads as one unquoted path word (`wordFile`), with the prose punctuation
// trimmed as for a plain word. Other text, and all of a continuation line, is read word by
// word, the prose and the text of each code span apart: `cat src/b.ts` gives `src/b.ts`, and `src/b.ts` followed by
// `!` gives `src/b.ts`. Scoring (`parseLocator`) and the draw key of escapes.mjs read locators only through this
// function.
export function readLocator(locator, field = true) {
  const text = field ? unwrapList(String(locator ?? '')) : String(locator ?? '');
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
      const raw = text.slice(start, end).trim();
      const item = unwrapEmphasis(unwrapBrackets(unwrapEmphasis(raw)));
      const whole = wholeSpan(item);
      const found =
        whole === undefined ? (item !== raw ? wordFile(item, true) : undefined) : pathLocation(whole.trim(), true);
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
