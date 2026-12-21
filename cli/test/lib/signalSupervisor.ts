/**
 * Fixture supervisor for the spawned signal cases (POSIX only). Run it with
 * Bun as `bun --no-env-file signalSupervisor.ts`, in a fixture-owned working
 * folder, spawned detached (so that a signal to the group of the test worker
 * does not reach it) and with a stdin pipe as its control channel, with these
 * environment entries:
 *
 * - `SIGNAL_SUPERVISOR_ROOT`: the fixture root, with the stub tickets;
 * - `SIGNAL_SUPERVISOR_LAUNCH`: the record folder of this launch
 *   (`supervisedRun.ts`), which the test created;
 * - `SIGNAL_SUPERVISOR_COMMAND`: the JSON argv of the CLI;
 * - `SIGNAL_SUPERVISOR_ENV`: the JSON environment of the CLI;
 * - `SIGNAL_SUPERVISOR_SHUTDOWN_MS` (optional): the bound of the shutdown
 *   wait, 120 s by default.
 *
 * It records its pid and starts the CLI with `SIGNAL_PID_RECORD` naming
 * `<launch>/cli.pid`; the CLI publishes that record itself before its entry
 * runs (`supervisedRun.ts publishPidRecordOrExit`). The supervisor writes one
 * JSON line to stdout per event: `{"exit":{"code":<n|null>,"signal":<s|null>}}`
 * when the CLI ends, `{"error":"<message>"}` when it cannot start,
 * `{"diagnostic":"<message>"}` when the CLI ended without a pid record or a
 * stop request cannot be written, and, right before it exits from its
 * shutdown, `{"shutdown":{"elapsedMs":<n>,"confirmed":<boolean>}}`: the time
 * from the start of its shutdown to its exit decision, on its own clock.
 *
 * It sends no signal. When stdin ends (the test closes the pipe, or the test
 * worker dies for any reason), or when it cannot write a report, it writes
 * `SIGTERM` into the signal request file of the launch, unless the CLI has
 * ended, and the preload of the CLI raises it on its own process. It then
 * waits within the bound for the CLI to end and until every stub of the root
 * has ended (`stubsEnded`), writes `shutdown-confirmed` when the pid record
 * exists, and exits 0. A CLI that ended without a pid record ends the
 * supervisor once every stub has ended, with exit 1 and no confirmation. A
 * wait past the bound, also after a failed stop request, ends it with exit 1
 * and no confirmation.
 */
import { spawn } from "node:child_process";
import { existsSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  CLI_PID,
  PID_RECORD_ENV,
  SHUTDOWN_CONFIRMED,
  SIGNAL_REQUEST,
  SUPERVISOR_PID,
  stubsEnded,
} from "./supervisedRun";

/** How long the shutdown waits for the CLI and its stubs by default; past it, no confirmation. */
const DEFAULT_SHUTDOWN_BOUND_MS = 120_000;
const SHUTDOWN_POLL_MS = 20;
/** How long the exit waits for the shutdown report to be written. */
const SHUTDOWN_REPORT_BOUND_MS = 1_000;

const root = process.env["SIGNAL_SUPERVISOR_ROOT"] ?? "";
const launch = process.env["SIGNAL_SUPERVISOR_LAUNCH"] ?? "";
const argv: unknown = JSON.parse(process.env["SIGNAL_SUPERVISOR_COMMAND"] ?? "[]");
if (!Array.isArray(argv) && typeof argv !== "string") {
  throw new TypeError("SIGNAL_SUPERVISOR_COMMAND is not iterable");
}
const [command, ...args]: Iterable<unknown> = argv;
const env: unknown = JSON.parse(process.env["SIGNAL_SUPERVISOR_ENV"] ?? "{}");
const shutdownBoundMs = Number(
  process.env["SIGNAL_SUPERVISOR_SHUTDOWN_MS"] ?? DEFAULT_SHUTDOWN_BOUND_MS,
);

/** Write one event line; true when it was written. */
const report = (event: object): boolean => {
  try {
    process.stdout.write(`${JSON.stringify(event)}\n`);
    return true;
  } catch {
    return false;
  }
};

