// scripts/capture.mjs and scripts/redact.mjs without a real omp. The capture cases run capture.mjs with B1, a fake
// bubblewrap that stages copies of the fixtures of tests/fixtures/omp/ as the worker would, and check what capture
// publishes to `--out`. The redact.mjs cases check its root moves, its stop on the end of its control input during a
// blocked read, paths that score.mjs reads, and its stop on a file URI. The file sends no signal; each child is a
// direct child that the test joins.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { onTestFinished, test } from 'vitest';
import { BUN_RUNTIME } from '../../../../cli/test/lib/cliEntry.ts';
import { FIXTURE_KINDS, recordProblems } from '../scripts/fixture-records.mjs';
import { transcriptSession } from '../scripts/score.mjs';
import { put, REPO_ROOT, SCRIPTS_DIR, scratch } from './helpers.mjs';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'omp');
const CAPTURE = path.join(SCRIPTS_DIR, 'capture.mjs');
const REDACT = path.join(SCRIPTS_DIR, 'redact.mjs');
// The checkout that capture.mjs redacts: the folder of its scripts, with each link resolved.
const CHECKOUT = fs.realpathSync(REPO_ROOT);
const DOCKS_KIT = path.join(CHECKOUT, 'docks-kit');
const NAMES = Object.keys(FIXTURE_KINDS);
// The deadline of the readiness and the exit of the redactor in case 4, and the deadline of its cleanup.
const DEADLINE_MS = 5000;
const CLEANUP_MS = 5000;
const POLL_MS = 10;

// B1: it checks that `--out` is the existing stage `<root>/out` of the worker, copies FAKE_STAGE into it, and writes
// the scratch root to FAKE_ROOT_FILE. As another process during the run, it also makes the folder FAKE_OUT_DIR with the
// file `note` when the test names it.
const B1 = `#!/bin/sh
set -eu
out='' root=''
while [ $# -gt 0 ]; do case "$1" in --out) out=$2 ;; --root) root=$2 ;; esac; shift; done
if [ -z "$root" ] || [ "$out" != "$root/out" ] || [ ! -d "$out" ]; then
  echo "B1: --out must be the existing worker stage <root>/out" >&2; exit 2
fi
cp -R "$FAKE_STAGE/." "$out/"
printf '%s\\n' "$root" > "$FAKE_ROOT_FILE"
if [ -n "\${FAKE_OUT_DIR:-}" ]; then mkdir "$FAKE_OUT_DIR"; printf 'another writer\\n' > "$FAKE_OUT_DIR/note"; fi
`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const jsonl = (records) => `${records.map((record) => JSON.stringify(record)).join('\n')}\n`;
const readJsonl = (file) =>
  fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
// Each entry under `dir`, relative to it, sorted.
const entries = (dir) =>
  fs
    .readdirSync(dir, { recursive: true })
    .map(String)
    .sort();

/**
 * A capture setup: B1, a stage with copies of the fixtures that `change(stage)` can edit, and an `--out` path that
 * does not exist. When the test ends, it removes the scratch root of the capture with `docks-kit scratch remove` when
 * capture left it.
 */
function captureSetup(change = () => {}) {
  const dir = scratch();
  const b1 = path.join(dir, 'bwrap');
  fs.writeFileSync(b1, B1, { mode: 0o755 });
  const stage = path.join(dir, 'stage');
  fs.cpSync(FIXTURES, stage, { recursive: true });
  change(stage);
  const out = path.join(dir, 'out');
  const rootFile = path.join(dir, 'root');
  onTestFinished(() => {
    if (!fs.existsSync(rootFile)) return;
    const root = fs.readFileSync(rootFile, 'utf8').trim();
    if (!fs.existsSync(root)) return;
    const removal = spawnSync(DOCKS_KIT, ['scratch', 'remove', root], { encoding: 'utf8' });
    assert.equal(removal.status, 0, `docks-kit scratch remove ${root}: ${removal.stderr}`);
  });
  return { b1, stage, out, rootFile };
}

