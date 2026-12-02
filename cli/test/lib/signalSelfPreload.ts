/**
 * Test-only Bun preload for the spawned signal cases (`bun --preload
 * signalSelfPreload.ts <entry> ...`).
 *
 * First, when `SIGNAL_PID_RECORD` names a file, it publishes the pid of this
 * process there (`supervisedRun.ts publishPidRecordOrExit`), before the entry
 * runs, so no stub of the entry can start before the record exists. When
 * that write fails, the process exits with `PID_RECORD_FAILED_EXIT` and the
 * entry never runs.
 *
 * Then it polls the file that `SIGNAL_REQUEST_FILE` names and, once that file
 * holds `SIGTERM` or `SIGINT`, raises that signal on this process, once. The
 * process signals only itself, so no pid can name another process. Its timer
 * does not keep the process alive.
 */
import { existsSync, readFileSync } from "node:fs";

import { publishPidRecordOrExit } from "./supervisedRun";

publishPidRecordOrExit("signal preload");

const request = process.env["SIGNAL_REQUEST_FILE"] ?? "";

if (request !== "") {
  // A request watch, not a delay: the test writes the file when the run waits.
  const watch = setInterval(() => {
    if (!existsSync(request)) return;
    const signal = readFileSync(request, "utf8").trim();
    if (signal !== "SIGTERM" && signal !== "SIGINT") return;
    clearInterval(watch);
    process.kill(process.pid, signal);
  }, 20);
  watch.unref();
}
