/**
 * Test-only Bun preload for the spawned signal cases (`bun --preload
 * signalSelfPreload.ts <entry> ...`). It polls the file that
 * `SIGNAL_REQUEST_FILE` names and, once that file holds `SIGTERM` or
 * `SIGINT`, raises that signal on this process, once. The process signals
 * only itself, so no pid can name another process. Its timer does not keep
 * the process alive.
 */
import { existsSync, readFileSync } from "node:fs";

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
