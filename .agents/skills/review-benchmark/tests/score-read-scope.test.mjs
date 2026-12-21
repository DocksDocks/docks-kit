import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { onTestFinished, test, vi } from 'vitest';
import { BUN_RUNTIME } from '../../../../cli/test/lib/cliEntry.ts';
import { contractFiles } from '../../../../cli/test/lib/contractFiles.ts';
import * as score from '../scripts/score.mjs';
import { dispatchName, namesCommand, renderReport, scoreRuns, transcriptsCommand } from '../scripts/score.mjs';
import {
  assistantLine,
  BASELINE_PLUGIN,
  CODE_KNOWN,
  CONFIGS,
  fakeOmp,
  FALLBACK_TRANSCRIPT,
  FULL_BLOCK,
  isoAt,
  jsonl,
  judgedArm,
  LIVE,
  LIVE_PLUGIN,
  MODEL,
  neutralScratch,
  provenCost,
  put,
  readJson,
  reads,
  readText,
  SCOPE_CASE,
  SCOPE_WS,
  sessionRecord,
  scratch,
  SCRIPTS_DIR,
  SKILL_DIR,
  toolTranscript,
  urlSearchNames,
  VERIFIED_OMP,
} from './helpers.mjs';

// Plan #100: API note for the read-scope tests below. They read the new export through `score`.
//
// The reviewers run in the live checkout, which holds the fixes of the corpus defects. A reviewer that reads a file
// outside the inputs of its run can see a fix, so its recall does not count.
//
// Changed export:
// - transcriptFacts(entries): when an assistant message of the transcript has a `toolCall` content item, the
//   result also has `toolCalls`: one { name, path } per item, in transcript order. path is `arguments.path` when it
//   is a string, else null. A `web_search` call also has `query`: `arguments.query` when it is a string, else null.
//   When the transcript has a `toolResult` message for a `web_search` call (same `toolCallId`), the call also has
//   `resultUrls`: the http and https URLs in the text content of that result, each once, in text order.
//   A transcript without a tool call gives no `toolCalls` field, so the facts of the earlier tests do not change.
//
// New export:
// - readScope(toolCalls, { runDir, round, cwd, pluginRoots }) -> { outside } or { outside, queries }
//   runDir is `<ws>/<case>/<arm folder>/run-<k>`. round is the number of a round folder, or undefined for a run
//   without round folders. cwd is the working directory of the reviewer session, or null when it is unknown.
//   pluginRoots are the plugin roots that the agent text of the reviewer names. The function reads no file.
//   The path of a grep, glob, or ast_grep call gives one target per `;`-separated part, trimmed; the path of every
//   other call is one trimmed target. A local path or an internal URI loses its selector: the
//   `:<text>` parts without `/` at its end, for example `:1-260` or `:23-54:raw`. A call without a path gives no
//   target, except grep, glob, find, and ast_grep: they search the working directory, so they give
//   `<name> without a path`. A web_search call gives its query to `queries` (each once, in call order; the field is
//   there only when the reviewer searched the web), and the target `web_search: <query>` when the query targets the
//   benchmark repository: outside its `-site:<text>` tokens, it names `DocksDocks/docks` (in any case, without a dot
//   that ends a sentence), or it names `DocksDocks` without `/<name>` of a repository and no `-site:` token excludes
//   the benchmark repository or its owner. `DocksDocks/<name>` of another repository targets that repository. Each
//   URL of its `resultUrls` that the web rule below puts outside gives the target `web_search result: <url>`. A local
//   path also loses a JSON query selector: the text from `?q=` on.
//   A relative path resolves against cwd. "Under a folder" means the folder itself or a path below it.
//   A target is allowed when it is:
//   - a path under an input of the run. An input folder is the case folder, and the run folder (a run without round
//     folders) or each `round-<j>` folder of the run with j <= round. The inputs of an input folder are `snapshot/`
//     and `prompts/`, each `*.diff` file in it, `plan.md`, `previous-review.md`, and `rejection.md`.
//   - a path under `<ws>/trees/<runLabel(case, arm folder, 'run-<k>/round-<j>')>/` with j <= round, the tree copy of
//     an earlier or the same round that `loop` wrote.
//   - for each plugin root P: `P/agents/<name>-reviewer.md`, or a path under `P/skills/code-reviewer/`,
//     `P/skills/plan-reviewer/`, `P/skills/<folder>/code-reviewer/`, or `P/skills/<folder>/plan-reviewer/`.
//   - `skill://<name>` or `skill://<name>/...`, where name is code-review or code-clarity.
//   - an `artifact://` URI.
//   - an http or https URL that cannot show the benchmark repository. Such pages are the paths `/DocksDocks/docks`
//     and below on github.com, www.github.com, and raw.githubusercontent.com, `/repos/DocksDocks/docks` and below on
//     api.github.com, and a page of any site whose decoded host, path, or query names `DocksDocks/docks`. A URL with
//     `…` (cut by a search result) cannot show it only when it does not name `DocksDocks`. The owner and the
//     repository name match in any case.
//   A path with a glob character (`*`, `?`, `[`, `{`) is allowed only when the segments before its first glob
//   segment give a folder that a rule above allows, and no later segment holds `..`.
//   Every other target is outside: every other local path, a relative path when cwd is null, and every other URI
//   (issue://, pr://, local://, history://, and others).
//   The option `lists` maps each target that omp read as a list of paths to these paths (see the list tests of code
//   review round 3 below); such a target is allowed only when each of these paths is allowed. Every other target is
//   one path.
//   outside lists each outside target once, in call order: a target as the reviewer wrote it but without its
//   selector, and a list target as the reviewer wrote it.
//
// Changed exports:
// - transcriptsCommand: a reviewer entry never gets `toolCalls`. When the transcript has tool calls, the entry gets
//   `readScope: readScope(toolCalls, scope)`. The scope takes runDir and round from the dispatch. cwd is the `cwd` of
//   the `session` entry of the transcript. pluginRoots are the folders P of each absolute path
//   `P/skills/code-reviewer/SKILL.md`, `P/skills/plan-reviewer/SKILL.md`, `P/skills/<folder>/code-reviewer/SKILL.md`,
//   or `P/skills/<folder>/plan-reviewer/SKILL.md` in the `systemPrompt` of the `session_init` entry (a string or a
//   list of strings). The system prompt holds the agent text, so these are the roots that the agent file names. A
//   fixer entry gets neither `toolCalls` nor `readScope`.
// - scoreRuns: a reviewer entry whose readScope has outside targets makes its run invalid, also in a run without a
//   config. The reason is `<reviewer>: read outside its inputs: <first 3 targets joined by ", ">`, then
//   `, and <n> more` for the other targets. It comes after the config reasons of the same reviewer.

