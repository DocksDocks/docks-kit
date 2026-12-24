// The omp transcript fixtures of tests/fixtures/omp/ are real transcripts of the omp releases that SoT/toolchain.json
// pins, written by the release binary against the local fake model of scripts/capture.mjs (provider `capture`, no
// service tier) and redacted with scripts/redact.mjs. The tests read them with the transcript readers of score.mjs, so
// an omp release that moves a record or a field that score.mjs reads fails here, and a raised omp `verified` pin fails
// until the fixtures are captured again with that release:
// - ProbeC1LowR1Full.jsonl and ProbeC1LowR1Manager1.jsonl: the reviewer and the manager of a probe run (`prepare.mjs
//   probe`) with agents of `prepare.mjs agents` (frontmatter model and effort);
// - CodeReviewFixture.jsonl: a code-reviewer task agent with reads of skill:// URIs, of a local path with a column
//   cut, of a range that stopped at the byte limit, and of a file that stopped at the line limit; omp 19.4
//   pages a file read at a line boundary, so no read of it has a middle cut;
// - PinRaise194/PinRaise194.NestedFixtureScout.jsonl: a nested dispatch with a failed tool call and `model_usage`
//   side calls of `find`;
// - FailProbe.jsonl: an agent pinned to capture/fail-a whose pinned requests failed (`stopReason: "error"`): the
//   provider refused the model with HTTP 400, omp wrote a retry-fallback model_change to capture/fail-b, whose request
//   failed too, and then a second one to capture/ok, which served the reply;
// - main-session.jsonl: a whole main session of `omp -p` with two prompts (two user messages), one `task` dispatch
//   whose label is a `model_usage` side call, and one `find` call whose judge requests wrote `model_usage` side-call
//   records, the session that dispatched FailProbe.jsonl.
// The synthetic test 'a failed request without a served tier stays out of the model and tier checks and keeps its
// time' adds the case that the failed-request fixture does not show: a message that stopped on an error with a
// served tier. The synthetic test 'transcripts counts the head and tail of a middle cut as read and not the lines
// between' adds the middle cut of a read result (`headRange` and `tailRange`), which omp 19.4 does not write for a
// file read but score.mjs still reads. Each fixture also passes the record check of its kind in
// scripts/fixture-records.mjs, which capture.mjs runs before it writes a transcript.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'vitest';
import { belowFloor } from '../../../../cli/src/toolchain/toolchain.ts';
import { RUNTIME_VERSION_PATH } from '../scripts/omp.mjs';
import * as prepare from '../scripts/prepare.mjs';
import {
  checkTranscriptShape,
  dispatchName,
  fixerReplies,
  parseTranscript,
  pickTranscript,
  scoreRuns,
  transcriptEntries,
  transcriptFacts,
  transcriptsCommand,
  transcriptSession,
} from '../scripts/score.mjs';
import {
  FIXTURE_CHECKOUT,
  FIXTURE_KINDS,
  FIXTURE_SCRATCH,
  pathRootProblems,
  recordProblems,
} from '../scripts/fixture-records.mjs';
import {
  CODE_KNOWN,
  CONFIGS,
  judgedArm,
  put,
  readJson,
  REPO_ROOT,
  scratch,
  toolTranscript,
  transcriptEntry,
  VERIFIED_OMP,
} from './helpers.mjs';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'omp');
// The fixed roots of scripts/redact.mjs (scripts/fixture-records.mjs): the checkout and the scratch root of the
// capture, with the project in the scratch root.
const CHECKOUT = FIXTURE_CHECKOUT;
const ROOT = FIXTURE_SCRATCH;
const PROJECT = `${ROOT}/project`;
// The plugin root of the probe agents: `prepare.mjs agents` ran with the checkout that the capture read.
const PROBE_PLUGIN = `${CHECKOUT}/SoT/.omp/plugin`;
// The models of the fake provider of scripts/capture.mjs.
const REVIEW = 'capture/review';
const MANAGER = 'capture/manager';
const REVIEWER = 'capture/reviewer';
const SCOUT = 'capture/scout';
const MAIN = 'capture/main';
const TINY = 'capture/tiny';
const JUDGE = 'capture/judge';
const FAIL_A = 'capture/fail-a';
const FAIL_B = 'capture/fail-b';
const OK = 'capture/ok';

// The problem of a probe reviewer transcript without a successful read of the skill of its plugin root.
const SKILL_READ_PROBLEM =
  'no successful read call of /fixture-home/checkout/SoT/.omp/plugin/skills/code-reviewer/SKILL.md';

