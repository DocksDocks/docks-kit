// scripts/capture.mjs and scripts/redact.mjs without a real omp. The capture cases run capture.mjs with B1, a fake
// bubblewrap that stages copies of the fixtures of tests/fixtures/omp/ as the worker would, and check what capture
// publishes to `--out`. The redact.mjs cases check its root moves, its stop on the end of its control input during a
// blocked read, its new output (mode 0600) in a trusted folder, paths that score.mjs reads, and its stop on a file
// URI. The file sends a signal only to a redactor that does not exit in time; each child is a direct child that the
// test joins.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { onTestFinished, test } from 'vitest';
import { BUN_RUNTIME } from '../../../../cli/test/lib/cliEntry.ts';
import { movedPaths } from '../scripts/capture-flow.mjs';
import { FIXTURE_KINDS, fixtureHomePaths, recordProblems, rootsProblem } from '../scripts/fixture-records.mjs';
import { transcriptSession } from '../scripts/score.mjs';
import { fixtureGitConfig, put, REPO_ROOT, SCRIPTS_DIR } from './helpers.mjs';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'omp');
const CAPTURE = path.join(SCRIPTS_DIR, 'capture.mjs');
const REDACT = path.join(SCRIPTS_DIR, 'redact.mjs');
// The checkout that capture.mjs redacts: the folder of its scripts, with each link resolved.
const CHECKOUT = fs.realpathSync(REPO_ROOT);
const DOCKS_KIT = path.join(CHECKOUT, 'docks-kit');
const NAMES = Object.keys(FIXTURE_KINDS);
// A portable home folder for the redact.mjs runs that do not check the home folder rule.
const HOME_OPTION = ['--home', '/work/home'];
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

// The system temporary folder with its links resolved (`/tmp` on Linux, `/private/tmp` on macOS): root owns it and it
// has the sticky bit, so capture trusts the path of an `--out` below it, whatever TMPDIR names.
const TRUSTED_TMP = fs.realpathSync('/tmp');