/**
 * Runs capture.mjs with B1 as its omp and its bubblewrap, with the extra environment `env` for B1, and gives its exit
 * code and output after its close.
 */
function runCapture({ b1, stage, out, rootFile }, env = {}) {
  const { promise, resolve, reject } = Promise.withResolvers();
  const child = spawn(BUN_RUNTIME, [CAPTURE, '--omp', b1, '--bwrap', b1, '--out', out], {
    env: { ...process.env, ...env, FAKE_STAGE: stage, FAKE_ROOT_FILE: rootFile },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (part) => {
    stdout += part.toString('utf8');
  });
  child.stderr.on('data', (part) => {
    stderr += part.toString('utf8');
  });
  child.on('error', reject);
  child.on('close', (code) => resolve({ code, stdout, stderr }));
  return promise;
}

test('capture publishes only the six checked redacted copies, byte for byte, and no other staged file', async () => {
  const setup = captureSetup((stage) => {
    put(stage, 'notes.txt', 'notes of the capture\n');
    put(stage, 'extra/x.bin', 'extra\n');
    fs.appendFileSync(path.join(stage, 'main-session.jsonl'), `${JSON.stringify({ type: 'custom', id: `see ${CHECKOUT}.` })}\n`);
  });
  const { code, stdout, stderr } = await runCapture(setup);
  assert.equal(code, 0, `capture exited ${code}: ${stdout}${stderr}`);
  assert.equal(fs.statSync(setup.out).mode & 0o777, 0o700);
  assert.deepEqual(entries(setup.out), [...NAMES, 'PinRaise194'].sort());
  // Each published file holds the bytes that capture checked, as its `checked <name> sha256 <hex>` line gives them.
  const digests = new Map([...stdout.matchAll(/^checked (\S+) sha256 ([0-9a-f]{64})$/gm)].map(([, name, hex]) => [name, hex]));
  assert.deepEqual([...digests.keys()].sort(), [...NAMES].sort());
  for (const name of NAMES) {
    const published = fs.readFileSync(path.join(setup.out, name));
    assert.equal(crypto.createHash('sha256').update(published).digest('hex'), digests.get(name), name);
  }
  const session = fs.readFileSync(path.join(setup.out, 'main-session.jsonl'), 'utf8');
  assert.ok(session.includes('"id":"see /fixture-home/checkout."'), 'the published copy is the redacted one');
  assert.equal(session.includes(CHECKOUT), false);
});

test('capture stops on a file URI in a staged user message or id and makes no --out', async () => {
  const user = { type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'see file:///work/a' }] } };
  // A custom id that the redaction keeps whole and that names no root: only the file URI check can stop it.
  const custom = { type: 'custom', id: 'sources=report.txt,file:///work/project/a' };
  for (const record of [user, custom]) {
    const setup = captureSetup((stage) => {
      fs.appendFileSync(path.join(stage, 'main-session.jsonl'), `${JSON.stringify(record)}\n`);
    });
    const { code, stdout, stderr } = await runCapture(setup);
    assert.equal(code, 1, `capture exited ${code}: ${stdout}${stderr}`);
    assert.match(stderr, /main-session: redact\.mjs could not redact main-session\.jsonl: .*a file URI is not supported/);
    assert.equal(fs.existsSync(setup.out), false);
  }
});

test('capture stops before redaction when the last fallback reply is empty', async () => {
  const setup = captureSetup((stage) => {
    const file = path.join(stage, 'FailProbe.jsonl');
    const records = readJsonl(file);
    const last = records.findLast((record) => record.type === 'message' && record.message?.role === 'assistant');
    last.message.content = last.message.content.map((part) => (part.type === 'text' ? { ...part, text: '' } : part));
    fs.writeFileSync(file, jsonl(records));
  });
  const { code, stdout, stderr } = await runCapture(setup);
  assert.equal(code, 1, `capture exited ${code}: ${stdout}${stderr}`);
  assert.match(stderr, /failed-request: redact\.mjs could not redact FailProbe\.jsonl/);
  assert.match(stderr, /has no text in the last assistant message/);
  assert.equal(fs.existsSync(setup.out), false);
});

