/**
 * Fixture supervisor for the spawned signal cases (POSIX only). Run it with
 * Bun as `bun signalSupervisor.ts <command> [args...]`, spawned with
 * `detached: true` so that it leads a new process group, and with a stdin
 * pipe as its control channel. It refuses to run when it does not lead its
 * own group, so its cleanup can never reach another group.
 *
 * It starts `<command>` as its child in that group, with its own environment,
 * and writes one JSON line to stdout when the child ends:
 * `{"exit":{"code":<n|null>,"signal":<s|null>}}`, or `{"error":"<message>"}`
 * when the child cannot start. It stays alive after that, so its group keeps
 * its leader.
 *
 * When stdin ends (the test closes the pipe, or the test worker dies for any
 * reason), and when it cannot write a report to stdout, it ends its whole
 * group, the child, the grandchildren, and itself, with SIGKILL to group 0.
 * It signals no single pid.
 */
import { spawn, spawnSync } from "node:child_process";

const USAGE =
  "usage: bun signalSupervisor.ts <command> [args...]; spawn it detached (its own process group) with a stdin pipe\n";

const [command, ...args] = process.argv.slice(2);
if (command === undefined) {
  process.stderr.write(USAGE);
  process.exit(2);
}

// The supervisor must lead its group: group 0 is then this private group.
const pgid = spawnSync("/bin/ps", ["-o", "pgid=", "-p", String(process.pid)], {
  encoding: "utf8",
}).stdout?.trim();
if (pgid !== String(process.pid)) {
  process.stderr.write(
    `signalSupervisor: process group ${String(pgid)} is not led by pid ${process.pid}\n${USAGE}`,
  );
  process.exit(2);
}

/** End the private group of this supervisor: its child, their children, and itself. */
const stopGroup = (): void => {
  process.kill(0, "SIGKILL");
};

/** Write one event line; a supervisor that cannot report ends its group. */
const report = (event: object): void => {
  try {
    process.stdout.write(`${JSON.stringify(event)}\n`);
  } catch {
    stopGroup();
  }
};

process.stdout.on("error", stopGroup);
process.stdin.once("end", stopGroup);
process.stdin.once("close", stopGroup);
process.stdin.resume();

const child = spawn(command, args, { env: process.env, stdio: "ignore" });
child.once("exit", (code, signal) => report({ exit: { code, signal } }));
child.once("error", (error) => report({ error: error.message }));