/** A new folder (mode 0700) below TRUSTED_TMP, which the test removes when it ends. */
function trustedScratch() {
  const dir = fs.mkdtempSync(path.join(TRUSTED_TMP, 'review-benchmark-capture-'));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * A capture setup below TRUSTED_TMP: B1, a stage with copies of the fixtures that `change(stage)` can edit, and an
 * `--out` path that does not exist. When the test ends, it removes the scratch root of the capture with
 * `docks-kit scratch remove` when capture left it.
 */
function captureSetup(change = () => {}) {
  const dir = trustedScratch();
  const b1 = path.join(dir, 'bwrap');
  fs.writeFileSync(b1, B1, { mode: 0o755 });
  const stage = path.join(dir, 'stage');
  fs.cpSync(FIXTURES, stage, { recursive: true });
  change(stage);
  const out = path.join(dir, 'out');
  const rootFile = path.join(dir, 'root');
  // A portable home folder of the test: capture makes its scratch root below it, and Bun its caches.
  const home = path.join(dir, 'home');
  fs.mkdirSync(home, { mode: 0o700 });
  onTestFinished(() => {
    // The cleanup launches the docks-kit CLI, so it must still run in the fixture environment of the test, with no
    // `.env` loading, before the setup file restores the inherited environment.
    assert.equal(process.env.GIT_CONFIG_GLOBAL, fixtureGitConfig(), 'the cleanup runs in the fixture environment');
    assert.equal(process.env.BUN_OPTIONS, '--no-env-file', 'the cleanup runs with no .env loading');
    if (!fs.existsSync(rootFile)) return;
    const root = fs.readFileSync(rootFile, 'utf8').trim();
    if (!fs.existsSync(root)) return;
    const removal = spawnSync(DOCKS_KIT, ['scratch', 'remove', root], { encoding: 'utf8', env: { ...process.env, HOME: home } });
    assert.equal(removal.status, 0, `docks-kit scratch remove ${root}: ${removal.stderr}`);
  });
  return { b1, stage, out, rootFile, home };
}

/**
 * Runs capture.mjs with B1 as its omp and its bubblewrap, with the home folder of the test as HOME and the extra
 * environment `env` for B1, and gives its exit code and output after its close.
 */
function runCapture({ b1, stage, out, rootFile, home }, env = {}) {
  const { promise, resolve, reject } = Promise.withResolvers();
  const child = spawn(BUN_RUNTIME, [CAPTURE, '--omp', b1, '--bwrap', b1, '--out', out], {
    env: { ...process.env, HOME: home, ...env, FAKE_STAGE: stage, FAKE_ROOT_FILE: rootFile },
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
  // The home folder of the test with a trailing `/`: capture checks its real path, makes the scratch root below it,
  // and gives that path to redact.mjs as `--home`.
  const { code, stdout, stderr } = await runCapture(setup, { HOME: `${setup.home}/` });
  assert.equal(code, 0, `capture exited ${code}: ${stdout}${stderr}`);
  assert.ok(stdout.includes(`,"--home",${JSON.stringify(fs.realpathSync(setup.home))}]\n`), stdout);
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
  // A link loop on the path: capture reads each part from `/` down before `--out`, so it names the loop.
  const loop = path.join(path.dirname(setup.out), 'loop');
  fs.symlinkSync(loop, loop);
  const looped = await runCapture({ ...setup, out: path.join(loop, 'x', 'out') });
  assert.equal(looped.code, 1, `capture exited ${looped.code}: ${looped.stdout}${looped.stderr}`);
  assert.ok(looped.stderr.includes(`another user can change the folder ${loop} of --out`), looped.stderr);
});

test('capture refuses a home folder or a scratch base that the root rule refuses and makes no folder', async () => {
  const setup = captureSetup();
  const parent = path.dirname(setup.out);
  /**
   * Runs capture with the home folder `home` and the extra environment `env`, and checks that it stops with `problem`
   * and makes no folder.
   */
  const refused = async (home, problem, env = {}) => {
    const { code, stdout, stderr } = await runCapture(setup, { ...env, HOME: home });
    assert.equal(code, 1, `capture exited ${code}: ${stdout}${stderr}`);
    assert.ok(stderr.includes(`capture: ${problem}`), stderr);
    assert.equal(fs.existsSync(setup.out), false);
    assert.equal(fs.existsSync(setup.rootFile), false);
  };
  /**
   * The state that the runner can observe of each folder of `folders`, given parents first: its sorted entries; its
   * inode and modification time when it cannot be listed; `unsearchable` when its lstat fails; null when it does not
   * exist. Below a folder that cannot be listed or searched, the test reads nothing.
   */
  const state = (folders) => {
    const closed = [];
    return folders.map((folder) => {
      if (closed.some((above) => folder.startsWith(`${above}/`))) return 'below a closed folder';
      let entry;
      try {
        entry = fs.lstatSync(folder, { throwIfNoEntry: false });
      } catch {
        closed.push(folder);
        return 'unsearchable';
      }
      if (entry === undefined) return null;
      try {
        return fs.readdirSync(folder).sort();
      } catch {
        closed.push(folder);
        return { ino: entry.ino, mtimeMs: entry.mtimeMs };
      }
    });
  };
  // docks-kit scratch new makes the scratch root below the home folder: a space, a colon, and a new line.
  for (const name of ['my home', 'team:lab', 'new\nline']) {
    const home = path.join(parent, name);
    fs.mkdirSync(home, { mode: 0o700 });
    await refused(home, `the home folder ${JSON.stringify(fs.realpathSync(home))} holds a character other than a letter`);
    // Bun can make its own folder in the home folder; the scratch base stays absent.
    assert.equal(fs.existsSync(path.join(home, '.cache')), false);
  }
  // `/` and the checkout: redact.mjs would refuse them as `--home`, so capture refuses them before the scratch root.
  // Bun keeps its caches below the home folder, so these runs move its install cache to a folder of the test and turn
  // off its transpiler cache. The test owns neither folder, so it compares their entries with the start.
  const bunCache = { BUN_INSTALL_CACHE_DIR: path.join(parent, 'bun-cache'), BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0' };
  const watched = ['/', CHECKOUT].flatMap((home) =>
    ['.bun', '.cache', '.cache/docks-kit', '.cache/docks-kit/scratch'].map((part) => path.join(home, part)),
  );
  const start = state(watched);
  await refused('/', 'the home folder / is not a normalized absolute path of a folder below /, without a trailing /', bunCache);
  await refused(
    CHECKOUT,
    `the checkout and the home folder are the same folder ${CHECKOUT}; name different folders`,
    bunCache,
  );
  assert.deepEqual(state(watched), start);
  // A portable home folder whose `.cache` is a symbolic link, or a folder of the test that its group can write (0775):
  // docks-kit scratch remove would not take a root below it, so capture refuses it before the scratch root, and
  // nothing is made below it.
  const refusal = (home) =>
    `the scratch base ${home}/.cache/docks-kit/scratch has the part ${home}/.cache, which is a symbolic link, no ` +
    'folder, a folder that you cannot search, or a folder that another user can change; capture refuses to make ' +
    'scratch through a symbolic link or an unsafe folder: make each part a folder of root or of you that only its ' +
    'owner can write';
  const plain = path.join(parent, 'plain');
  const target = path.join(parent, 'cache-target');
  fs.mkdirSync(plain, { mode: 0o700 });
  fs.mkdirSync(target, { mode: 0o700 });
  fs.symlinkSync(target, path.join(plain, '.cache'));
  const targetStart = state([target]);
  await refused(plain, refusal(fs.realpathSync(plain)));
  assert.deepEqual(state([target]), targetStart);
  // The modes 0775 and 1777 (sticky) on a `.cache` with no `docks-kit` in it: the sticky bit keeps the entries that
  // exist, not a free name, so another user could make `docks-kit` first; capture refuses both.
  for (const [name, mode] of [
    ['shared', 0o775],
    ['sticky', 0o1777],
  ]) {
    const home = path.join(parent, name);
    fs.mkdirSync(path.join(home, '.cache'), { recursive: true, mode: 0o700 });
    fs.chmodSync(path.join(home, '.cache'), mode);
    await refused(home, refusal(fs.realpathSync(home)));
    assert.deepEqual(fs.readdirSync(path.join(home, '.cache')), []);
  }
});

// Plan #399 (#361): the final check reads each string with one slash for each run of slashes, so a tracked fixture
// that writes a moved path with repeated slashes moves the same root as its single-slash form. rootsProblem refuses
// that root, with the moved path from fixtureHomePaths and given directly.
test('rootsProblem reads repeated slashes as one', () => {
  const written = '//fixture-home/scratch/project//capture-extra';
  const moved = fixtureHomePaths([{ type: 'session', cwd: written }]);
  assert.deepEqual(moved, ['/fixture-home/scratch/project/capture-extra']);
  const problem =
    'the checkout /project/capture-extra is in the moved path /fixture-home/scratch/project/capture-extra of each ' +
    'capture, so the final check would stop on it; name another folder';
  for (const paths of [moved, [written]]) {
    assert.equal(rootsProblem({ 'the checkout': '/project/capture-extra' }, paths), problem);
  }
});

test('redact.mjs moves a root only at whole path components and stops on a root that it left', async () => {
  const dir = trustedScratch();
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
    { type: 'sibling', path: '/work/project.old/c.txt' },
    { type: 'sibling', '/work/project-old/k': 1 },
    { type: 'prose', id: 'see /work/project.' },
    { type: 'prose', task: 'see `/work/project!` and /work/project/t.' },
    // A known limit: in prose a folder ends at white space, so a sibling with a space moves in part.
    { type: 'prose', id: 'see /work/project old/d' },
  ]);
  assert.equal(moved.result.status, 0, moved.result.stderr);
  const [first, b, c, key, id, task, spaced] = moved.records();
  assert.deepEqual([first.cwd, first.path, first.resolvedPath], [
    '/fixture-home/checkout',
    '/fixture-home/checkout/a.txt',
    '/fixture-home/checkout/f.txt',
  ]);
  assert.deepEqual([b.path, c.path], ['/work/project-old/b.txt', '/work/project.old/c.txt']);
  assert.deepEqual(Object.keys(key), ['type', '/work/project-old/k']);
  assert.equal(id.id, 'see /fixture-home/checkout.');
  assert.equal(task.task, '`/fixture-home/checkout/t`');
  assert.equal(spaced.id, 'see /fixture-home/checkout old/d');

  const reply = redact(
    'reply',
    [runtime, { type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'see `/work/project-old` and /work/project.' }] } }],
    ['--keep-reply'],
  );
  assert.equal(reply.result.status, 0, reply.result.stderr);
  assert.equal(reply.records()[1].message.content[0].text, 'see `/work/project-old` and /fixture-home/checkout.');

  // A root that redaction left anywhere in a key or a string stops it, unless a letter, a digit, `_`, or `-`, or a `.`
  // with one of these, comes after it: a key, a second line, the second target of a `glob` or an `ast_grep` path list
  // (which a complete path move reads as one path), a root after `//`, a path whose name continues with `!`, a space,
  // or `:`, a root before a closing quote, and a key that ends a sentence with the root.
  const call = (name, target) => ({
    type: 'message',
    message: { role: 'assistant', content: [{ type: 'toolCall', name, arguments: { path: target } }] },
  });
  for (const [index, [record, root]] of [
    [{ type: 'custom', '/work/project/k': 1 }, '/work/project'],
    [{ type: 'custom', 'x\n/work/project/k': 1 }, '/work/project'],
    [call('glob', '/work/scratch/**/*.md; /work/project/docs/*.md'), '/work/project'],
    [call('ast_grep', '/work/project/src;/work/scratch/src'), '/work/scratch'],
    [{ type: 'custom', path: '//work/project/a' }, '/work/project'],
    [{ type: 'custom', path: '/work/project!old/c.txt' }, '/work/project'],
    [{ type: 'custom', path: '/work/project old/d' }, '/work/project'],
    [{ type: 'custom', path: '/work/project:old/e' }, '/work/project'],
    [{ type: 'custom', id: 'see "//work/project"' }, '/work/project'],
    [{ type: 'custom', 'see /work/project.': 1 }, '/work/project'],
  ].entries()) {
    const left = redact(`left-${index}`, [runtime, record]);
    assert.equal(left.result.status, 2, `${index}: ${left.result.stderr}`);
    assert.equal(left.result.stderr, `redact.mjs: the fixture still names ${root}\n`);
    assert.equal(fs.existsSync(left.output), false);
  }

  // Root first: in task text a configured root is found before its suffix is cut, so a root that ends with `.` keeps
  // it, at the end of the text or before a space.
  const dottedInput = path.join(dir, 'dotted-root.jsonl');
  const dottedOutput = path.join(dir, 'dotted-root.out.jsonl');
  fs.writeFileSync(dottedInput, jsonl([runtime, { type: 'tasks', task: ['Read /work/project. next', 'Inspect /work/project.'] }]));
  const dottedRoot = spawnSync(
    BUN_RUNTIME,
    [REDACT, dottedInput, dottedOutput, '--checkout', '/work/project.', '--scratch', '/work/scratch', '--home', '/work/home'],
    { encoding: 'utf8' },
  );
  assert.equal(dottedRoot.status, 0, dottedRoot.stderr);
  assert.deepEqual(readJsonl(dottedOutput)[1].task, ['`/fixture-home/checkout`', '`/fixture-home/checkout`']);

  // The root rule (rootsProblem, which capture also checks) stops the redaction before it reads the input. A root with
  // a character that is not portable: a space, and a colon, which would end a bare path such as `/work/team:lab/a.txt`
  // at `/work/team`; `--home` too. `/`, a root in /fixture-home, and two roots that are the same folder (no choice of
  // fixed root).
  const portable = (option, root) =>
    `${option} ${JSON.stringify(root)} holds a character other than a letter, a digit, ".", "_", "-", or "/"`;
  const scripted = (option, root, movedPath) =>
    `${option} ${root} is in the moved path ${movedPath} of each capture, so the final check would stop on it; name another folder`;
  const SKILL_PATH = '/fixture-home/checkout/SoT/.omp/plugin/skills/code-reviewer/SKILL.md';
  const OMP_SKILL_PATH =
    '/fixture-home/scratch/omp-home/.omp-capture/plugins/node_modules/docks-kit-omp/skills/code-reviewer/SKILL.md';
  for (const [args, problem] of [
    [['--checkout', '/work/my project', ...HOME_OPTION], portable('--checkout', '/work/my project')],
    [['--checkout', '/work/team:lab', ...HOME_OPTION], portable('--checkout', '/work/team:lab')],
    [['--home', '/work/team:lab'], portable('--home', '/work/team:lab')],
    [['--home', '/'], '--home / is not a normalized absolute path of a folder below /, without a trailing /'],
    [['--home', '/fixture-home/a'], '--home /fixture-home/a is in /fixture-home, the folder of the moved paths'],
    [['--checkout', '/checkout', ...HOME_OPTION], scripted('--checkout', '/checkout', SKILL_PATH)],
    [['--scratch', '/scratch', ...HOME_OPTION], scripted('--scratch', '/scratch', '/fixture-home/scratch/project/wide.txt')],
    [['--checkout', '/long.diff', ...HOME_OPTION], scripted('--checkout', '/long.diff', '/fixture-home/scratch/project/long.diff')],
    // Paths of the tracked fixtures: a read of a missing file, the run folder of a probe, and a skill resolvedPath.
    [
      ['--checkout', '/no-such-file.txt', ...HOME_OPTION],
      scripted('--checkout', '/no-such-file.txt', '/fixture-home/scratch/project/no-such-file.txt'),
    ],
    [
      ['--checkout', '/probe-ws', ...HOME_OPTION],
      scripted('--checkout', '/probe-ws', '/fixture-home/scratch/probe-ws/probe/C1-low/run-1'),
    ],
    [['--checkout', '/docks-kit-omp', ...HOME_OPTION], scripted('--checkout', '/docks-kit-omp', OMP_SKILL_PATH)],
    [
      ['--checkout', '/work/a', '--home', '/work/a'],
      '--checkout and --home are the same folder /work/a; name different folders',
    ],
    [
      ['--checkout', '/work/a', '--scratch', '/work/a', '--home', '/work/h'],
      '--checkout and --scratch are the same folder /work/a; name different folders',
    ],
  ]) {
    const refused = spawnSync(
      BUN_RUNTIME,
      [REDACT, path.join(dir, 'none.jsonl'), path.join(dir, 'none.out.jsonl'), ...args],
      { encoding: 'utf8' },
    );
    assert.equal(refused.status, 2, refused.stderr);
    assert.equal(refused.stderr, `redact.mjs: ${problem}\n`);
  }
  // The same rule for capture: an empty root, and roots in the moved paths of each capture.
  assert.equal(
    rootsProblem({ 'the home folder': '' }),
    'the home folder  is not a normalized absolute path of a folder below /, without a trailing /',
  );
  assert.equal(rootsProblem({ 'the checkout': '/SoT' }), scripted('the checkout', '/SoT', SKILL_PATH));
  assert.equal(rootsProblem({ 'the checkout': '/checkout' }), scripted('the checkout', '/checkout', SKILL_PATH));
  const capturePaths = await movedPaths();
  assert.equal(
    rootsProblem({ 'the checkout': '/probe-ws' }, capturePaths),
    scripted('the checkout', '/probe-ws', '/fixture-home/scratch/probe-ws/probe/C1-low/run-1'),
  );
  assert.equal(
    rootsProblem({ 'the checkout': '/work/checkout', 'the scratch root': '/work/s/scratch-a' }, capturePaths),
    undefined,
  );
});