test('capture refuses an --out path that exists', async () => {
  const setup = captureSetup();
  put(setup.out, 'kept.txt', 'kept\n');
  const { code, stdout, stderr } = await runCapture(setup);
  assert.equal(code, 1, `capture exited ${code}: ${stdout}${stderr}`);
  assert.match(stderr, /--out .* exists; name a path that does not exist/);
  assert.deepEqual(entries(setup.out), ['kept.txt']);
  assert.equal(fs.existsSync(setup.rootFile), false);
});

test('capture writes nothing to an --out folder that another process makes during the run', async () => {
  const setup = captureSetup();
  const { code, stdout, stderr } = await runCapture(setup, { FAKE_OUT_DIR: setup.out });
  assert.equal(code, 1, `capture exited ${code}: ${stdout}${stderr}`);
  assert.match(stderr, /could not make the folder --out .*EEXIST/);
  assert.deepEqual(entries(setup.out), ['note']);
  assert.equal(fs.readFileSync(path.join(setup.out, 'note'), 'utf8'), 'another writer\n');
});

test('capture refuses an --out path in a folder that another user can change', async () => {
  const setup = captureSetup();
  const shared = path.join(path.dirname(setup.out), 'shared');
  fs.mkdirSync(shared);
  fs.chmodSync(shared, 0o775);
  const out = path.join(shared, 'out');
  const { code, stdout, stderr } = await runCapture({ ...setup, out });
  assert.equal(code, 1, `capture exited ${code}: ${stdout}${stderr}`);
  assert.ok(stderr.includes(`another user can change the folder ${shared} of --out`), stderr);
  assert.equal(fs.existsSync(out), false);
  assert.equal(fs.existsSync(setup.rootFile), false);
});

test('capture publishes to an --out path in a shared folder with the sticky bit', async () => {
  const setup = captureSetup();
  const shared = path.join(path.dirname(setup.out), 'sticky');
  fs.mkdirSync(shared);
  fs.chmodSync(shared, 0o1777);
  const out = path.join(shared, 'out');
  const { code, stdout, stderr } = await runCapture({ ...setup, out });
  assert.equal(code, 0, `capture exited ${code}: ${stdout}${stderr}`);
  assert.equal(fs.statSync(out).mode & 0o777, 0o700);
  assert.deepEqual(entries(out), [...NAMES, 'PinRaise194'].sort());
});

test('capture refuses an --out path whose folder path holds a symbolic link', async () => {
  const setup = captureSetup();
  const real = path.join(path.dirname(setup.out), 'real');
  fs.mkdirSync(real, { mode: 0o700 });
  const link = path.join(path.dirname(setup.out), 'link');
  fs.symlinkSync(real, link);
  const out = path.join(link, 'out');
  const { code, stdout, stderr } = await runCapture({ ...setup, out });
  assert.equal(code, 1, `capture exited ${code}: ${stdout}${stderr}`);
  assert.ok(stderr.includes(`another user can change the folder ${link} of --out ${out}, or it is no folder`), stderr);
  assert.deepEqual(fs.readdirSync(real), []);
  assert.equal(fs.existsSync(setup.rootFile), false);
  // `link/..` names the parent of `real` on Linux; capture refuses the spelling before it resolves the path.
  const dotted = `${link}/../out`;
  const second = await runCapture({ ...setup, out: dotted });
  assert.equal(second.code, 1, `capture exited ${second.code}: ${second.stdout}${second.stderr}`);
  assert.ok(second.stderr.includes(`--out ${dotted} has a . or .. part`), second.stderr);
  assert.equal(fs.existsSync(setup.out), false);
  assert.deepEqual(fs.readdirSync(real), []);
});

