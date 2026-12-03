// capture-flow.mjs holds the part of capture.mjs that runs after the worker: it redacts each staged transcript,
// validates each redacted copy, and publishes the transcripts. capture.mjs gives it the processes and the files as
// seams, so a test runs the sequence with no process, file, or signal.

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
 * Redacts, validates, and publishes the transcripts `names` and gives the exit status of the capture.
 * - `redact(name)` starts the redaction of one transcript and gives `{ done, closeControl }`: `done` resolves when the
 *   redaction ends and rejects when it fails, and `closeControl()` ends its control input.
 * - `readCopy(name)` gives the text of the redacted copy, and `validate(name, text)` throws on a problem of it.
 * - `publish(names)` copies the transcripts to the out folder.
 */
export async function finishCapture({ names, redact, readCopy, validate, publish }) {
  for (const name of names) {
    await redact(name).done;
    validate(name, await readCopy(name));
  }
  publish(names);
  return 0;
}