test('redact.mjs reads quoted paths whole and list items as paths, and stops on a file URI', () => {
  const dir = trustedScratch();
  const input = path.join(dir, 'quoted.jsonl');
  const output = path.join(dir, 'quoted.out.jsonl');
  const options = ['--checkout', '/work/project', '--scratch', '/work/scratch', '--home', '/work/home'];
  const reply = 'see "/work/project-old/a", "/work/project", and "/work/project/x".';
  const skill = '/work/project/SoT/.omp/plugin/skills/code-reviewer/SKILL.md';
  fs.writeFileSync(
    input,
    jsonl([
      { type: 'session', runtime: { version: '19.4.1' } },
      { type: 'session_init', systemPrompt: ['You review code.', `Read "${skill}" first.`] },
      // One quoted path outside the checkout whose name holds a space and a checkout path.
      { type: 'prose', task: 'see `/other /work/project/a`' },
      { type: 'tasks', task: ['/work/project old/a', '/work/project/b', 'see "/work/project/c"'] },
      { type: 'search', query: ['/work/project-old/d', '/work/project/q'] },
      { type: 'read', notes: [['/work/project/n', 'see /work/project.']] },
      // A path field and a complete-path list item are plain paths, so `file:/` in them, after a space too, is no URI.
      { type: 'plain', path: '/work/project/my file:/a.txt', query: ['/work/project/file:/b.txt'] },
      { type: 'tick', task: 'see "/work/project/a`b"' },
      // A bare path after `=` starts where a root counts in prose, and it ends at PATH_END, such as `;`.
      { type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'serve with path=/work/project/a or path=/work/project;next' }] } },
      { type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: reply }] } },
    ]),
  );
  const result = spawnSync(BUN_RUNTIME, [REDACT, input, output, ...options, '--keep-reply'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const records = readJsonl(output);
  const [, init, task, tasks, search, read, plain, tick, equals, message] = records;
  assert.deepEqual(init.systemPrompt, ['', '`/fixture-home/checkout/SoT/.omp/plugin/skills/code-reviewer/SKILL.md`']);
  assert.deepEqual(transcriptSession(records).pluginRoots, ['/fixture-home/checkout/SoT/.omp/plugin']);
  assert.equal(task.task, '');
  assert.deepEqual(tasks.task, ['', '`/fixture-home/checkout/b`', '`/fixture-home/checkout/c`']);
  assert.deepEqual(search.query, ['/work/project-old/d', '/fixture-home/checkout/q']);
  assert.deepEqual(read.notes, [['/fixture-home/checkout/n', 'see /fixture-home/checkout.']]);
  // score.mjs would read only `/fixture-home/checkout/a`, so the record check refuses the path.
  assert.equal(tick.task, '`/fixture-home/checkout/a`b`');
  assert.equal(recordProblems('nested', [tick]).at(-1), 'a path with a backtick: `/fixture-home/checkout/a`b`');
  assert.deepEqual(plain, { type: 'plain', path: '/fixture-home/checkout/my file:/a.txt', query: ['/fixture-home/checkout/file:/b.txt'] });
  assert.deepEqual(recordProblems('nested', [plain]), recordProblems('nested', []));
  assert.equal(equals.message.content[0].text, '`/fixture-home/checkout/a`\n`/fixture-home/checkout`');
  assert.equal(message.message.content[0].text, 'see "/work/project-old/a", "/fixture-home/checkout", and "/fixture-home/checkout/x".');

  // score.mjs ends a quoted path at a carriage return: redaction stops before it writes such a path in backticks, and
  // the record check refuses one. A backtick problem on a line with `file:/` shows no text of that line.
  const returnInput = path.join(dir, 'return.jsonl');
  const returnOutput = path.join(dir, 'return.out.jsonl');
  fs.writeFileSync(returnInput, jsonl([{ type: 'session', runtime: { version: '19.4.1' } }, { type: 't', task: ['/work/project/a\rb'] }]));
  const carriage = spawnSync(BUN_RUNTIME, [REDACT, returnInput, returnOutput, ...options], { encoding: 'utf8' });
  assert.equal(carriage.status, 2, carriage.stderr);
  assert.equal(carriage.stderr, 'redact.mjs: a path in a system prompt, a task, or a user message holds a carriage return\n');
  assert.equal(fs.existsSync(returnOutput), false);
  assert.equal(recordProblems('nested', [{ type: 't', task: '`/fixture-home/checkout/a\rb`' }]).at(-1), 'a path in backticks with a carriage return');
  assert.deepEqual(recordProblems('nested', [{ type: 't', task: '`/fixture-home/checkout/a`b` file:///x' }]).slice(-2), [
    'a path with a backtick: <a line with file:/>',
    'a file URI is not supported in a fixture transcript: record 1, marker file:/',
  ]);

  // No rule reads a file URI, so `file:/` in any other string stops the redaction before it starts and fails the record
  // check: a quoted or an unquoted URI, one after a comma, one in a user message whose text redaction drops, one in a
  // key, one under a private key, one in a payload that redaction drops, and, as a known limit, a quoted path in prose
  // that holds `file:/`. The problem names only the line or the record and the marker: no key and no other text.
  const user = (text) => ({ type: 'message', message: { role: 'user', content: [{ type: 'text', text }] } });
  const secret = 'token-7Q2x';
  for (const [index, record] of [
    { type: 'prose', id: 'see "file:///work/project/a".' },
    { type: 'prose', id: 'see file:///other/b.' },
    { type: 'prose', id: 'sources=report.txt,file:///work/project/a' },
    user('read FILE:///work/project/a'),
    { type: 'prose', task: 'see "/work/project/my file:/a.txt"' },
    { type: 'raw', providerPayload: { body: `${secret} file:/x` } },
    { type: 'map', files: { [`file:///${secret}`]: 1 } },
    { type: 'map', aliceSmithBankNotes: 'see file:/x' },
  ].entries()) {
    const uriInput = path.join(dir, `uri-${index}.jsonl`);
    const uriOutput = path.join(dir, `uri-${index}.out.jsonl`);
    fs.writeFileSync(uriInput, jsonl([{ type: 'session', runtime: { version: '19.4.1' } }, record]));
    const uri = spawnSync(BUN_RUNTIME, [REDACT, uriInput, uriOutput, ...options], { encoding: 'utf8' });
    const problem = 'a file URI is not supported in a fixture transcript:';
    assert.equal(uri.status, 2, `${index}: ${uri.stderr}`);
    assert.equal(uri.stderr, `redact.mjs: ${problem} ${uriInput} line 2, marker file:/\n`);
    assert.equal(fs.existsSync(uriOutput), false);
    assert.equal(recordProblems('nested', [record]).at(-1), `${problem} record 1, marker file:/`);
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
    'redact.mjs: a file URI is not supported in a fixture transcript: redacted record 2, marker file:/\n',
  );
  assert.equal(fs.existsSync(itemOutput), false);
});

