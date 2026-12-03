#!/usr/bin/env bun
// capture.mjs runs omp with a local fake model for the fixture kinds of tests/fixtures/omp/, redacts the transcripts,
// and writes the checked redacted copies to `--out`:
//
//   bun capture.mjs --omp <binary> --bwrap <path> --out <dir>
//
// The script makes a scratch root with `<checkout>/docks-kit scratch new capture-project`. Every target of the capture
// is in that root: the isolated omp home and state, the project (the working folder of every session and the
// `project` of `prepare.mjs agents` and `probe`), the `baseline-dir` of `agents`, and the `out` workspace of `probe`.
// A worker runs under `<bwrap> --die-with-parent --dev-bind / / --proc /proc --ro-bind <checkout> <checkout>
// --unshare-net --unshare-pid`, so it has its own network namespace with only the loopback interface and its own PID
// namespace, and it cannot write to the checkout. Before omp starts, the worker
// prints three checks, and it stops with exit 1 when one fails:
//
//   network: own namespace, interfaces lo
//   checkout: read-only (EROFS)
//   targets: under the scratch root
//
// The worker starts a local OpenAI-compatible fake provider (`auth: none`, models with a `thinking` ladder) on the
// loopback interface and runs the omp binary `--omp` with the same isolated environment as
// `.agents/skills/verify/scripts/omp-smoke.ts`: only PATH, USER, LANG, TERM, and LC_* of the parent, with HOME,
// PI_CONFIG_DIR, XDG_STATE_HOME, TMPDIR, and DOCKS_KIT_TALK_DIR in the scratch root. It links the kit plugin of the
// checkout and copies `.agents/skills/unslop` into the project. Scripted model turns then produce each kind:
//
// - probe: `prepare.mjs agents` and `probe` with that omp, and a main session that dispatches the reviewer and the
//   manager prompt of the probe; the reviewer reads the skill of its plugin root, and both reply `ready`;
// - code-reviewer: the `code-reviewer` agent of the kit plugin reads `skill://code-reviewer/SKILL.md`, `skill://unslop`,
//   a file with a line longer than the column limit, a range of a long file that omp cuts at its byte limit, and a
//   long file that omp cuts at its line limit (omp 19.4 pages a file read at a line boundary and cuts no middle);
// - nested: a `task` agent dispatches a `scout` agent (`task.maxRecursionDepth: 2`), which reads a file, reads a
//   missing file (a failed tool call), and calls `find`, whose judge requests are `model_usage` side calls;
// - failed-request: an agent pinned to a model whose fallback chain has two more models; the fake provider answers the
//   first two with HTTP 400, and the third serves the reply;
// - main-session: the `-p` main session with two prompts that dispatched the failed-request agent (a `task-label` side
//   call) and then called `find`.
//
// The worker writes the raw transcripts to a stage folder in the scratch root. After each session, it checks the
// transcripts of the kind with the transcript shape check of score.mjs, and a problem stops the script with exit 1,
// the kind, the transcript, and the problem. After the worker ends, the parent prints the redact.mjs options as one
// JSON array on the line `redact: [...]`; then capture-flow.mjs (finishCapture) redacts each staged transcript of
// FIXTURE_KINDS into the scratch root with redact.mjs and these options (`--keep-reply` for the probe reviewer and
// manager, `--require-reply` for the failed request), and checks each redacted copy with the record check of its kind
// and the path check of fixture-records.mjs (pathRootProblems), the checks of the fixture tests; a problem stops the
// script with exit 1 and the kind. Only when every kind passes does the parent make `--out` and write to it the six
// redacted copies, byte for byte as it checked them (each `checked <name> sha256 <hex>` line gives the digest), and
// no other staged file; the raw transcripts stay in the scratch root, which the script removes. `--out` must be a path,
// with no `.` or `..` part, that does not exist, in a folder
// that no other user can change (see outputPath, with untrustedFolder of capture-flow.mjs): from `/`
// down to the parent of `--out`, each path part is a folder, not a symbolic link, that belongs to root or to this user
// and is not writable by its group or by others, unless it has the sticky bit and its next part on the path belongs to
// root or to this user (rename(2) then lets no other user rename that part). The parent makes `--out` with mode 0700
// and no parent folders, refuses an existing path, also one that another process made during the run, and checks that
// the new `--out` is a folder of this user, so each entry below `--out` is one that this run made, and no other user
// can replace `--out` or enter it. Another process of the same user can still change it, as any file of that user
// (outside the scope of the script).
// When the writing fails, the parent removes only the entries that it wrote, `--out` included, and names each one
// that it could not remove. Read each copy in `--out` for private text before it becomes a fixture. A startup command
// of omp (the plugin link and the omp calls of
// `prepare.mjs`) that does not end within STARTUP_TIMEOUT_MS stops the script with the command.
// The real path of the checkout and the home folder (the real path of HOME, which capture gives both scratch commands
// as HOME and redact.mjs as `--home`) must pass rootsProblem of fixture-records.mjs, the rule of redact.mjs (portable,
// not `/`, outside `/fixture-home`, not in a moved path of movedPaths, not the same folder), and the scratch base
// `<home>/.cache/docks-kit/scratch` must pass untrustedFolder up to its deepest existing part (real folders of root
// or of you that others cannot write, or sticky; while the base is not complete, that part not sticky either), the
// trust rule of `docks-kit scratch remove`, before `docks-kit scratch new` makes a folder. The new scratch root is
// checked with the checkout and the home folder, and its whole path with untrustedFolder, before the worker runs;
// else capture stops, and it removes a scratch root that it made.
//
// A SIGINT or SIGTERM ends the control pipes (stdin) of the worker and of a running redaction; capture sends no
// signal. The worker and redact.mjs exit at the end of their pipe, and the end of the PID namespace of the worker ends
// each process that it started. Ctrl+C also sends SIGINT to the redaction (one process group), which can end it in
// its write; capture waits for its exit in each case. A stop recorded before the final check leaves no `--out`; a
// signal after that check does not stop the copy, so an exit with 128 plus a signal number does not prove that there
// is no `--out`. Two limits remain: a startup command that stalls, such as a Git command of `prepare.mjs`, delays the
// end of the worker until it ends, and the removal of the scratch root can start while a sandbox process still ends.
// The script removes the scratch root at the end, also after a stop; the removal runs in its own session, and the
// signal handlers stay until it ends. When the removal fails, the script prints
// `capture: could not remove <root>: <reason>` and exits 1, or 128 plus the number of the signal after a stop.
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  END_FILE,
  FIXTURE_KINDS,
  jsonlRecords,
  LONG_FILE,
  MODELS,
  PROBE_REPLY,
  PROBE_SKILL,
  PROJECT_DIR,
  PROVIDER,
  pathRootProblems,
  recordProblems,
  rootsProblem,
  selector,
  WIDE_FILE,
} from './fixture-records.mjs';
import { prepareAgents, prepareProbe } from './prepare.mjs';
import {
  CaptureError,
  createStop,
  finishCapture,
  GROUP_OR_OTHER_WRITE,
  hasDotPart,
  movedPaths,
  publishCopies,
  STICKY,
  untrustedFolder,
} from './capture-flow.mjs';
import { checkTranscriptShape, dispatchName, transcriptEntries } from './score.mjs';

