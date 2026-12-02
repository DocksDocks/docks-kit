/**
 * Fixture supervisor for the spawned signal cases (POSIX only): run with Bun
 * as `bun signalSupervisor.ts <command> [args...]`, detached, so it leads its
 * own process group, with a stdin pipe as its control channel.
 *
 * It starts `<command>` as its child in that group with its own environment
 * and writes one JSON line per event to stdout: `{"pid":<n>}` once the child
 * runs, then `{"exit":{"code":<n|null>,"signal":<s|null>}}` when it ends. The
 * supervisor stays alive after that, so the group keeps its leader and its id.
 *
 * When stdin ends (the test closes the pipe, or the test worker dies for any
 * reason), it stops the child with SIGKILL to the child pid, then ends its
 * whole group, itself and every grandchild included, with SIGKILL to group 0.
 * The test never signals a group id.
 */
import { spawn } from "node:child_process";

const [command, ...args] = process.argv.slice(2);
if (command === undefined) {
  process.stderr.write("usage: bun signalSupervisor.ts <command> [args...]\n");
  process.exit(2);
}

const child = spawn(command, args, { env: process.env, stdio: "ignore" });
let childEnded = false;

child.once("spawn", () => {
  process.stdout.write(`${JSON.stringify({ pid: child.pid })}\n`);
});
child.once("exit", (code, signal) => {
  childEnded = true;
  process.stdout.write(`${JSON.stringify({ exit: { code, signal } })}\n`);
});
child.once("error", (error) => {
  childEnded = true;
  process.stdout.write(`${JSON.stringify({ error: error.message })}\n`);
});

const stopAll = (): void => {
  if (!childEnded && child.pid !== undefined) {
    try {
      child.kill("SIGKILL");
    } catch {
      // The child ended between the check and the kill.
    }
  }
  // Group 0 is the group of this supervisor: the child, its children, and itself.
  process.kill(0, "SIGKILL");
};
process.stdin.once("end", stopAll);
process.stdin.once("close", stopAll);
process.stdin.resume();