test('redact.mjs moves a root only at whole path components and stops on a root that it left', () => {
  const dir = scratch();
  const options = ['--checkout', '/work/project', '--scratch', '/work/scratch', '--home', '/work/home'];
  const runtime = { type: 'session', runtime: { version: '19.4.1' } };
  /** Redacts the records `records` with the options and `extra`, and gives the result and the output records. */
  const redact = (name, records, extra = []) => {
    const input = path.join(dir, `${name}.jsonl`);
    const output = path.join(dir, `${name}.out.jsonl`);
    fs.writeFileSync(input, jsonl(records));
    const result = spawnSync(BUN_RUNTIME, [REDACT, input, output, ...options, ...extra], { encoding: 'utf8' });
    return { result, records: () => readJsonl(output), output };
  };

  const moved = redact('moved', [
    { ...runtime, cwd: '/work/project', path: '/work/project/a.txt', resolvedPath: '/work/project/f.txt' },
    { type: 'sibling', path: '/work/project-old/b.txt' },
    { type: 'sibling', path: '/work/project!old/c.txt' },
    { type: 'sibling', path: '/work/project old/d' },
    { type: 'sibling', path: '/work/project:old/e' },
    { type: 'sibling', '/work/project-old/k': 1 },
    { type: 'prose', id: 'see /work/project.' },
    { type: 'prose', task: 'see `/work/project!` and /work/project/t.' },
  ]);
  assert.equal(moved.result.status, 0, moved.result.stderr);
  const [first, b, c, d, e, key, id, task] = moved.records();
  assert.deepEqual([first.cwd, first.path, first.resolvedPath], [
    '/fixture-home/checkout',
    '/fixture-home/checkout/a.txt',
    '/fixture-home/checkout/f.txt',
  ]);
  assert.deepEqual(
    [b.path, c.path, d.path, e.path],
    ['/work/project-old/b.txt', '/work/project!old/c.txt', '/work/project old/d', '/work/project:old/e'],
  );
  assert.deepEqual(Object.keys(key), ['type', '/work/project-old/k']);
  assert.equal(id.id, 'see /fixture-home/checkout.');
  assert.equal(task.task, '`/fixture-home/checkout/t`');

  const reply = redact(
    'reply',
    [runtime, { type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'see `/work/project!` and /work/project.' }] } }],
    ['--keep-reply'],
  );
  assert.equal(reply.result.status, 0, reply.result.stderr);
  assert.equal(reply.records()[1].message.content[0].text, 'see `/work/project!` and /fixture-home/checkout.');

  for (const [index, leftKey] of ['/work/project/k', 'x\n/work/project/k'].entries()) {
    const left = redact(`left-${index}`, [runtime, { type: 'custom', [leftKey]: 1 }]);
    assert.equal(left.result.status, 2, `${JSON.stringify(leftKey)}: ${left.result.stderr}`);
    assert.match(left.result.stderr, /^redact\.mjs: the fixture still names \/work\/project$/m);
    assert.equal(fs.existsSync(left.output), false);
  }
});

