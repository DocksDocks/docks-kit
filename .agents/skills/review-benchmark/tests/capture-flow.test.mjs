// The redaction, validation, and publication sequence of scripts/capture-flow.mjs (finishCapture), with recording
// seams in place of the processes and files of capture.mjs: no process, file, or signal. The last test writes with
// publishCopies to a temporary folder, with one write that fails.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { onTestFinished, test } from 'vitest';
import {
  CaptureError,
  createStop,
  finishCapture,
  publishCopies,
  untrustedFolder,
  untrustedPart,
  unverifiedFolder,
} from '../scripts/capture-flow.mjs';
import { FIXTURE_KINDS } from '../scripts/fixture-records.mjs';
import { scratch } from './helpers.mjs';

const NAMES = Object.keys(FIXTURE_KINDS);
const LAST = NAMES.at(-1);
// The exit status of a capture that a SIGTERM stopped.
const SIGTERM_STATUS = 143;
// The turns that the flow gets to reach a seam call before the test gives up on it.
const MAX_TURNS = 100;

const turn = () => new Promise((resolve) => setImmediate(resolve));

/**
 * Recording seams of finishCapture. Each redaction ends at once with 0, or, with `holdRedactions`, when the test
 * calls its resolver in `redactions`. Each read of a redacted copy gives its text at once, except the read of
 * `heldRead`, which waits until the test calls its resolver in `reads`. `onValidate` runs in each validate call.
 */
function seams({ holdRedactions = false, heldRead, onValidate = () => {} } = {}) {
  const calls = { redact: [], closeControl: 0, validate: [], publish: [] };
  const redactions = [];
  const reads = new Map();
  const seam = {
    redact(name) {
      calls.redact.push(name);
      const { promise, resolve } = Promise.withResolvers();
      if (holdRedactions) redactions.push(resolve);
      else resolve(0);
      return {
        done: promise,
        closeControl: () => {
          calls.closeControl += 1;
        },
      };
    },
    readCopy(name) {
      const { promise, resolve } = Promise.withResolvers();
      const give = () => resolve(`redacted copy of ${name}`);
      if (name === heldRead) reads.set(name, give);
      else give();
      return promise;
    },
    validate(name, text) {
      calls.validate.push(name);
      onValidate(name, text);
    },
    publish(names) {
      calls.publish.push(names);
    },
  };
  return { calls, seam, redactions, reads };
}

test('a stop during a redaction closes its control pipe and publishes nothing', async () => {
  const stop = createStop();
  const { calls, seam, redactions } = seams({ holdRedactions: true });
  let settled = false;
  const result = finishCapture({ names: NAMES, stop, ...seam }).then((status) => {
    settled = true;
    return status;
  });
  assert.deepEqual(calls.redact, [NAMES[0]]);
  stop.raise('SIGTERM');
  await turn();
  // The flow waits for the redaction to end after it closed the control pipe.
  assert.equal(calls.closeControl, 1);
  assert.equal(settled, false, 'the flow ended before its redaction ended');
  redactions[0](0);
  assert.equal(await result, SIGTERM_STATUS);
  assert.deepEqual(calls.redact, [NAMES[0]]);
  assert.deepEqual(calls.publish, []);
});

test('a stop during the validation read publishes nothing', async () => {
  const stop = createStop();
  const { calls, seam, reads } = seams({ heldRead: LAST });
  const result = finishCapture({ names: NAMES, stop, ...seam });
  for (let count = 0; count < MAX_TURNS && !reads.has(LAST); count += 1) await turn();
  assert.ok(reads.has(LAST), `the flow did not read the redacted copy of ${LAST}`);
  stop.raise('SIGTERM');
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve('no result within 1 s'), 1000);
  });
  const first = await Promise.race([result, timeout]);
  clearTimeout(timer);
  // A flow that waits for the read ends only when the read gives its text.
  if (first !== SIGTERM_STATUS) {
    reads.get(LAST)();
    await result;
  }
  assert.equal(first, SIGTERM_STATUS);
  assert.deepEqual(calls.validate, NAMES.slice(0, -1));
  assert.deepEqual(calls.publish, []);
});

test('a stop queued during the last synchronous checks publishes nothing', async () => {
  const stop = createStop();
  const { calls, seam } = seams({
    onValidate: (name) => {
      if (name === LAST) setImmediate(() => stop.raise('SIGTERM'));
    },
  });
  assert.equal(await finishCapture({ names: NAMES, stop, ...seam }), SIGTERM_STATUS);
  assert.deepEqual(calls.validate, NAMES);
  assert.deepEqual(calls.publish, []);
});