test('transcript facts list the name and the path of each tool call of the assistant messages', () => {
  const call = (name, args) => ({ type: 'toolCall', id: name, name, arguments: args });
  const first = assistantLine(5, 'openai-codex', 'gpt-6.1-sol', 'default', { input: 10 });
  first.message.content = [
    { type: 'thinking', thinking: 'Read the plan first.' },
    call('read', { i: 'Reading the plan', path: `${SCOPE_CASE}/plan.md:1-40` }),
    call('grep', { i: 'Finding the lock', pattern: 'lock' }),
  ];
  const second = assistantLine(9, 'openai-codex', 'gpt-6.1-sol', 'default', { input: 10 });
  second.message.content = [
    { type: 'text', text: 'Done.' },
    call('glob', { path: 7 }),
    call('yield', { result: { data: 'block' } }),
  ];
  const text = jsonl([
    { type: 'message', timestamp: isoAt(0), message: { role: 'user', content: [{ type: 'text', text: 'Review.' }] } },
    first,
    { type: 'message', timestamp: isoAt(6), message: { role: 'toolResult', content: [{ type: 'text', text: 'x' }] } },
    second,
  ]);
  assert.deepEqual(score.transcriptFacts(score.transcriptEntries(text, 'tools.jsonl')), {
    requestedTier: null,
    messages: [
      { model: MODEL, effort: null, servedTier: 'default' },
      { model: MODEL, effort: null, servedTier: 'default' },
    ],
    sideCalls: [],
    ompVersion: VERIFIED_OMP,
    toolCalls: [
      { name: 'read', path: `${SCOPE_CASE}/plan.md:1-40` },
      { name: 'grep', path: null },
      { name: 'glob', path: null },
      { name: 'yield', path: null },
    ],
  });
  // A transcript without a tool call has no toolCalls field.
  assert.equal('toolCalls' in score.transcriptFacts(score.transcriptEntries(jsonl(FALLBACK_TRANSCRIPT))), false);
});
// Plan #216, R59: an instruction path in backticks ends at the closing backtick, so a project under a folder such as
// `Team's review runs` keeps its roots and its agent file, and the self-review agent may read its own file.
test('transcripts takes the instruction paths in backticks that hold an apostrophe', () => {
  const team = "/work/Team's review runs";
  const agentFile = `${team}/project/.omp/agents/review-bench-selfreview-low.md`;
  const prompt = [
    `Load \`${team}/baseline-plugin/skills/code-reviewer/SKILL.md\`.`,
    `Your agent file is \`${agentFile}\`.`,
    `Load \`${team}/selfreview-x-plugin/skills/code-review/SKILL.md\`.`,
  ].join('\n');
  assert.deepEqual(score.reviewerPluginRoots(prompt), [`${team}/baseline-plugin`]);
  assert.deepEqual(score.selfReviewSkillRoots(prompt), [`${team}/selfreview-x-plugin`]);
  const text = jsonl([
    sessionRecord({ cwd: LIVE }),
    { type: 'session_init', timestamp: isoAt(0), systemPrompt: ['You are a coding assistant.', prompt] },
  ]);
  const session = score.transcriptSession(score.transcriptEntries(text, 'team.jsonl'));
  assert.deepEqual(session, {
    cwd: LIVE,
    pluginRoots: [`${team}/baseline-plugin`],
    agentFiles: [agentFile],
    skillRoots: [`${team}/selfreview-x-plugin`],
  });
  assert.deepEqual(score.readScope(reads(agentFile), { runDir: `${SCOPE_CASE}/S1-low/run-1`, ...session }), {
    outside: [],
  });
});
// Code review round 1 of plan #216: a quoted path runs to its matching quote, so its skill folder can hold an
// apostrophe too. score.mjs parses the whole quoted path first and then matches the skill path at its end.
test('a quoted instruction path keeps an apostrophe in the category folder of its skill', () => {
  const kit = '/work/kit';
  const team = `\`${kit}/skills/team's/plan-reviewer/SKILL.md\``;
  const reviewer = `Load ${team} and "${kit}/skills/a b/code-reviewer/SKILL.md".`;
  assert.deepEqual(score.reviewerPluginRoots(reviewer), [kit]);
  assert.deepEqual(score.reviewerSkillPaths(reviewer), [
    { root: kit, skill: "skills/team's/plan-reviewer/SKILL.md" },
    { root: kit, skill: 'skills/a b/code-reviewer/SKILL.md' },
  ]);
  const selfReview = `Load \`${kit}/skills/team's/code-review/SKILL.md\` and \`${kit}/skills/code-clarity/SKILL.md\`.`;
  assert.deepEqual(score.selfReviewSkillRoots(selfReview), [kit]);
  // A bare path still ends at the first white space, and a sentence mark after it is no part of it.
  assert.deepEqual(score.reviewerPluginRoots(`Then /opt/t/skills/plan-reviewer/SKILL.md, not /opt/u v/skills/x.`), [
    '/opt/t',
  ]);
});
// Code review round 1 of plan #216: the read scope probes the file system for the literal path of a call only where
// the literal path can change how omp splits a list: a grep, glob, or ast_grep path with a `;`. Plan #244 counts the
// `lstat` and `existsSync` checks together: the ranged read checks its interpretation `sync.mjs` once (see
// pathInterpretations), and the plain read and the grep of that file add no check.
test('readScope probes the file system for a literal path only for a search path with a `;`', () => {
  const scope = { runDir: `${SCOPE_CASE}/C3-low/run-1`, cwd: LIVE, pluginRoots: [LIVE_PLUGIN] };
  const lstat = vi.spyOn(fs, 'lstatSync');
  const exists = vi.spyOn(fs, 'existsSync');
  onTestFinished(() => {
    lstat.mockRestore();
    exists.mockRestore();
  });
  const probes = (target) => [...lstat.mock.calls, ...exists.mock.calls].filter(([file]) => file === target).length;
  const file = `${SCOPE_CASE}/snapshot/src/sync.mjs`;
  score.readScope([...reads(file), { name: 'grep', path: file }], scope);
  assert.equal(probes(file), 0);
  score.readScope([...reads(file, `${file}:1-20`), { name: 'grep', path: file }], scope);
  assert.equal(probes(file), 1);
  const listed = `${SCOPE_CASE}/snapshot/src;b`;
  score.readScope([{ name: 'grep', path: listed }], scope);
  assert.equal(probes(listed), 1);
});
// Plan #244, step 1 (Goal outcome 3): the changed-files read, the skill inventory, the list inference, the read scope,
// and the diff coverage of a transcript share one file probe, and a read runs before its existence check. So one
// `transcripts` pass checks each selected file at most once (`lstat` and `existsSync` together); only a link or an
// inconclusive `lstat` adds an `existsSync`. Each workspace name holds a `;`, so the list inference checks the path of
// each call.
test('one transcripts pass checks each selected file at most once', () => {
  const root = scratch();
  const lstat = vi.spyOn(fs, 'lstatSync');
  const exists = vi.spyOn(fs, 'existsSync');
  onTestFinished(() => {
    lstat.mockRestore();
    exists.mockRestore();
  });
  const counted = (spy, file) => spy.mock.calls.filter(([item]) => item === file).length;
  const checks = (file) => counted(lstat, file) + counted(exists, file);
  // The run without round folders of `reviewer` in the arm `arm` of the case code-7 of the workspace `<root>/<name>`.
  // Its session runs in the case folder, names the plugin root `<ws>/plugin`, which holds the code-reviewer skill,
  // and makes the tool calls that `calls(caseDir, plugin)` gives, with the tool results `results`. The counts start
  // after the fixture is written.
  const run = (name, arm, reviewer, calls, results = {}) => {
    const ws = path.join(root, name);
    const caseDir = path.join(ws, 'code-7');
    const runDir = path.join(caseDir, arm, 'run-1');
    const plugin = path.join(ws, 'plugin');
    put(ws, 'code-7/case.json', { id: 'code-7', kind: 'code', split: 'dev' });
    put(caseDir, 'full.diff', 'diff --git a/x b/x\n+x\n');
    put(plugin, 'skills/code-reviewer/SKILL.md', '# Code reviewer\n');
    put(runDir, `prompts/${reviewer}.txt`, 'agent: review-bench-candidate-code-low\n\nReview.\n');
    put(runDir, 'meta.json', { config: CONFIGS.low });
    const sessions = path.join(root, `${name} sessions`);
    const transcript = toolTranscript(caseDir, 30, calls(caseDir, plugin), undefined, { cwd: caseDir, results });
    const dispatch = dispatchName('code-7', arm, 'run-1', reviewer);
    put(sessions, `${dispatch}.jsonl`, transcript.replaceAll(LIVE_PLUGIN, plugin));
    lstat.mockClear();
    exists.mockClear();
    return { ws, sessions, caseDir, runDir, plugin, dispatch };
  };
  // A full review reads full.diff, its own diff and a changed-files input, whole, and the SKILL.md of its own skill,
  // which the skill inventory checks too, with a line selector.
  const fullRead = (caseDir, plugin) => [
    ['read', { path: path.join(caseDir, 'full.diff') }],
    ['read', { path: `${path.join(plugin, 'skills', 'code-reviewer', 'SKILL.md')}:1-20` }],
  ];
  const full = run('bench;1', 'C1-low', 'full', fullRead, { 'call-1': { totalLines: 2 } });
  assert.deepEqual(transcriptsCommand(full.ws, full.sessions), [full.dispatch]);
  assert.ok(checks(path.join(full.caseDir, 'full.diff')) <= 1);
  assert.ok(checks(path.join(full.plugin, 'skills', 'code-reviewer', 'SKILL.md')) <= 1);
  assert.deepEqual(readJson(path.join(full.runDir, 'meta.json')).reviewers.full.readScope, { outside: [] });
  assert.equal(readJson(path.join(full.runDir, 'meta.json')).reviewers.full.diffCoverage, 1);
  // A single-review code run greps its case folder, which the changed-files read lists too.
  const grep = run('bench;2', 'C1-low', 'full', (caseDir) => [['grep', { pattern: 'lock', path: caseDir }]]);
  assert.deepEqual(transcriptsCommand(grep.ws, grep.sessions), [grep.dispatch]);
  assert.ok(checks(grep.caseDir) <= 1);
  // A lens reads its own focus diff, which is missing.
  const lens = run('bench;3', 'C3-low', 'correctness', (caseDir) => [
    ['read', { path: `${path.join(caseDir, 'focus-correctness.diff')}:1-20` }],
  ]);
  assert.deepEqual(transcriptsCommand(lens.ws, lens.sessions), [lens.dispatch]);
  assert.ok(checks(path.join(lens.caseDir, 'focus-correctness.diff')) <= 1);
  // Without full.diff, the changed-files read stops the command after one `lstat` of the file.
  const fullDiff = path.join(full.caseDir, 'full.diff');
  fs.rmSync(fullDiff);
  lstat.mockClear();
  exists.mockClear();
  assert.throws(() => transcriptsCommand(full.ws, full.sessions), /full\.diff is missing/);
  assert.deepEqual([counted(lstat, fullDiff), counted(exists, fullDiff)], [1, 0]);
});
// Plan #244, step 1: the existence check after a failed read resolves the path as the read resolved it, against the
// working directory of the scorer, not against the working directory of the session. A relative workspace whose
// full.diff is a folder still gives the read error.
test('transcripts gives the read error of a full.diff folder in a relative workspace', () => {
  const root = scratch();
  const ws = path.join(root, 'ws');
  const caseDir = path.join(ws, 'code-7');
  const runDir = path.join(caseDir, 'C1-low', 'run-1');
  put(ws, 'code-7/case.json', { id: 'code-7', kind: 'code', split: 'dev' });
  fs.mkdirSync(path.join(caseDir, 'full.diff'));
  put(runDir, 'prompts/full.txt', 'agent: review-bench-candidate-code-low\n\nReview.\n');
  put(runDir, 'meta.json', { config: CONFIGS.low });
  const sessions = path.join(root, 'sessions');
  const calls = [['read', { path: path.join(caseDir, 'plan.md') }]];
  // The session runs two folders deeper than the case folder, so the relative workspace path names another place
  // from there than from the working directory of the scorer.
  const cwd = path.join(caseDir, 'snapshot', 'src');
  put(sessions, 'Code7C1LowR1Full.jsonl', toolTranscript(caseDir, 30, calls, undefined, { cwd }));
  assert.throws(() => transcriptsCommand(path.relative(process.cwd(), ws), sessions), { code: 'EISDIR' });
});
// Plan #244, step 1, guards: a failed listing or read keeps the outcome of the existence check before it. A cases
// split that is a regular file stops the corpus count, a split that is a symbolic link loop has no case, and a lens
// without tool calls and without full.diff reads none of its focus diff.
test('a failed listing or read keeps the outcome of its existence check', () => {
  const root = scratch();
  const empty = path.join(root, 'empty');
  fs.mkdirSync(empty);
  const file = path.join(root, 'file');
  put(file, 'dev', 'x\n');
  assert.throws(() => score.corpusCounts(file), { code: 'ENOTDIR' });
  const loop = path.join(root, 'loop');
  fs.mkdirSync(loop);
  fs.symlinkSync(path.join(loop, 'dev'), path.join(loop, 'dev'));
  assert.deepEqual(score.corpusCounts(loop), score.corpusCounts(empty));
  const ws = path.join(root, 'ws');
  const caseDir = path.join(ws, 'code-7');
  const runDir = path.join(caseDir, 'C3-low', 'run-1');
  put(ws, 'code-7/case.json', { id: 'code-7', kind: 'code', split: 'dev' });
  put(caseDir, 'focus-correctness.diff', 'diff --git a/x b/x\n+x\n');
  put(runDir, 'prompts/correctness.txt', 'agent: review-bench-candidate-code-low\n\nReview.\n');
  put(runDir, 'meta.json', { config: CONFIGS.low });
  const sessions = path.join(root, 'sessions');
  put(sessions, 'Code7C3LowR1Correctness.jsonl', toolTranscript(caseDir, 30, [], undefined, { cwd: caseDir }));
  assert.deepEqual(transcriptsCommand(ws, sessions), ['Code7C3LowR1Correctness']);
  assert.equal(readJson(path.join(runDir, 'meta.json')).reviewers.correctness.diffCoverage, 0);
});
// Code review round 8 of plan #216: the rules of the read scope read a path as the reviewer wrote it (a `..` after a
// glob segment, a `..` in an installed skill path), so a call reuses a scope verdict only for the same spelling.
test('a scope verdict belongs to the spelling of a path, not only to the path that it reaches', () => {
  const searched = { runDir: `${SCOPE_CASE}/C3-low/run-1`, cwd: SCOPE_CASE, pluginRoots: [LIVE_PLUGIN] };
  const globs = [{ name: 'glob', path: 'snapshot/*.json;snapshot/**/../*.json' }];
  assert.deepEqual(score.readScope(globs, searched), { outside: ['snapshot/**/../*.json'] });
  const kitPackage = '/home/user/.omp/plugins/node_modules/docks-kit-omp/skills';
  const scope = {
    runDir: `${SCOPE_CASE}/C3-low/run-1`,
    cwd: `${kitPackage}/unslop`,
    pluginRoots: [LIVE_PLUGIN],
    heldSkills: ['code-reviewer', 'plan-manager', 'plan-reviewer'],
  };
  const allowed = `${kitPackage}/code-review/SKILL.md`;
  const relative = '../code-review/SKILL.md';
  for (const members of [
    [allowed, relative],
    [relative, allowed],
  ]) {
    const target = members.join(', ');
    const lists = new Map([[target, members]]);
    assert.deepEqual(score.readScope(reads(target), { ...scope, lists }), { outside: [target] }, target);
  }
});
test('readScope allows the inputs of the run, the instructions of the reviewer, and other web pages', () => {
  const scope = { runDir: `${SCOPE_CASE}/C3-low/run-1`, cwd: LIVE, pluginRoots: [LIVE_PLUGIN] };
  const allowed = [
    ...reads(
      `${SCOPE_CASE}/snapshot`,
      `${SCOPE_CASE}/snapshot/src/sync.mjs:40-52`,
      `${SCOPE_CASE}/snapshot/src/sync.mjs:1-20:raw`,
      `${SCOPE_CASE}/plan.md:1-260`,
      `${SCOPE_CASE}/full.diff`,
      `${SCOPE_CASE}/focus-correctness.diff:100+50`,
      `${SCOPE_CASE}/delta.diff`,
      `${SCOPE_CASE}/plan.diff`,
      `${SCOPE_CASE}/previous-review.md`,
      `${SCOPE_CASE}/rejection.md`,
      `${SCOPE_CASE}/C3-low/run-1/prompts/correctness.txt`,
      // The instructions of the reviewer, by an absolute path and by a path relative to the working directory.
      `${LIVE_PLUGIN}/agents/code-reviewer.md`,
      'plugins/plan-lifecycle/skills/code-reviewer/SKILL.md',
      `${LIVE_PLUGIN}/skills/code-reviewer/references/correctness.md:1-80`,
      `${LIVE_PLUGIN}/skills/plan-reviewer/references/checklist.md`,
      'skill://code-review/references/perf.md',
      'skill://code-clarity',
      'artifact://12:1-40',
      'https://nodejs.org/api/fs.html',
      'https://github.com/nodejs/node/issues/1',
    ),
    { name: 'glob', path: `${SCOPE_CASE}/snapshot/**/AGENTS.md` },
    { name: 'grep', path: `${SCOPE_CASE}/snapshot/src; ${SCOPE_CASE}/snapshot/tests` },
    { name: 'glob', path: `${LIVE_PLUGIN}/skills/code-reviewer/references/*.md` },
    // Calls without a path that search nothing.
    { name: 'yield', path: null },
    { name: 'web_search', path: null },
  ];
  assert.deepEqual(score.readScope(allowed, scope), { outside: [] });
});
test('readScope lists each target outside the inputs of the run once, in call order', () => {
  // The measured plugin copies hold plan-manager, so its installed copy is outside (see score.mjs pluginSkills).
  const scope = {
    runDir: `${SCOPE_CASE}/C3-low/run-1`,
    cwd: LIVE,
    pluginRoots: [LIVE_PLUGIN],
    heldSkills: ['code-reviewer', 'plan-manager', 'plan-reviewer'],
  };
  const calls = [
    // case.json can hold the known defects of a dev case.
    ...reads(
      `${SCOPE_CASE}/case.json`,
      `${SCOPE_CASE}/case.json:1-20`,
      `${SCOPE_CASE}/snapshot/../case.json`,
      `${SCOPE_CASE}/C3-high/run-1/blocks/correctness.md`,
    ),
    { name: 'glob', path: `${SCOPE_CASE}/**/*.diff` },
    { name: 'glob', path: `${SCOPE_CASE}/snapshot/**/../*.json` },
    { name: 'grep', path: `${SCOPE_CASE}/snapshot;${LIVE}/src` },
    // The live checkout: other files, other skills (they can hold fixed shipped text), and the other plugin root.
    ...reads(
      'scripts/score.mjs',
      `${LIVE}/plugins/docks/skills/code-review/references/perf.md`,
      `${LIVE_PLUGIN}/skills/plan-manager/SKILL.md`,
      `${LIVE_PLUGIN}/README.md`,
      `${BASELINE_PLUGIN}/skills/code-reviewer/SKILL.md`,
    ),
    { name: 'grep', path: null },
    { name: 'glob', path: null },
    { name: 'find', path: null },
    ...reads(
      '/etc/hosts',
      'skill://plan-manager/SKILL.md',
      // A skill that no measured plugin copy holds, such as the always-apply skill unslop, and a spill file of the
      // reviewer (omp.mjs SPILL_SCHEMES) stay inside.
      'skill://unslop/SKILL.md',
      'local://3.log',
      'history://Code7C3R2Correctness',
      'issue://100',
      'pr://101',
      'https://github.com/DocksDocks/docks/blob/main/src/sync.mjs',
      'https://raw.githubusercontent.com/DocksDocks/docks/main/src/sync.mjs',
      'https://github.com/docksdocks/Docks/issues/100',
      'https://api.github.com/repos/DocksDocks/docks/pulls/101',
    ),
  ];
  assert.deepEqual(score.readScope(calls, scope), {
    outside: [
      `${SCOPE_CASE}/case.json`,
      `${SCOPE_CASE}/snapshot/../case.json`,
      `${SCOPE_CASE}/C3-high/run-1/blocks/correctness.md`,
      `${SCOPE_CASE}/**/*.diff`,
      `${SCOPE_CASE}/snapshot/**/../*.json`,
      `${LIVE}/src`,
      'scripts/score.mjs',
      `${LIVE}/plugins/docks/skills/code-review/references/perf.md`,
      `${LIVE_PLUGIN}/skills/plan-manager/SKILL.md`,
      `${LIVE_PLUGIN}/README.md`,
      `${BASELINE_PLUGIN}/skills/code-reviewer/SKILL.md`,
      'grep without a path',
      'glob without a path',
      'find without a path',
      '/etc/hosts',
      'skill://plan-manager/SKILL.md',
      'history://Code7C3R2Correctness',
      'issue://100',
      'pr://101',
      'https://github.com/DocksDocks/docks/blob/main/src/sync.mjs',
      'https://raw.githubusercontent.com/DocksDocks/docks/main/src/sync.mjs',
      'https://github.com/docksdocks/Docks/issues/100',
      'https://api.github.com/repos/DocksDocks/docks/pulls/101',
    ],
  });
  // Without a working directory, a relative path is outside. Without a plugin root, the skill of the reviewer is too.
  const ownSkill = `${LIVE_PLUGIN}/skills/code-reviewer/SKILL.md`;
  const relativeSkill = 'plugins/plan-lifecycle/skills/code-reviewer/SKILL.md';
  assert.deepEqual(score.readScope(reads(relativeSkill, ownSkill), { ...scope, cwd: null }), {
    outside: [relativeSkill],
  });
  assert.deepEqual(score.readScope(reads(ownSkill), { ...scope, pluginRoots: [] }), { outside: [ownSkill] });
});
test('readScope ignores the exclusion parts of a grep path, which read nothing', () => {
  const scope = { runDir: `${SCOPE_CASE}/C3-low/run-1`, cwd: LIVE, pluginRoots: [LIVE_PLUGIN] };
  const allowed = [
    { name: 'grep', path: `${SCOPE_CASE}/snapshot;!**/AGENTS.md;!**/CLAUDE.md` },
    { name: 'grep', path: `${SCOPE_CASE}/snapshot/;!${SCOPE_CASE}/snapshot/docs/**` },
    { name: 'grep', path: `${SCOPE_CASE}/snapshot/scripts; !${LIVE}/src/**` },
  ];
  assert.deepEqual(score.readScope(allowed, scope), { outside: [] });
  // A grep of exclusions only searches the working directory, the live checkout. glob takes no exclusion part, so a
  // part that starts with `!` stays a target.
  const calls = [
    { name: 'grep', path: '!**/AGENTS.md;!**/bun.lock' },
    { name: 'glob', path: `${SCOPE_CASE}/snapshot/**;!**/AGENTS.md` },
  ];
  assert.deepEqual(score.readScope(calls, scope), { outside: ['grep without a path', '!**/AGENTS.md'] });
  // A part that names an existing path is a search root, as omp reads it, also when it starts with `!`.
  const live = scratch();
  fs.writeFileSync(path.join(live, '!notes.md'), 'x\n');
  const rooted = [{ name: 'grep', path: `${SCOPE_CASE}/snapshot;!notes.md` }];
  assert.deepEqual(score.readScope(rooted, { ...scope, cwd: live }), { outside: ['!notes.md'] });
  // Code review round 2 of plan #216: omp peels a line selector before it looks for the file, so a part with a
  // selector that names an existing file is a search root too, not an exclusion. Round 3: omp folds a colon-form
  // range list such as `:20:40,85:100` into ranges on the file, so the whole list is the selector.
  const selectors = ['!notes.md:1-2', `${SCOPE_CASE}/snapshot;!notes.md:1-2`, '!notes.md:20:40,85:100'];
  for (const selected of selectors) {
    const call = [{ name: 'grep', path: selected }];
    assert.deepEqual(score.readScope(call, { ...scope, cwd: live }), { outside: ['!notes.md'] }, selected);
  }
});
// Code review round 4 of plan #216: omp 19.0.0 (grep.ts parsePathSpecs and isExclusionEntry, path-utils.ts
// splitPathAndSelPreferringLiteral) keeps an existing literal path before it reads a selector, and reads only its own
// selector forms. The read scope and the exclusion check take the path that this decision gives.
test('readScope and the exclusion check take the path that omp opens for a target with a selector-like tail', () => {
  const root = scratch();
  const caseDir = path.join(root, 'bench;dev', 'plan-3');
  const scope = { runDir: path.join(caseDir, 'P0-low', 'run-1'), cwd: root, pluginRoots: [LIVE_PLUGIN] };
  put(caseDir, 'plan.md', '# Plan 3\n');
  // A file named `plan.md:1-20` exists, so omp searched it, not the input plan.md, and the search is outside.
  const literal = path.join(caseDir, 'plan.md:1-20');
  fs.writeFileSync(literal, 'x\n');
  assert.deepEqual(score.readScope([{ name: 'grep', path: literal }], scope), { outside: [literal] });
  // `:notes` is no selector of omp: no file is named `!review.diff:notes`, so the part is an exclusion, also when a
  // file `!review.diff` exists. A grep of exclusions only searches the working directory.
  fs.writeFileSync(path.join(root, '!review.diff'), 'x\n');
  assert.deepEqual(score.readScope([{ name: 'grep', path: '!review.diff:notes' }], scope), {
    outside: ['grep without a path'],
  });
  // `:1-2` is the selector, and `!notes.md:backup` exists, so omp searched `!notes.md:backup`.
  fs.writeFileSync(path.join(root, '!notes.md:backup'), 'x\n');
  assert.deepEqual(score.readScope([{ name: 'grep', path: '!notes.md:backup:1-2' }], scope), {
    outside: ['!notes.md:backup'],
  });
});
test('readScope refuses every skill:// read of the benchmark skill and every read inside the live benchmark folder', () => {
  const scope = { runDir: `${SCOPE_CASE}/C3-low/run-1`, cwd: LIVE, pluginRoots: [LIVE_PLUGIN], heldSkills: [] };
  const installed = '/home/u/.omp/plugins/node_modules/docks-kit-omp/skills';
  // The benchmark skill is no measured plugin skill, so only its own rule keeps a reviewer from its answer keys.
  const benchmarkReads = reads(
    'skill://review-benchmark/cases/heldout/x.key.json',
    'skill://review-benchmark',
    'skill://unslop/../review-benchmark/cases',
    `${installed}/review-benchmark/cases/heldout/x.key.json`,
  );
  const kept = reads('skill://unslop', `${installed}/unslop/SKILL.md`);
  assert.deepEqual(score.readScope([...benchmarkReads, ...kept], scope), {
    outside: benchmarkReads.map((call) => call.path),
  });
  // A read inside the live benchmark folder is outside, also when the run itself sits there and the read names one of
  // its inputs, and also as a relative path or a glob from the benchmark folder.
  const runDir = `${SKILL_DIR}/ws/code-7/C3-low/run-1`;
  const liveReads = [
    ...reads(`${SKILL_DIR}/cases/heldout/x.key.json`, `${SKILL_DIR}/ws/code-7/snapshot/src/sync.mjs`, 'cases/heldout'),
    { name: 'glob', path: `${SKILL_DIR}/ws/code-7/snapshot/**/*.mjs` },
  ];
  assert.deepEqual(score.readScope(liveReads, { ...scope, runDir, cwd: SKILL_DIR }), {
    outside: liveReads.map((call) => call.path),
  });
});
test('readScope refuses a read through a symbolic link of an allowed folder that points into the live benchmark folder', () => {
  const root = scratch();
  const caseDir = path.join(root, 'ws', 'code-7');
  const snapshot = path.join(caseDir, 'snapshot');
  put(snapshot, 'src/sync.mjs', 'export const lock = 1;\n');
  const heldout = path.join(SKILL_DIR, 'cases', 'heldout');
  const heldoutFile = path.join(heldout, fs.readdirSync(heldout).sort()[0]);
  const link = (name, target) => fs.symlinkSync(target, path.join(snapshot, name));
  // A folder link and a file link into the benchmark folder, a dangling link into it, and a link that stays inside
  // the snapshot.
  link('keys', heldout);
  link('key.md', heldoutFile);
  link('gone.key.json', path.join(heldout, 'none.key.json'));
  link('alias.mjs', path.join(snapshot, 'src', 'sync.mjs'));
  const scope = { runDir: path.join(caseDir, 'C3-low', 'run-1'), cwd: snapshot, pluginRoots: [], heldSkills: [] };
  const outside = [
    // An absolute path and a relative path of the file link.
    ...reads(path.join(snapshot, 'key.md'), 'key.md'),
    // A file of the linked folder, and a missing file under it.
    ...reads(path.join(snapshot, 'keys', path.basename(heldoutFile)), path.join(snapshot, 'keys', 'missing.key.json')),
    // A glob and a grep whose folder is the linked folder.
    { name: 'glob', path: path.join(snapshot, 'keys', '*.patch') },
    { name: 'grep', path: path.join(snapshot, 'keys') },
    // A dangling link whose target would be in the benchmark folder.
    ...reads(path.join(snapshot, 'gone.key.json')),
  ];
  const inside = reads(path.join(snapshot, 'alias.mjs'), 'alias.mjs', path.join(snapshot, 'src', 'sync.mjs'));
  assert.deepEqual(score.readScope([...outside, ...inside], scope), { outside: outside.map((call) => call.path) });
});
test('readScope refuses a glob or a search of a folder that holds a symbolic link into the benchmark folder at any depth', () => {
  const root = scratch();
  const snapshotOf = (caseId) => path.join(root, 'ws', caseId, 'snapshot');
  const scopeOf = (caseId) => ({
    runDir: path.join(root, 'ws', caseId, 'C3-low', 'run-1'),
    cwd: snapshotOf(caseId),
    pluginRoots: [],
    heldSkills: [],
  });
  const searchesOf = (snapshot) => [
    { name: 'glob', path: path.join(snapshot, '**', 'x.json') },
    { name: 'grep', path: snapshot },
    { name: 'find', path: snapshot },
    { name: 'glob', path: '**/*.mjs' },
  ];
  // A nested link `deep/k` to the held-out folder: a glob or a search of the snapshot can follow it.
  const linked = snapshotOf('code-7');
  put(linked, 'src/sync.mjs', 'export const lock = 1;\n');
  fs.mkdirSync(path.join(linked, 'deep'));
  fs.symlinkSync(path.join(SKILL_DIR, 'cases', 'heldout'), path.join(linked, 'deep', 'k'));
  const linkedSearches = searchesOf(linked);
  // readScope lists each outside target once, so the grep and the find of the snapshot give one entry.
  assert.deepEqual(score.readScope(linkedSearches, scopeOf('code-7')), {
    outside: [...new Set(linkedSearches.map((call) => call.path))],
  });
  // A read of a file of the same snapshot is no search, so the link under it does not matter.
  assert.deepEqual(score.readScope(reads(path.join(linked, 'src', 'sync.mjs')), scopeOf('code-7')), { outside: [] });
  // The same searches of a snapshot without such a link, also with a link that stays inside the snapshot.
  const plain = snapshotOf('code-8');
  put(plain, 'src/sync.mjs', 'export const lock = 1;\n');
  fs.mkdirSync(path.join(plain, 'deep'));
  fs.symlinkSync(path.join(plain, 'src'), path.join(plain, 'deep', 'k'));
  assert.deepEqual(score.readScope(searchesOf(plain), scopeOf('code-8')), { outside: [] });
});
// A snapshot folder of the case `caseId` in a scratch workspace, and the read scope of a run of that case whose
// working folder is the snapshot.
function snapshotScope(root, caseId) {
  const snapshot = path.join(root, 'ws', caseId, 'snapshot');
  put(snapshot, 'src/sync.mjs', 'export const lock = 1;\n');
  const scope = { runDir: path.join(root, 'ws', caseId, 'C3-low', 'run-1'), cwd: snapshot, pluginRoots: [], heldSkills: [] };
  return { snapshot, scope };
}
// Plan #244, step 2 (#225): omp opens the backing file of a structured selector before it reads the selector: an
// archive, a SQLite database, a PDF, a binary, or a video. Each existing backing file of a target must be allowed.
// An exclusion part of a grep path reads nothing, so its backing files stay unchecked.
test('readScope checks the backing file of a structured selector, but not of an exclusion part', () => {
  const root = scratch();
  const { snapshot, scope } = snapshotScope(root, 'code-7');
  const live = path.join(root, 'live');
  for (const name of ['bundle.zip', 'state.sqlite', 'doc.pdf', 'bin', 'clip.mp4']) {
    put(live, name, 'x\n');
    fs.symlinkSync(path.join(live, name), path.join(snapshot, name));
  }
  const selected = ['bundle.zip:notes.md', 'state.sqlite:items', 'doc.pdf:p1.png', 'bin:imports', 'clip.mp4:0:05'];
  for (const target of selected) {
    const backing = path.join(snapshot, target.slice(0, target.indexOf(':')));
    assert.deepEqual(score.readScope(reads(path.join(snapshot, target)), scope), { outside: [backing] }, target);
  }
  // No file has the whole name `!review.diff:notes`, so the part is an exclusion, also when `!review.diff` exists
  // outside the inputs.
  put(root, '!review.diff', 'x\n');
  const grep = { name: 'grep', path: `${path.join(snapshot, 'src')};!review.diff:notes` };
  assert.deepEqual(score.readScope([grep], { ...scope, cwd: root }), { outside: [] });
});
// Plan #244, step 2: a SQLite read with a query opens the database before it runs the query. The folder of the
// database cannot be listed, so the check of the backing file finds its link out of the inputs, and the glob reading of
// the query path (`?`) cannot confirm what a search of that folder read (plan #399, code review round 2). root can
// list every folder, so the test does not run as root.
test.skipIf(process.getuid?.() === 0)('readScope checks the database of a SQLite query read', () => {
  const root = scratch();
  const { snapshot, scope } = snapshotScope(root, 'code-7');
  put(root, 'live/state.sqlite', 'x\n');
  const locked = path.join(snapshot, 'private');
  fs.mkdirSync(locked);
  fs.symlinkSync(path.join(root, 'live', 'state.sqlite'), path.join(locked, 'state.sqlite'));
  fs.chmodSync(locked, 0o300);
  try {
    const query = path.join(locked, 'state.sqlite?limit=1&q=SELECT%20*%20FROM%20items');
    assert.deepEqual(score.readScope(reads(query), scope), { outside: [query, path.join(locked, 'state.sqlite')] });
  } finally {
    fs.chmodSync(locked, 0o700);
  }
});
// Plan #244, step 2, end to end: omp opened the archive of a member of a grouped read before it found that the member
// is missing, so `score.mjs transcripts` checks that archive, although the tool result notes that omp could not read
// the member.
test('score.mjs transcripts checks the archive of a grouped read member that omp could not read', () => {
  const root = scratch();
  const ws = path.join(root, 'ws');
  const sessions = path.join(root, 'sessions');
  const caseDir = path.join(ws, 'plan-3');
  const run = path.join(caseDir, 'P0-low', 'run-1');
  const agent = 'review-bench-candidate-plan-low';
  put(caseDir, 'case.json', { id: 'plan-3', kind: 'plan', split: 'dev' });
  put(caseDir, 'plan.md', '# Plan 3\n');
  put(caseDir, 'snapshot/a.md', 'a\n');
  put(root, 'live/bundle.zip', 'x\n');
  const bundle = path.join(caseDir, 'snapshot', 'bundle.zip');
  fs.symlinkSync(path.join(root, 'live', 'bundle.zip'), bundle);
  put(run, 'prompts/plan.txt', `agent: ${agent}\n\nReview.\n`);
  put(run, 'meta.json', { config: CONFIGS.low });
  const members = [path.join(caseDir, 'snapshot', 'a.md'), `${bundle}:missing.md`];
  const details = {
    displayReadTargets: members,
    notes: [`Could not read ${members[1]}: Path '${members[1]}' not found`],
  };
  const calls = [['read', { path: members.join(';') }]];
  put(
    sessions,
    'Plan3P0LowR1Plan.jsonl',
    toolTranscript(caseDir, 30, calls, agent, { results: { 'call-1': details } }),
  );
  const args = [path.join(SCRIPTS_DIR, 'score.mjs'), 'transcripts', ws, '--omp-sessions', sessions];
  const cli = spawnSync(BUN_RUNTIME, args, { encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr);
  assert.deepEqual(readJson(path.join(run, 'meta.json')).reviewers.plan.readScope, { outside: [bundle] });
});
// Plan #244, step 3 (#225): omp splits a search path at the `;` outside `{}` and not after a backslash, so a brace
// glob with a `;` is one target, and its members do not resolve against the working directory.
test('readScope keeps a brace glob with a `;` as one target', () => {
  const root = scratch();
  const { snapshot, scope } = snapshotScope(root, 'code-7');
  const glob = { name: 'glob', path: path.join(snapshot, 'src', '{one;two,three}.mjs') };
  assert.deepEqual(score.readScope([glob], { ...scope, cwd: root }), { outside: [] });
});
// Plan #244, step 4 (#225): a failed call read nothing only when each refused path is confirmed missing; `lstat`
// decides, so a dangling link exists. When a refused member of a failed group exists, the member goes to `outside`
// by its own path, and the group label goes to neither list.
test('a failed group reports an existing refused member, not its label', () => {
  const root = scratch();
  const { snapshot, scope } = snapshotScope(root, 'code-7');
  const allowed = path.join(snapshot, 'src', 'sync.mjs');
  fs.symlinkSync(path.join(root, 'gone.mjs'), path.join(root, 'dangling.mjs'));
  fs.mkdirSync(path.join(root, 'outside'));
  const failed = (target, members) => {
    const lists = members === undefined ? new Map() : new Map([[target, members]]);
    return score.readScope([{ name: 'grep', path: target, error: true }], { ...scope, cwd: root, lists });
  };
  const dangling = `${allowed}, dangling.mjs`;
  assert.deepEqual(failed(dangling, [allowed, 'dangling.mjs']), { outside: ['dangling.mjs'] });
  // Guards: a group whose refused member is missing read nothing, and so did a search of a missing folder. A search
  // of an existing folder outside the inputs stays outside: the folder before the first glob segment decides.
  const absent = `${allowed}, absent.mjs`;
  assert.deepEqual(failed(absent, [allowed, 'absent.mjs']), { outside: [], missing: [absent] });
  assert.deepEqual(failed('absent/*.mjs'), { outside: [], missing: ['absent/*.mjs'] });
  assert.deepEqual(failed('outside/*.mjs'), { outside: ['outside/*.mjs'] });
  // A relative read without a working directory cannot be checked, so it stays outside.
  const relative = [{ name: 'read', path: 'src/sync.mjs', error: true }];
  assert.deepEqual(score.readScope(relative, { ...scope, cwd: null }), { outside: ['src/sync.mjs'] });
  // Code review round 1 of plan #244: an existing backing file outside the inputs moves its refused target out of
  // `missing`. For the member of a failed grep, the scorer checks the prefix whether or not omp opened it, so the check
  // fails closed; a failed read of an archive member opened the archive. Only the archive is outside.
  put(root, 'bundle.zip', 'x\n');
  const member = `${allowed}, bundle.zip:missing.md`;
  assert.deepEqual(failed(member, [allowed, 'bundle.zip:missing.md']), { outside: ['bundle.zip'] });
  const standalone = [{ name: 'read', path: 'bundle.zip:missing.md', error: true }];
  assert.deepEqual(score.readScope(standalone, { ...scope, cwd: root }), { outside: ['bundle.zip'] });
  // Code review round 2: the alternatives pass of a call clears only the missing targets of that call. Two failed reads
  // share the target `settings.json`, but only the second one names a path that `lstat` finds: `settings.json?q=.mode`
  // is a dangling link, so omp could not read it (round 3). The first read stays a read of a missing path in either
  // order.
  fs.symlinkSync(path.join(root, 'gone.json'), path.join(root, 'settings.json?q=.mode'));
  const reads2 = [
    { name: 'read', path: 'settings.json', error: true },
    { name: 'read', path: 'settings.json?q=.mode', error: true },
  ];
  for (const calls of [reads2, [...reads2].reverse()]) {
    const result = score.readScope(calls, { ...scope, cwd: root });
    assert.deepEqual(result, { outside: ['settings.json?q=.mode'], missing: ['settings.json'] });
  }
});
// Plan #244, step 5 (#225): omp opens an existing literal file whose name holds a glob character, such as
// `settings.json?q=.mode`, before it reads a JSON query. Its folder cannot be listed, so the glob check of that name
// finds nothing; the literal check finds its link out of the inputs. root can list every folder, so the test does not
// run as root.
test.skipIf(process.getuid?.() === 0)('readScope checks an existing literal file with a glob character', () => {
  const root = scratch();
  const { snapshot, scope } = snapshotScope(root, 'code-7');
  put(root, 'live/settings.json', '{}\n');
  const locked = path.join(snapshot, 'private');
  fs.mkdirSync(locked);
  const literal = path.join(locked, 'settings.json?q=.mode');
  fs.symlinkSync(path.join(root, 'live', 'settings.json'), literal);
  fs.chmodSync(locked, 0o300);
  try {
    assert.deepEqual(score.readScope(reads(literal), scope), { outside: [literal] });
  } finally {
    fs.chmodSync(locked, 0o700);
  }
});
test('readScope refuses a search of a snapshot whose link reaches a folder that holds the benchmark folder', () => {
  const root = scratch();
  const { snapshot, scope } = snapshotScope(root, 'code-7');
  // `.agents/skills` holds the benchmark folder, so a search through the link can reach its held-out cases.
  const skills = path.dirname(SKILL_DIR);
  fs.symlinkSync(skills, path.join(snapshot, 'sk'));
  const searches = [
    { name: 'grep', path: snapshot },
    { name: 'glob', path: path.join(snapshot, '**', 'x.json') },
  ];
  const listed = vi.spyOn(fs, 'readdirSync');
  onTestFinished(() => listed.mockRestore());
  assert.deepEqual(score.readScope(searches, scope), { outside: searches.map((call) => call.path) });
  // The folder that holds the benchmark folder counts at once: the walk does not list it to find the benchmark folder
  // inside it.
  const skillsReal = fs.realpathSync(skills);
  assert.ok(listed.mock.calls.some(([dir]) => dir === fs.realpathSync(snapshot)));
  assert.equal(listed.mock.calls.filter(([dir]) => isUnderOrSame(skillsReal, dir)).length, 0);
});
// The folder itself or a path below it.
function isUnderOrSame(folder, target) {
  const relative = path.relative(folder, target);
  return relative === '' || !(relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative));
}
test('readScope follows a link of a searched folder to an allowed folder that holds another link out of the inputs', () => {
  const root = scratch();
  // Two hops: `snapshot/hop` links to the base-instructions folder of the case, an allowed input, whose link `k` leads
  // to `target`. Only a walk that follows the first link meets the second one.
  const hopSearches = (caseId, target) => {
    const { snapshot, scope } = snapshotScope(root, caseId);
    const instructions = path.join(root, 'ws', caseId, score.BASE_INSTRUCTIONS);
    put(instructions, 'AGENTS.md', '# Rules\n');
    fs.symlinkSync(target, path.join(instructions, 'k'));
    fs.symlinkSync(instructions, path.join(snapshot, 'hop'));
    const searches = [
      { name: 'grep', path: snapshot },
      { name: 'glob', path: path.join(snapshot, '**', '*.md') },
    ];
    return { snapshot, searches, scope };
  };
  const outsideOf = ({ searches, scope }) => score.readScope(searches, scope).outside;
  const all = ({ searches }) => searches.map((call) => call.path);
  // The second link leads to the held-out cases, or to a folder outside the inputs: the search can read it.
  const heldout = hopSearches('code-7', path.join(SKILL_DIR, 'cases', 'heldout'));
  assert.deepEqual(outsideOf(heldout), all(heldout));
  const external = path.join(root, 'external');
  put(external, 'notes.md', 'notes\n');
  const leaving = hopSearches('code-8', external);
  assert.deepEqual(outsideOf(leaving), all(leaving));
  // The second link leads back into the snapshot: every file that the search can read is an input.
  const inside = hopSearches('code-9', path.join(root, 'ws', 'code-9', 'snapshot', 'src'));
  assert.deepEqual(outsideOf(inside), []);
  // A first link straight to a folder outside the inputs makes the search outside without a second hop.
  const { snapshot, scope } = snapshotScope(root, 'code-10');
  fs.symlinkSync(external, path.join(snapshot, 'out'));
  const searches = [
    { name: 'grep', path: snapshot },
    { name: 'glob', path: path.join(snapshot, '**', '*.md') },
  ];
  assert.deepEqual(score.readScope(searches, scope), { outside: searches.map((call) => call.path) });
});
test('readScope allows a direct read only where the file system lands inside the inputs of the run', () => {
  const root = scratch();
  const { snapshot, scope } = snapshotScope(root, 'code-7');
  // A file of the live checkout outside the inputs, and links to it and to a file of the snapshot.
  const live = path.join(root, 'live');
  put(live, 'src/sync.mjs', 'export const lock = 2;\n');
  fs.symlinkSync(path.join(live, 'src', 'sync.mjs'), path.join(snapshot, 'fixed.mjs'));
  fs.symlinkSync(path.join(live, 'src'), path.join(snapshot, 'livesrc'));
  fs.symlinkSync(path.join(snapshot, 'src', 'sync.mjs'), path.join(snapshot, 'alias.mjs'));
  const outside = reads(
    path.join(snapshot, 'fixed.mjs'),
    'fixed.mjs',
    path.join(snapshot, 'livesrc', 'sync.mjs'),
    path.join(snapshot, 'livesrc', 'missing.mjs'),
  );
  const inside = reads(path.join(snapshot, 'alias.mjs'), 'alias.mjs', path.join(snapshot, 'src', 'sync.mjs'));
  assert.deepEqual(score.readScope([...outside, ...inside], scope), { outside: outside.map((call) => call.path) });
});
test('readScope allows the reads under an allowed root that is itself a symbolic link', () => {
  const root = scratch();
  // The plugin root that the agent text names is a link, as `omp plugin link` makes one, and so is an installed copy
  // of the kit plugin under `plugins/node_modules/<package>/`.
  const plugin = path.join(root, 'omp-plugin');
  put(plugin, 'skills/code-reviewer/SKILL.md', '# Code reviewer\n');
  put(plugin, 'skills/code-review/SKILL.md', '# Code review\n');
  put(plugin, 'agents/code-reviewer.md', '# Agent\n');
  const linkedRoot = path.join(root, 'linked-plugin');
  fs.symlinkSync(plugin, linkedRoot);
  const modules = path.join(root, 'home', '.omp', 'plugins', 'node_modules');
  fs.mkdirSync(modules, { recursive: true });
  fs.symlinkSync(plugin, path.join(modules, 'docks-kit-omp'));
  const { scope } = snapshotScope(root, 'code-7');
  const calls = [
    ...reads(
      path.join(linkedRoot, 'skills', 'code-reviewer', 'SKILL.md'),
      path.join(linkedRoot, 'agents', 'code-reviewer.md'),
      path.join(modules, 'docks-kit-omp', 'skills', 'code-review', 'SKILL.md'),
    ),
    { name: 'glob', path: path.join(linkedRoot, 'skills', 'code-reviewer', '**', '*.md') },
    { name: 'grep', path: path.join(modules, 'docks-kit-omp', 'skills', 'code-review') },
  ];
  assert.deepEqual(score.readScope(calls, { ...scope, pluginRoots: [linkedRoot] }), { outside: [] });
  // A link in the installed copy that leaves it makes a search of the copy outside.
  put(root, 'elsewhere/notes.md', 'notes\n');
  fs.symlinkSync(path.join(root, 'elsewhere'), path.join(plugin, 'skills', 'code-review', 'out'));
  const search = { name: 'grep', path: path.join(modules, 'docks-kit-omp', 'skills', 'code-review') };
  assert.deepEqual(score.readScope([search], { ...scope, pluginRoots: [linkedRoot] }), { outside: [search.path] });
});
test('readScope applies the skill read rules to where a link of an installed skill leads', () => {
  const root = scratch();
  // An installed kit plugin with an unmeasured skill (unslop), a measured skill (plan-manager, which the measured
  // plugin copy holds), and the two allowed skills code-review and code-clarity.
  const skills = path.join(root, 'home', '.omp', 'plugins', 'node_modules', 'docks-kit-omp', 'skills');
  for (const skill of ['unslop', 'plan-manager', 'code-review', 'code-clarity']) {
    put(skills, `${skill}/SKILL.md`, `# ${skill}\n`);
  }
  fs.symlinkSync(path.join(skills, 'plan-manager'), path.join(skills, 'unslop', 'alias'));
  fs.symlinkSync(path.join(skills, 'code-clarity'), path.join(skills, 'code-review', 'peer'));
  fs.symlinkSync(path.join(skills, 'code-review'), path.join(skills, 'unslop', 'review'));
  const { scope } = snapshotScope(root, 'code-7');
  const measured = { ...scope, heldSkills: ['plan-manager'] };
  // Through the link to the measured skill: the lexical key `unslop/alias/...` passes, the destination does not.
  const intoMeasured = [
    ...reads(path.join(skills, 'unslop', 'alias', 'SKILL.md')),
    { name: 'grep', path: path.join(skills, 'unslop') },
  ];
  assert.deepEqual(score.readScope(intoMeasured, measured), { outside: intoMeasured.map((call) => call.path) });
  // A link between the two allowed skills stays in scope, for a read and for a search.
  const betweenAllowed = [
    ...reads(path.join(skills, 'code-review', 'peer', 'SKILL.md')),
    { name: 'grep', path: path.join(skills, 'code-review') },
  ];
  assert.deepEqual(score.readScope(betweenAllowed, measured), { outside: [] });
  // The case-change rule holds at the destination too: when the case changes code-review, a read through the unslop
  // link to it is outside, and the same read without the change stays inside.
  const intoChanged = reads(path.join(skills, 'unslop', 'review', 'SKILL.md'));
  assert.deepEqual(score.readScope(intoChanged, scope), { outside: [] });
  assert.deepEqual(
    score.readScope(intoChanged, { ...scope, changedFiles: ['SoT/.omp/plugin/skills/code-review/SKILL.md'] }),
    { outside: [intoChanged[0].path] },
  );
});
test('readScope refuses a search of / or of another folder outside the inputs by its allow rules, before it lists any folder', () => {
  const root = scratch();
  const { snapshot, scope } = snapshotScope(root, 'code-7');
  // A folder outside the inputs of the run that does not hold the benchmark folder: only the order of the checks keeps
  // the walk from listing it.
  const elsewhere = path.join(root, 'elsewhere');
  put(elsewhere, 'notes.md', 'notes\n');
  const listed = vi.spyOn(fs, 'readdirSync');
  onTestFinished(() => listed.mockRestore());
  const searches = [
    { name: 'grep', path: '/' },
    { name: 'glob', path: '/**/*.key.json' },
    { name: 'find', path: '/' },
    { name: 'grep', path: elsewhere },
    { name: 'glob', path: path.join(elsewhere, '**', '*.md') },
  ];
  assert.deepEqual(score.readScope(searches, scope), {
    outside: ['/', '/**/*.key.json', elsewhere, path.join(elsewhere, '**', '*.md')],
  });
  assert.equal(listed.mock.calls.length, 0);
  // The spy sees the walk of an allowed search root, so the count above shows that no walk ran.
  assert.deepEqual(score.readScope([{ name: 'grep', path: snapshot }], scope), { outside: [] });
  assert.ok(listed.mock.calls.some(([dir]) => dir === fs.realpathSync(snapshot)));
});
test('readScope refuses a search whose walk lists more entries than its walk budget', () => {
  const root = scratch();
  const { snapshot, scope } = snapshotScope(root, 'code-7');
  const budgeted = { ...scope, walkBudget: 4 };
  const many = path.join(snapshot, 'many');
  fs.mkdirSync(many);
  const addFile = (name) => fs.closeSync(fs.openSync(path.join(many, name), 'w'));
  for (const name of ['f0', 'f1', 'f2', 'f3']) addFile(name);
  // Each listed entry takes one unit: four files use the budget up, a fifth one leaves it.
  assert.deepEqual(score.readScope([{ name: 'grep', path: many }], budgeted), { outside: [] });
  addFile('f4');
  assert.deepEqual(score.readScope([{ name: 'grep', path: many }], budgeted), { outside: [many] });
  // The folders on the way take units too: `src`, `src/sync.mjs`, `many`, and its five files.
  assert.deepEqual(score.readScope([{ name: 'grep', path: snapshot }], { ...scope, walkBudget: 8 }), { outside: [] });
  assert.deepEqual(score.readScope([{ name: 'grep', path: snapshot }], { ...scope, walkBudget: 7 }), {
    outside: [snapshot],
  });
});
test('readScope of a loop round allows the tree copies of its run up to that round and nothing fixed after it', () => {
  const run = `${SCOPE_CASE}/B0-low/run-1`;
  const tree = (runRound) => `${SCOPE_WS}/trees/${score.runLabel('code-7', 'B0-low', runRound)}/src/sync.mjs`;
  const scope = { runDir: run, round: 2, cwd: LIVE, pluginRoots: [BASELINE_PLUGIN] };
  const allowed = [
    ...reads(
      `${run}/round-2/snapshot/src/sync.mjs`,
      `${run}/round-2/full.diff`,
      `${run}/round-2/focus-spec-and-tests.diff`,
      `${run}/round-2/delta.diff`,
      `${run}/round-2/previous-review.md:1-30`,
      `${run}/round-2/rejection.md`,
      `${run}/round-2/prompts/full.txt`,
      `${run}/round-1/prompts/full.txt`,
      // Round 1 reviewed the tree of the case folder.
      `${SCOPE_CASE}/snapshot/src/sync.mjs`,
      `${SCOPE_CASE}/plan.md`,
      tree('run-1/round-2'),
      // A baseline plugin at a ref before the flat layout keeps its skills in a category folder.
      `${BASELINE_PLUGIN}/agents/code-reviewer.md`,
      `${BASELINE_PLUGIN}/skills/legacy/code-reviewer/SKILL.md`,
    ),
    { name: 'glob', path: `${run}/round-2/snapshot/**/*.mjs` },
  ];
  assert.deepEqual(score.readScope(allowed, scope), { outside: [] });
  // A later round and the fixer folder hold fixed code; meta.json holds the fix plan.
  const outside = [
    `${run}/round-3/snapshot/src/sync.mjs`,
    `${run}/round-1/fixer/snapshot/src/sync.mjs`,
    `${run}/round-1/fixer/fixer-1.patch`,
    `${run}/round-1/meta.json`,
    `${SCOPE_CASE}/B0-low/run-2/round-2/snapshot/src/sync.mjs`,
    tree('run-1/round-3'),
    tree('run-2/round-2'),
    `${LIVE_PLUGIN}/skills/code-reviewer/SKILL.md`,
  ];
  assert.deepEqual(score.readScope(reads(...outside), scope), { outside });
});
test('transcripts command writes the outside reads of each reviewer and leaves fixer entries without them', () => {
  const root = scratch();
  const ws = path.join(root, 'ws');
  const sessions = path.join(root, 'sessions');
  const { low } = CONFIGS;
  const caseDir = path.join(ws, 'code-7');
  const round = (r) => path.join(caseDir, 'C1-low', 'run-1', `round-${r}`);
  put(ws, 'code-7/case.json', { id: 'code-7', kind: 'code', split: 'dev' });
  put(round(1), 'prompts/full.txt', 'agent: review-bench-candidate-code-low\n\nReview.\n');
  put(round(1), 'meta.json', { config: low, mode: 'full' });
  put(round(1), 'fixer/fixer-1.txt', 'agent: review-bench-fixer\n\nRepair.\n');
  put(round(2), 'prompts/delta.txt', 'agent: review-bench-candidate-code-low\n\nReview.\n');
  put(round(2), 'meta.json', { config: low, mode: 'delta' });
  // The read scope takes the files that the case changes from the full.diff of each round.
  put(caseDir, 'full.diff', '');
  put(round(2), 'full.diff', '');
  const relativeSkill = 'plugins/docks/skills/code-review/references/perf.md';
  put(
    sessions,
    'Code7C1LowR1K1Full.jsonl',
    toolTranscript(caseDir, 30, [
      // The system prompt names the plugin root of this skill.
      ['read', { path: `${LIVE_PLUGIN}/skills/code-reviewer/SKILL.md` }],
      ['read', { path: `${path.join(caseDir, 'full.diff')}:1-200` }],
      ['read', { path: relativeSkill }],
      ['grep', { pattern: 'lock' }],
      ['yield', { result: { data: 'block' } }],
    ]),
  );
  put(
    sessions,
    'Code7C1LowR1K1Fixer1.jsonl',
    toolTranscript(
      caseDir,
      20,
      [
        ['read', { path: path.join(round(1), 'fixer', 'snapshot', 'src', 'extra.mjs') }],
        ['write', { path: '/work/scratch/b/src/extra.mjs' }],
      ],
      'review-bench-fixer',
    ),
  );
  put(
    sessions,
    'Code7C1LowR1K2Delta.jsonl',
    toolTranscript(caseDir, 12, [
      ['read', { path: path.join(round(2), 'snapshot', 'src', 'sync.mjs') }],
      ['read', { path: path.join(round(2), 'delta.diff') }],
      ['grep', { pattern: 'lock', path: path.join(round(2), 'snapshot') }],
    ]),
  );
  assert.deepEqual(transcriptsCommand(ws, sessions), [
    'Code7C1LowR1K1Full',
    'Code7C1LowR1K1Fixer1',
    'Code7C1LowR1K2Delta',
  ]);
  assert.deepEqual(readJson(path.join(round(1), 'meta.json')), {
    config: low,
    mode: 'full',
    reviewers: {
      full: { ...provenCost(low, 30, 100), readScope: { outside: [relativeSkill, 'grep without a path'] } },
    },
    fixer: { seconds: 20, tokens: 100, agents: { 'fixer-1': provenCost(low, 20, 100) } },
  });
  // A reviewer with tool calls only inside its inputs gets an empty outside list.
  assert.deepEqual(readJson(path.join(round(2), 'meta.json')), {
    config: low,
    mode: 'delta',
    reviewers: { delta: { ...provenCost(low, 12, 100), readScope: { outside: [] } } },
  });
});
test('names lists a fixer prompt only until its patch exists, and transcripts still reads the fixer transcript', () => {
  const root = scratch();
  const ws = path.join(root, 'ws');
  const sessions = path.join(root, 'sessions');
  const { low } = CONFIGS;
  const caseDir = path.join(ws, 'code-7');
  const round1 = path.join(caseDir, 'C1-low', 'run-1', 'round-1');
  const relative = path.join('code-7', 'C1-low', 'run-1', 'round-1');
  put(ws, 'code-7/case.json', { id: 'code-7', kind: 'code', split: 'dev' });
  put(round1, 'prompts/full.txt', 'agent: review-bench-candidate-code-low\n\nReview.\n');
  put(round1, 'meta.json', { config: low, mode: 'full' });
  put(round1, 'blocks/full.md', FULL_BLOCK);
  put(round1, 'fixer/fixer-1.txt', 'agent: review-bench-fixer\n\nRepair.\n');
  const reviewerEntry = { prompt: path.join(relative, 'prompts', 'full.txt'), name: 'Code7C1LowR1K1Full' };
  assert.deepEqual(namesCommand(ws), [
    reviewerEntry,
    { prompt: path.join(relative, 'fixer', 'fixer-1.txt'), name: 'Code7C1LowR1K1Fixer1' },
  ]);
  // The fixer wrote an empty patch: no listed finding needed a change.
  put(round1, 'fixer/fixer-1.patch', '');
  assert.deepEqual(namesCommand(ws), [reviewerEntry]);
  put(sessions, 'Code7C1LowR1K1Full.jsonl', toolTranscript(caseDir, 30, []));
  // The fixer replies through its `yield` call, under a key of its own choice, with one line per finding.
  const finding = (n) => `code-7/C1-low/run-1/round-1/full#${n}`;
  const reply = [`${finding(1)}: not present`, `- \`${finding(2)}\`: Not present.`];
  put(
    sessions,
    'Code7C1LowR1K1Fixer1.jsonl',
    toolTranscript(
      caseDir,
      20,
      [
        ['read', { path: path.join(round1, 'fixer', 'snapshot', 'src', 'extra.mjs') }],
        ['yield', { data: { reply } }],
      ],
      'review-bench-fixer',
    ),
  );
  assert.deepEqual(transcriptsCommand(ws, sessions), ['Code7C1LowR1K1Full', 'Code7C1LowR1K1Fixer1']);
  assert.deepEqual(readJson(path.join(round1, 'meta.json')).fixer, {
    seconds: 20,
    tokens: 100,
    agents: { 'fixer-1': provenCost(low, 20, 100) },
    replies: { [finding(1)]: 'not present', [finding(2)]: 'not present' },
  });
});
test('transcripts on the probe workspace writes the effort and the served tier of each reviewer', () => {
  const root = neutralScratch();
  const ws = path.join(root, 'ws');
  const sessions = path.join(root, 'sessions');
  const project = path.join(root, 'project');
  const configs = [CONFIGS['low-fast'], CONFIGS.high];
  // `agents` records the omp that wrote the list, so the probe fixture records the verified release too.
  put(project, '.omp/agents/review-bench-configs.json', { ompVersion: VERIFIED_OMP, configs });
  const script = path.join(SCRIPTS_DIR, 'prepare.mjs');
  const probe = spawnSync(BUN_RUNTIME, [script, 'probe', '--out', ws, '--project', project], {
    encoding: 'utf8',
    env: fakeOmp().env,
  });
  assert.equal(probe.status, 0, probe.stderr);
  assert.match(probe.stdout, /^dispatch at most 8 agents at a time, so that every arm runs the same way$/m);
  const caseDir = path.join(ws, 'probe');
  // The probe changes no file, so its full.diff is empty.
  assert.equal(readText(path.join(caseDir, 'full.diff')), '');
  const runDir = (config) => path.join(caseDir, `C1-${config.name}`, 'run-1');
  // One fake reviewer transcript per configuration: the task is the prompt of the probe, and the reviewer replies with
  // one yield call (the reply tool of an agent with an output schema, see omp.mjs REPLY_TOOL) and reads no file.
  for (const [index, config] of configs.entries()) {
    const [provider, model] = config.model.split('/');
    const [, , ...task] = readText(path.join(runDir(config), 'prompts', 'full.txt')).split('\n');
    const last = assistantLine(5 + index, provider, model, config.tier, { input: 90, output: 10 });
    last.message.content = [
      { type: 'text', text: 'ready' },
      { type: 'toolCall', id: 'call-1', name: 'yield', arguments: { result: { data: 'ready' } } },
    ];
    const message = { role: 'user', content: [{ type: 'text', text: task.join('\n') }] };
    const name = dispatchName('probe', `C1-${config.name}`, 'run-1', 'full');
    put(
      sessions,
      `${name}.jsonl`,
      jsonl([
        sessionRecord({ cwd: LIVE }),
        { type: 'model_change', timestamp: isoAt(0), model: config.model },
        { type: 'thinking_level_change', timestamp: isoAt(0), thinkingLevel: config.effort },
        { type: 'service_tier_change', timestamp: isoAt(0), serviceTier: { openai: config.tier } },
        {
          type: 'session_init',
          timestamp: isoAt(0),
          agent: `review-bench-candidate-code-${config.name}`,
          systemPrompt: ['You are a coding assistant.'],
          task: message.content[0].text,
        },
        { type: 'message', timestamp: isoAt(0), message },
        last,
      ]),
    );
  }
  assert.deepEqual(
    transcriptsCommand(ws, sessions).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    ['ProbeC1HighR1Full', 'ProbeC1LowFastR1Full'],
  );
  for (const [index, config] of configs.entries()) {
    assert.deepEqual(readJson(path.join(runDir(config), 'meta.json')), {
      config,
      expectedReviewers: ['full'],
      reviewers: { full: { ...provenCost(config, 5 + index, 100), readScope: { outside: [] } } },
    });
  }
  // The probe case is a code case like the others, so a code case without full.diff still stops transcripts.
  fs.rmSync(path.join(caseDir, 'full.diff'));
  assert.throws(() => transcriptsCommand(ws, sessions), /full\.diff is missing/);
});
test('a reviewer that read outside its inputs makes the run invalid, also without a configuration', () => {
  const config = CONFIGS['xhigh-fast'];
  const many = ['a', 'b', 'c', 'd', 'e'].map((name) => `${LIVE}/src/${name}.mjs`);
  const perf = `${LIVE}/plugins/docks/skills/code-review/references/perf.md`;
  const costs = [
    provenCost(config, 100, 100, { readScope: { outside: [] } }),
    provenCost(config, 200, 100, { readScope: { outside: [perf] } }),
    provenCost(config, 300, 100, {
      messages: [{ model: MODEL, effort: 'high', servedTier: 'priority' }],
      readScope: { outside: many },
    }),
  ];
  // Only the runs that read outside their inputs find D1, so they would raise the recall of the summary.
  const answers = [[], [{ matches: { D1: 'match' } }], [{ matches: { D1: 'match' } }]];
  const fixture = judgedArm(CODE_KNOWN.slice(0, 1), answers, costs);
  for (const meta of Object.values(fixture.metas)) meta.config = config;
  const scores = scoreRuns(fixture);
  const manyReason = `correctness: read outside its inputs: ${many.slice(0, 3).join(', ')}, and 2 more`;
  assert.deepEqual(
    scores.runs.map((run) => [run.run, run.invalid]),
    [
      ['run-1', []],
      ['run-2', [`correctness: read outside its inputs: ${perf}`]],
      ['run-3', ['correctness: effort high, not xhigh', manyReason]],
    ],
  );
  const [summary] = scores.summaries;
  assert.deepEqual([summary.runs, summary.recall.mean], [1, 0]);
  const lines = renderReport(scores).split('\n');
  assert.ok(lines.includes('## Invalid runs'));
  assert.ok(lines.includes(`- code-7/C3/run-3: correctness: effort high, not xhigh; ${manyReason}`));
  // A run without a configuration still proves that it read only its inputs.
  const legacy = scoreRuns(judgedArm(CODE_KNOWN.slice(0, 1), answers, costs));
  assert.deepEqual(
    legacy.runs.map((run) => [run.run, run.invalid]),
    [
      ['run-1', []],
      ['run-2', [`correctness: read outside its inputs: ${perf}`]],
      ['run-3', [manyReason]],
    ],
  );
  assert.equal(legacy.summaries[0].runs, 1);
});
// Changed export:
// - readScope also allows, for each plugin root P, a file `P/skills/plan-manager/references/<file>` or
//   `P/skills/<folder>/plan-manager/references/<file>` of the plan contract: the plan-reviewer checklist tells the
//   reviewer to read this contract in its own plugin. It also allows a path under
//   `<any>/plugins/cache/plugins/<plugin dir>/skills/[<folder>/]<skill>/`, where skill is code-review or code-clarity,
//   when the path as the reviewer wrote it has no `..` segment: a `skill://` URI of these skills can resolve to this
//   installed copy. A glob follows the glob rule above. The other skills of the repository that holds P stay outside,
//   because the reviewed repository has its own copy under `snapshot/`.