if (root === "" || launch === "" || command === undefined) {
  report({
    error:
      "SIGNAL_SUPERVISOR_ROOT, SIGNAL_SUPERVISOR_LAUNCH, or SIGNAL_SUPERVISOR_COMMAND is missing",
  });
  process.exit(2);
}
if (!Number.isSafeInteger(shutdownBoundMs) || shutdownBoundMs <= 0) {
  report({ error: "SIGNAL_SUPERVISOR_SHUTDOWN_MS is not a positive integer" });
  process.exit(2);
}

writeFileSync(join(launch, SUPERVISOR_PID), String(process.pid));

/** The pid record that the CLI publishes before its entry runs. */
const record = join(launch, CLI_PID);
let cliEnded = false;
let shuttingDown = false;
let terminationRequested = false;

/**
 * Ask the CLI to end itself, unless it has ended: the request appears whole,
 * by rename, and its preload raises it. A failed write is one diagnostic;
 * the bounded shutdown wait goes on.
 */
const requestTermination = (): void => {
  if (terminationRequested || cliEnded || cli.exitCode !== null || cli.signalCode !== null) return;
  terminationRequested = true;
  const request = join(launch, SIGNAL_REQUEST);
  try {
    writeFileSync(`${request}.pending`, "SIGTERM");
    renameSync(`${request}.pending`, request);
  } catch (error) {
    report({ diagnostic: `cannot write the stop request ${request}: ${String(error)}` });
  }
};

/** Ask the CLI to end itself, wait within the bound for it and its stubs, and exit. */
const shutDown = (): void => {
  if (shuttingDown) return;
  shuttingDown = true;
  requestTermination();
  const startedAt = performance.now();
  const deadline = startedAt + shutdownBoundMs;
  /** Report the decision with its time on this clock; exit once the line is written. */
  const decide = (confirmed: boolean): void => {
    const code = confirmed ? 0 : 1;
    const line = `${JSON.stringify({ shutdown: { elapsedMs: performance.now() - startedAt, confirmed } })}\n`;
    // A closed stdout may never call back; the exit then comes from the timer.
    setTimeout(() => process.exit(code), SHUTDOWN_REPORT_BOUND_MS);
    try {
      process.stdout.write(line, () => process.exit(code));
    } catch {
      process.exit(code);
    }
  };
  const confirm = (): void => {
    if (cliEnded && stubsEnded(root)) {
      // Without the pid record, the launch gets no confirmation.
      if (!existsSync(record)) return decide(false);
      writeFileSync(join(launch, SHUTDOWN_CONFIRMED), "");
      return decide(true);
    }
    // Without the confirmation, the teardown of the test keeps the fixture root.
    if (performance.now() > deadline) return decide(false);
    setTimeout(confirm, SHUTDOWN_POLL_MS);
  };
  confirm();
};

/**
 * The CLI ended or did not start: report it. A CLI without a pid record can
 * never be confirmed, so the supervisor ends once its stubs have ended.
 */
const cliDone = (event: object): void => {
  if (cliEnded) return;
  cliEnded = true;
  const reported = report(event);
  if (!existsSync(record)) {
    report({ diagnostic: `the CLI ended without its pid record ${record}` });
    shutDown();
  } else if (!reported) {
    shutDown();
  }
};

process.stdout.on("error", shutDown);
process.stdin.once("end", shutDown);
process.stdin.once("close", shutDown);
process.stdin.resume();

if (typeof command !== "string") throw new TypeError("the CLI command must be a string");
const entries: Array<[string, unknown]> =
  env === null || env === undefined ? [] : Object.entries(env);
const childEnv = Object.fromEntries(entries.map(([key, value]) => [key, String(value)]));
childEnv[PID_RECORD_ENV] = record;
const cli = spawn(command, args.every((arg) => typeof arg === "string") ? args : args.map(String), {
  env: childEnv,
  stdio: "ignore",
});
cli.once("exit", (code, signal) => cliDone({ exit: { code, signal } }));
cli.once("error", (error) => cliDone({ error: error.message }));