test('without a stop it publishes exactly the six names', async () => {
  const stop = createStop();
  const { calls, seam } = seams();
  assert.equal(await finishCapture({ names: NAMES, stop, ...seam }), 0);
  assert.deepEqual(calls.validate, NAMES);
  assert.deepEqual(calls.publish, [NAMES]);
  assert.equal(calls.closeControl, 0);
});

test('a write that fails after the nested folder removes every entry that publishCopies wrote', () => {
  const outDir = path.join(scratch(), 'out');
  // The first name after the nested `PinRaise194/` copy.
  const failing = NAMES[NAMES.findIndex((name) => name.includes('/')) + 1];
  const writeFile = (target, text, options) => {
    if (path.basename(target) === failing) throw Object.assign(new Error('injected write failure'), { code: 'EIO' });
    fs.writeFileSync(target, text, options);
  };
  assert.throws(
    () => publishCopies(outDir, NAMES.map((name) => [name, `${name}\n`]), writeFile),
    (error) =>
      error instanceof CaptureError &&
      error.message === `could not write the transcripts to ${outDir}: injected write failure; removed the 5 entries that this run wrote`,
  );
  assert.equal(fs.existsSync(outDir), false);
});

// Plan #399, T6: one trust walk serves `--out` and the scratch base. A part whose lstat fails with EACCES cannot be
// judged, because the folder above it cannot be searched: the walk names that folder as unsearchable, with or without
// `missingOk`, so the caller can say that it could not verify the path. A missing part is no read failure: with
// `missingOk` the walk ends there, and without it the walk refuses the missing part. The lstat seam fails the read
// under any user, root included.
test('the trust walk names the folder above an lstat that fails with EACCES', () => {
  const { parts, locked, inner } = walkFolders();
  const lstat = failingLstat(inner, 'EACCES');
  assert.deepEqual(untrustedPart(parts, { lstat }), { part: locked, cause: 'unsearchable' });
  assert.deepEqual(untrustedPart(parts, { missingOk: true, lstat }), { part: locked, cause: 'unsearchable' });
  assert.equal(untrustedPart(parts, { missingOk: true }), undefined);
  assert.deepEqual(untrustedPart(parts), { part: inner, cause: 'unsafe' });
});

// Plan #399, T6: a lookup that fails for another cause than search permission, such as ENAMETOOLONG, names its own
// part and its error, without the search-permission advice, which cannot repair it. The output itself is made by the
// run, but the run looks it up in its parent, so a parent that the walk trusts but that this user cannot search stops
// too. The seams fail the lookups under any user, root included.
test('the trust walk names a lookup failure and an output parent that cannot be searched', () => {
  const { parts, locked, inner } = walkFolders();
  const tooLong = untrustedPart(parts, { lstat: failingLstat(inner, 'ENAMETOOLONG') });
  assert.deepEqual(tooLong, { part: inner, cause: 'failed', error: `ENAMETOOLONG: lookup failed, lstat '${inner}'` });
  assert.equal(unverifiedFolder(tooLong), `the path ${inner} could not be verified: ENAMETOOLONG: lookup failed, lstat '${inner}'`);
  const output = path.join(locked, 'out.jsonl');
  assert.equal(untrustedFolder(output), undefined);
  const denied = (part) => {
    throw Object.assign(new Error(`EACCES: permission denied, access '${part}'`), { code: 'EACCES' });
  };
  const unsearchable = untrustedFolder(output, { access: denied });
  assert.deepEqual(unsearchable, { part: locked, cause: 'unsearchable' });
  assert.equal(
    unverifiedFolder(unsearchable),
    `the folder ${locked} could not be verified, because you cannot search it; give yourself search permission on it ` +
      '(chmod u+x), or name a path below folders that you can search',
  );
  assert.equal(unverifiedFolder({ part: locked, cause: 'unsafe' }), undefined);
});

// A folder of the test below the system temporary folder, which root owns with the sticky bit: `locked` (0700) holds
// the missing folder `inner`, and `parts` runs from `/` down to `inner/base`.
function walkFolders() {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync('/tmp'), 'review-benchmark-walk-'));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  const locked = path.join(dir, 'locked');
  fs.mkdirSync(locked, { mode: 0o700 });
  const parents = [];
  for (let part = dir; part !== parents[0]; part = path.dirname(part)) parents.unshift(part);
  const inner = path.join(locked, 'inner');
  return { parts: [...parents, locked, inner, path.join(inner, 'base')], locked, inner };
}

// An lstat that fails with the error `code` on the path `failing`, and reads every other path.
const failingLstat = (failing, code) => (part, options) => {
  if (part === failing) throw Object.assign(new Error(`${code}: lookup failed, lstat '${part}'`), { code });
  return fs.lstatSync(part, options);
};