test('redact.mjs keeps the string items of a kept list and redacts its object items, such as the wire tools of omp 19.7', () => {
  const dir = trustedScratch();
  const input = path.join(dir, 'tools.jsonl');
  const output = path.join(dir, 'tools.out.jsonl');
  const options = ['--checkout', '/work/project', '--scratch', '/work/scratch', '--home', '/work/home'];
  const tool = {
    name: 'read',
    description: 'Private text of the tool',
    parameters: { type: 'object', properties: { path: { type: 'string', description: 'A private path hint' } }, required: ['path'] },
    strict: true,
  };
  fs.writeFileSync(
    input,
    jsonl([
      { type: 'session', runtime: { version: '19.7.0' } },
      { type: 'custom', customType: 'committed-head', data: { wire: { tools: ['read', tool, [tool]] } } },
    ]),
  );
  const result = spawnSync(BUN_RUNTIME, [REDACT, input, output, ...options], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const redacted = {
    name: 'read',
    description: 'redacted',
    parameters: { type: 'object', properties: { path: { type: 'string', description: 'redacted' } }, required: ['redacted'] },
    strict: true,
  };
  assert.deepEqual(readJsonl(output)[1].data.wire.tools, ['read', redacted, [redacted]]);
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
  const dir = trustedScratch();
  const out = path.join(dir, 'out.jsonl');
  const bun = fs.realpathSync(BUN_RUNTIME);
  // bash execs Bun, so the redactor is the direct child; its input is a pipe that cat fills from stdio entry 3, and an
  // open of a pipe never waits for a writer.
  const child = spawn(
    'bash',
    ['-c', 'exec "$0" "$1" <(exec cat <&3 2>/dev/null) "$2" --stdin-control --home /work/home 3<&-', bun, REDACT, out],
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
  if (!joined) {
    // Join the child before the test fails, so the cleanup of the folder comes after its exit.
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
  }
  assert.ok(joined, `the redactor did not close within ${CLEANUP_MS} ms after its input ended`);
  assert.ok(exitInTime, `the redactor did not exit within ${DEADLINE_MS} ms after its stdin ended`);
  assert.deepEqual(exitAtDeadline, { code: 2, signal: null }, stderr);
  assert.match(stderr, /^redact\.mjs: the control input closed$/m);
  // The redactor creates its output only after the final check, so the stop leaves no file.
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.ok(ready, 'the redactor did not open its input pipe');
});

test('redact.mjs writes only a new output with mode 0600 in a folder that no other user can change', async () => {
  const dir = trustedScratch();
  const input = path.join(dir, 'in.jsonl');
  fs.writeFileSync(input, jsonl([{ type: 'session', runtime: { version: '19.4.1' } }, { type: 'custom', id: 'record' }]));
  const out = path.join(dir, 'out.jsonl');
  const first = spawnSync(BUN_RUNTIME, [REDACT, input, out, ...HOME_OPTION], { encoding: 'utf8' });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(fs.statSync(out).mode & 0o777, 0o600);
  const whole = fs.readFileSync(out, 'utf8');
  // An output that exists stays as it is.
  const again = spawnSync(BUN_RUNTIME, [REDACT, input, out, ...HOME_OPTION], { encoding: 'utf8' });
  assert.equal(again.status, 2, again.stderr);
  assert.equal(again.stderr, `redact.mjs: ${out} exists; name a new output path\n`);
  assert.equal(fs.readFileSync(out, 'utf8'), whole);

  // A folder that its group and others can write, without the sticky bit: refused before the open.
  const shared = path.join(dir, 'shared');
  fs.mkdirSync(shared);
  fs.chmodSync(shared, 0o777);
  const sharedOut = path.join(shared, 'out.jsonl');
  const refused = spawnSync(BUN_RUNTIME, [REDACT, input, sharedOut, ...HOME_OPTION], { encoding: 'utf8' });
  assert.equal(refused.status, 2, refused.stderr);
  assert.equal(
    refused.stderr,
    `redact.mjs: another user can change the folder ${shared} of ${sharedOut}, or it is no folder; name an output ` +
      'path whose folders belong to root or to you and are not writable by their group or by others, or have the ' +
      'sticky bit\n',
  );
  assert.deepEqual(fs.readdirSync(shared), []);

  // A `.` or `..` part stops the output before path.resolve drops it: a missing folder and a link.
  fs.mkdirSync(path.join(dir, 'real'));
  fs.symlinkSync(path.join(dir, 'real'), path.join(dir, 'link'));
  for (const spelled of [`${dir}/missing/../dotted.jsonl`, `${dir}/link/../dotted.jsonl`]) {
    const dotted = spawnSync(BUN_RUNTIME, [REDACT, input, spelled, ...HOME_OPTION], { encoding: 'utf8' });
    assert.equal(dotted.status, 2, dotted.stderr);
    assert.equal(dotted.stderr, `redact.mjs: ${spelled} has a . or .. part; name the path without them\n`);
  }
  assert.equal(fs.existsSync(path.join(dir, 'dotted.jsonl')), false);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'real')), []);

  // The walk judges each part before it reads the next: a non-sticky folder that its group can write and that has no
  // search bit (mode 0020) is refused by name, not its child, also for a caller that can search any folder.
  const unsafe = path.join(dir, 'unsafe');
  fs.mkdirSync(path.join(unsafe, 'sub'), { recursive: true });
  fs.chmodSync(unsafe, 0o020);
  const unsafeOut = path.join(unsafe, 'sub', 'out.jsonl');
  const nested = spawnSync(BUN_RUNTIME, [REDACT, input, unsafeOut, ...HOME_OPTION], { encoding: 'utf8' });
  fs.chmodSync(unsafe, 0o700);
  assert.equal(nested.status, 2, nested.stderr);
  assert.equal(
    nested.stderr,
    `redact.mjs: another user can change the folder ${unsafe} of ${unsafeOut}, or it is no folder; name an output ` +
      'path whose folders belong to root or to you and are not writable by their group or by others, or have the ' +
      'sticky bit\n',
  );
  assert.deepEqual(fs.readdirSync(path.join(unsafe, 'sub')), []);

  // A part that cannot be read (below a 0000 folder) is refused by the folder above it, which cannot be searched, not
  // an EACCES error. A caller that can search a 0000 folder (CAP_DAC_OVERRIDE, such as root in a container) skips this
  // part: the redactor would read the part. capture-flow.test.mjs checks the same walk under any user.
  const locked = path.join(dir, 'locked');
  fs.mkdirSync(path.join(locked, 'sub'), { recursive: true });
  fs.chmodSync(locked, 0o000);
  let searchable = true;
  try {
    fs.statSync(path.join(locked, 'sub'));
  } catch {
    searchable = false;
  }
  const lockedOut = path.join(locked, 'sub', 'out.jsonl');
  const unreadable = searchable
    ? undefined
    : spawnSync(BUN_RUNTIME, [REDACT, input, lockedOut, ...HOME_OPTION], { encoding: 'utf8' });
  fs.chmodSync(locked, 0o700);
  if (unreadable !== undefined) {
    assert.equal(unreadable.status, 2, unreadable.stderr);
    const unverified = `redact.mjs: the folder ${locked} could not be verified, because you cannot search it; `;
    assert.ok(unreadable.stderr.startsWith(unverified), unreadable.stderr);
    assert.deepEqual(fs.readdirSync(path.join(locked, 'sub')), []);
  }

  // An output above 1 MiB stops the script before the open, so the synchronous write has a bound.
  const large = path.join(dir, 'large.jsonl');
  const records = Array.from({ length: 30000 }, (_, index) => ({ type: 'custom', id: `record ${index} ${'x'.repeat(32)}` }));
  fs.writeFileSync(large, jsonl([{ type: 'session', runtime: { version: '19.4.1' } }, ...records]));
  const largeOut = path.join(dir, 'large.out.jsonl');
  const bounded = spawnSync(BUN_RUNTIME, [REDACT, large, largeOut, ...HOME_OPTION], { encoding: 'utf8' });
  assert.equal(bounded.status, 2, bounded.stderr);
  assert.match(bounded.stderr, /^redact\.mjs: the output would hold \d+ bytes, more than 1048576; keep fewer lines with --lines\n$/);
  assert.equal(fs.existsSync(largeOut), false);

  // The open, the write, and the close are one synchronous block: with its stdin open, a --stdin-control run writes
  // the whole output and exits 0, and the end of its stdin afterwards changes nothing.
  const controlled = path.join(dir, 'controlled.jsonl');
  const child = spawn(BUN_RUNTIME, [REDACT, input, controlled, '--stdin-control', ...HOME_OPTION], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stdout.resume();
  child.stderr.on('data', (part) => {
    stderr += part.toString('utf8');
  });
  // The redactor exits before the test ends its stdin.
  child.stdin.on('error', () => {});
  const closed = new Promise((resolve) => child.on('close', (code, signal) => resolve({ code, signal })));
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve('timeout'), DEADLINE_MS);
  });
  const exit = await Promise.race([closed, timeout]);
  clearTimeout(timer);
  if (exit === 'timeout') {
    // Join the child before the test fails, so the cleanup of the folder comes after its exit.
    child.kill('SIGKILL');
    await closed;
  }
  child.stdin.end();
  assert.notEqual(exit, 'timeout', `the redactor did not exit within ${DEADLINE_MS} ms`);
  assert.deepEqual(exit, { code: 0, signal: null }, stderr);
  assert.equal(fs.readFileSync(controlled, 'utf8'), whole);
  assert.equal(fs.statSync(controlled).mode & 0o777, 0o600);
});