const SCRIPT = fs.realpathSync(fileURLToPath(import.meta.url));
const CHECKOUT = path.resolve(path.dirname(SCRIPT), '..', '..', '..', '..');
const PLUGIN = path.join(CHECKOUT, 'SoT', '.omp', 'plugin');
const UNSLOP = path.join(CHECKOUT, '.agents', 'skills', 'unslop');
const SCRATCH_LABEL = 'capture-project';
// The same parent variables as omp-smoke.ts ENV_ALLOWLIST, and the LC_* variables.
const ENV_ALLOWLIST = ['PATH', 'USER', 'LANG', 'TERM'];
const CONFIG_DIR_NAME = '.omp-capture';
const EFFORTS = ['low', 'medium', 'high'];
const FAILING = new Set([MODELS.failA, MODELS.failB]);
const COMMAND_TIMEOUT_MS = 180_000;
// The deadline of each startup command of omp.
const STARTUP_TIMEOUT_MS = 120_000;
// The folder of the scratch root where the worker writes the raw transcripts, and the folder of their redacted copies;
// only the checked redacted copies reach `--out`.
const STAGE_DIR = 'out';
const REDACTED_DIR = 'redacted';
const REDACT = path.join(path.dirname(SCRIPT), 'redact.mjs');
const NESTED_PARENT = 'PinRaise194';
const NESTED_CHILD = 'NestedFixtureScout';
const CODE_REVIEW = 'CodeReviewFixture';
const FAIL_PROBE = 'FailProbe';
const FAIL_AGENT = 'capture-fail-probe';
// The line count of LONG_FILE, a file whose whole range is above the byte limit of a read.
const LONG_LINES = 1521;

// The roots that capture names to redact.mjs must pass rootsProblem, the rule of redact.mjs; a symbolic link does not
// help, because capture reads real paths.
const ROOT_ADVICE = 'use a checkout and a home folder at real paths that pass this rule';
const fail = (message) => {
  throw new CaptureError(message);
};

function usageText() {
  return 'usage: bun capture.mjs --omp <binary> --bwrap <path> --out <dir>';
}

// ---------- parent ----------

/**
 * The home folder of `docks-kit scratch new` (engineHome of cli/src/engine-native/home.ts) as a real path, so a
 * trailing `/` or a symbolic link goes; capture checks it, gives it to both scratch commands as HOME, and gives it to
 * redact.mjs as `--home`.
 */
function homeFolder() {
  const home = process.env.HOME || os.homedir();
  try {
    return fs.realpathSync(home);
  } catch (error) {
    return fail(`the home folder ${JSON.stringify(home)} has no real path (${error.code})`);
  }
}

/**
 * The scratch base of the real home folder `home`, the folder in which `docks-kit scratch new` makes its folder
 * (scratchRoot of cli/src/engine-native/scratch.ts), and the first folder on its path that `docks-kit scratch remove`
 * would not trust, or undefined. One walk from `/` down to the deepest existing part judges each part by its own lstat
 * before any lookup below it, by the rule of untrustedFolder: a symbolic link, no folder, an owner other than root or
 * you, or a group or other write without the sticky bit. A sticky part with a group or other write also needs its next
 * part to exist and to belong to root or to you: the sticky bit keeps the entries that exist, not a free name, so
 * another user could make a missing next part first. Only the base itself may be such a part, as its next part is the
 * new scratch root of this run. `docks-kit scratch new` makes each missing part with mode 0700, which no umask widens,
 * and sets the base to 0700.
 */
function scratchBase(home) {
  const base = path.join(home, '.cache', 'docks-kit', 'scratch');
  const uid = process.getuid();
  const trusted = (entry) => entry.uid === 0 || entry.uid === uid;
  const chain = [base];
  for (let dir = path.dirname(base); dir !== chain[0]; dir = path.dirname(dir)) chain.unshift(dir);
  // The last part read when it is sticky with a group or other write: its next part decides.
  let sticky;
  for (const part of chain) {
    let entry;
    try {
      entry = fs.lstatSync(part, { throwIfNoEntry: false });
    } catch {
      return { base, bad: part };
    }
    if (entry === undefined) return { base, bad: sticky };
    if (sticky !== undefined && !trusted(entry)) return { base, bad: sticky };
    if (!entry.isDirectory() || !trusted(entry)) return { base, bad: part };
    sticky = undefined;
    if ((entry.mode & GROUP_OR_OTHER_WRITE) !== 0) {
      if ((entry.mode & STICKY) === 0) return { base, bad: part };
      sticky = part;
    }
  }
  return { base, bad: undefined };
}