test('readScope allows the plan contract of a plugin root and an installed cache copy of an allowed skill', () => {
  // The measured plugin copies hold plan-manager (see score.mjs pluginSkills).
  const scope = {
    runDir: `${SCOPE_CASE}/C3-low/run-1`,
    cwd: LIVE,
    pluginRoots: [LIVE_PLUGIN],
    heldSkills: ['code-reviewer', 'plan-manager', 'plan-reviewer'],
  };
  const cache = '/home/user/.omp/plugins/cache/plugins/docks___docks___0.21.0/skills';
  // omp 19 installs the kit plugin as a package (omp.mjs INSTALLED_SKILL_ROOTS).
  const kitPackage = '/home/user/.omp/plugins/node_modules/docks-kit-omp/skills';
  const allowed = [
    ...reads(
      `${LIVE_PLUGIN}/skills/plan-manager/references/plan-contract.md:120-160`,
      `${LIVE_PLUGIN}/skills/plan-manager/references/plan-contract.md`,
      `${LIVE_PLUGIN}/skills/plan-manager/references/contract-landing.md`,
      `${LIVE_PLUGIN}/skills/plan-manager/references/contract-grants.md`,
      `${cache}/engineering/code-review/references/security.md`,
      `${cache}/code-clarity/SKILL.md:1-40`,
      // A `..` segment that stays among the allowed skills reads the path that it reaches (see normalizeLocal).
      `${cache}/engineering/code-review/../code-clarity/SKILL.md`,
      `${cache}/engineering//code-review/./references/perf.md`,
      `${kitPackage}/code-review/SKILL.md`,
      // A skill that no measured plugin copy holds.
      `${kitPackage}/unslop/SKILL.md`,
    ),
    { name: 'glob', path: `${cache}/engineering/code-review/references/*.md` },
  ];
  assert.deepEqual(score.readScope(allowed, scope), { outside: [] });
  const outside = [
    // The docks skills of the repository that holds the plugin root. The plans name them, but the copy of the reviewed
    // repository is under the snapshot root.
    `${LIVE}/plugins/docks/skills/code-review/references/perf.md`,
    `${LIVE}/plugins/docks/skills/**/code-clarity/SKILL.md`,
    // Only the plan contract of a plugin root of the reviewer.
    `${LIVE_PLUGIN}/skills/plan-manager/references/other.md`,
    `${LIVE_PLUGIN}/skills/plan-manager/references/*.md`,
    `${LIVE_PLUGIN}/skills/a/b/plan-manager/references/plan-contract.md`,
    `${BASELINE_PLUGIN}/skills/plan-manager/references/plan-contract.md`,
    // An installed copy of a skill that a measured plugin copy holds, a path whose `..` segment leaves the allowed skill
    // for it, and a glob from a folder above the skill folders.
    `${cache}/productivity/plan-manager/references/plan-contract.md`,
    `${cache}/engineering/code-review/../../productivity/plan-manager/SKILL.md`,
    `${cache}/**/code-review/SKILL.md`,
    `${kitPackage}/plan-manager/SKILL.md`,
    `${kitPackage}/code-reviewer/SKILL.md`,
  ];
  assert.deepEqual(score.readScope(reads(...outside), scope), { outside });
});
// Changed exports:
// - readScope takes the option changedFiles: the repository paths that the case changes (default none). An optional
//   instruction read is outside when the case changes the same file: the plan contract of a plugin root, a path under
//   an allowed skill folder of a plugin cache copy, or a `skill://` URI of an allowed skill. The comparison uses the
//   path from the skill folder name on: `plugins/<plugin>/skills/[<folder>/]<skill>/<rest>` and a cache path
//   `…/skills/[<folder>/]<skill>/<rest>` give `<skill>/<rest>`, `skill://<skill>` gives `<skill>/SKILL.md`, and
//   `skill://<skill>/<rest>` gives `<skill>/<rest>`. A glob is outside when a changed file can be under the folder
//   before its first glob segment. The agent file and the skill folder of the reviewer in its plugin root stay allowed
//   also when the case changes them.
// - transcriptsCommand gives readScope the changed files of the case: for a plan or plan-delta case, the paths in the
//   Files cells of the Steps table of the plan.md of the case folder; for a run with round folders, the paths in the
//   `diff --git` and `+++ b/` lines of the full.diff of the round (round 1: of the case folder); for a single-review
//   code run, the paths in these lines of each diff file of the case folder.