test('redact.mjs reads quoted paths whole and list items as paths, and stops on a file URI', () => {
  const dir = scratch();
  const input = path.join(dir, 'quoted.jsonl');
  const output = path.join(dir, 'quoted.out.jsonl');
  const options = ['--checkout', '/work/project', '--scratch', '/work/scratch', '--home', '/work/home'];
  const reply = 'see "/work/project\'old/a", "/work/project", and "/work/project/x".';
  const skill = '/work/project/SoT/.omp/plugin/skills/code-reviewer/SKILL.md';
  fs.writeFileSync(
    input,
    jsonl([
      { type: 'session', runtime: { version: '19.4.1' } },
      { type: 'session_init', systemPrompt: ['You review code.', `Read "${skill}" first.`] },
      // One quoted path outside the checkout whose name holds a space and a checkout path.
      { type: 'prose', task: 'see `/other /work/project/a`' },
      { type: 'tasks', task: ['/work/project old/a', '/work/project/b', 'see "/work/project/c"'] },
      { type: 'search', query: ['/work/project old/d', '/work/project/q'] },
      { type: 'read', notes: [['/work/project/n', 'see /work/project.']] },
      // A path field and a complete-path list item are plain paths, so `file:/` in them, after a space too, is no URI.
      { type: 'plain', path: '/work/project/my file:/a.txt', query: ['/work/project/file:/b.txt'] },
      { type: 'tick', task: 'see "/work/project/a`b"' },
      { type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: reply }] } },
    ]),
  );
  const result = spawnSync(BUN_RUNTIME, [REDACT, input, output, ...options, '--keep-reply'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const records = readJsonl(output);
  const [, init, task, tasks, search, read, plain, tick, message] = records;
  assert.deepEqual(init.systemPrompt, ['', '`/fixture-home/checkout/SoT/.omp/plugin/skills/code-reviewer/SKILL.md`']);
  assert.deepEqual(transcriptSession(records).pluginRoots, ['/fixture-home/checkout/SoT/.omp/plugin']);
  assert.equal(task.task, '');
  assert.deepEqual(tasks.task, ['', '`/fixture-home/checkout/b`', '`/fixture-home/checkout/c`']);
  assert.deepEqual(search.query, ['/work/project old/d', '/fixture-home/checkout/q']);
  assert.deepEqual(read.notes, [['/fixture-home/checkout/n', 'see /fixture-home/checkout.']]);
  // score.mjs would read only `/fixture-home/checkout/a`, so the record check refuses the path.
  assert.equal(tick.task, '`/fixture-home/checkout/a`b`');
  assert.equal(recordProblems('nested', [tick]).at(-1), 'a path with a backtick: `/fixture-home/checkout/a`b`');
  assert.deepEqual(plain, { type: 'plain', path: '/fixture-home/checkout/my file:/a.txt', query: ['/fixture-home/checkout/file:/b.txt'] });
  assert.deepEqual(recordProblems('nested', [plain]), recordProblems('nested', []));
  assert.equal(message.message.content[0].text, 'see "/work/project\'old/a", "/fixture-home/checkout", and "/fixture-home/checkout/x".');

  // No rule reads a file URI, so `file:/` in any other string stops the redaction before it starts and fails the record
  // check: a quoted or an unquoted URI, one after a comma, one in a user message whose text redaction drops, one in a
  // key, one in a payload that redaction drops, and, as a known limit, a quoted path in prose that holds `file:/`. The
  // problem names the line or the record, the key path, and the marker, and no other text.
  const user = (text) => ({ type: 'message', message: { role: 'user', content: [{ type: 'text', text }] } });
  const secret = 'token-7Q2x';
  for (const [index, [record, at]] of [
    [{ type: 'prose', id: 'see "file:///work/project/a".' }, 'id, marker file:/'],
    [{ type: 'prose', id: 'see file:///other/b.' }, 'id, marker file:/'],
    [{ type: 'prose', id: 'sources=report.txt,file:///work/project/a' }, 'id, marker file:/'],
    [user('read FILE:///work/project/a'), 'message.content[0].text, marker FILE:/'],
    [{ type: 'prose', task: 'see "/work/project/my file:/a.txt"' }, 'task, marker file:/'],
    [{ type: 'raw', providerPayload: { body: `${secret} file:/x` } }, 'providerPayload.body, marker file:/'],
    [{ type: 'map', files: { [`file:///${secret}`]: 1 } }, 'files.<key> (a key), marker file:/'],
  ].entries()) {
    const uriInput = path.join(dir, `uri-${index}.jsonl`);
    const uriOutput = path.join(dir, `uri-${index}.out.jsonl`);
    fs.writeFileSync(uriInput, jsonl([{ type: 'session', runtime: { version: '19.4.1' } }, record]));
    const uri = spawnSync(BUN_RUNTIME, [REDACT, uriInput, uriOutput, ...options], { encoding: 'utf8' });
    const problem = 'a file URI is not supported in a fixture transcript:';
    assert.equal(uri.status, 2, `${index}: ${uri.stderr}`);
    assert.equal(uri.stderr, `redact.mjs: ${problem} ${uriInput} line 2, ${at}\n`);
    assert.equal(fs.existsSync(uriOutput), false);
    assert.equal(recordProblems('nested', [record]).at(-1), `${problem} record 1, ${at}`);
  }

  // A complete `task` item passes the input check, but redaction puts its moved path in backticks, which the check of
  // the redacted records refuses before any write; the record check would refuse that copy too.
  const item = { type: 'tasks', task: ['/work/project/my file:/c.txt'] };
  const itemInput = path.join(dir, 'item.jsonl');
  const itemOutput = path.join(dir, 'item.out.jsonl');
  fs.writeFileSync(itemInput, jsonl([{ type: 'session', runtime: { version: '19.4.1' } }, item]));
  assert.deepEqual(recordProblems('nested', [item]), recordProblems('nested', []));
  const converted = spawnSync(BUN_RUNTIME, [REDACT, itemInput, itemOutput, ...options], { encoding: 'utf8' });
  assert.equal(converted.status, 2, converted.stderr);
  assert.equal(
    converted.stderr,
    'redact.mjs: a file URI is not supported in a fixture transcript: redacted record 2, task[0], marker file:/\n',
  );
  assert.equal(fs.existsSync(itemOutput), false);
});