/** The scratch root that `docks-kit scratch new` made below the checked home folder `home`. */
function scratchNew(home) {
  const result = spawnSync(path.join(CHECKOUT, 'docks-kit'), ['scratch', 'new', SCRATCH_LABEL], {
    encoding: 'utf8',
    env: { ...process.env, HOME: home },
  });
  const made = result.stdout?.trim().split('\n').pop();
  if (result.status !== 0 || !made || !fs.existsSync(made)) {
    fail(`docks-kit scratch new ${SCRATCH_LABEL} failed: ${result.stderr || String(result.error ?? '')}`);
  }
  return made;
}

/**
 * Removes the scratch root `root` with `docks-kit scratch remove`, with the checked home folder `home` as HOME, and
 * gives true when it was removed. The command runs in its own session, so an interrupt of the terminal does not stop
 * the removal.
 */
function scratchRemove(root, home) {
  const { promise, resolve } = Promise.withResolvers();
  const child = spawn(path.join(CHECKOUT, 'docks-kit'), ['scratch', 'remove', root], {
    env: { ...process.env, HOME: home },
    stdio: ['ignore', 'ignore', 'pipe'],
    detached: true,
  });
  let stderr = '';
  let done = false;
  const end = (removed) => {
    if (done) return;
    done = true;
    if (!removed) console.error(`capture: could not remove ${root}: ${stderr.trim()}`);
    resolve(removed);
  };
  child.stderr.on('data', (part) => {
    stderr += part.toString('utf8');
  });
  child.on('error', (error) => {
    stderr += error.message;
    end(false);
  });
  child.on('close', (code) => end(code === 0));
  return promise;
}

/**
 * Runs the worker under bubblewrap in its own PID namespace and returns its exit status. The stdin of bubblewrap is
 * the control pipe of the worker: a stop of `stop` ends it, and the worker exits at its end. The end of the namespace
 * then ends each process that the worker started, also one in its own session, such as a daemon of omp.
 */
function runWorker({ bwrap, omp, out, root }, stop) {
  const parentNet = fs.readlinkSync('/proc/self/ns/net');
  const argv = [
    '--die-with-parent',
    '--dev-bind',
    '/',
    '/',
    '--proc',
    '/proc',
    '--ro-bind',
    CHECKOUT,
    CHECKOUT,
    '--unshare-net',
    '--unshare-pid',
    process.execPath,
    SCRIPT,
    '--worker',
    '--omp',
    omp,
    '--out',
    out,
    '--root',
    root,
    '--parent-net',
    parentNet,
  ];
  const { promise, resolve } = Promise.withResolvers();
  const child = spawn(bwrap, argv, { stdio: ['pipe', 'inherit', 'inherit'] });
  // A worker that has already ended closed its end of the pipe; ending the pipe then fails, which changes nothing.
  child.stdin.on('error', () => {});
  child.on('error', (error) => {
    console.error(`capture: ${bwrap} did not start: ${error.message}`);
    resolve(1);
  });
  child.on('close', (code) => resolve(code ?? 1));
  stop.stopped.then(() => child.stdin.end());
  return promise;
}

/** Stops when the staged transcripts of `stage` are not the transcripts of FIXTURE_KINDS. */
function checkStaged(stage) {
  const staged = fs
    .readdirSync(stage, { recursive: true })
    .map(String)
    .filter((name) => name.endsWith('.jsonl'))
    .sort();
  const expected = Object.keys(FIXTURE_KINDS).sort();
  if (staged.join('\n') !== expected.join('\n')) {
    fail(`the staged transcripts are ${staged.join(', ')}, not ${expected.join(', ')}`);
  }
}

/**
 * The seams of finishCapture for the staged transcripts of `stage`: `redact` starts the redaction of a transcript into
 * the folder `redacted` with redact.mjs, the options `options`, and the options of its kind; `readCopy` reads a
 * redacted copy; `validate` stops with the kind when a redacted copy misses a record of its kind or has a path outside
 * the fixed roots, and keeps the text of each copy that passes; and `publish` writes those texts to `outDir`.
 */
