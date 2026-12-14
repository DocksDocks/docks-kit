/**
 * Bun preload for the spawned signal cases (`bun --preload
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
 *
 * When `SIGNAL_AT_CHMOD` holds `<SIGTERM|SIGINT>:<regex>`, the first `fs.chmod`
 * of a path matching it raises the signal on this process instead of running, and a
 * listener of that signal runs the chmod. The listener comes after the
 * listeners of the entry, so an entry that exited at once on the signal would
 * end before the chmod, and an entry whose mutation region waits for the
 * chmod (`signalGuard.ts mutationRegion`) lets the chmod run first.
 */
import type * as NodeFs from "node:fs";
import type { Mode, NoParamCallback, PathLike } from "node:fs";
import { createRequire } from "node:module";

// The module object, not an ESM namespace: Bun fixes the exports of `node:fs`
// in a namespace when a module first imports it, so the chmod hook goes in
// before any static `node:fs` import of this preload and of the entry.
const nodeFs: typeof NodeFs = createRequire(import.meta.url)("node:fs");

const atChmod = /^(SIGTERM|SIGINT):(.+)$/.exec(process.env["SIGNAL_AT_CHMOD"] ?? "");

if (atChmod !== null) {
  const signal = atChmod[1] === "SIGTERM" ? "SIGTERM" : "SIGINT";
  const targetPath = new RegExp(atChmod[2] ?? "");
  const chmod = nodeFs.chmod;
  let raised = false;
  const chmodAfterSignal = (path: PathLike, mode: Mode, callback: NoParamCallback): void => {
    if (raised || !targetPath.test(String(path))) return chmod(path, mode, callback);
    raised = true;
    process.once(signal, () => chmod(path, mode, callback));
    process.kill(process.pid, signal);
  };
  Object.assign(nodeFs, { chmod: chmodAfterSignal });
}

// `supervisedRun.ts` imports `node:fs`, so it loads after the hook.
const { publishPidRecordOrExit } = await import("./supervisedRun");
publishPidRecordOrExit("signal preload");

const request = process.env["SIGNAL_REQUEST_FILE"] ?? "";

if (request !== "") {
  // A request watch, not a delay: the test writes the file when the run waits.
  const watch = setInterval(() => {
    if (!nodeFs.existsSync(request)) return;
    const signal = nodeFs.readFileSync(request, "utf8").trim();
    if (signal !== "SIGTERM" && signal !== "SIGINT") return;
    clearInterval(watch);
    process.kill(process.pid, signal);
  }, 20);
  watch.unref();
}
