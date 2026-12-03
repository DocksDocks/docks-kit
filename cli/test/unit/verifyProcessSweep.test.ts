/**
 * The process rules of the omp qualification gate (`.agents/skills/verify/scripts/processSweep.ts`): which process
 * a scan counts as a member of a run, that a sweep signals no listed process, that a stop signals only the process of
 * a child whose exit is not reported and whose identity still matches, and that a bounded call stops at its
 * deadline and at its output limit. The holders are real `bun -e` processes with their own environment; each test
 * kills the holders that it started after it ends.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";

import {
  awaitGroupEmpty,
  daemonUnitsToStop,
  recordStart,
  RUN_MARKER,
  runBounded,
  scanRun,
  stopLeader,
  sweepRun,
} from "../../../.agents/skills/verify/scripts/processSweep.ts";
import { BUN_RUNTIME } from "../lib/cliEntry";

const POSIX = process.platform !== "win32";
const LINUX = process.platform === "linux";
/** The time that a holder gets to print its first line. */
const READY_MS = 10_000;

/** A temporary folder of the test, removed after the test. */
function folder(): string {
  const path = mkdtempSync(join(tmpdir(), "vps-"));
  onTestFinished(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

/** True when the process `pid` exists (`kill(pid, 0)` sends nothing). */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Starts `bun -e <code> <args>` with exactly the environment `env` and waits for its first output line. The holder
 * gets SIGKILL after the test, also its process group when it leads one.
 */
async function holder(options: {
  readonly env: Readonly<Record<string, string>>;
  readonly code?: string;
  readonly args?: readonly string[];
  readonly detached?: boolean;
}): Promise<{ child: ChildProcess; pid: number; line: string }> {
  const code =
    options.code ??
    [
      'process.on("SIGTERM", () => { if (process.env.TERM_LOG) require("node:fs").appendFileSync(process.env.TERM_LOG, "term\\n"); });',
      'console.log("ready");',
      "setInterval(() => undefined, 1_000);",
    ].join(" ");
  const child = spawn(BUN_RUNTIME, ["-e", code, ...(options.args ?? [])], {
    env: { ...options.env },
    detached: options.detached === true,
    stdio: ["ignore", "pipe", "ignore"],
  });
  const pid = child.pid;
  if (pid === undefined) throw new Error("the holder did not start");
  onTestFinished(() => {
    try {
      process.kill(options.detached === true ? -pid : pid, "SIGKILL");
    } catch {
      // The holder ended.
    }
  });
  // The holder is another process that reports through its output, so a bounded wait for its line is the signal.
  const first = Promise.withResolvers<string>();
  let output = "";
  const timer = setTimeout(() => first.reject(new Error("the holder printed no line")), READY_MS);
  child.stdout?.on("data", (chunk: Buffer) => {
    output += chunk.toString("utf8");
    const end = output.indexOf("\n");
    if (end < 0) return;
    clearTimeout(timer);
    first.resolve(output.slice(0, end));
  });
  const line = await first.promise;
  return { child, pid, line };
}

/** The environment of a holder: a HOME outside each folder of the test, and the variables of `extra`. */
function holderEnv(extra: Readonly<Record<string, string>> = {}): Record<string, string> {
  return { HOME: "/", PATH: process.env["PATH"] ?? "", ...extra };
}

/** Kills the process `pid` after the test. */
function killAfterTest(pid: number): void {
  onTestFinished(() => {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // The process ended.
    }
  });
}

/** Writes an executable POSIX shell script into `dir` and returns its path. */
function script(dir: string, name: string, body: string): string {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

/**
 * A `/proc` reader for a scan: `EACCES` for the `environ` of `pid`, its `stat` with the parent 1 when `reparent` is
 * set, as for a daemon that left its parent, and its `cmdline` from `cmdline` (a text, or `EACCES`). Every other
 * file is the real one.
 */
function unreadableHolder(
  pid: number,
  options: { readonly reparent: boolean; readonly cmdline: string },
): (path: string) => Buffer | string {
  const base = `/proc/${String(pid)}/`;
  const denied = (path: string): Error =>
    Object.assign(new Error(`EACCES: permission denied, open '${path}'`), { code: "EACCES" });
  return (path) => {
    if (path === `${base}environ`) throw denied(path);
    if (path === `${base}cmdline`) {
      if (options.cmdline === "EACCES") throw denied(path);
      return options.cmdline;
    }
    const text = readFileSync(path);
    if (path !== `${base}stat` || !options.reparent) return text;
    // Field 4, the parent, is the second field after the command name in parentheses.
    const stat = text.toString();
    const end = stat.lastIndexOf(")");
    const fields = stat.slice(end + 2).split(" ");
    fields[1] = "1";
    return `${stat.slice(0, end + 2)}${fields.join(" ")}`;
  };
}

describe("process sweep of the omp qualification gate", () => {
  it.skipIf(!LINUX)("scanRun ignores a HOME in the arguments", async () => {
    const run = folder();
    const outside = await holder({ env: holderEnv(), args: [`HOME=${run}/x`] });
    const scan = await scanRun({ markers: [], folders: [run] }, Date.now() + 10_000, "linux");
    expect("failure" in scan).toBe(false);
    if ("failure" in scan) return;
    expect(scan.confirmed).not.toContain(outside.pid);
    expect(scan.possible).not.toContain(outside.pid);
  });

  it.skipIf(!LINUX)(
    "scanRun confirms a run process whose arguments name another marker",
    async () => {
      const marker = `vps-${String(process.pid)}-${String(Date.now())}`;
      const member = await holder({
        env: holderEnv({ [RUN_MARKER]: `${marker}-home-1` }),
        args: [`${RUN_MARKER}=other`],
      });
      const scan = await scanRun({ markers: [marker], folders: [] }, Date.now() + 10_000, "linux");
      expect("failure" in scan).toBe(false);
      if ("failure" in scan) return;
      expect(scan.confirmed).toContain(member.pid);
    },
  );

  it.skipIf(!LINUX)("sweepRun reports an unreadable possible member without a signal", async () => {
    const log = join(folder(), "terms.log");
    const member = await holder({ env: holderEnv({ TERM_LOG: log }) });
    const environ = `/proc/${String(member.pid)}/environ`;
    const readFile = (path: string): Buffer => {
      if (path === environ)
        throw Object.assign(new Error(`EACCES: permission denied, open '${path}'`), {
          code: "EACCES",
        });
      return readFileSync(path);
    };
    const problem = await sweepRun(
      { markers: ["vps-unmatched"], folders: [] },
      Date.now() + 5_000,
      "linux",
      readFile,
    );
    expect(problem).toContain(String(member.pid));
    expect(alive(member.pid)).toBe(true);
    expect(existsSync(log)).toBe(false);
  });

  it.skipIf(!POSIX)("sweepRun signals nothing without a structured environment", async () => {
    const log = join(folder(), "terms.log");
    const marker = `vps-${String(process.pid)}-${String(Date.now())}`;
    const member = await holder({ env: holderEnv({ [RUN_MARKER]: marker, TERM_LOG: log }) });
    const problem = await sweepRun(
      { markers: [marker], folders: [] },
      // `ps axeww` reads the environment of each process, which a loaded host can make slow.
      Date.now() + 10_000,
      "darwin",
    );
    expect(problem).toContain(String(member.pid));
    expect(alive(member.pid)).toBe(true);
    expect(existsSync(log)).toBe(false);
  });

  it.skipIf(!LINUX)("sweepRun sends no signal to a confirmed member", async () => {
    const log = join(folder(), "terms.log");
    const marker = `vps-${String(process.pid)}-${String(Date.now())}`;
    const member = await holder({ env: holderEnv({ [RUN_MARKER]: marker, TERM_LOG: log }) });
    const problem = await sweepRun({ markers: [marker], folders: [] }, Date.now() + 5_000, "linux");
    expect(problem).toContain(String(member.pid));
    expect(alive(member.pid)).toBe(true);
    expect(existsSync(log)).toBe(false);
  });

  it.skipIf(!POSIX)("stopLeader signals only the process of an unreported child", async () => {
    // The leader starts a holder in its own process group and prints the id of the holder.
    const leader = await holder({
      env: holderEnv(),
      detached: true,
      code: [
        'const held = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => undefined, 1_000)"], { stdio: "ignore" });',
        "console.log(String(held.pid));",
        "setInterval(() => undefined, 1_000);",
      ].join(" "),
    });
    const held = Number(leader.line);
    killAfterTest(held);
    const start = await recordStart(leader.child, { deadline: Date.now() + 2_000 });
    const stop = await stopLeader({
      child: leader.child,
      start,
      signals: ["SIGTERM"],
      graceMs: 5_000,
      deadline: Date.now() + 5_000,
    });
    expect(stop).toMatchObject({ sent: "SIGTERM", exited: true });
    expect(alive(held)).toBe(true);
  });

  it.skipIf(!POSIX)("stopLeader sends nothing after the exit report", async () => {
    const leader = await holder({
      env: holderEnv(),
      detached: true,
      code: [
        'const held = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => undefined, 1_000)"], { stdio: "ignore" });',
        "console.log(String(held.pid));",
        "setTimeout(() => process.exit(0), 100);",
      ].join(" "),
    });
    const held = Number(leader.line);
    killAfterTest(held);
    const start = await recordStart(leader.child, { deadline: Date.now() + 2_000 });
    const exited = Promise.withResolvers<void>();
    if (leader.child.exitCode !== null) exited.resolve();
    else leader.child.once("exit", () => exited.resolve());
    await exited.promise;
    const stop = await stopLeader({
      child: leader.child,
      start,
      signals: ["SIGTERM", "SIGKILL"],
      graceMs: 1_000,
      deadline: Date.now() + 2_000,
    });
    expect(stop).toMatchObject({ sent: "no signal", exited: true });
    expect(alive(held)).toBe(true);
    expect(await awaitGroupEmpty(leader.pid, Date.now() + 200)).toBe(false);
  });

  it("daemonUnitsToStop returns the live units that keep the daemon alive", () => {
    const list = {
      daemon: { pid: 1 },
      reports: [
        {
          units: [
            { id: "live", state: "ready", policy: { hold: "leases" } },
            { id: "ended", state: "exited", policy: { hold: "leases" } },
            { id: "kept", state: "ready", policy: { hold: "detached" } },
          ],
        },
      ],
    };
    expect(daemonUnitsToStop(JSON.stringify(list))).toEqual({ ids: ["live"] });
    expect(daemonUnitsToStop("not json")).toHaveProperty("failure");
  });

  it.skipIf(!POSIX)("stopLeader sends nothing when the start time differs", async () => {
    const dir = folder();
    const count = join(dir, "count");
    // The first call gives the start of the spawn; each later call gives another start.
    const identity = script(
      dir,
      "ps",
      [
        `if [ -f ${count} ]; then echo "$PPID Thu Dec  3 10:00:01 2026"; exit 0; fi`,
        `: > ${count}`,
        'echo "$PPID Thu Dec  3 10:00:00 2026"',
      ].join("\n"),
    );
    const leader = await holder({ env: holderEnv(), detached: true });
    const options = { platform: "darwin" as const, identityProgram: identity };
    const start = await recordStart(leader.child, { ...options, deadline: Date.now() + 2_000 });
    expect(start).toEqual({ start: "Thu Dec  3 10:00:00 2026" });
    const stop = await stopLeader({
      child: leader.child,
      start,
      signals: ["SIGTERM", "SIGKILL"],
      graceMs: 1_000,
      deadline: Date.now() + 3_000,
      ...options,
    });
    expect(stop).toMatchObject({ sent: "no signal", exited: false });
    expect(stop.reason).toMatch(/start/);
    expect(alive(leader.pid)).toBe(true);
  });

  it.skipIf(!POSIX)("stopLeader sends nothing when the identity check fails", async () => {
    const dir = folder();
    const count = join(dir, "count");
    const identity = script(
      dir,
      "ps",
      [
        `if [ -f ${count} ]; then echo 'ps stub: refused' >&2; exit 1; fi`,
        `: > ${count}`,
        'echo "$PPID Thu Dec  3 10:00:00 2026"',
      ].join("\n"),
    );
    const leader = await holder({ env: holderEnv(), detached: true });
    const options = { platform: "darwin" as const, identityProgram: identity };
    const start = await recordStart(leader.child, { ...options, deadline: Date.now() + 2_000 });
    const stop = await stopLeader({
      child: leader.child,
      start,
      signals: ["SIGKILL"],
      graceMs: 1_000,
      deadline: Date.now() + 3_000,
      ...options,
    });
    expect(stop).toMatchObject({ sent: "no signal", exited: false });
    expect(stop.reason).toMatch(/exited 1|refused/);
    expect(alive(leader.pid)).toBe(true);
  });

  it.skipIf(!POSIX)("runBounded runs the identity check before it stops a late call", async () => {
    const dir = folder();
    const calls = join(dir, "calls.log");
    const identity = script(
      dir,
      "ps",
      [`echo "$*" >> ${calls}`, 'echo "$PPID Thu Dec  3 10:00:00 2026"'].join("\n"),
    );
    const late = await runBounded({
      program: BUN_RUNTIME,
      argv: ["-e", "setInterval(() => undefined, 1_000)"],
      env: holderEnv(),
      deadline: Date.now() + 3_500,
      reserveMs: 2_000,
      maxBytes: 1_024,
      stop: "leader",
      platform: "darwin",
      identityProgram: identity,
    });
    expect(late.ok).toBe(false);
    if (late.ok) return;
    expect(late.failure).toMatch(/^timed out/);
    expect(late.failure).toContain("SIGKILL");
    const logged = readFileSync(calls, "utf8").split("\n").filter(Boolean);
    expect(logged).toHaveLength(2);
    for (const call of logged) expect(call).toMatch(/^-o ppid=,lstart= -p \d+$/);
    expect(alive(Number(logged[0]!.split(" ").pop()))).toBe(false);

    // A second identity program answers at the spawn and then sleeps past the end of the identity read.
    const count = join(dir, "count");
    const slow = script(
      dir,
      "slow-ps",
      [
        `if [ -f ${count} ]; then exec sleep 4; fi`,
        `: > ${count}`,
        'echo "$PPID Thu Dec  3 10:00:00 2026"',
      ].join("\n"),
    );
    const pids = join(dir, "pids.log");
    const unverified = await runBounded({
      program: BUN_RUNTIME,
      argv: [
        "-e",
        `require("node:fs").appendFileSync(${JSON.stringify(pids)}, process.pid + "\\n"); setInterval(() => undefined, 1_000);`,
      ],
      env: holderEnv(),
      deadline: Date.now() + 3_500,
      reserveMs: 2_000,
      maxBytes: 1_024,
      stop: "leader",
      platform: "darwin",
      identityProgram: slow,
    });
    const child = Number(readFileSync(pids, "utf8").trim());
    killAfterTest(child);
    expect(unverified.ok).toBe(false);
    if (unverified.ok) return;
    expect(unverified.failure).toContain("stop not verified");
    expect(alive(child)).toBe(true);
  });

  it.skipIf(!POSIX)("runBounded fails an output over its limit", async () => {
    const result = await runBounded({
      program: BUN_RUNTIME,
      argv: ["-e", 'process.stdout.write("x".repeat(4_096))'],
      env: holderEnv(),
      deadline: Date.now() + 10_000,
      reserveMs: 2_000,
      maxBytes: 100,
      stop: "leader",
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure).toContain("output over 100 bytes");
  });

  it.skipIf(!LINUX)("sweepRun skips an unreadable process outside the run", async () => {
    const run = folder();
    const other = folder();
    const holderProcess = await holder({ env: holderEnv() });
    const readFile = unreadableHolder(holderProcess.pid, {
      reparent: true,
      cmdline: `gpg-agent\0--homedir\0${other}/gnupg\0`,
    });
    const problem = await sweepRun(
      { markers: [`vps-unmatched-${String(process.pid)}`], folders: [run] },
      Date.now() + 5_000,
      "linux",
      readFile,
    );
    expect(problem).toBeUndefined();
    expect(alive(holderProcess.pid)).toBe(true);
  });

  it.skipIf(!LINUX)("scanRun counts an unreadable process that names a run folder", async () => {
    const run = folder();
    const holderProcess = await holder({ env: holderEnv() });
    const readFile = unreadableHolder(holderProcess.pid, {
      reparent: true,
      cmdline: `gpg-agent\0--homedir\0${run}/gnupg\0`,
    });
    const scan = await scanRun(
      { markers: [`vps-unmatched-${String(process.pid)}`], folders: [run] },
      Date.now() + 10_000,
      "linux",
      readFile,
    );
    expect("failure" in scan).toBe(false);
    if ("failure" in scan) return;
    expect(scan.possible).toContain(holderProcess.pid);
  });

  it.skipIf(!LINUX)("scanRun counts an unreadable descendant of this program", async () => {
    const holderProcess = await holder({ env: holderEnv() });
    const readFile = unreadableHolder(holderProcess.pid, {
      reparent: false,
      cmdline: "bun\0-e\0setInterval(() => undefined, 1_000)\0",
    });
    const scan = await scanRun(
      { markers: [`vps-unmatched-${String(process.pid)}`], folders: [folder()] },
      Date.now() + 10_000,
      "linux",
      readFile,
    );
    expect("failure" in scan).toBe(false);
    if ("failure" in scan) return;
    expect(scan.possible).toContain(holderProcess.pid);
  });

  it.skipIf(!LINUX)("scanRun counts a process whose command line cannot be read", async () => {
    const holderProcess = await holder({ env: holderEnv() });
    const readFile = unreadableHolder(holderProcess.pid, { reparent: true, cmdline: "EACCES" });
    const scan = await scanRun(
      { markers: [`vps-unmatched-${String(process.pid)}`], folders: [folder()] },
      Date.now() + 10_000,
      "linux",
      readFile,
    );
    expect("failure" in scan).toBe(false);
    if ("failure" in scan) return;
    expect(scan.possible).toContain(holderProcess.pid);
  });
});
