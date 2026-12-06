// capture-flow.mjs holds the part of capture.mjs that runs after the worker: it redacts each staged transcript,
// validates each redacted copy, and publishes the checked copies, and it decides at each step whether a stop ends the
// capture first. capture.mjs gives it the processes and the files as seams, so a test runs the sequence with no
// process, file, or signal. publishCopies writes the checked copies to `--out`; a test gives it a failing write.
// untrustedPart is the one trust walk of a path, for the `--out` of capture.mjs and the output of redact.mjs (through
// untrustedFolder), and for the scratch base of capture.mjs. movedPaths gives the moved paths of each capture for the
// root rule (rootsProblem) of both scripts.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FIXTURE_KINDS, fixtureHomePaths, jsonlRecords, SCRIPTED_PATHS } from './fixture-records.mjs';

/** A failure of the capture, which capture.mjs prints without a stack trace. */
export class CaptureError extends Error {}

// The sticky bit of a folder: only the owner of an entry, of the folder, or root can rename or remove the entry.
const STICKY = 0o1000;
const GROUP_OR_OTHER_WRITE = 0o022;
// The tracked fixtures of FIXTURE_KINDS, which a capture replaces.
const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'tests', 'fixtures', 'omp');

/**
 * The moved paths of each capture: SCRIPTED_PATHS and each complete path under `/fixture-home` of the tracked fixtures
 * of FIXTURE_KINDS, which the scripted capture writes again. rootsProblem refuses a root that the residual check
 * finds in one of them. The reads use fs.promises, so redact.mjs still reads the end of its control input meanwhile.
 */
export async function movedPaths() {
  const paths = new Set(SCRIPTED_PATHS);
  const texts = await Promise.all(
    Object.keys(FIXTURE_KINDS).map((name) => fs.promises.readFile(path.join(FIXTURES, name), 'utf8')),
  );
  for (const text of texts) {
    for (const found of fixtureHomePaths(jsonlRecords(text))) paths.add(found);
  }
  return [...paths];
}

/** True when the path `target`, as given, has a `.` or `..` part: path.resolve would drop it before untrustedFolder. */
export const hasDotPart = (target) => target.split('/').some((part) => part === '.' || part === '..');

/**
 * The first part of `parts`, absolute paths from `/` down, each the folder of the next, that the walk refuses, as
 * `{ part, cause }`; undefined when there is none. The cause is one of:
 * - `unsafe`: another user can replace a part of the path (rename(2)) through `part`. Each part, read with `lstat` (a
 *   symbolic link is refused), must be a folder that belongs to root or to this user and that its group and others
 *   cannot write, unless it has the sticky bit and its next part belongs to root or to this user; the sticky bit keeps
 *   the entries that exist, not a free name. The path that the caller makes below the last part is its own, so that
 *   part may be sticky. A missing part is refused, or with `missingOk` ends the walk, as the parts below it are
 *   missing too, unless the part above it is sticky with a group or other write: another user could make the missing
 *   part first.
 * - `unsearchable`: the lstat of the next part failed with EACCES, so this user cannot search `part`, the part above.
 * - `failed`: the lstat of `part` failed with another error, such as ENAMETOOLONG; `error` is its message.
 * The parts are read from `/` down, so no lookup passes a part that is not yet checked, such as a symbolic link loop.
 * The rule of untrustedParent of cli/src/engine-native/scratch.ts.
 */
export function untrustedPart(parts, { missingOk = false, lstat = fs.lstatSync } = {}) {
  const uid = process.getuid();
  const trusted = (entry) => entry.uid === 0 || entry.uid === uid;
  const unsafe = (part) => ({ part, cause: 'unsafe' });
  // The part before, when it is sticky with a group or other write: the entry of its next part decides.
  let sticky;
  for (const [index, part] of parts.entries()) {
    let entry;
    try {
      entry = lstat(part, { throwIfNoEntry: false });
    } catch (error) {
      if (error.code === 'EACCES') return { part: parts[index - 1] ?? part, cause: 'unsearchable' };
      if (error.code !== 'ENOENT') return { part, cause: 'failed', error: error.message };
    }
    if (entry === undefined) {
      if (!missingOk) return unsafe(part);
      return sticky === undefined ? undefined : unsafe(sticky);
    }
    if (sticky !== undefined && !trusted(entry)) return unsafe(sticky);
    if (!entry.isDirectory() || !trusted(entry)) return unsafe(part);
    sticky = undefined;
    if ((entry.mode & GROUP_OR_OTHER_WRITE) !== 0) {
      if ((entry.mode & STICKY) === 0) return unsafe(part);
      sticky = part;
    }
  }
  return undefined;
}

/**
 * The stop of a part that untrustedPart or untrustedFolder could not verify: for the cause `unsearchable`, the advice
 * to get search permission; for `failed`, the error of the lookup, which no permission repairs. Undefined for no
 * refusal and for the cause `unsafe`, whose stop each caller words.
 */
export function unverifiedFolder(refusal) {
  if (refusal?.cause === 'unsearchable') {
    return (
      `the folder ${refusal.part} could not be verified, because you cannot search it; give yourself search permission ` +
      'on it (chmod u+x), or name a path below folders that you can search'
    );
  }
  if (refusal?.cause === 'failed') return `the path ${refusal.part} could not be verified: ${refusal.error}`;
  return undefined;
}

/** The folders of the absolute path `target` from `/` down to `target` itself. */
export function pathParts(target) {
  const parts = [target];
  for (let dir = path.dirname(target); dir !== parts[0]; dir = path.dirname(dir)) parts.unshift(dir);
  return parts;
}