test('readScope puts an optional instruction read outside when the case changes the same file', () => {
  const cache = '/home/user/.omp/plugins/cache/plugins/docks___docks___0.21.0/skills';
  const scope = {
    runDir: `${SCOPE_CASE}/C3-low/run-1`,
    cwd: LIVE,
    pluginRoots: [LIVE_PLUGIN],
    changedFiles: [
      'plugins/plan-lifecycle/skills/plan-manager/references/plan-contract.md',
      'plugins/docks/skills/code-review/SKILL.md',
      'plugins/plan-lifecycle/agents/code-reviewer.md',
      'plugins/plan-lifecycle/skills/code-reviewer/SKILL.md',
    ],
  };
  const allowed = [
    ...reads(
      `${cache}/engineering/code-review/references/perf.md`,
      'skill://code-clarity',
      // The reviewer cannot work without its agent file and its own skill folder, so they stay allowed.
      `${LIVE_PLUGIN}/skills/code-reviewer/SKILL.md`,
      `${LIVE_PLUGIN}/agents/code-reviewer.md`,
    ),
    { name: 'glob', path: `${cache}/engineering/code-review/references/*.md` },
  ];
  assert.deepEqual(score.readScope(allowed, scope), { outside: [] });
  const outside = [
    `${LIVE_PLUGIN}/skills/plan-manager/references/plan-contract.md`,
    `${LIVE_PLUGIN}/skills/plan-manager/references/contract-landing.md`,
    `${LIVE_PLUGIN}/skills/plan-manager/references/contract-grants.md`,
    `${cache}/engineering/code-review/SKILL.md`,
    'skill://code-review',
    // The folder before the first glob segment holds the changed SKILL.md.
    `${cache}/engineering/code-review/*.md`,
  ];
  assert.deepEqual(score.readScope(reads(...outside), scope), { outside });
  // A case that changes none of these files allows the same reads.
  assert.deepEqual(score.readScope(reads(...outside), { ...scope, changedFiles: [] }), { outside: [] });
});
test('the benchmark knows every file that the Contents table of the plan contract names', () => {
  assert.deepEqual(
    contractFiles(),
    [score.CONTRACT_COPY, ...score.CONTRACT_PARTS].sort(),
    'add each new file of the Contents table of plan-contract.md to CONTRACT_PARTS of score.mjs: the read scope and the contract overlay take their files from it',
  );
});
test('readScope keeps a part of the plan contract inside when the snapshot of the case holds it', () => {
  const caseDir = path.join(scratch(), 'ws', 'plan-3');
  const references = 'SoT/.omp/plugin/skills/plan-manager/references';
  put(caseDir, `snapshot/${references}/contract-grants.md`, '# Grants\n');
  const scope = {
    runDir: path.join(caseDir, 'P0-low', 'run-1'),
    cwd: LIVE,
    pluginRoots: [LIVE_PLUGIN],
    changedFiles: [`${references}/plan-contract.md`],
  };
  const [contract, landing, grants] = ['plan-contract.md', 'contract-landing.md', 'contract-grants.md'].map(
    (file) => `${LIVE_PLUGIN}/skills/plan-manager/references/${file}`,
  );
  assert.deepEqual(score.readScope(reads(contract, landing, grants), scope), { outside: [contract, landing] });
});
test('transcripts command takes the changed files of a plan case from the Files cells of its Steps table', () => {
  const root = scratch();
  const ws = path.join(root, 'ws');
  const sessions = path.join(root, 'sessions');
  const contract = 'plugins/plan-lifecycle/skills/plan-manager/references/plan-contract.md';
  put(ws, 'plan-3/case.json', { id: 'plan-3', kind: 'plan', split: 'dev' });
  put(
    ws,
    'plan-3/plan.md',
    [
      '## Goal',
      '',
      'Change the plan contract.',
      '',
      '## Steps',
      '',
      '| # | Id | Task | Files | Depends | Effect | Status | Done when |',
      '|---:|---|---|---|---|---|---|---|',
      `| 1 | contract | Edit the contract | \`${contract}\`, scripts/a.mjs | - | local | planned | the check passes |`,
      '',
    ].join('\n'),
  );
  put(ws, 'plan-3/P0/run-1/prompts/plan.txt', 'agent: review-bench-candidate-plan-low\n\nReview.\n');
  const contractRead = `${LIVE_PLUGIN}/skills/plan-manager/references/plan-contract.md`;
  put(
    sessions,
    'Plan3P0R1Plan.jsonl',
    toolTranscript(
      path.join(ws, 'plan-3'),
      30,
      [
        ['read', { path: contractRead }],
        ['read', { path: 'skill://code-review/references/perf.md' }],
      ],
      'review-bench-candidate-plan-low',
    ),
  );
  assert.deepEqual(transcriptsCommand(ws, sessions), ['Plan3P0R1Plan']);
  assert.deepEqual(readJson(path.join(ws, 'plan-3/P0/run-1/meta.json')).reviewers.plan.readScope, {
    outside: [contractRead],
  });
});
// Plan #216, R51, end to end: `score.mjs transcripts` as the operator runs it refuses a transcript whose agent is
// another variant than the prompt names, exits nonzero, and leaves meta.json as it was.
test('score.mjs transcripts exits nonzero on a transcript of another agent and leaves meta.json unchanged', () => {
  const root = scratch();
  const ws = path.join(root, 'ws');
  const sessions = path.join(root, 'sessions');
  const caseDir = path.join(ws, 'plan-3');
  const run = path.join(caseDir, 'Va-low', 'run-1');
  const agent = 'review-bench-variant-a-0123456789ab-plan-low';
  const swapped = 'review-bench-variant-16-ba9876543210-plan-low';
  put(caseDir, 'case.json', { id: 'plan-3', kind: 'plan', split: 'dev' });
  put(caseDir, 'plan.md', '# Plan 3\n');
  put(run, 'prompts/plan.txt', `agent: ${agent}\n\nReview.\n`);
  put(run, 'meta.json', { config: CONFIGS.low });
  const file = path.join(sessions, 'Plan3VaLowR1Plan.jsonl');
  const calls = [['read', { path: path.join(caseDir, 'plan.md') }]];
  put(sessions, 'Plan3VaLowR1Plan.jsonl', toolTranscript(caseDir, 30, calls, swapped));
  const before = readText(path.join(run, 'meta.json'));
  const args = [path.join(SCRIPTS_DIR, 'score.mjs'), 'transcripts', ws, '--omp-sessions', sessions];
  const cli = spawnSync(BUN_RUNTIME, args, { encoding: 'utf8' });
  assert.equal(cli.status, 1, cli.stdout);
  assert.equal(
    cli.stderr.trim(),
    `transcripts: 1 transcripts show another agent than their prompt names: Plan3VaLowR1Plan (${file}): agent ${swapped}, not ${agent}; dispatch them again with the agent of the prompt`,
  );
  assert.equal(readText(path.join(run, 'meta.json')), before);
});
// Code review round 1 of plan #216: a prompt without its `agent:` header and a transcript without an agent name no
// agent, so they prove no arm, also when both are missing. Round 2: a prompt without the header is a damaged prompt,
// so the message names the prompt and asks to restore its header; a new dispatch cannot fix it.
test('transcripts refuses a prompt without an agent header and a transcript without an agent', () => {
  const root = scratch();
  const ws = path.join(root, 'ws');
  const sessions = path.join(root, 'sessions');
  const caseDir = path.join(ws, 'plan-3');
  const run = path.join(caseDir, 'P0-low', 'run-1');
  const prompt = path.join(run, 'prompts', 'plan.txt');
  put(caseDir, 'case.json', { id: 'plan-3', kind: 'plan', split: 'dev' });
  put(caseDir, 'plan.md', '# Plan 3\n');
  put(run, 'prompts/plan.txt', 'Review.\n');
  put(run, 'meta.json', { config: CONFIGS.low });
  const file = path.join(sessions, 'Plan3P0LowR1Plan.jsonl');
  const transcript = toolTranscript(caseDir, 30, [['read', { path: path.join(caseDir, 'plan.md') }]])
    .split('\n')
    .filter((line) => JSON.parse(line).type !== 'session_init')
    .join('\n');
  put(sessions, 'Plan3P0LowR1Plan.jsonl', transcript);
  const before = readText(path.join(run, 'meta.json'));
  assert.throws(() => transcriptsCommand(ws, sessions), {
    message: `transcripts: 1 prompts have no agent header: ${prompt}; restore the first line \`agent: <name>\` of each prompt, then run transcripts again`,
  });
  assert.equal(readText(path.join(run, 'meta.json')), before);
  // With its header back, the prompt names an agent that the transcript does not name: dispatch it again.
  put(run, 'prompts/plan.txt', 'agent: review-bench-candidate-plan-low\n\nReview.\n');
  assert.throws(() => transcriptsCommand(ws, sessions), {
    message: `transcripts: 1 transcripts show another agent than their prompt names: Plan3P0LowR1Plan (${file}): agent none, not review-bench-candidate-plan-low; dispatch them again with the agent of the prompt`,
  });
  assert.equal(readText(path.join(run, 'meta.json')), before);
});
// Code review round 3 of plan #216: transcripts checks the header of every saved prompt before it looks for any
// transcript, so a damaged prompt without a transcript stops the command before it writes the meta.json of another
// dispatch. A well-formed prompt without a transcript keeps the partial write (see the tests above).
test('transcripts checks every prompt header first and writes nothing when one is damaged', () => {
  const root = scratch();
  const ws = path.join(root, 'ws');
  const sessions = path.join(root, 'sessions');
  const caseDir = path.join(ws, 'plan-3');
  const run = (n) => path.join(caseDir, 'P0-low', `run-${n}`);
  put(caseDir, 'case.json', { id: 'plan-3', kind: 'plan', split: 'dev' });
  put(caseDir, 'plan.md', '# Plan 3\n');
  // run-1 has a damaged prompt and no transcript; run-2 has a well-formed prompt and its transcript.
  put(run(1), 'prompts/plan.txt', 'Review.\n');
  put(run(2), 'prompts/plan.txt', 'agent: review-bench-candidate-plan-low\n\nReview.\n');
  for (const n of [1, 2]) put(run(n), 'meta.json', { config: CONFIGS.low });
  const calls = [['read', { path: path.join(caseDir, 'plan.md') }]];
  put(sessions, 'Plan3P0LowR2Plan.jsonl', toolTranscript(caseDir, 30, calls, 'review-bench-candidate-plan-low'));
  const before = readText(path.join(run(2), 'meta.json'));
  assert.throws(() => transcriptsCommand(ws, sessions), {
    message: `transcripts: 1 prompts have no agent header: ${path.join(run(1), 'prompts', 'plan.txt')}; restore the first line \`agent: <name>\` of each prompt, then run transcripts again`,
  });
  assert.equal(readText(path.join(run(2), 'meta.json')), before);
});
// Plan #156, step 10, end to end: `score.mjs transcripts` as the operator runs it reads the `!` part of a grep path as
// an exclusion, which reads nothing, so a successful grep of the snapshot with an exclusion part stays inside the
// inputs of the run.
test('score.mjs transcripts keeps a grep of the snapshot with an exclusion part out of the outside reads', () => {
  const root = scratch();
  const ws = path.join(root, 'ws');
  const sessions = path.join(root, 'sessions');
  const caseDir = path.join(ws, 'plan-3');
  const run = path.join(caseDir, 'P0-low', 'run-1');
  const agent = 'review-bench-candidate-plan-low';
  put(caseDir, 'case.json', { id: 'plan-3', kind: 'plan', split: 'dev' });
  put(caseDir, 'plan.md', '# Plan 3\n');
  put(caseDir, 'snapshot/src/sync.mjs', 'export const lock = 1;\n');
  put(run, 'prompts/plan.txt', `agent: ${agent}\n\nReview.\n`);
  put(run, 'meta.json', { config: CONFIGS.low });
  const calls = [['grep', { pattern: 'lock', path: `${path.join(caseDir, 'snapshot')};!**/AGENTS.md` }]];
  const results = { 'call-1': { matchCount: 1 } };
  put(sessions, 'Plan3P0LowR1Plan.jsonl', toolTranscript(caseDir, 30, calls, agent, { results }));
  const args = [path.join(SCRIPTS_DIR, 'score.mjs'), 'transcripts', ws, '--omp-sessions', sessions];
  const cli = spawnSync(BUN_RUNTIME, args, { encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr);
  assert.deepEqual(readJson(path.join(run, 'meta.json')).reviewers.plan.readScope, { outside: [] });
});

// Plan #399, T1: omp 19.4.1 and later cache each web page that a grep reads in the `url-search/` folder of the session
// (fetch.ts materializeReadUrlToFile), as `<Bun.hash of rendered:<url> or raw:<url>, base 36><ext>`, and the grep
// result names that file. The run is E1 of the plan: the transcript at `<sessions>/<parent>/<name>.jsonl`, the cache in
// `<sessions>/<parent>/url-search/`. `transcripts` gets the session folder through a symbolic link, while the results
// name the cache files by their real path. `calls(folders)` gives the tool calls of the reviewer and the result files
// of each, as [[name, arguments, files]]; a result file that the call made itself, such as a link, stays as it is, and
// so does a missing file that the call adds to `folders.absent`, a file that is gone at replay. With `underSnapshot`,
// the session folder lies in the allowed `snapshot/` folder of the case; with `flat`, the transcript and its cache
// lie directly in the session folder, so the link names the transcript folder itself; `cwd` is the working folder of
// the transcript (null: none), and `agent` the agent of its `session_init`; with `linkTranscript`, the transcript file
// is a link to a copy outside the session folder. `parentName` names the folder of the transcript under the session
// folder, and with `malformed` the first line of the transcript is no JSON. Each step that the calls add to
// `folders.beforeRun` runs just before `transcripts`. urlSearchRun gives the `transcripts` process on Bun, the run
// folder, the session folder link, and the path of the transcript through it; urlSearchScope gives the read scope that
// a successful `transcripts` writes.
function urlSearchRun(calls, options = {}) {
  const { underSnapshot = false, flat = false, cwd = LIVE, agent, linkTranscript = false } = options;
  const { parentName = 'parent-1', malformed = false } = options;
  const root = scratch();
  const ws = path.join(root, 'ws');
  const caseDir = path.join(ws, 'code-7');
  const sessions = underSnapshot ? path.join(caseDir, 'snapshot', 'sessions') : path.join(root, 'sessions');
  const transcriptDir = flat ? sessions : path.join(sessions, parentName);
  const run = path.join(caseDir, 'C1-low', 'run-1');
  put(caseDir, 'case.json', { id: 'code-7', kind: 'code', split: 'dev' });
  put(caseDir, 'full.diff', '');
  put(caseDir, 'snapshot/src/sync.mjs', 'export const lock = 1;\n');
  put(run, 'prompts/full.txt', 'agent: review-bench-candidate-code-low\n\nReview.\n');
  put(run, 'meta.json', { config: CONFIGS.low });
  const absent = new Set();
  const beforeRun = [];
  const folders = { root, sessions, caseDir, absent, beforeRun, cache: path.join(transcriptDir, 'url-search') };
  const list = calls(folders);
  const results = {};
  for (const [index, [, , files]] of list.entries()) {
    if (!files) continue;
    for (const file of files) {
      if (absent.has(file) || fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined) continue;
      put(path.dirname(file), path.basename(file), '# Page\n');
    }
    results[`call-${index + 1}`] = { files };
  }
  const [{ name }] = namesCommand(ws);
  const toolCalls = list.map(([tool, args]) => [tool, args]);
  const transcriptText = toolTranscript(caseDir, 30, toolCalls, agent, { results, cwd });
  const text = malformed ? `{not json\n${transcriptText}` : transcriptText;
  if (linkTranscript) {
    // The transcript file is a link to a copy outside the session folder.
    put(path.join(root, 'elsewhere'), `${name}.jsonl`, text);
    fs.mkdirSync(transcriptDir, { recursive: true });
    fs.symlinkSync(path.join(root, 'elsewhere', `${name}.jsonl`), path.join(transcriptDir, `${name}.jsonl`));
  } else {
    put(transcriptDir, `${name}.jsonl`, text);
  }
  const linked = path.join(root, 'sessions-link');
  fs.symlinkSync(sessions, linked);
  for (const step of beforeRun) step();
  const args = [path.join(SCRIPTS_DIR, 'score.mjs'), 'transcripts', ws, '--omp-sessions', linked];
  const transcript = path.join(linked, path.relative(sessions, transcriptDir), `${name}.jsonl`);
  return { cli: spawnSync(BUN_RUNTIME, args, { encoding: 'utf8' }), run, linked, transcript };
}
function urlSearchScope(calls, options) {
  const { cli, run } = urlSearchRun(calls, options);
  assert.equal(cli.status, 0, cli.stderr);
  return readJson(path.join(run, 'meta.json')).reviewers.full.readScope;
}
// The path of the page `key` in the cache folder `cache`, with the extension `ext`.
const cachedPage = (cache, key, ext = '.md') => path.join(cache, `${urlSearchNames([key])[0]}${ext}`);
const SITE = 'https://docs.example.org';

test('transcripts allows a url-search file whose name proves an allowed grep URL', () => {
  const scope = urlSearchScope(({ cache }) => {
    // Each grep path, the key of the page that omp 19.4.1 cached for it, and the extension of the cache file: omp drops
    // a last `:conflicts`, then `:raw` and one line range in either order, by its selector grammar and bounds, and
    // hashes the URL as its HTTP fetch serializes it.
    const pages = [
      [`${SITE}/manual`, `rendered:${SITE}/manual`],
      [`${SITE}/one;https://two.example.org/b`, 'rendered:https://two.example.org/b'],
      [`${SITE}/page:raw`, `raw:${SITE}/page`],
      [`${SITE}/page:10-20`, `rendered:${SITE}/page`],
      [`${SITE}/plus:5+3`, `rendered:${SITE}/plus`],
      [`${SITE}/list:1-5,9`, `rendered:${SITE}/list`],
      [`${SITE}/both:raw:10-20`, `raw:${SITE}/both`],
      [`${SITE}/both:10-20:raw`, `raw:${SITE}/both`],
      [`${SITE}/manual:conflicts:raw`, `raw:${SITE}/manual:conflicts`],
      [`${SITE}/manual:conflicts:10-20`, `rendered:${SITE}/manual:conflicts`],
      [`${SITE}/last:raw:conflicts`, `raw:${SITE}/last`],
      ['https://EXAMPLE.org/manual:raw', 'raw:https://example.org/manual'],
      // Line 0 is no selector of omp, so `:0` stays in the URL.
      [`${SITE}/zero:0:raw`, `raw:${SITE}/zero:0`],
      // omp takes every trailing `:raw`.
      [`${SITE}/twice:raw:raw`, `raw:${SITE}/twice`],
      // A count without a number is no selector, so `:5+` stays in the URL.
      [`${SITE}/count:5+`, `rendered:${SITE}/count:5+`],
      // A colon inside one comma list writes the range dash, so the list is one range list.
      [`${SITE}/folded:20:40,85:100`, `rendered:${SITE}/folded`],
      // omp keeps the extension `.tar.gz` whole.
      [`${SITE}/archive.tar.gz`, `rendered:${SITE}/archive.tar.gz`, '.tar.gz'],
      // `:raw` follows the URL grammar of the fetch, so a query keeps it, unlike a plain line range.
      [`${SITE}/search?q=lock:raw`, `raw:${SITE}/search?q=lock`],
    ];
    return pages.map(([url, key, ext]) => ['grep', { pattern: 'lock', path: url }, [cachedPage(cache, key, ext)]]);
  });
  assert.deepEqual(scope, { outside: [] });
});

test('transcripts keeps every other read of a url-search file outside', () => {
  const benchmark = 'https://github.com/DocksDocks/docks-kit/blob/main/README.md';
  const redirected = 'https://pkg.go.dev/github.com/cli/cli/v2/api?tab=doc:raw';
  // A whole URL with a literal `…` and an encoded owner: only a cited URL that a search result cut gets the rule of a
  // cut URL, so this one is read as its decoded URL, which names the benchmark repository.
  const encoded = 'https://mirror.example.org/…/%44ocksDocks/docks-kit';
  const undecodable = 'https://mirror.example.org/%44ocksDocks/docks-kit/%E0%A4%A';
  const malformed = 'https://[bad';
  const expected = [];
  const scope = urlSearchScope(({ root, cache, sessions, caseDir }) => {
    const manual = cachedPage(cache, `rendered:${SITE}/manual`);
    const grep = (target, file) => ['grep', { pattern: 'lock', path: target }, [file]];
    const snapshot = path.join(caseDir, 'snapshot');
    // A cache file that is a link to a page outside the transcript folder.
    const away = path.join(root, 'away.md');
    put(root, 'away.md', '# Away\n');
    const linkedPage = cachedPage(cache, `rendered:${SITE}/linked`);
    fs.mkdirSync(cache, { recursive: true });
    fs.symlinkSync(away, linkedPage);
    const calls = [
      // A read of the live checkout.
      ['read', { path: `${LIVE}/src/sync.mjs` }],
      // A read of a cached page: only a grep of web URLs shows one.
      ['read', { path: manual }],
      // A cached page in the result of a grep of the snapshot, and of a grep of a URL and the snapshot.
      grep(snapshot, manual),
      grep(`${SITE}/mixed;${snapshot}`, cachedPage(cache, `rendered:${SITE}/mixed`)),
      // A page of the benchmark repository.
      grep(benchmark, cachedPage(cache, `rendered:${benchmark}`)),
      // omp hashed the URL after a redirect (E6), which no part of the path gives.
      grep(redirected, cachedPage(cache, 'raw:https://pkg.go.dev/github.com/cli/cli/v2@v2.90.0/api')),
      // omp removes a JSON filter before the fetch, so it hashed another URL than the path gives.
      grep(`${SITE}/data.json?q=.a`, cachedPage(cache, `rendered:${SITE}/data.json`, '.json')),
      // The page of another session, and a file in a subfolder of the cache.
      grep(`${SITE}/manual`, cachedPage(path.join(sessions, 'parent-2', 'url-search'), `rendered:${SITE}/manual`)),
      grep(`${SITE}/manual`, cachedPage(path.join(cache, 'sub'), `rendered:${SITE}/manual`)),
      // A link out of the transcript folder, with the name of an allowed page.
      grep(`${SITE}/linked`, linkedPage),
      // A list with a part that `new URL` refuses allows no file, also the page of its other part.
      grep(`${SITE}/fine;${malformed}`, cachedPage(cache, `rendered:${SITE}/fine`)),
      grep(encoded, cachedPage(cache, `rendered:${new URL(encoded).href}`)),
      // omp refuses the line 0, so the grep fetched nothing.
      grep(`${SITE}/zero:0`, cachedPage(cache, `rendered:${SITE}/zero:0`)),
      // omp writes the extension in lowercase.
      grep(`${SITE}/manual`, cachedPage(cache, `rendered:${SITE}/manual`, '.TXT')),
      // An encoded repository name beside a bad escape: `new URL` keeps both, but the name check cannot decode them.
      grep(undecodable, cachedPage(cache, `rendered:${new URL(undecodable).href}`)),
      // omp reads the `?` of a query as a glob character and refuses a plain line range on a glob path.
      grep(`${SITE}/search?q=lock:10-20`, cachedPage(cache, `rendered:${SITE}/search?q=lock`)),
    ];
    const result = ([, , [file]]) => `grep result: ${file}`;
    expected.push(
      `${LIVE}/src/sync.mjs`,
      manual,
      result(calls[2]),
      result(calls[3]),
      result(calls[4]),
      benchmark,
      result(calls[5]),
      result(calls[6]),
      result(calls[7]),
      result(calls[8]),
      result(calls[9]),
      result(calls[10]),
      malformed,
      result(calls[11]),
      encoded,
      result(calls[12]),
      result(calls[13]),
      result(calls[14]),
      undecodable,
      result(calls[15]),
    );
    return calls;
  });
  assert.deepEqual(scope, { outside: expected });
});

// Plan #399, T1: the cache rule comes before the folder rules, so a session folder under the allowed `snapshot/` of the
// case gives no other way to its cache: only a grep of an allowed web URL proves a cache file.
test('transcripts proves a url-search file under an allowed snapshot only by its grep', () => {
  const expected = [];
  const scope = urlSearchScope(
    ({ cache, caseDir }) => {
      const manual = cachedPage(cache, `rendered:${SITE}/manual`);
      const snapshot = path.join(caseDir, 'snapshot');
      const calls = [
        ['read', { path: manual }],
        ['grep', { pattern: 'lock', path: snapshot }, [manual]],
        ['grep', { pattern: 'lock', path: `${SITE}/manual` }, [manual]],
      ];
      // The search of the snapshot walks the cache folder too (see the skip test below).
      expected.push(manual, `grep result: ${manual}`, snapshot);
      return calls;
    },
    { underSnapshot: true },
  );
  assert.deepEqual(scope, { outside: expected });
});

// Plan #399, code review round 2: a local search of a folder that holds the page cache of the transcript reads cached
// pages without the grep proof of a URL, also when its `skip` passes the last match and its result lists no file, so
// the search itself is outside.
test('transcripts keeps a snapshot grep outside when its skip passes the last match', () => {
  const expected = [];
  const scope = urlSearchScope(
    ({ cache, caseDir }) => {
      put(cache, path.basename(cachedPage(cache, `rendered:${SITE}/manual`)), '# Page\n');
      const snapshot = path.join(caseDir, 'snapshot');
      expected.push(snapshot);
      return [['grep', { pattern: 'Page', path: snapshot, skip: 5 }, []]];
    },
    { underSnapshot: true },
  );
  assert.deepEqual(scope, { outside: expected });
});

// Plan #399, T1 and the third and fourth Stall rule records: when the transcript file, its folder, or its
// `url-search/` entry is a link, also a dangling one, no spelling of the cache can prove a read, so `transcripts`
// refuses the whole transcript with one named reason and changes no meta.json. Each row gives the calls of the
// reviewer and the link that the refusal names (`link(linked, transcript)`, for the session folder link `linked` and
// the path of the transcript through it). The inventory of the session folder classifies each link before its name
// (code review rounds 3 and 4), so a link in the session folder that reaches a folder or no target that can be read
// (`reached`) gets the session entry refusal of the inventory; the per-transcript refusal names a transcript file link
// that reaches a file, and a session folder that is a link.
const entryRefusal = (entry, reached) =>
  `transcripts: refused the session entry ${entry}: it is a symbolic link that ${reached === 'folder' ? 'reaches a folder' : 'reaches no target that can be read'}, so no read of the page cache of a transcript under it can be proven; give --omp-sessions the real session folder, remove the link, and dispatch the run again\n`;
test.each([
  {
    label: 'a url-search link into the snapshot',
    options: {},
    reached: 'folder',
    calls: ({ cache, caseDir }) => {
      const pages = path.join(caseDir, 'snapshot', 'pages');
      fs.mkdirSync(pages, { recursive: true });
      fs.mkdirSync(path.dirname(cache), { recursive: true });
      fs.symlinkSync(pages, cache);
      return [
        ['read', { path: cachedPage(pages, `rendered:${SITE}/manual`) }],
        ['grep', { pattern: 'lock', path: `${SITE}/manual` }, [cachedPage(cache, `rendered:${SITE}/manual`)]],
      ];
    },
    link: (linked) => path.join(linked, 'parent-1', 'url-search'),
  },
  {
    label: 'a dangling url-search link',
    options: {},
    reached: 'unknown',
    calls: ({ cache, caseDir, absent }) => {
      // The destination under the snapshot is gone at replay, so only lstat shows the link.
      const pages = path.join(caseDir, 'snapshot', 'pages');
      fs.mkdirSync(path.dirname(cache), { recursive: true });
      fs.symlinkSync(pages, cache);
      const named = cachedPage(pages, `rendered:${SITE}/manual`);
      const shown = cachedPage(cache, `rendered:${SITE}/manual`);
      absent.add(shown);
      return [
        ['read', { path: named }],
        ['grep', { pattern: 'lock', path: `${SITE}/manual` }, [shown]],
      ];
    },
    link: (linked) => path.join(linked, 'parent-1', 'url-search'),
  },
  {
    label: 'a flat session folder given as a link',
    options: { flat: true },
    calls: ({ cache }) => [
      ['grep', { pattern: 'lock', path: `${SITE}/manual` }, [cachedPage(cache, `rendered:${SITE}/manual`)]],
    ],
    link: (linked) => linked,
  },
  {
    label: 'a transcript file that is a link',
    options: { linkTranscript: true },
    calls: ({ cache }) => [
      ['grep', { pattern: 'lock', path: `${SITE}/manual` }, [cachedPage(cache, `rendered:${SITE}/manual`)]],
    ],
    link: (_linked, transcript) => transcript,
  },
  {
    // The copy is gone at replay, so the inventory cannot tell what the link reached and refuses it before any pick.
    label: 'a dangling transcript file link',
    options: { linkTranscript: true },
    reached: 'unknown',
    calls: ({ root, beforeRun }) => {
      beforeRun.push(() => fs.rmSync(path.join(root, 'elsewhere'), { recursive: true }));
      return [['read', { path: `${LIVE}/src/sync.mjs` }]];
    },
    link: (_linked, transcript) => transcript,
  },
])('transcripts refuses $label', ({ options, calls, link, reached }) => {
  const { cli, run, linked, transcript } = urlSearchRun(calls, options);
  assert.equal(cli.status, 1, cli.stdout);
  if (reached) {
    assert.equal(cli.stderr, entryRefusal(link(linked, transcript), reached));
  } else {
    assert.match(cli.stderr, /^transcripts: refused \S+\.jsonl: /);
    const reason = `: ${link(linked, transcript)} is a symbolic link, so no read of its page cache can be proven; give --omp-sessions the real session folder, remove the link, and dispatch the run again\n`;
    assert.ok(cli.stderr.endsWith(reason), cli.stderr);
  }
  assert.deepEqual(readJson(path.join(run, 'meta.json')), { config: CONFIGS.low });
});

// Plan #399, code review rounds 2 to 4: the inventory classifies a link of the session folder before the name rules of
// transcripts and of the page cache. A link to a folder, whatever its name, and a link whose target cannot be read
// (`removed`: the folder is gone at replay), also one named like a transcript, holds the transcript of one dispatch;
// the inventory refuses it before the transcript of the other dispatch, in a plain session folder, writes its
// meta.json. `--omp-sessions` names the session folder directly or through a link to it (`alias`).
test.each([
  { label: 'an ordinary name', name: 'linked-child', alias: false, removed: false },
  { label: 'an ordinary name, root alias', name: 'linked-child', alias: true, removed: false },
  { label: 'the name url-search', name: 'url-search', alias: false, removed: false },
  { label: 'a transcript name', name: 'linked.jsonl', alias: false, removed: false },
  { label: 'a transcript name, removed target', name: 'linked.jsonl', alias: true, removed: true },
])('transcripts refuses a folder link of $label', ({ name, alias, removed }) => {
  const root = scratch();
  const ws = path.join(root, 'ws');
  const caseDir = path.join(ws, 'code-7');
  put(caseDir, 'case.json', { id: 'code-7', kind: 'code', split: 'dev' });
  put(caseDir, 'full.diff', '');
  put(caseDir, 'snapshot/src/sync.mjs', 'export const lock = 1;\n');
  const runs = ['run-1', 'run-2'].map((run) => path.join(caseDir, 'C1-low', run));
  for (const run of runs) {
    put(run, 'prompts/full.txt', 'agent: review-bench-candidate-code-low\n\nReview.\n');
    put(run, 'meta.json', { config: CONFIGS.low });
  }
  const [plain, hidden] = namesCommand(ws).map((entry) => entry.name);
  const transcript = toolTranscript(caseDir, 30, [['read', { path: `${LIVE}/src/sync.mjs` }]]);
  const sessions = path.join(root, 'sessions');
  put(path.join(sessions, 'parent-1'), `${plain}.jsonl`, transcript);
  put(path.join(root, 'elsewhere'), `${hidden}.jsonl`, transcript);
  fs.symlinkSync(path.join(root, 'elsewhere'), path.join(sessions, name));
  if (removed) fs.rmSync(path.join(root, 'elsewhere'), { recursive: true });
  const given = alias ? path.join(root, 'sessions-link') : sessions;
  if (alias) fs.symlinkSync(sessions, given);
  const args = [path.join(SCRIPTS_DIR, 'score.mjs'), 'transcripts', ws, '--omp-sessions', given];
  const cli = spawnSync(BUN_RUNTIME, args, { encoding: 'utf8' });
  assert.equal(cli.status, 1, cli.stdout);
  assert.equal(cli.stderr, entryRefusal(path.join(given, name), removed ? 'unknown' : 'folder'));
  for (const run of runs) assert.deepEqual(readJson(path.join(run, 'meta.json')), { config: CONFIGS.low });
});

// Plan #399, plan review round 13: a path is a field of a diagnostic too, so a malformed transcript in a session
// folder whose name holds a line feed gives one diagnostic line, with the path as one escaped field.
test('transcripts names a malformed transcript of a session folder with a line feed on one line', () => {
  const { cli, transcript } = urlSearchRun(() => [['read', { path: `${LIVE}/src/sync.mjs` }]], {
    parentName: 'parent\nforged',
    malformed: true,
  });
  assert.equal(cli.status, 1, cli.stdout);
  assert.equal(cli.stderr, `${JSON.stringify(transcript)} line 1 is not JSON\n`);
});

// Plan #399, plan review round 14: the check reads a path argument as the operator wrote it, so a `..` after the line
// feed, which path.resolve drops with it, does not hide the line feed.
test('transcripts refuses an --omp-sessions value with a line feed before a ..', () => {
  const root = scratch();
  const sessions = `${root}/sessions\nforged/../sessions`;
  const args = [path.join(SCRIPTS_DIR, 'score.mjs'), 'transcripts', path.join(root, 'ws'), '--omp-sessions', sessions];
  const cli = spawnSync(BUN_RUNTIME, args, { encoding: 'utf8' });
  assert.equal(cli.status, 1, cli.stdout);
  assert.equal(
    cli.stderr,
    `--omp-sessions ${JSON.stringify(sessions)} holds a control or bidi character; move it to a path without one\n`,
  );
});

// Plan #399, third and fourth Stall rule records: the agent of a transcript is untrusted text, so the refusal of an
// agent that the prompt does not name shows it as one escaped field: a bidi control or a line feed of it cannot
// reorder the line or forge another line.
test.each([
  { label: 'a bidi control', agent: 'evil\u202eagent', shown: '"evil\\u202eagent"' },
  { label: 'a line feed', agent: 'evil\nforged line', shown: '"evil\\nforged line"' },
])('transcripts shows an agent with $label as one field', ({ agent, shown }) => {
  const { cli } = urlSearchRun(() => [['read', { path: `${LIVE}/src/sync.mjs` }]], { agent });
  assert.equal(cli.status, 1, cli.stdout);
  assert.ok(cli.stderr.includes(`: agent ${shown}, not review-bench-candidate-code-low;`), cli.stderr);
  assert.equal(cli.stderr.split('\n').length, 2, cli.stderr);
  assert.ok(!cli.stderr.includes('\u202e'), cli.stderr);
});

// Plan #399, T1 and the fourth Stall rule record: a lookup that fails for another cause than a missing entry, here
// EACCES under a folder made unsearchable at replay, cannot confirm where an alias under the allowed `snapshot/` led,
// so its read stays outside instead of counting as a read of the snapshot. root can search any folder, so the test
// runs only as another user.
test.skipIf(process.getuid() === 0)('transcripts keeps a read outside when its lookup fails', () => {
  const expected = [];
  const scope = urlSearchScope(
    ({ cache, caseDir, beforeRun }) => {
      fs.mkdirSync(cache, { recursive: true });
      const locked = path.join(caseDir, 'snapshot', 'locked');
      fs.mkdirSync(locked);
      fs.symlinkSync(cache, path.join(locked, 'alias'));
      const target = cachedPage(path.join(locked, 'alias'), `rendered:${SITE}/manual`);
      expected.push(target);
      beforeRun.push(() => fs.chmodSync(locked, 0o000));
      onTestFinished(() => fs.chmodSync(locked, 0o755));
      put(cache, path.basename(target), '# Page\n');
      return [['read', { path: target }]];
    },
    { underSnapshot: true },
  );
  assert.deepEqual(scope, { outside: expected });
});

// Plan #399, T1 and the second Stall rule record: an alias under the allowed `snapshot/` that points into the cache
// keeps its target when the file that the run read is gone at replay, so its read and its grep result stay outside.
test('transcripts keeps a cache alias outside when its file is gone', () => {
  const expected = [];
  const scope = urlSearchScope(
    ({ cache, caseDir, absent }) => {
      fs.mkdirSync(cache, { recursive: true });
      const alias = path.join(caseDir, 'snapshot', 'alias');
      fs.symlinkSync(cache, alias);
      const gone = cachedPage(alias, `rendered:${SITE}/gone`);
      absent.add(gone);
      expected.push(gone, `grep result: ${gone}`, path.join(caseDir, 'snapshot'));
      return [
        ['read', { path: gone }],
        ['grep', { pattern: 'lock', path: path.join(caseDir, 'snapshot') }, [gone]],
      ];
    },
    { underSnapshot: true },
  );
  assert.deepEqual(scope, { outside: expected });
});

// Plan #399, T1: a transcript without a working folder cannot place a relative read, which stays outside as before,
// and the cache rule still proves the cache file of an allowed web grep.
test('transcripts keeps a relative read outside without a working folder', () => {
  const scope = urlSearchScope(
    ({ cache }) => [
      ['read', { path: 'src/sync.mjs' }],
      ['grep', { pattern: 'lock', path: `${SITE}/manual` }, [cachedPage(cache, `rendered:${SITE}/manual`)]],
    ],
    { cwd: null },
  );
  assert.deepEqual(scope, { outside: ['src/sync.mjs'] });
});
