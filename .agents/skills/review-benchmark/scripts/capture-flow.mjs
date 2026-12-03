// capture-flow.mjs holds the part of capture.mjs that runs after the worker: it redacts each staged transcript,
// validates each redacted copy, and publishes the transcripts, and it decides at each step whether a stop ends the
// capture first. capture.mjs gives it the processes and the files as seams, so a test runs the sequence with no
// process, file, or signal.
import os from 'node:os';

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
 * Redacts, validates, and publishes the transcripts `names` and gives the exit status of the capture: 0, or 128 plus
 * the number of the signal of `stop` when a stop came first. A stop ends the sequence before the next step, during a
 * redaction (it closes the control input of the redaction and waits for its end), during the read of a redacted copy,
 * and in the turn after the last check, before the publication.
 * - `redact(name)` starts the redaction of one transcript and gives `{ done, closeControl }`: `done` resolves when the
 *   redaction ends and rejects when it fails, and `closeControl()` ends its control input.
 * - `readCopy(name)` gives the text of the redacted copy, and `validate(name, text)` throws on a problem of it.
 * - `publish(names)` copies the transcripts to the out folder.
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
  // A signal that came during the synchronous checks runs its handler in this turn.
  await new Promise((resolve) => setImmediate(resolve));
  if (stop.signal !== null) return stopStatus();
  publish(names);
  return 0;
}
