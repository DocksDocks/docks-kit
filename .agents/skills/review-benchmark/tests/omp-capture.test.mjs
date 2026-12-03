// scripts/capture.mjs and scripts/redact.mjs without a real omp. Cases 1 and 2 run capture.mjs with B1, a fake
// bubblewrap that stages copies of the fixtures of tests/fixtures/omp/ as the worker would, and check what capture
// publishes to `--out`. Cases 3 and 4 run redact.mjs: its root moves, and its stop on the end of its control input
// during a blocked read. The file sends no signal; each child is a direct child that the test joins.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { onTestFinished, test } from 'vitest';
import { BUN_RUNTIME } from '../../../../cli/test/lib/cliEntry.ts';
import { FIXTURE_KINDS } from '../scripts/fixture-records.mjs';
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
// the scratch root to FAKE_ROOT_FILE. As another writer after the empty check of capture, it also writes the file
// FAKE_OUT_FILE and the link FAKE_OUT_LINK to FAKE_LINK_TARGET when the test names them.
const B1 = `#!/bin/sh
set -eu
out='' root=''
while [ $# -gt 0 ]; do case "$1" in --out) out=$2 ;; --root) root=$2 ;; esac; shift; done
if [ -z "$root" ] || [ "$out" != "$root/out" ] || [ ! -d "$out" ]; then
  echo "B1: --out must be the existing worker stage <root>/out" >&2; exit 2
fi
cp -R "$FAKE_STAGE/." "$out/"
printf '%s\\n' "$root" > "$FAKE_ROOT_FILE"
if [ -n "\${FAKE_OUT_FILE:-}" ]; then printf 'another writer\\n' > "$FAKE_OUT_FILE"; fi
if [ -n "\${FAKE_OUT_LINK:-}" ]; then ln -s "$FAKE_LINK_TARGET" "$FAKE_OUT_LINK"; fi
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
 * A capture setup: B1, a stage with copies of the fixtures that `change(stage)` can edit, and an empty `--out`
 * folder. When the test ends, it removes the scratch root of the capture with `docks-kit scratch remove` when capture
 * left it.
 */
function captureSetup(change = () => {}) {
  const dir = scratch();
  const b1 = path.join(dir, 'bwrap');
  fs.writeFileSync(b1, B1, { mode: 0o755 });
  const stage = path.join(dir, 'stage');
  fs.cpSync(FIXTURES, stage, { recursive: true });
  change(stage);
  const out = path.join(dir, 'out');
  fs.mkdirSync(out);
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

test('capture publishes only the six checked transcripts and no other staged file', async () => {
  const setup = captureSetup((stage) => {
    put(stage, 'notes.txt', 'notes of the capture\n');
    put(stage, 'extra/x.bin', 'extra\n');
    fs.appendFileSync(path.join(stage, 'main-session.jsonl'), `${JSON.stringify({ type: 'custom', id: `see ${CHECKOUT}.` })}\n`);
  });
  const { code, stdout, stderr } = await runCapture(setup);
  assert.equal(code, 0, `capture exited ${code}: ${stdout}${stderr}`);
  assert.deepEqual(entries(setup.out), [...NAMES, 'PinRaise194'].sort());
  for (const name of NAMES) {
    assert.deepEqual(fs.readFileSync(path.join(setup.out, name)), fs.readFileSync(path.join(setup.stage, name)), name);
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
  assert.deepEqual(entries(setup.out), []);
});

test('capture removes only its own entries when another writer takes a later name in --out', async () => {
  const setup = captureSetup();
  const taken = path.join(setup.out, 'main-session.jsonl');
  const { code, stdout, stderr } = await runCapture(setup, { FAKE_OUT_FILE: taken });
  assert.equal(code, 1, `capture exited ${code}: ${stdout}${stderr}`);
  assert.match(stderr, /could not write the transcripts to .*EEXIST.*; removed the 6 entries that this run wrote/);
  // The five copies and the folder PinRaise194 that capture made are gone; the file of the other writer stays.
  assert.deepEqual(entries(setup.out), ['main-session.jsonl']);
  assert.equal(fs.readFileSync(taken, 'utf8'), 'another writer\n');
});

test('capture writes nothing through a parent folder that it did not make', async () => {
  const setup = captureSetup();
  const elsewhere = path.join(path.dirname(setup.out), 'elsewhere');
  fs.mkdirSync(elsewhere);
  const link = path.join(setup.out, 'PinRaise194');
  const { code, stdout, stderr } = await runCapture(setup, { FAKE_OUT_LINK: link, FAKE_LINK_TARGET: elsewhere });
  assert.equal(code, 1, `capture exited ${code}: ${stdout}${stderr}`);
  assert.match(stderr, /could not write the transcripts to .*EEXIST.*; removed the 2 entries that this run wrote/);
  assert.deepEqual(fs.readdirSync(elsewhere), []);
  assert.deepEqual(fs.readdirSync(setup.out), ['PinRaise194']);
  assert.ok(fs.lstatSync(link).isSymbolicLink());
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
    { ...runtime, cwd: '/work/project', path: '/work/project/a.txt', resolvedPath: 'file:///work/project/f.txt' },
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
    'file:///fixture-home/checkout/f.txt',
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

test('redact.mjs reads each quoted path whole, a quoted file URI as a path, and a list item as a path', () => {
  const dir = scratch();
  const input = path.join(dir, 'quoted.jsonl');
  const output = path.join(dir, 'quoted.out.jsonl');
  const reply = 'see "/work/project\'old/a", "file:///work/project!", "file:///work/project", and "file:///work/project/x".';
  fs.writeFileSync(
    input,
    jsonl([
      { type: 'session', runtime: { version: '19.4.1' } },
      // One quoted path outside the checkout whose name holds a space and a checkout path.
      { type: 'prose', task: 'see `/other /work/project/a`' },
      { type: 'search', query: ['/work/project old/d', '/work/project/q'] },
      { type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: reply }] } },
    ]),
  );
  const result = spawnSync(
    BUN_RUNTIME,
    [REDACT, input, output, '--checkout', '/work/project', '--scratch', '/work/scratch', '--home', '/work/home', '--keep-reply'],
    { encoding: 'utf8' },
  );
  assert.equal(result.status, 0, result.stderr);
  const [, task, search, message] = readJsonl(output);
  assert.equal(task.task, '');
  assert.deepEqual(search.query, ['/work/project old/d', '/fixture-home/checkout/q']);
  assert.equal(
    message.message.content[0].text,
    'see "/work/project\'old/a", "file:///work/project!", "file:///fixture-home/checkout", and "file:///fixture-home/checkout/x".',
  );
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