function captureSeams(stage, redacted, outDir, options) {
  // The redactor reads its control pipe (stdin) and stops at its end: closeControl ends the pipe, on a stop or when
  // the redaction runs past STARTUP_TIMEOUT_MS. `done` settles when the redactor has closed.
  const redact = (name) => {
    const kind = FIXTURE_KINDS[name];
    const target = path.join(redacted, name);
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    const args = [REDACT, path.join(stage, name), target, ...options, '--stdin-control'];
    if (kind === 'probe-reviewer' || kind === 'probe-manager') args.push('--keep-reply');
    if (kind === 'failed-request') args.push('--require-reply');
    const child = spawn(process.execPath, args, { stdio: ['pipe', 'ignore', 'pipe'] });
    // A redactor that has already ended closed its end of the pipe; ending the pipe then fails, which changes nothing.
    child.stdin.on('error', () => {});
    const closeControl = () => child.stdin.end();
    let stderr = '';
    child.stderr.on('data', (part) => {
      stderr += part.toString('utf8');
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      closeControl();
    }, STARTUP_TIMEOUT_MS);
    const { promise: done, resolve, reject } = Promise.withResolvers();
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(new CaptureError(`${kind}: redact.mjs did not start for ${name}: ${error.message}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) reject(new CaptureError(`${kind}: redact.mjs did not end within ${STARTUP_TIMEOUT_MS / 1000} s`));
      else if (code === 0) resolve(0);
      else reject(new CaptureError(`${kind}: redact.mjs could not redact ${name}: ${stderr.trim()}`));
    });
    return { done, closeControl };
  };
  const readCopy = (name) => fs.promises.readFile(path.join(redacted, name), 'utf8');
  // The text of each redacted copy that passed its checks: publish writes these bytes and no others.
  const checked = new Map();
  const validate = (name, text) => {
    const kind = FIXTURE_KINDS[name];
    const records = jsonlRecords(text);
    const problems = [...recordProblems(kind, records), ...pathRootProblems(text, records)];
    if (problems.length) fail(`${kind}: the redacted copy of ${name} has ${problems.join('; ')}`);
    checked.set(name, text);
    console.log(`checked ${name} sha256 ${crypto.createHash('sha256').update(text).digest('hex')}`);
  };
  const copies = (names) => names.map((name) => [name, checked.get(name)]);
  return { redact, readCopy, validate, publish: (names) => publishCopies(outDir, copies(names)) };
}

/**
 * The absolute path of the new folder `--out` `out`. Stops when another user can replace a part of its path
 * (untrustedFolder of capture-flow.mjs), and then when `out` exists; `out` itself is made by this run (publishCopies).
 */
function outputPath(out) {
  const folder = untrustedFolder(out);
  if (folder !== undefined) {
    fail(
      `another user can change the folder ${folder} of --out ${out}, or it is no folder; name an --out path whose ` +
        'parts are folders, not symbolic links, that belong to root or to you and are not writable by their group or ' +
        'by others, or have the sticky bit',
    );
  }
  if (fs.lstatSync(out, { throwIfNoEntry: false }) !== undefined) {
    fail(`--out ${out} exists; name a path that does not exist, and capture makes the folder`);
  }
  return out;
}

async function parent(values) {
  const { omp, bwrap, out } = values;
  if (!omp || !bwrap || !out) fail(usageText());
  for (const [option, file] of [
    ['--omp', omp],
    ['--bwrap', bwrap],
  ]) {
    if (!path.isAbsolute(file) || !fs.statSync(file, { throwIfNoEntry: false })?.isFile()) {
      fail(`${option} ${file} is not an absolute path of a file`);
    }
  }
  // A `.` or `..` part would be gone after path.resolve, before outputPath reads the parts of the path.
  if (hasDotPart(out)) fail(`--out ${out} has a . or .. part; name the path without them`);
  const outDir = outputPath(path.resolve(out));
  const home = homeFolder();
  // The rule of redact.mjs, before docks-kit scratch new makes a folder, so such a root or base leaves nothing behind.
  const moved = await movedPaths();
  const rootProblem = rootsProblem({ 'the checkout': CHECKOUT, 'the home folder': home }, moved);
  if (rootProblem !== undefined) fail(`${rootProblem}; ${ROOT_ADVICE}`);
  const { base, bad } = scratchBase(home);
  if (bad !== undefined) {
    fail(
      `the scratch base ${base} has the part ${bad}, which is a symbolic link, no folder, or a folder that another ` +
        'user can change, so docks-kit scratch remove would refuse its root; make it a folder of root or of you ' +
        'that only its owner can write',
    );
  }
  // A SIGINT or SIGTERM records a stop; the parent ends the worker or the running redaction, removes the scratch root,
  // and exits with 128 plus the number of the signal. The handlers stay until the removal ends, so a later signal does
  // not stop the cleanup.
  const stop = createStop();
  const onSignal = (signal) => {
    if (stop.signal !== null) return;
    console.error(`capture: ${signal}: stop requested`);
    stop.raise(signal);
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  let status = 1;
  // A failure after the scratch root exists waits for its removal, so that a stop during the removal still decides the
  // status.
  let failure;
  try {
    const root = scratchNew(home);
    try {
      const problem = rootsProblem({ 'the checkout': CHECKOUT, 'the scratch root': root, 'the home folder': home }, moved);
      if (problem !== undefined) fail(`${problem}; ${ROOT_ADVICE}`);
      // Another user can make a part of the base between the check and `scratch new`: the trust walk of the new root
      // finds that part before the worker runs.
      const changeable = untrustedFolder(root);
      if (changeable !== undefined) {
        fail(`the scratch root ${root} has the part ${changeable}, which another user can change; remove that part`);
      }
      const stage = path.join(root, STAGE_DIR);
      fs.mkdirSync(stage, { mode: 0o700 });
      if (stop.signal === null) status = await runWorker({ bwrap, omp: path.resolve(omp), out: stage, root }, stop);
      if (stop.signal === null && status === 0) {
        // Each element is one argument of redact.mjs.
        const options = ['--checkout', CHECKOUT, '--scratch', root, '--home', home];
        console.log(`redact: ${JSON.stringify(options)}`);
        checkStaged(stage);
        const seams = captureSeams(stage, path.join(root, REDACTED_DIR), outDir, options);
        status = await finishCapture({ names: Object.keys(FIXTURE_KINDS), stop, ...seams });
      }
    } catch (error) {
      failure = error;
    } finally {
      if (!(await scratchRemove(root, home))) status = 1;
    }
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
  if (stop.signal !== null) {
    if (failure !== undefined) console.error(failure instanceof CaptureError ? `capture: ${failure.message}` : failure);
    // A read or a redaction that a stop left pending keeps Bun alive.
    process.exit(128 + os.constants.signals[stop.signal]);
  }
  if (failure !== undefined) throw failure;
  return status;
}

// ---------- worker: isolation checks ----------

/** The names of the network interfaces of this namespace. */
function interfaces() {
  return fs
    .readFileSync('/proc/self/net/dev', 'utf8')
    .split('\n')
    .slice(2)
    .map((line) => line.split(':')[0].trim())
    .filter(Boolean);
}

function checkNetwork(parentNet) {
  const own = fs.readlinkSync('/proc/self/ns/net');
  const names = interfaces();
  if (own === parentNet) fail(`network: the worker shares the network namespace ${own} of the parent`);
  if (names.join(',') !== 'lo') fail(`network: the worker sees the interfaces ${names.join(', ')}, not only lo`);
  console.log('network: own namespace, interfaces lo');
}

function checkReadOnlyCheckout() {
  const probe = path.join(CHECKOUT, `.capture-write-check-${process.pid}`);
  try {
    fs.writeFileSync(probe, '', { flag: 'wx' });
  } catch (error) {
    if (error?.code === 'EROFS') {
      console.log('checkout: read-only (EROFS)');
      return;
    }
    fail(`checkout: a write to ${CHECKOUT} failed with ${error?.code ?? error}, not EROFS`);
  }
  fs.unlinkSync(probe);
  fail(`checkout: a write to ${CHECKOUT} succeeded`);
}

function checkTargets(root, targets) {
  const realRoot = fs.realpathSync(root);
  const outside = targets.filter((target) => !fs.realpathSync(target).startsWith(`${realRoot}${path.sep}`));
  if (outside.length) fail(`targets: ${outside.join(', ')} not under the scratch root ${realRoot}`);
  console.log('targets: under the scratch root');
}

// ---------- worker: fake provider ----------

const objects = (value) => (Array.isArray(value) ? value.filter((item) => item && typeof item === 'object') : []);
const textOf = (content) =>
  typeof content === 'string'
    ? content
    : objects(content)
        .map((part) => (typeof part.text === 'string' ? part.text : ''))
        .join('\n');
const messagesOf = (request, role) => objects(request.messages).filter((message) => message.role === role);
const assistantTurns = (request) => messagesOf(request, 'assistant').length;
const offeredTool = (request, name) =>
  objects(request.tools)
    .map((tool) => (tool.function && typeof tool.function === 'object' ? tool.function : tool))
    .find((fn) => fn.name === name);

/** One SSE chunk of an OpenAI chat completion stream. */
const chunk = (model, choice, extra = {}) =>
  `data: ${JSON.stringify({ id: 'capture', object: 'chat.completion.chunk', created: 0, model, choices: [choice], ...extra })}\n\n`;

/** Writes a scripted answer: tool calls or a text, then a stop, with a small usage. */
function writeAnswer(res, model, answer) {
  const usage = { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 };
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  if (typeof answer === 'string') {
    res.write(chunk(model, { index: 0, delta: { role: 'assistant', content: answer }, finish_reason: null }));
    res.write(chunk(model, { index: 0, delta: {}, finish_reason: 'stop' }, { usage }));
  } else {
    const calls = answer.map((call, index) => ({
      index,
      id: call.id,
      type: 'function',
      function: { name: call.name, arguments: JSON.stringify(call.arguments) },
    }));
    res.write(chunk(model, { index: 0, delta: { role: 'assistant', tool_calls: calls }, finish_reason: null }));
    res.write(chunk(model, { index: 0, delta: {}, finish_reason: 'tool_calls' }, { usage }));
  }
  res.end('data: [DONE]\n\n');
}

function startProvider(respond) {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (part) => {
      body += part.toString('utf8');
    });
    req.on('end', () => {
      if (req.method !== 'POST' || !req.url?.endsWith('/chat/completions')) {
        res.writeHead(404).end();
        return;
      }
      let request;
      try {
        request = JSON.parse(body);
      } catch {
        res.writeHead(400).end();
        return;
      }
      const model = String(request.model ?? '');
      if (FAILING.has(model)) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `capture: ${model} refuses every request`, type: 'invalid_request_error' } }));
        return;
      }
      const answer = respond(model, request);
      if (request.stream === true) {
        writeAnswer(res, model, answer);
        return;
      }
      const text = typeof answer === 'string' ? answer : 'ok';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'capture',
          object: 'chat.completion',
          created: 0,
          model,
          choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
        }),
      );
    });
  });
  const { promise, resolve, reject } = Promise.withResolvers();
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => resolve(server));
  return promise;
}

function modelsYaml(port) {
  return [
    'providers:',
    `  ${PROVIDER}:`,
    `    baseUrl: http://127.0.0.1:${port}/v1`,
    '    api: openai-completions',
    '    auth: none',
    '    models:',
    ...Object.values(MODELS).flatMap((id) => [
      `      - id: ${id}`,
      `        name: capture ${id}`,
      '        reasoning: true',
      '        thinking:',
      '          mode: effort',
      `          efforts: [${EFFORTS.join(', ')}]`,
      '          defaultLevel: high',
      '        input: [text]',
      '        contextWindow: 128000',
      '        maxTokens: 4096',
      '        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }',
    ]),
    '',
  ].join('\n');
}

function configYaml() {
  return [
    'modelRoles:',
    `  default: ${selector(MODELS.main)}`,
    `  smol: ${selector(MODELS.tiny)}`,
    `  tiny: ${selector(MODELS.tiny)}`,
    `  commit: ${selector(MODELS.tiny)}`,
    `  judge: ${selector(MODELS.judge)}`,
    'retry:',
    '  fallbackChains:',
    `    ${selector(MODELS.failA)}:`,
    `      - ${selector(MODELS.failB)}`,
    `      - ${selector(MODELS.ok)}`,
    'async:',
    '  enabled: false',
    'find:',
    '  enabled: on',
    'task:',
    '  maxRecursionDepth: 2',
    '  agentModelOverrides:',
    `    code-reviewer: ${selector(MODELS.reviewer)}`,
    `    task: ${selector(MODELS.nest)}`,
    `    scout: ${selector(MODELS.scout)}`,
    '',
  ].join('\n');
}

// ---------- worker: omp ----------

/** The environment of omp: the allowed parent variables and the isolated folders, as omp-smoke.ts isolatedEnv. */
function isolatedEnv(folders) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && (ENV_ALLOWLIST.includes(key) || key.startsWith('LC_'))) env[key] = value;
  }
  env.HOME = folders.home;
  env.PI_CONFIG_DIR = CONFIG_DIR_NAME;
  env.XDG_STATE_HOME = folders.stateHome;
  env.TMPDIR = folders.tmpDir;
  env.DOCKS_KIT_TALK_DIR = folders.talk;
  return env;
}

