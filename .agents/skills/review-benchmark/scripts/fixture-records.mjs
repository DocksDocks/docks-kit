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
// The kind of each fixture file, relative to tests/fixtures/omp/.
export const FIXTURE_KINDS = {
  'CodeReviewFixture.jsonl': 'code-reviewer',
  'FailProbe.jsonl': 'failed-request',
  'PinRaise194/PinRaise194.NestedFixtureScout.jsonl': 'nested',
  'ProbeC1LowR1Full.jsonl': 'probe',
  'ProbeC1LowR1Manager1.jsonl': 'probe',
  'main-session.jsonl': 'main-session',
};
// The fixed roots of redact.mjs: the fake home folder, and under it the checkout and the scratch root of a capture.
export const FIXTURE_HOME = '/fixture-home';
export const FIXTURE_CHECKOUT = `${FIXTURE_HOME}/checkout`;
export const FIXTURE_SCRATCH = `${FIXTURE_HOME}/scratch`;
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

// The problems of the read results of the code reviewer: each skill:// read has a result that is not an error, a read
// of WIDE_FILE records the column cut, the read of LONG_FILE records a cut at the byte limit (`truncatedBy: "bytes"`),
// and the read of END_FILE records a cut; each cut has a shown range. The read call that the byte-cut result answers
// (matched by call id) has an `arguments.path` under FIXTURE_SCRATCH whose file part, before a `:` line selector, is
// LONG_FILE; this holds for a redacted transcript, whose paths are under the fixed roots.
function codeReviewerProblems(entries) {
  const problems = [];
  const calls = toolCalls(entries);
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
// read call (the reviewer reads the skill of its plugin root, the manager reads nothing).
function probeProblems(entries) {
  const reply = lastReply(entries);
  return [
    ...(reply?.length === 1 && reply[0] === PROBE_REPLY ? [] : [`no reply \`${PROBE_REPLY}\``]),
    ...toolCalls(entries)
      .filter((part) => part.name === 'read')
      .filter((part) => !String(part.arguments?.path ?? '').startsWith(`${FIXTURE_CHECKOUT}/`))
      .map((part) => `a read call ${part.id} without a path under ${FIXTURE_CHECKOUT}/`),
  ];
}

// The problem of the list `actual` of the records `what`: none when it equals `expected`.
const sequenceProblems = (what, actual, expected) =>
  actual.join('\n') === expected.join('\n')
    ? []
    : [`not the ${what} ${expected.join(', ')} (it has ${actual.join(', ') || 'none'})`];

/**
 * The records that the transcript records `entries` of the fixture kind `kind` miss, as a list of problems; an empty
 * list when it has each record of its kind. The kinds are `probe`, `code-reviewer`, `nested`, `failed-request`, and
 * `main-session`.
 */
export function recordProblems(kind, entries) {
  switch (kind) {
    case 'probe':
      return probeProblems(entries);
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
 * The path problems of the redacted fixture text `text`: a home folder that redact.mjs did not move (`/home/` or
 * `/Users/`), and a path under FIXTURE_HOME that is not under FIXTURE_CHECKOUT or FIXTURE_SCRATCH. An empty list when
 * it has none.
 */
export function pathRootProblems(text) {
  const problems = [];
  if (/\/home\/|\/Users\//.test(text)) problems.push('a home folder that redact.mjs did not move');
  const roots = new Set();
  for (const [found] of text.matchAll(/\/fixture-home(\/[^/"`\s\\]*)?/g)) {
    if (found !== FIXTURE_CHECKOUT && found !== FIXTURE_SCRATCH) roots.add(found);
  }
  if (roots.size) problems.push(`the paths under ${[...roots].join(', ')}, not the checkout or the scratch root`);
  return problems;
}