/** True when the process `pid` runs `binary` and two of its descriptors name one pipe. */
function readsPipe(pid, binary) {
  try {
    if (fs.readlinkSync(`/proc/${pid}/exe`) !== binary) return false;
    const pipes = new Map();
    for (const fd of fs.readdirSync(`/proc/${pid}/fd`)) {
      let target;
      try {
        target = fs.readlinkSync(`/proc/${pid}/fd/${fd}`);
      } catch {
        // The descriptor closed while the test listed the folder.
        continue;
      }
      if (target.startsWith('pipe:')) pipes.set(target, (pipes.get(target) ?? 0) + 1);
    }
    return [...pipes.values()].some((count) => count >= 2);
  } catch {
    // The process ended or has not yet run the binary.
    return false;
  }
}

test('redact.mjs --stdin-control stops when its stdin ends during a blocked read', async () => {
  const dir = scratch();
  const out = path.join(dir, 'out.jsonl');
  const bun = fs.realpathSync(BUN_RUNTIME);
  // bash execs Bun, so the redactor is the direct child; its input is a pipe that cat fills from stdio entry 3, and an
  // open of a pipe never waits for a writer.
  const child = spawn(
    'bash',
    ['-c', 'exec "$0" "$1" <(exec cat <&3 2>/dev/null) "$2" --stdin-control 3<&-', bun, REDACT, out],
    { stdio: ['pipe', 'pipe', 'pipe', 'pipe'] },
  );
  let stderr = '';
  child.stdout.resume();
  child.stderr.on('data', (part) => {
    stderr += part.toString('utf8');
  });
  let exit = null;
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve((exit = { code, signal }))));
  const closed = new Promise((resolve) => child.on('close', resolve));
  const deadline = Date.now() + DEADLINE_MS;
  let ready = false;
  while (!ready && child.exitCode === null && child.signalCode === null && Date.now() < deadline) {
    ready = readsPipe(child.pid, bun);
    if (!ready) await sleep(POLL_MS);
  }
  // readFile opens its input before it reads, so the read is now in flight. End the control input and write nothing.
  child.stdin.end();
  const timeout = (ms) => sleep(ms).then(() => 'timeout');
  const exitInTime = (await Promise.race([exited, timeout(Math.max(0, deadline - Date.now()))])) !== 'timeout';
  const exitAtDeadline = exit;
  // On every path, end the input (EOF) and join the child before any assertion.
  child.stdio[3].end();
  const joined = (await Promise.race([closed.then(() => 'closed'), timeout(CLEANUP_MS)])) === 'closed';
  assert.ok(joined, `the redactor did not close within ${CLEANUP_MS} ms after its input ended`);
  assert.ok(exitInTime, `the redactor did not exit within ${DEADLINE_MS} ms after its stdin ended`);
  assert.deepEqual(exitAtDeadline, { code: 2, signal: null }, stderr);
  assert.match(stderr, /^redact\.mjs: the control input closed$/m);
  assert.equal(fs.existsSync(out), false);
  assert.ok(ready, 'the redactor did not open its input pipe');
});