// Each fixture file, relative to FIXTURES.
const fixtureFiles = () =>
  fs
    .readdirSync(FIXTURES, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.jsonl'))
    .sort();
const fixtureText = (file) => fs.readFileSync(path.join(FIXTURES, file), 'utf8');
const records = (text) =>
  text
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
// The sum of `usage.totalTokens` of the assistant messages of `model`, as omp counts them.
const totalTokens = (text, model) =>
  records(text)
    .filter((entry) => entry.type === 'message' && entry.message.role === 'assistant')
    .filter((entry) => `${entry.message.provider}/${entry.message.model}` === model)
    .reduce((sum, entry) => sum + entry.message.usage.totalTokens, 0);
// The runtime versions of the records of a transcript.
const runtimeVersions = (text) => [
  ...new Set(
    records(text)
      .map((entry) => RUNTIME_VERSION_PATH.reduce((value, key) => value?.[key], entry))
      .filter((version) => typeof version === 'string'),
  ),
];
// The text of the last assistant message with text: the reply of a task agent of omp 19 (task.structured false).
const lastReply = (text) =>
  records(text)
    .filter((entry) => entry.type === 'message' && entry.message.role === 'assistant')
    .map((entry) => entry.message.content.filter((part) => part.type === 'text').map((part) => part.text))
    .filter((texts) => texts.length)
    .at(-1);

test('the fixture folder holds the six redacted omp transcripts and no private path', () => {
  assert.deepEqual(fixtureFiles(), [
    'CodeReviewFixture.jsonl',
    'FailProbe.jsonl',
    'PinRaise194/PinRaise194.NestedFixtureScout.jsonl',
    'ProbeC1LowR1Full.jsonl',
    'ProbeC1LowR1Manager1.jsonl',
    'main-session.jsonl',
  ]);
  for (const file of fixtureFiles()) {
    const text = fixtureText(file);
    // No home folder that redact.mjs did not move, and each path under the fake home folder is under the fixed
    // checkout or scratch root (the path check that capture.mjs runs on its redacted copies).
    assert.deepEqual(pathRootProblems(text), [], `${file} has a path outside the fixed roots`);
    for (const entry of records(text)) {
      assert.equal(typeof entry.type, 'string', `${file} has a record without a type`);
      if (entry.type === 'credential_pin') assert.equal(entry.hash, 'redacted', `${file} keeps a credential hash`);
    }
  }
});

test('the path check names a home folder and a path outside the fixed roots', () => {
  assert.deepEqual(pathRootProblems(`{"cwd":"${PROJECT}","path":"${CHECKOUT}/a"}`), []);
  assert.deepEqual(pathRootProblems('{"cwd":"/home/someone/x"}'), ['a home folder that redact.mjs did not move']);
  assert.deepEqual(pathRootProblems('{"cwd":"/fixture-home/.cache/x","path":"/fixture-home/checkout2/y"}'), [
    'the paths under /fixture-home/.cache, /fixture-home/checkout2, not the checkout or the scratch root',
  ]);
  // A root ends at sentence punctuation in prose, and only there: `:old` continues the folder name of a path.
  assert.deepEqual(pathRootProblems('{"id":"see /fixture-home/checkout."}'), []);
  assert.deepEqual(pathRootProblems('{"path":"/fixture-home/checkout:old/a"}'), [
    'the paths under /fixture-home/checkout:old, not the checkout or the scratch root',
  ]);
  // Each string counts after repeated `/` count as one, and the residual rule reads each whole string with no
  // boundary before FIXTURE_HOME: the second target of a path list, a root after `//`, and a root inside a path.
  const residual = {
    path: '/fixture-home/checkout/a; /fixture-home/x/b',
    cwd: '//fixture-home/y',
    value: '//fixture-home/checkout:old/a',
    id: '/srv/fixture-home/z',
  };
  assert.deepEqual(pathRootProblems(JSON.stringify(residual)), [
    'the paths under /fixture-home/x, /fixture-home/y, /fixture-home/checkout:old, /fixture-home/z, not the checkout or the scratch root',
  ]);
});

test('the path check reads a quoted path with an apostrophe as a complete path', () => {
  assert.deepEqual(pathRootProblems('{"text":"see \\"/fixture-home/checkout\'old/a\\""}'), [
    "the paths under /fixture-home/checkout'old, not the checkout or the scratch root",
  ]);
});

test('each fixture has the records of its kind that capture.mjs checks', () => {
  assert.deepEqual(Object.keys(FIXTURE_KINDS).sort(), fixtureFiles());
  for (const [file, kind] of Object.entries(FIXTURE_KINDS)) {
    assert.deepEqual(recordProblems(kind, records(fixtureText(file))), [], `${file} misses a record of ${kind}`);
  }
});

test('the record check names a missing probe reply, read cut, fallback reply, and second user message', () => {
  const without = (file, drop) => records(fixtureText(file)).filter((entry) => !drop(entry));
  const message = (role, matches = () => true) => (entry) =>
    entry.type === 'message' && entry.message.role === role && matches(entry.message);
  assert.deepEqual(
    recordProblems(FIXTURE_KINDS['ProbeC1LowR1Manager1.jsonl'], without('ProbeC1LowR1Manager1.jsonl', message('assistant'))),
    ['no reply `ready`'],
  );
  assert.deepEqual(
    recordProblems(
      'code-reviewer',
      without('CodeReviewFixture.jsonl', message('toolResult', (result) => result.details?.meta?.truncation?.totalLines === 4000)),
    ),
    ['no truncation record of the read of end.txt'],
  );
  // The cut of long.diff must be at the byte limit; the same cut at the line limit is not the byte cut.
  const lineCut = records(fixtureText('CodeReviewFixture.jsonl')).map((entry) => {
    const truncation = entry.message?.details?.meta?.truncation;
    if (truncation?.totalLines !== 1521) return entry;
    const meta = { ...entry.message.details.meta, truncation: { ...truncation, truncatedBy: 'lines' } };
    return { ...entry, message: { ...entry.message, details: { ...entry.message.details, meta } } };
  });
  assert.deepEqual(recordProblems('code-reviewer', lineCut), [
    'no truncation record at the byte limit of the read of long.diff',
  ]);
  // A copy of the fixture `file` whose read calls that `drop` selects have no path argument.
  const withoutPath = (file, drop) =>
    records(fixtureText(file)).map((entry) => {
      if (entry.message?.role !== 'assistant') return entry;
      const content = entry.message.content.map((part) =>
        part.type === 'toolCall' && drop(String(part.arguments?.path))
          ? { ...part, arguments: { ...part.arguments, path: undefined } }
          : part,
      );
      return { ...entry, message: { ...entry.message, content } };
    });
  // The read call of the byte cut must name long.diff under the scratch root.
  assert.deepEqual(
    recordProblems('code-reviewer', withoutPath('CodeReviewFixture.jsonl', (target) => target.includes('long.diff'))),
    ['no read call of long.diff with a path under /fixture-home/scratch/'],
  );
  // The read call of the probe reviewer must name a path under the checkout.
  assert.deepEqual(
    recordProblems(FIXTURE_KINDS['ProbeC1LowR1Full.jsonl'], withoutPath('ProbeC1LowR1Full.jsonl', (target) => target.endsWith('/SKILL.md'))),
    ['a read call probe-read without a path under /fixture-home/checkout/', SKILL_READ_PROBLEM],
  );
  const failed = recordProblems('failed-request', without('FailProbe.jsonl', message('assistant', (reply) => reply.model === 'ok')));
  assert.equal(
    failed[0],
    `not the assistant messages ${FAIL_A} error, ${FAIL_B} error, ${OK} stop (it has ${FAIL_A} error, ${FAIL_B} error)`,
  );
  // The reply of the last fallback model must be complete and have text.
  const withReply = (change) =>
    records(fixtureText('FailProbe.jsonl')).map((entry) =>
      message('assistant', (reply) => reply.model === 'ok')(entry) ? { ...entry, message: change(entry.message) } : entry,
    );
  assert.deepEqual(recordProblems('failed-request', withReply((reply) => ({ ...reply, stopReason: 'length' }))), [
    `not the assistant messages ${FAIL_A} error, ${FAIL_B} error, ${OK} stop (it has ${FAIL_A} error, ${FAIL_B} error, ${OK} length)`,
  ]);
  assert.deepEqual(recordProblems('failed-request', withReply((reply) => ({ ...reply, content: [] }))), [
    'no text in the last assistant message',
  ]);
  const session = records(fixtureText('main-session.jsonl'));
  const second = session.filter(message('user'))[1];
  assert.deepEqual(
    recordProblems('main-session', session.filter((entry) => entry !== second)),
    ['not two user messages'],
  );
});

test('the record check names a probe reviewer without its skill read and a byte cut whose call is not a read', () => {
  const reviewer = 'ProbeC1LowR1Full.jsonl';
  const manager = 'ProbeC1LowR1Manager1.jsonl';
  const fixture = (file) => records(fixtureText(file));
  // The reviewer without its skill read: neither the call nor the result of probe-read.
  const unread = fixture(reviewer)
    .filter((entry) => entry.message?.toolCallId !== 'probe-read')
    .map((entry) =>
      entry.message?.role === 'assistant'
        ? { ...entry, message: { ...entry.message, content: entry.message.content.filter((part) => part.id !== 'probe-read') } }
        : entry,
    );
  assert.deepEqual(recordProblems(FIXTURE_KINDS[reviewer], unread), [SKILL_READ_PROBLEM]);
  // The skill read failed.
  const failedRead = fixture(reviewer).map((entry) =>
    entry.message?.toolCallId === 'probe-read' ? { ...entry, message: { ...entry.message, isError: true } } : entry,
  );
  assert.deepEqual(recordProblems(FIXTURE_KINDS[reviewer], failedRead), [SKILL_READ_PROBLEM]);
  // The skill read is a call of another tool, with the same path and the same successful result.
  const grepRead = fixture(reviewer).map((entry) =>
    entry.message?.role === 'assistant'
      ? {
          ...entry,
          message: {
            ...entry.message,
            content: entry.message.content.map((part) => (part.id === 'probe-read' ? { ...part, name: 'grep' } : part)),
          },
        }
      : entry,
  );
  assert.deepEqual(recordProblems(FIXTURE_KINDS[reviewer], grepRead), [SKILL_READ_PROBLEM]);
  // The byte cut answers a call that is not a read.
  const grepCut = fixture('CodeReviewFixture.jsonl').map((entry) =>
    entry.message?.role === 'assistant'
      ? {
          ...entry,
          message: {
            ...entry.message,
            content: entry.message.content.map((part) => (part.id === 'long-read' ? { ...part, name: 'grep' } : part)),
          },
        }
      : entry,
  );
  assert.deepEqual(recordProblems('code-reviewer', grepCut), [
    'no read call of long.diff with a path under /fixture-home/scratch/',
  ]);
  // The manager reads nothing and needs no skill read.
  assert.deepEqual(recordProblems(FIXTURE_KINDS[manager], fixture(manager)), []);
});

test('each fixture was written by an omp release that is not below the omp verified pin of SoT/toolchain.json', () => {
  const toolchain = path.join(REPO_ROOT, 'SoT', 'toolchain.json');
  const { verified } = JSON.parse(fs.readFileSync(toolchain, 'utf8')).tools.omp;
  assert.equal(typeof verified, 'string', `${toolchain} has no omp verified pin`);
  for (const file of fixtureFiles()) {
    const versions = runtimeVersions(fixtureText(file));
    assert.equal(versions.length, 1, `fixture ${file} names the omp versions ${versions.join(', ')}, not one`);
    const [version] = versions;
    assert.ok(
      !belowFloor(version, verified),
      `fixture ${file} was written by omp ${version}, below the omp verified pin ${verified} of SoT/toolchain.json: capture it again with omp ${verified} and scripts/redact.mjs`,
    );
  }
});

test('every fixture passes the transcript shape check of score.mjs transcripts', () => {
  for (const file of fixtureFiles()) checkTranscriptShape(transcriptEntries(fixtureText(file), file), file);
});

test('the shape check names a renamed thinking level field and a retyped usage field of a fixture', () => {
  const text = fixtureText('ProbeC1LowR1Full.jsonl');
  const renamed = text.replace('"thinkingLevel":', '"thinkingLevelName":');
  assert.notEqual(renamed, text);
  assert.throws(
    () => checkTranscriptShape(transcriptEntries(renamed, 'renamed.jsonl'), 'renamed.jsonl'),
    /^Error: renamed\.jsonl does not have the transcript shape of scripts\/omp\.mjs: thinking_level_change\.thinkingLevel is missing\./,
  );
  const retyped = text.replace('"usage":{"input":100,"output":10,', '"usage":{"input":100,"output":"10",');
  assert.notEqual(retyped, text);
  assert.throws(
    () => checkTranscriptShape(transcriptEntries(retyped, 'retyped.jsonl'), 'retyped.jsonl'),
    /: assistant\.message\.usage\.output is of type string, not number\./,
  );
  // Records of two omp versions in one transcript stop the check too.
  const mixed = text.replace('"runtime":{"version":"19.8.14"}', '"runtime":{"version":"19.4.2"}');
  assert.throws(
    () => checkTranscriptShape(transcriptEntries(mixed, 'mixed.jsonl'), 'mixed.jsonl'),
    /its records name more than one omp version/,
  );
});

test('the shape check names a missing, retyped, or empty runtime.version of the records that score.mjs reads', () => {
  const text = fixtureText('ProbeC1LowR1Full.jsonl');
  const rewrite = (change) =>
    records(text)
      .map((entry) => JSON.stringify(change(entry)))
      .join('\n');
  const withoutRuntime = rewrite(({ runtime: _runtime, ...entry }) => entry);
  assert.throws(
    () => checkTranscriptShape(transcriptEntries(withoutRuntime, 'unversioned.jsonl'), 'unversioned.jsonl'),
    /: model_change\.runtime\.version is missing; thinking_level_change\.runtime\.version is missing; assistant\.runtime\.version is missing; toolResult\.runtime\.version is missing\./,
  );
  const retyped = rewrite((entry) => (entry.runtime ? { ...entry, runtime: { version: 19 } } : entry));
  assert.throws(
    () => checkTranscriptShape(transcriptEntries(retyped, 'retyped.jsonl'), 'retyped.jsonl'),
    /: model_change\.runtime\.version is of type number, not string; thinking_level_change\.runtime\.version is of type number, not string; assistant\.runtime\.version is of type number, not string; toolResult\.runtime\.version is of type number, not string\./,
  );
  // An empty version shows no version, also when the other records name the verified release (plan #399).
  const isAssistant = (entry) => entry.type === 'message' && entry.message?.role === 'assistant';
  const emptied = rewrite((entry) => (isAssistant(entry) ? { ...entry, runtime: { version: '' } } : entry));
  assert.throws(
    () => checkTranscriptShape(transcriptEntries(emptied, 'emptied.jsonl'), 'emptied.jsonl'),
    /: assistant\.runtime\.version is empty\./,
  );
});

test('the probe reviewer fixture gives the pinned model and effort, the tokens of omp, and the reply text', () => {
  const file = 'ProbeC1LowR1Full.jsonl';
  const text = fixtureText(file);
  const entries = transcriptEntries(text, file);
  const timing = parseTranscript(entries, file, REVIEW);
  assert.deepEqual(timing, { seconds: 0, tokens: 220 });
  assert.equal(timing.tokens, totalTokens(text, REVIEW));
  // The fake provider is in no tier family, so the agent has no tier override and no message a served tier.
  const pinned = { model: REVIEW, effort: 'low', servedTier: null };
  assert.deepEqual(transcriptFacts(entries), {
    requestedTier: null,
    messages: [pinned, pinned],
    sideCalls: [],
    ompVersion: '19.8.14',
    toolCalls: [{ name: 'read', path: `${PROBE_PLUGIN}/skills/code-reviewer/SKILL.md` }],
  });
  assert.deepEqual(transcriptSession(entries), {
    cwd: PROJECT,
    pluginRoots: [PROBE_PLUGIN],
    agentFiles: [],
    skillRoots: [],
  });
  // omp 19 gives a task agent without an output schema no yield tool: the reply is the text of its last message.
  // This reviewer read the skill of its plugin root once and replied `ready`; the probe checks only the model, the
  // effort, and the tier.
  const reply = 'ready';
  assert.deepEqual(lastReply(text), [reply]);
  assert.ok(!text.includes('"name":"yield"'));
  assert.deepEqual(fixerReplies(entries), {});
  const repaired = text.replace(
    `"text":${JSON.stringify(reply)}`,
    '"text":"- `code-7/C1-low/run-1/round-1/full#1`: repaired"',
  );
  assert.notEqual(repaired, text);
  assert.deepEqual(fixerReplies(transcriptEntries(repaired, file)), {
    'code-7/C1-low/run-1/round-1/full#1': 'repaired',
  });
});

test('the probe manager fixture gives the manager setting and its reply text', () => {
  const file = 'ProbeC1LowR1Manager1.jsonl';
  const text = fixtureText(file);
  const entries = transcriptEntries(text, file);
  assert.deepEqual(parseTranscript(entries, file, MANAGER), { seconds: 0, tokens: 110 });
  assert.equal(parseTranscript(entries, file, MANAGER).tokens, totalTokens(text, MANAGER));
  assert.deepEqual(transcriptFacts(entries), {
    requestedTier: null,
    messages: [{ model: MANAGER, effort: 'high', servedTier: null }],
    sideCalls: [],
    ompVersion: '19.8.14',
  });
  assert.deepEqual(lastReply(text), ['ready']);
  assert.deepEqual(transcriptSession(entries), { cwd: PROJECT, pluginRoots: [], agentFiles: [], skillRoots: [] });
});

test('the failed-request fixture keeps both failed requests out of the model and tier checks and shows the fallbacks', () => {
  const file = 'FailProbe.jsonl';
  const text = fixtureText(file);
  const entries = transcriptEntries(text, file);
  checkTranscriptShape(entries, file);
  // The provider refused the pinned model of the agent with HTTP 400. omp then wrote a retry-fallback model_change to
  // the next model of the fallback chain, whose request stopped on the same error. A second fallback served the
  // reply. The facts show the fallbacks in the models of the messages.
  const config = { name: 'high', model: FAIL_A, effort: 'high', tier: null };
  assert.deepEqual(transcriptFacts(entries), {
    requestedTier: null,
    messages: [
      { model: FAIL_A, effort: 'high', servedTier: null, failed: true },
      { model: FAIL_B, effort: 'high', servedTier: null, failed: true },
      { model: OK, effort: 'high', servedTier: null },
    ],
    sideCalls: [],
    ompVersion: '19.8.14',
  });
  assert.deepEqual(
    records(text)
      .filter((entry) => entry.type === 'model_change' && entry.role === 'fallback')
      .map((entry) => entry.model),
    [FAIL_B, OK],
  );
  // The time of the failed requests is real wall time; no message of the configured model has tokens.
  assert.deepEqual(parseTranscript(entries, file, FAIL_A), { seconds: 0, tokens: 0 });
  // Neither failed request counts as a message of another model: only the served message of the second fallback
  // model makes the run invalid, by its model.
  const fixture = judgedArm(CODE_KNOWN.slice(0, 1), [[]], [transcriptEntry(text, FAIL_A)]);
  for (const meta of Object.values(fixture.metas)) meta.config = config;
  assert.deepEqual(
    scoreRuns(fixture).runs.map((run) => run.invalid),
    [[`correctness: model ${OK}, not ${FAIL_A}`]],
  );
});

test('the code-reviewer fixture records its reads, their results, the column cut, and the byte and line cuts', () => {
  const file = 'CodeReviewFixture.jsonl';
  const text = fixtureText(file);
  const entries = transcriptEntries(text, file);
  assert.deepEqual(parseTranscript(entries, file, REVIEWER), { seconds: 0, tokens: 660 });
  assert.equal(parseTranscript(entries, file, REVIEWER).tokens, totalTokens(text, REVIEWER));
  const facts = transcriptFacts(entries);
  assert.equal(facts.requestedTier, null);
  assert.deepEqual(
    [...new Set(facts.messages.map((message) => JSON.stringify(message)))],
    [JSON.stringify({ model: REVIEWER, effort: 'high', servedTier: null })],
  );
  assert.deepEqual(
    facts.toolCalls.map((call) => call.path),
    [
      'skill://code-reviewer/SKILL.md',
      'skill://unslop',
      `${PROJECT}/wide.txt`,
      `${PROJECT}/long.diff:1-1521`,
      `${PROJECT}/end.txt`,
    ],
  );
  // The two skill:// reads ran: each has a result that is not an error.
  const messages = records(text)
    .filter((entry) => entry.type === 'message')
    .map((entry) => entry.message);
  for (const uri of ['skill://code-reviewer/SKILL.md', 'skill://unslop']) {
    const call = messages
      .filter((message) => message.role === 'assistant')
      .flatMap((message) => message.content)
      .find((part) => part.type === 'toolCall' && part.arguments?.path === uri);
    const result = messages.find((message) => message.role === 'toolResult' && message.toolCallId === call?.id);
    assert.ok(result, `${uri} has a tool result`);
    assert.equal(result.isError, false, `the read of ${uri} failed`);
  }
  const details = messages.filter((message) => message.role === 'toolResult').map((message) => message.details);
  // A read with a line longer than the column limit records the limit (score.mjs resultLines).
  assert.ok(details.some((detail) => Number.isInteger(detail?.meta?.limits?.columnTruncated?.maxColumn)));
  // omp 19.4 stops a read at a line boundary: the range of the long file stopped at the byte limit, and the long
  // file at the line limit. Each cut records its shown range; no read has a middle cut.
  assert.deepEqual(
    details.map((detail) => detail?.meta?.truncation?.shownRange).filter(Boolean),
    [
      { start: 1, end: 377 },
      { start: 1, end: 300 },
    ],
  );
  assert.ok(details.every((detail) => detail?.meta?.truncation?.headRange === undefined));
});

// A workspace with a case code-7 whose full.diff has 1521 lines, and a function that gives the diffCoverage that
// transcripts gives the full reviewer of the case after the reads `reads`, each [path, details of its tool result].
function diffCoverage() {
  const root = scratch();
  const ws = path.join(root, 'ws');
  const sessions = path.join(root, 'sessions');
  const caseDir = path.join(ws, 'code-7');
  const runDir = path.join(caseDir, 'C1-low', 'run-1');
  const fullDiff = path.join(caseDir, 'full.diff');
  put(ws, 'code-7/case.json', { id: 'code-7', kind: 'code', split: 'dev' });
  put(caseDir, 'full.diff', Array.from({ length: 1521 }, (_, index) => `+line ${index + 1}\n`).join(''));
  put(runDir, 'prompts/full.txt', 'agent: review-bench-candidate-code-low\n\nReview.\n');
  const dispatch = dispatchName('code-7', 'C1-low', 'run-1', 'full');
  const coverage = (...reads) => {
    put(runDir, 'meta.json', { config: CONFIGS.low });
    const calls = reads.map(([target]) => ['read', { path: target }]);
    const results = Object.fromEntries(reads.map(([, details], index) => [`call-${index + 1}`, details]));
    put(sessions, `${dispatch}.jsonl`, toolTranscript(caseDir, 30, calls, undefined, { results }));
    assert.deepEqual(transcriptsCommand(ws, sessions), [dispatch]);
    return readJson(path.join(runDir, 'meta.json')).reviewers.full.diffCoverage;
  };
  return { fullDiff, coverage };
}

test('transcripts counts the shown range of the recorded byte cut as read and not the lines after it', () => {
  const cut = records(fixtureText('CodeReviewFixture.jsonl'))
    .filter((entry) => entry.type === 'message' && entry.message.role === 'toolResult')
    .map((entry) => entry.message.details)
    .find((detail) => detail?.meta?.truncation?.totalLines === 1521);
  const { fullDiff, coverage } = diffCoverage();
  // The read of all 1521 lines stopped at line 377: only lines 1-377 count.
  assert.equal(coverage([`${fullDiff}:1-1521`, cut]), 377 / 1521);
  // The read from the next offset adds the rest.
  assert.equal(coverage([`${fullDiff}:1-1521`, cut], [`${fullDiff}:378-1521`, { totalLines: 1521 }]), 1);
});

test('transcripts counts the head and tail of a middle cut as read and not the lines between', () => {
  // A middle cut shows the head 1-348 and the tail 1158-1522, and its line numbers cover the whole file. The tail
  // ends after the last line of the diff, so the scorer clips it to 1521.
  const middle = {
    totalLines: 1521,
    meta: { truncation: { headRange: { start: 1, end: 348 }, tailRange: { start: 1158, end: 1522 }, totalLines: 1521 } },
    displayContent: { lineNumbers: Array.from({ length: 1521 }, (_, index) => index + 1) },
  };
  const { fullDiff, coverage } = diffCoverage();
  // The head and the tail count, 712 lines; a scorer that took the line numbers would give 1.
  assert.equal(coverage([fullDiff, middle]), 712 / 1521);
  // A read of lines 349-1157 adds exactly the 809 lines that the cut left out, so the cut counted none of them.
  assert.equal(coverage([fullDiff, middle], [`${fullDiff}:349-1157`, { totalLines: 1521 }]), 1);
});

test('the nested dispatch fixture is picked by its child name and keeps its side calls out of the tokens', () => {
  const files = fixtureFiles().map((file) => path.join(FIXTURES, file));
  const nested = path.join(FIXTURES, 'PinRaise194', 'PinRaise194.NestedFixtureScout.jsonl');
  assert.equal(
    pickTranscript(files, 'NestedFixtureScout', () => true),
    nested,
  );
  const text = fs.readFileSync(nested, 'utf8');
  const file = path.basename(nested);
  const entries = transcriptEntries(text, file);
  assert.deepEqual(parseTranscript(entries, file, SCOUT), { seconds: 0.1, tokens: 440 });
  assert.equal(parseTranscript(entries, file, SCOUT).tokens, totalTokens(text, SCOUT));
  const facts = transcriptFacts(entries);
  assert.equal(facts.requestedTier, null);
  assert.deepEqual(
    [...new Set(facts.messages.map((message) => JSON.stringify(message)))],
    [JSON.stringify({ model: SCOUT, effort: 'medium', servedTier: null })],
  );
  assert.equal(facts.ompVersion, '19.8.14');
  // Each judge request of the `find` call wrote one side-call record of the judge model.
  assert.equal(facts.sideCalls.length, 15);
  assert.ok(facts.sideCalls.every((call) => call.model === JUDGE && call.purpose === 'find'));
  // The side calls do not count: the tokens above are the sum of the assistant messages only.
  assert.equal(
    facts.sideCalls.reduce((sum, call) => sum + call.tokens, 0),
    1650,
  );
  // A call that omp did not run has an error result: the read of a file that does not exist.
  assert.deepEqual(
    facts.toolCalls.filter((call) => call.error).map((call) => call.path),
    [`${PROJECT}/no-such-file.txt`],
  );
  assert.equal(transcriptSession(entries).cwd, PROJECT);
});

test('the main-session fixture is revived by two user messages and has one task label and one find call', () => {
  const file = 'main-session.jsonl';
  const text = fixtureText(file);
  const entries = transcriptEntries(text, file);
  assert.deepEqual(parseTranscript(entries, file, MAIN), { seconds: 1.3, tokens: 550 });
  assert.equal(parseTranscript(entries, file, MAIN).tokens, totalTokens(text, MAIN));
  const facts = transcriptFacts(entries);
  assert.equal(facts.revived, true);
  assert.equal(facts.requestedTier, null);
  // One `task` dispatch wrote the task-label side call, and one `find` call wrote the judge side calls.
  assert.deepEqual(
    facts.toolCalls.filter((call) => call.name === 'task' || call.name === 'find').map((call) => call.name),
    ['task', 'find'],
  );
  /** @type {(a: string[], b: string[]) => number} */
  const bySideCall = (a, b) => {
    const left = a.join(',');
    const right = b.join(',');
    return left < right ? -1 : left > right ? 1 : 0;
  };
  assert.deepEqual(
    facts.sideCalls.map((call) => [call.model, call.purpose]).sort(bySideCall),
    [[TINY, 'task-label'], ...Array.from({ length: 15 }, () => [JUDGE, 'find'])].sort(bySideCall),
  );
  assert.ok(facts.sideCalls.every((call) => call.tokens === 110));
});

test('transcripts reads the probe fixtures into the probe workspace with the configuration of the probe', () => {
  const root = scratch();
  const ws = path.join(root, 'ws');
  const project = path.join(root, 'project');
  const sessions = path.join(root, 'sessions');
  const config = { name: 'low', model: REVIEW, effort: 'low', tier: null };
  const manager = { model: MANAGER, effort: 'high', tier: null };
  put(project, '.omp/agents/review-bench-configs.json', { ompVersion: VERIFIED_OMP, configs: [config], manager });
  // The probe runs the omp version check first; this runner answers it as the omp that wrote the fixtures.
  const run = (args) => {
    assert.deepEqual(args, ['--version']);
    return { status: 0, stdout: `omp/${VERIFIED_OMP}\n`, stderr: '' };
  };
  prepare.prepareProbe({ out: ws, project }, REPO_ROOT, { run });
  // The capture ran the probe in the workspace <scratch root>/probe-ws: the fixtures name it under the fake home
  // folder, so the test moves it to this workspace.
  const captured = `${ROOT}/probe-ws`;
  for (const name of ['ProbeC1LowR1Full', 'ProbeC1LowR1Manager1']) {
    put(sessions, `${name}.jsonl`, fixtureText(`${name}.jsonl`).replaceAll(captured, ws));
  }
  const runDir = path.join(ws, 'probe', 'C1-low', 'run-1');
  assert.equal(dispatchName('probe', 'C1-low', 'run-1', 'full'), 'ProbeC1LowR1Full');
  assert.deepEqual(
    transcriptsCommand(ws, sessions).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    ['ProbeC1LowR1Full', 'ProbeC1LowR1Manager1'],
  );
  const meta = readJson(path.join(runDir, 'meta.json'));
  const reviewer = meta.reviewers.full;
  assert.deepEqual([reviewer.seconds, reviewer.tokens, reviewer.ompVersion], [0, 220, '19.8.14']);
  // The transcript shows the configuration of the probe at every message.
  assert.equal(reviewer.requestedTier, config.tier);
  for (const message of reviewer.messages) {
    assert.deepEqual(message, { model: config.model, effort: config.effort, servedTier: config.tier });
  }
  assert.equal(reviewer.revived, undefined);
  // The reviewer read the skill of its own plugin root only.
  assert.deepEqual(reviewer.readScope, { outside: [] });
  const managerEntry = meta.manager.agents['manager-1'];
  assert.deepEqual([managerEntry.requestedTier, managerEntry.ompVersion], [manager.tier, '19.8.14']);
  assert.deepEqual(managerEntry.messages, [{ model: manager.model, effort: manager.effort, servedTier: manager.tier }]);
});