/** Runs omp to its exit. A run past COMMAND_TIMEOUT_MS ends the worker, and with it the PID namespace and omp. */
function runOmpAsync(omp, args, { cwd, env }) {
  const { promise, resolve } = Promise.withResolvers();
  const child = spawn(omp, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  const timer = setTimeout(() => {
    console.error(`capture: ${[omp, ...args].join(' ')} did not end within ${COMMAND_TIMEOUT_MS / 1000} s`);
    process.exit(1);
  }, COMMAND_TIMEOUT_MS);
  child.stdout.on('data', (part) => {
    stdout += part.toString('utf8');
  });
  child.stderr.on('data', (part) => {
    stderr += part.toString('utf8');
  });
  child.on('error', (error) => {
    stderr += String(error);
  });
  child.on('close', (code) => {
    clearTimeout(timer);
    resolve({ status: code, stdout, stderr });
  });
  return promise;
}

/** Every transcript file under `dir`, relative to it. */
function transcripts(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { recursive: true })
    .map(String)
    .filter((file) => file.endsWith('.jsonl'));
}

/** The task call arguments of one dispatch in the shape of the task tool schema of the request. */
function taskArguments(request, dispatches) {
  const schema = offeredTool(request, 'task')?.parameters;
  if (!schema?.properties) fail('the task tool has no parameter schema');
  const item = ({ name, agent, task }) => ({ name, agent, task, solutionSpace: 'One reply.' });
  if (schema.properties.tasks) return [{ context: 'Capture of omp fixtures.', tasks: dispatches.map(item) }];
  return dispatches.map(item);
}

