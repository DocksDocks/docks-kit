// The redaction, validation, and publication sequence of scripts/capture-flow.mjs (finishCapture), with recording
// seams in place of the processes and files of capture.mjs: no process, file, or signal. The last test writes with
// publishCopies to a temporary folder, with one write that fails.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { onTestFinished, test } from 'vitest';
import { CaptureError, createStop, finishCapture, publishCopies, untrustedPart } from '../scripts/capture-flow.mjs';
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
  const result = finishCapture({ names: NAMES, stop, ...seam });
  let settled = false;
  result.then(() => {
    settled = true;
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

// Plan #399, T6: one trust walk serves `--out` and the scratch base. A part whose lstat fails with an error other than
// ENOENT, such as EACCES, cannot be judged, because the folder above it cannot be searched: the walk names that folder
// as unsearchable, with or without `missingOk`, so the caller can say that it could not verify the path. A missing part
// is no read failure: with `missingOk` the walk ends there, and without it the walk refuses the missing part. The lstat
// seam fails the read under any user, root included.
test('the trust walk names the folder above an lstat that fails with EACCES', () => {
  // root owns the system temporary folder and gives it the sticky bit, and the test owns its folder below it (0700).
  const dir = fs.mkdtempSync(path.join(fs.realpathSync('/tmp'), 'review-benchmark-walk-'));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  const locked = path.join(dir, 'locked');
  fs.mkdirSync(locked, { mode: 0o700 });
  const parents = [];
  for (let part = dir; part !== parents[0]; part = path.dirname(part)) parents.unshift(part);
  const inner = path.join(locked, 'inner');
  const parts = [...parents, locked, inner, path.join(inner, 'base')];
  const lstat = (part, options) => {
    if (part === inner) throw Object.assign(new Error(`EACCES: permission denied, lstat '${part}'`), { code: 'EACCES' });
    return fs.lstatSync(part, options);
  };
  assert.deepEqual(untrustedPart(parts, { lstat }), { part: locked, unsearchable: true });
  assert.deepEqual(untrustedPart(parts, { missingOk: true, lstat }), { part: locked, unsearchable: true });
  assert.equal(untrustedPart(parts, { missingOk: true }), undefined);
  assert.deepEqual(untrustedPart(parts), { part: inner, unsearchable: false });
});
