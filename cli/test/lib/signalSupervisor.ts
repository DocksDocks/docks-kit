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
 * - `SIGNAL_SUPERVISOR_ENV`: the JSON environment of the CLI.
 *
 * It records its pid, starts the CLI, records the CLI pid, and writes one
 * JSON line to stdout when the CLI ends:
 * `{"exit":{"code":<n|null>,"signal":<s|null>}}`, or `{"error":"<message>"}`
 * when the CLI cannot start.
 *
 * It sends no signal. When stdin ends (the test closes the pipe, or the test
 * worker dies for any reason), or when it cannot write a report, it writes
 * `SIGTERM` into the signal request file of the launch, which the preload of
 * the CLI reads to signal its own process. It then waits for the CLI to end
 * and until every stub of the root has ended (`stubsEnded`), writes `shutdown-confirmed`,
 * and exits. A wait past the bound ends it without the confirmation.
 */
import { spawn } from "node:child_process";
import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  CLI_PID,
  SHUTDOWN_CONFIRMED,
  SIGNAL_REQUEST,
  SUPERVISOR_PID,
  stubsEnded,
} from "./supervisedRun";

/** How long the shutdown waits for the CLI and its stubs; past it, no confirmation. */
const SHUTDOWN_BOUND_MS = 120_000;
const SHUTDOWN_POLL_MS = 20;

const root = process.env["SIGNAL_SUPERVISOR_ROOT"] ?? "";
const launch = process.env["SIGNAL_SUPERVISOR_LAUNCH"] ?? "";
const [command, ...args] = JSON.parse(
  process.env["SIGNAL_SUPERVISOR_COMMAND"] ?? "[]",
) as Array<string>;
const env = JSON.parse(process.env["SIGNAL_SUPERVISOR_ENV"] ?? "{}") as Record<string, string>;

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

writeFileSync(join(launch, SUPERVISOR_PID), String(process.pid));

let cliEnded = false;
let shuttingDown = false;
/** False until `cli.pid` is published; without it the launch gets no confirmation. */
let pidPublished = false;
let terminationRequested = false;

/** Ask the CLI to end itself: the request appears whole, by rename, and its preload raises it. */
const requestTermination = (): void => {
  if (terminationRequested || cliEnded) return;
  terminationRequested = true;
  const request = join(launch, SIGNAL_REQUEST);
  writeFileSync(`${request}.pending`, "SIGTERM");
  renameSync(`${request}.pending`, request);
};

/** Ask the CLI to end itself, wait for it and its stubs, confirm, and exit. */
const shutDown = (): void => {
  if (shuttingDown) return;
  shuttingDown = true;
  requestTermination();
  const deadline = performance.now() + SHUTDOWN_BOUND_MS;
  const confirm = (): void => {
    if (pidPublished && cliEnded && stubsEnded(root)) {
      writeFileSync(join(launch, SHUTDOWN_CONFIRMED), "");
      process.exit(0);
    }
    // Without the confirmation, the teardown of the test keeps the fixture root.
    if (performance.now() > deadline) process.exit(1);
    setTimeout(confirm, SHUTDOWN_POLL_MS);
  };
  confirm();
};

process.stdout.on("error", shutDown);
process.stdin.once("end", shutDown);
process.stdin.once("close", shutDown);
process.stdin.resume();

const cli = spawn(command, args, { env, stdio: "ignore" });
cli.once("exit", (code, signal) => {
  cliEnded = true;
  if (!report({ exit: { code, signal } })) shutDown();
});
cli.once("error", (error) => {
  cliEnded = true;
  if (!report({ error: error.message })) shutDown();
});
if (cli.pid !== undefined) {
  // A reader sees the whole record or none: the waiting stub may read it before this line runs.
  const record = join(launch, CLI_PID);
  try {
    writeFileSync(`${record}.pending`, String(cli.pid));
    renameSync(`${record}.pending`, record);
    pidPublished = true;
  } catch (error) {
    // The CLI still runs; it ends through its request file, and its exit report follows as usual.
    process.stderr.write(`signal supervisor: cannot publish ${record}: ${String(error)}\n`);
    requestTermination();
  }
}