/** Tool calls of a `task` dispatch: one call for a batch schema, else one call per dispatch. */
function taskCalls(request, id, dispatches) {
  return taskArguments(request, dispatches).map((args, index) => ({ id: `${id}-${index}`, name: 'task', arguments: args }));
}

const read = (id, target) => [{ id, name: 'read', arguments: { path: target } }];

// ---------- worker: kinds ----------

async function worker(values) {
  const omp = values.omp;
  const out = values.out;
  const root = values.root;
  // The parent stops the capture by ending the control pipe, the stdin of the worker.
  process.stdin.on('end', () => {
    console.error('capture: the control pipe of the worker closed: stopping');
    process.exit(1);
  });
  process.stdin.resume();
  checkNetwork(values['parent-net']);
  checkReadOnlyCheckout();

  const folders = {
    // Not `home`: a fixture path with `/home/` reads as a personal path in the fixture test.
    home: path.join(root, 'omp-home'),
    stateHome: path.join(root, 'state'),
    tmpDir: path.join(root, 'tmp'),
    talk: path.join(root, 'talk'),
    project: path.join(root, PROJECT_DIR),
    baseline: path.join(root, 'baseline-plugin'),
    probe: path.join(root, 'probe-ws'),
  };
  const stateDir = path.join(folders.home, CONFIG_DIR_NAME);
  const agentDir = path.join(stateDir, 'agent');
  for (const dir of [...Object.values(folders), agentDir]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  checkTargets(root, [...Object.values(folders), stateDir, agentDir]);

  // A fresh sweep stamp: the session start of hygiene.ts does not start `docks-kit tidy --apply`.
  const stamp = path.join(folders.home, '.cache', 'docks-kit', 'tidy.stamp');
  fs.mkdirSync(path.dirname(stamp), { recursive: true, mode: 0o700 });
  fs.writeFileSync(stamp, '');

  const env = isolatedEnv(folders);
  const ompRun = (args, cwd = folders.project) => runOmpAsync(omp, args, { cwd, env });
  // A startup command of omp: it stops the capture with the command when it cannot start or runs past its deadline.
  const ompSync = (args, { cwd } = {}) => {
    const result = spawnSync(omp, args, {
      cwd: cwd ?? folders.project,
      env,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      timeout: STARTUP_TIMEOUT_MS,
      killSignal: 'SIGKILL',
    });
    if (result.error) {
      const command = [omp, ...args].join(' ');
      fail(
        result.error.code === 'ETIMEDOUT'
          ? `${command} did not end within ${STARTUP_TIMEOUT_MS / 1000} s`
          : `${command} did not start: ${result.error.message}`,
      );
    }
    return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  };

  // The project: the unslop skill, the files that the reviewers read, and the agent of the failed requests.
  fs.cpSync(UNSLOP, path.join(folders.project, '.agents', 'skills', 'unslop'), { recursive: true });
  fs.writeFileSync(path.join(folders.project, WIDE_FILE), `${'wide '.repeat(400)}\n`);
  fs.writeFileSync(
    path.join(folders.project, LONG_FILE),
    // About 200 KB, above the 50 KB byte limit of a read, so a read of all its lines stops at that limit.
    Array.from({ length: LONG_LINES }, (_, index) => `+line ${index + 1} ${'of the long capture diff '.repeat(5)}\n`).join(''),
  );
  fs.writeFileSync(
    path.join(folders.project, END_FILE),
    Array.from({ length: 4000 }, (_, index) => `end line ${index + 1}\n`).join(''),
  );
  fs.mkdirSync(path.join(folders.project, '.omp', 'agents'), { recursive: true });
  fs.writeFileSync(
    path.join(folders.project, '.omp', 'agents', `${FAIL_AGENT}.md`),
    `---\nname: ${FAIL_AGENT}\ndescription: Replies to one capture request. Only for capture.mjs.\nmodel: ${selector(MODELS.failA)}\nthinking-level: high\n---\n\nReply with one line.\n`,
  );

  // A scripted answer that cannot be made becomes a text answer, and the session that sent the request stops the
  // capture with the problem after omp ends.
  const state = { kind: null, probe: null, problems: [] };
  const server = await startProvider((model, request) => {
    try {
      return scriptedReply(model, request, state, folders);
    } catch (error) {
      state.problems.push(`${model}: ${error.message}`);
      return 'capture: no scripted answer';
    }
  });
  try {
    const { port } = server.address();
    fs.writeFileSync(path.join(agentDir, 'models.yml'), modelsYaml(port));
    fs.writeFileSync(path.join(agentDir, 'config.yml'), configYaml());
    const link = ompSync(['plugin', 'link', PLUGIN]);
    if (link.status !== 0) fail(`${omp} plugin link ${PLUGIN} exited ${link.status}: ${link.stderr.trim()}`);

    const sessions = path.join(agentDir, 'sessions');
    /** Runs one main session and returns the transcripts that it added. */
    const session = async (kind, prompts) => {
      state.kind = kind;
      const before = new Set(transcripts(sessions));
      const result = await ompRun(['-p', '--mode', 'json', '--model', selector(MODELS.main), '--no-title', ...prompts]);
      if (result.status !== 0) fail(`${kind}: the omp session exited ${result.status}: ${(result.stderr || result.stdout).trim().slice(0, 400)}`);
      if (state.problems.length) fail(`${kind}: the fake model had no scripted answer: ${state.problems.join('; ')}`);
      return transcripts(sessions).filter((file) => !before.has(file));
    };
    /**
     * Copies the transcript `file` of the sessions folder to `name` in the out folder, and stops when it fails the
     * transcript shape check of score.mjs.
     */
    const keep = (kind, files, pattern, name) => {
      const file = files.find((entry) => pattern.test(entry));
      if (file === undefined) fail(`${kind}: omp wrote no transcript ${pattern} (it wrote ${files.join(', ') || 'none'})`);
      fs.mkdirSync(path.dirname(path.join(out, name)), { recursive: true });
      fs.copyFileSync(path.join(sessions, file), path.join(out, name));
      try {
        checkTranscriptShape(transcriptEntries(fs.readFileSync(path.join(out, name), 'utf8'), name), name);
      } catch (error) {
        fail(`${kind}: ${error.message}`);
      }
      return name;
    };

    // probe
    const run = (args, options) => ompSync(args, options);
    preparing(() =>
      prepareAgents(
        {
          'baseline-ref': 'HEAD',
          model: selector(MODELS.review),
          efforts: 'low',
          // The fake provider is in no tier family, so its configurations get the tier null.
          tiers: 'default',
          'fixer-model': selector(MODELS.manager),
          'fixer-effort': 'high',
          'manager-model': selector(MODELS.manager),
          'manager-effort': 'high',
          project: folders.project,
          'baseline-dir': folders.baseline,
        },
        CHECKOUT,
        { run },
      ),
    );
    preparing(() => prepareProbe({ out: folders.probe, project: folders.project }, CHECKOUT, { run }));
    const prompts = probePrompts(folders.probe);
    state.probe = prompts;
    const probeFiles = await session('probe', ['[capture:probe] Dispatch the probe prompts.']);
    const probeNames = prompts.map(({ name }) => keep('probe', probeFiles, new RegExp(`(^|[./])${name}\\.jsonl$`), `${name}.jsonl`));
    console.log(`probe: ${probeNames.join(', ')}`);

    // code-reviewer
    const codeFiles = await session('code-reviewer', ['[capture:code-reviewer] Dispatch the code reviewer.']);
    const codeName = keep('code-reviewer', codeFiles, new RegExp(`(^|[./])${CODE_REVIEW}\\.jsonl$`), `${CODE_REVIEW}.jsonl`);
    console.log(`code-reviewer: ${codeName}`);

    // nested
    const nestedFiles = await session('nested', ['[capture:nested] Dispatch the nested task.']);
    const nestedName = `${NESTED_PARENT}/${NESTED_PARENT}.${NESTED_CHILD}.jsonl`;
    console.log(`nested: ${keep('nested', nestedFiles, new RegExp(`[./]${NESTED_CHILD}\\.jsonl$`), nestedName)}`);

    // failed-request and main-session
    const mainFiles = await session('main-session', [
      '[capture:main-session] Dispatch the failing agent.',
      '[capture:main-session] Find the agent.',
    ]);
    console.log(`failed-request: ${keep('failed-request', mainFiles, new RegExp(`(^|[./])${FAIL_PROBE}\\.jsonl$`), `${FAIL_PROBE}.jsonl`)}`);
    // The main transcript is the shallowest new file; the transcripts of its agents are in a folder below it.
    const [mainFile] = [...mainFiles].sort((a, b) => a.split(path.sep).length - b.split(path.sep).length);
    console.log(`main-session: ${keep('main-session', mainFiles, new RegExp(`^${escape(mainFile ?? '')}$`), 'main-session.jsonl')}`);
  } finally {
    server.close();
  }
}

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The probe prompts that `prepare.mjs probe` wrote: each with its dispatch name, agent, and task. */
function probePrompts(ws) {
  const files = fs
    .readdirSync(ws, { recursive: true })
    .map(String)
    .filter((file) => file.endsWith('.txt'))
    .sort();
  if (files.length !== 2) fail(`probe: prepare.mjs probe wrote ${files.length} prompts, not 2`);
  return files.map((file) => {
    const [caseId, arm, run] = file.split(path.sep);
    const reviewer = path.basename(file, '.txt');
    const text = fs.readFileSync(path.join(ws, file), 'utf8');
    const agent = /^agent: (\S+)/.exec(text)?.[1] ?? fail(`probe: ${file} names no agent`);
    return { name: dispatchName(caseId, arm, run, reviewer), agent, task: text };
  });
}

/** The answer of the fake provider to one request of `model`. */
function scriptedReply(model, request, state, folders) {
  const turn = assistantTurns(request);
  switch (model) {
    case MODELS.tiny:
      return 'Capture label';
    case MODELS.judge:
      return judgeAnswer(request);
    case MODELS.main:
      return mainAnswer(request, state, turn);
    case MODELS.review:
      // The probe reviewer reads the skill of its plugin root once and replies PROBE_REPLY.
      return turn === 0 ? read('probe-read', path.join(CHECKOUT, PROBE_SKILL)) : PROBE_REPLY;
    case MODELS.manager:
      return PROBE_REPLY;
    case MODELS.reviewer:
      return reviewerAnswer(turn, folders);
    case MODELS.nest:
      return turn === 0
        ? taskCalls(request, 'nested-child', [
            { name: NESTED_CHILD, agent: 'scout', task: 'Read the capture files and find the long diff.' },
          ])
        : 'nested done';
    case MODELS.scout:
      return [
        read('scout-read', path.join(folders.project, END_FILE)),
        read('scout-missing', path.join(folders.project, 'no-such-file.txt')),
        [{ id: 'scout-find', name: 'find', arguments: { query: 'the long capture diff', grep_keywords: ['capture'] } }],
      ][turn] ?? 'scout done';
    case MODELS.ok:
      return 'fallback served';
    default:
      return 'ok';
  }
}

function mainAnswer(request, state, turn) {
  const users = messagesOf(request, 'user').length;
  switch (state.kind) {
    case 'probe':
      return turn === 0 ? taskCalls(request, 'probe-task', state.probe) : 'probe dispatched';
    case 'code-reviewer':
      return turn === 0
        ? taskCalls(request, 'code-task', [
            { name: CODE_REVIEW, agent: 'code-reviewer', task: 'Review the capture files of this folder.' },
          ])
        : 'review dispatched';
    case 'nested':
      return turn === 0
        ? taskCalls(request, 'nest-task', [{ name: NESTED_PARENT, agent: 'task', task: 'Dispatch one scout.' }])
        : 'nested dispatched';
    case 'main-session':
      if (users <= 1) {
        return turn === 0
          ? taskCalls(request, 'fail-task', [{ name: FAIL_PROBE, agent: FAIL_AGENT, task: 'Reply with one line.' }])
          : 'failing agent dispatched';
      }
      return /find/.test(lastToolNames(request).join(','))
        ? 'agent found'
        : [{ id: 'main-find', name: 'find', arguments: { query: 'the agent of the failed requests', grep_keywords: ['capture'] } }];
    default:
      return 'ok';
  }
}

/** The names of the tool calls of the last assistant message of a request. */
function lastToolNames(request) {
  const last = messagesOf(request, 'assistant').at(-1);
  return objects(last?.tool_calls).map((call) => call.function?.name ?? '');
}

function reviewerAnswer(turn, folders) {
  return (
    [
      read('skill-code-reviewer', 'skill://code-reviewer/SKILL.md'),
      read('skill-unslop', 'skill://unslop'),
      read('wide-read', path.join(folders.project, WIDE_FILE)),
      read('long-read', `${path.join(folders.project, LONG_FILE)}:1-${LONG_LINES}`),
      read('end-read', path.join(folders.project, END_FILE)),
    ][turn] ?? 'No findings.'
  );
}

/**
 * The answer of the judge model: a `submit_judgment` call when the request offers that tool, else the text. A batched
 * request asks one `<question id>: <answer>` line per question; a single question asks one label, from its
 * `Answer with exactly one` line or, for a passage question, from the first key of its `<criteria>` block. Each answer
 * is the first label that its question offers, so the judge never needs a fallback model.
 */
function judgeAnswer(request) {
  const text = objects(request.messages)
    .map((message) => textOf(message.content))
    .join('\n');
  const label = /Answer with exactly one (?:word|of): `([^`]+)`/;
  const criterion = /<criteria>\s*"([^"]+)":/;
  const questions = [...text.matchAll(/Question `([^`]+)`:[\s\S]*?Answer with exactly one (?:word|of): `([^`]+)`/g)];
  const reply = questions.length
    ? questions.map(([, id, first]) => `${id}: ${first}`).join('\n')
    : (label.exec(text)?.[1] ??
      criterion.exec(text)?.[1] ??
      fail(`the judge request asks no known question: ${text.slice(0, 200)}`));
  return offeredTool(request, 'submit_judgment')
    ? [{ id: 'judgment', name: 'submit_judgment', arguments: { answer: reply } }]
    : reply;
}

/** Runs a `prepare.mjs` command; its stop becomes a stop of the capture with the same message. */
function preparing(command) {
  try {
    command();
  } catch (error) {
    if (error instanceof Error && error.constructor.name === 'UsageError') fail(`prepare.mjs: ${error.message}`);
    throw error;
  }
}

// ---------- main ----------

async function main() {
  let values;
  try {
    ({ values } = parseArgs({
      args: process.argv.slice(2),
      options: {
        omp: { type: 'string' },
        bwrap: { type: 'string' },
        out: { type: 'string' },
        worker: { type: 'boolean' },
        root: { type: 'string' },
        'parent-net': { type: 'string' },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (error) {
    fail(`${error.message}\n${usageText()}`);
  }
  if (values.worker) {
    await worker(values);
    return 0;
  }
  return parent(values);
}

try {
  process.exitCode = await main();
} catch (error) {
  if (!(error instanceof CaptureError)) throw error;
  console.error(`capture: ${error.message}`);
  process.exitCode = 1;
}
// The worker reads its control pipe until the pipe ends, so it exits here.
if (process.argv.includes('--worker')) process.exit();