/**
 * The first folder above the absolute path `target`, from `/` down to its parent, that untrustedPart refuses; a
 * missing folder is refused. `target` itself is made by the run, so the walk does not read it, but the run looks it up
 * in its parent: a parent that this user cannot search (`access` with X_OK fails with EACCES) is `unsearchable`, and
 * another error of that check is `failed`.
 */
export function untrustedFolder(target, { lstat = fs.lstatSync, access = fs.accessSync } = {}) {
  const parent = path.dirname(target);
  const refusal = untrustedPart(pathParts(parent), { lstat });
  if (refusal !== undefined) return refusal;
  try {
    access(parent, fs.constants.X_OK);
  } catch (error) {
    if (error.code === 'EACCES') return { part: parent, cause: 'unsearchable' };
    return { part: parent, cause: 'failed', error: error.message };
  }
  return undefined;
}

/**
 * A stop of the capture: `raise(name)` records the signal `name` once and resolves `stopped` with it; `signal` is the
 * recorded name, or null before a stop.
 */
export function createStop() {
  const { promise, resolve } = Promise.withResolvers();
  const stop = {
    signal: null,
    stopped: promise,
    raise(name) {
      if (stop.signal !== null) return;
      stop.signal = name;
      resolve(name);
    },
  };
  return stop;
}

/**
 * the number of the signal of `stop` when a stop came first. A stop recorded before the final check ends the sequence
 * before the next step: during a redaction (it closes the control input of the redaction and waits for its end),
 * during the read of a redacted copy, or in the turn after the last validation. A stop recorded after the final check
 * does not stop the publication.
 * - `redact(name)` starts the redaction of one transcript and gives `{ done, closeControl }`: `done` resolves when the
 *   redaction ends and rejects when it fails, and `closeControl()` ends its control input.
 * - `readCopy(name)` gives the text of the redacted copy, and `validate(name, text)` throws on a problem of it.
 * - `publish(names)` writes the checked copies to the out folder.
 */
export async function finishCapture({ names, redact, readCopy, validate, publish, stop }) {
  const stopStatus = () => 128 + os.constants.signals[stop.signal];
  const STOPPED = Symbol('stopped');
  const untilStop = stop.stopped.then(() => STOPPED);
  for (const name of names) {
    if (stop.signal !== null) return stopStatus();
    const redaction = redact(name);
    if ((await Promise.race([redaction.done, untilStop])) === STOPPED) {
      redaction.closeControl();
      // A redaction that a stop ended fails; the stop decides the status.
      await redaction.done.catch(() => {});
      return stopStatus();
    }
    // The read is not awaited after a stop.
    const text = await Promise.race([readCopy(name), untilStop]);
    if (text === STOPPED) return stopStatus();
    validate(name, text);
  }
  // A signal that came during the synchronous checks runs its handler in this turn; the final check follows it.
  await new Promise((resolve) => setImmediate(resolve));
  if (stop.signal !== null) return stopStatus();
  publish(names);
  return 0;
}

/**
 * Makes the folder `outDir` with mode 0700, which must not exist, checks with lstat that it is a folder of this user,
 * and writes to it with `writeFile` (fs.writeFileSync) each [name, text] of `copies`: the checked redacted copies,
 * byte for byte. It makes each parent folder that a name needs, such as `PinRaise194`, and fails on an entry that is
 * already there, so every entry below `outDir` is one that this run made. When a write fails, it tries to remove each
 * file and folder that it wrote, `outDir` last, counts one that is already gone as removed, and throws a CaptureError
 * with the entries that it could not remove.
 */
export function publishCopies(outDir, copies, writeFile = fs.writeFileSync) {
  try {
    fs.mkdirSync(outDir, { mode: 0o700 });
  } catch (error) {
    throw new CaptureError(`could not make the folder --out ${outDir}: ${error.message}`);
  }
  const outEntry = fs.lstatSync(outDir);
  if (!outEntry.isDirectory() || outEntry.uid !== process.getuid()) {
    throw new CaptureError(`--out ${outDir} is not a folder of this user`);
  }
  const written = [outDir];
  const made = new Set([outDir]);
  try {
    for (const [name, text] of copies) {
      const target = path.join(outDir, name);
      // The parent folders of the target that this run has not made, the outermost first.
      const parents = [];
      for (let dir = path.dirname(target); !made.has(dir); dir = path.dirname(dir)) parents.unshift(dir);
      for (const dir of parents) {
        fs.mkdirSync(dir, { mode: 0o700 });
        made.add(dir);
        written.push(dir);
      }
      try {
        writeFile(target, text, { flag: 'wx', mode: 0o600 });
      } catch (error) {
        // A write that stopped after it made the file leaves a part of the file, which this run wrote.
        if (error.code !== 'EEXIST' && fs.existsSync(target)) written.push(target);
        throw error;
      }
      written.push(target);
    }
  } catch (error) {
    const kept = [];
    for (const target of written.reverse()) {
      try {
        const entry = fs.lstatSync(target, { throwIfNoEntry: false });
        if (entry?.isDirectory()) fs.rmdirSync(target);
        else if (entry !== undefined) fs.unlinkSync(target);
      } catch (removeError) {
        if (removeError.code !== 'ENOENT') kept.push(`${target} (${removeError.message})`);
      }
    }
    throw new CaptureError(
      `could not write the transcripts to ${outDir}: ${error.message}; ` +
        (kept.length
          ? `could not remove ${kept.length} of the ${written.length} entries that this run wrote: ${kept.join(', ')}`
          : `removed the ${written.length} entries that this run wrote`),
    );
  }
}
