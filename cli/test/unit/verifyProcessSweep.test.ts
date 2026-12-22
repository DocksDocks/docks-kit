/**
 * The process rules of the omp qualification gate (`.agents/skills/verify/scripts/processSweep.ts`): which process
 * a scan counts as a member of a run, that a sweep signals no listed process, that a stop signals only the process of
 * a child whose exit is not reported and whose identity still matches, and that a bounded call stops at its
 * deadline and at its output limit. The holders are real `bun -e` processes with their own environment. Each one has
 * a finite lifetime and an exit channel that the test owns, which the teardown closes: the standard input of a
 * holder that the test starts, or a release file for a process that a holder or `runBounded` starts. The teardown
 * never signals a recorded process id or process group.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { readFile as readFileAsync } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import {
  awaitGroupEmpty,
  daemonUnitsToStop,
  recordStart,
  RUN_MARKER,
  runBounded,
  startBounded,
  scanRun,
  stopDecision,
  stopLeader,
  stopProblem,
  stoppedUnitProblem,
  sweepRun,
  utf8Decoder,
} from "../../../.agents/skills/verify/scripts/processSweep.ts";
import { shellQuote } from "../../../.agents/skills/verify/scripts/smokeLauncher";
import { BUN_RUNTIME } from "../lib/cliEntry";

const POSIX = process.platform !== "win32";
const LINUX = process.platform === "linux";
/** The time that a holder gets to print its first line. */
const READY_MS = 10_000;
/**
 * The cutoff of a real scan, or of a sweep that ends at its first empty scan: a full parallel suite can make one
 * `ps` list and its `/proc` reads take seconds.
 */
const SCAN_MS = 20_000;
/**
 * The cutoff of a sweep that finds a member, which scans until it: its first scan must end by then, and a later
 * scan that a loaded host makes late still reports the member of the last complete scan.
 */
const MEMBER_SWEEP_MS = 10_000;
/**
 * The time limit of a sweep or scan test, above its cutoff, the stop reserve of a late `ps`, and the start of its
 * holders.
 */
const MEMBER_TEST_MS = 40_000;
/** The longest life of a fixture process, when its exit channel never closes. */
const LIFETIME_MS = 60_000;
/**
 * The start of the code of each holder: it exits at the end of its standard input, which the test owns, or after
 * `LIFETIME_MS`.
 */
const STDIN_EXIT = `process.stdin.on("end", () => process.exit(0)); process.stdin.resume(); setTimeout(() => process.exit(0), ${String(LIFETIME_MS)});`;
/**
 * The code of a process that gets no standard input from the test (a held process, or a program that `runBounded`
 * starts): it exits once the file of `VPS_RELEASE` exists, or after `LIFETIME_MS`.
 */
const RELEASE_EXIT = `const fs = require("node:fs"); setInterval(() => { if (fs.existsSync(process.env.VPS_RELEASE)) process.exit(0); }, 50); setTimeout(() => process.exit(0), ${String(LIFETIME_MS)});`;
/**
 * The code that starts a held process in the process group of a holder: the held process inherits `VPS_RELEASE` from
 * the holder and ends with that release file. `held.pid` names it.
 */
const HELD_SPAWN = `const held = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(RELEASE_EXIT)}], { stdio: "ignore" });`;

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
 * Starts `bun -e <code> <args>` with exactly the environment `env` and waits for its first output line. The teardown,
 * registered before the holder starts, closes its standard input, so the holder and each process that it started
 * with that input end; it sends no signal.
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
  // The teardown exists before the spawn, so a failed start or wait below still closes the exit channel.
  const handle: { child?: ChildProcess } = {};
  onTestFinished(() => {
    handle.child?.stdin?.end();
  });
  const child = spawn(BUN_RUNTIME, ["-e", `${STDIN_EXIT} ${code}`, ...(options.args ?? [])], {
    env: { ...options.env },
    detached: options.detached === true,
    stdio: ["pipe", "pipe", "ignore"],
  });
  handle.child = child;
  const pid = child.pid;
  if (pid === undefined) throw new Error("the holder did not start");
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

/**
 * The release file in `dir` for the processes that run `RELEASE_EXIT`. The teardown, registered before they start,
 * creates it and waits up to 2 s for the processes that `pids` names to end, so the folder outlives them; it sends no
 * signal.
 */
function releaseAfterTest(dir: string, pids: () => readonly number[]): string {
  const release = join(dir, "release");
  onTestFinished(async () => {
    writeFileSync(release, "");
    const listed = pids();
    const until = Date.now() + 2_000;
    // The processes are other processes that poll the release file, so no event of this process marks their end.
    while (listed.some(alive) && Date.now() < until) {
      const pause = Promise.withResolvers<void>();
      setTimeout(pause.resolve, 50);
      await pause.promise;
    }
  });
  return release;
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
  it.skipIf(!LINUX)(
    "scanRun ignores a HOME in the arguments",
    { timeout: MEMBER_TEST_MS },
    async () => {
      const run = folder();
      const outside = await holder({ env: holderEnv(), args: [`HOME=${run}/x`] });
      const scan = await scanRun({ markers: [], folders: [run] }, Date.now() + SCAN_MS, "linux");
      expect("failure" in scan).toBe(false);
      if ("failure" in scan) return;
      expect(scan.confirmed).not.toContain(outside.pid);
      expect(scan.possible).not.toContain(outside.pid);
    },
  );

  it.skipIf(!LINUX)(
    "scanRun confirms a run process whose arguments name another marker",
    { timeout: MEMBER_TEST_MS },
    async () => {
      const marker = `vps-${String(process.pid)}-${String(Date.now())}`;
      const member = await holder({
        env: holderEnv({ [RUN_MARKER]: `${marker}-home-1` }),
        args: [`${RUN_MARKER}=other`],
      });
      const scan = await scanRun({ markers: [marker], folders: [] }, Date.now() + SCAN_MS, "linux");
      expect("failure" in scan).toBe(false);
      if ("failure" in scan) return;
      expect(scan.confirmed).toContain(member.pid);
    },
  );

  it.skipIf(!LINUX)(
    "sweepRun reports an unreadable possible member without a signal",
    { timeout: MEMBER_TEST_MS },
    async () => {
      const log = join(folder(), "terms.log");
      const member = await holder({ env: holderEnv({ TERM_LOG: log }) });
      const environ = `/proc/${String(member.pid)}/environ`;
      const status = `/proc/${String(member.pid)}/status`;
      const cutoff = Date.now() + MEMBER_SWEEP_MS;
      // The first scan sees the unreadable member. The second scan reads its `status` only after the cutoff, so that
      // scan is late, and the sweep must keep the member of the first scan with the failure of the second.
      let statusReads = 0;
      const readFile = (path: string): Buffer | Promise<Buffer> => {
        if (path === environ)
          throw Object.assign(new Error(`EACCES: permission denied, open '${path}'`), {
            code: "EACCES",
          });
        if (path === status && ++statusReads === 2) {
          const slow = Promise.withResolvers<Buffer>();
          setTimeout(
            () => {
              try {
                slow.resolve(readFileSync(path));
              } catch (error) {
                slow.reject(error);
              }
            },
            cutoff - Date.now() + 200,
          );
          return slow.promise;
        }
        return readFileSync(path);
      };
      const problem = await sweepRun(
        { markers: ["vps-unmatched"], folders: [] },
        cutoff,
        "linux",
        readFile,
      );
      expect(statusReads).toBe(2);
      expect(problem).toContain(String(member.pid));
      expect(problem).toContain("the next scan failed: the scan did not end by its cutoff");
      expect(alive(member.pid)).toBe(true);
      expect(existsSync(log)).toBe(false);
    },
  );

  it.skipIf(!POSIX)(
    "sweepRun signals nothing without a structured environment",
    { timeout: MEMBER_TEST_MS },
    async () => {
      const log = join(folder(), "terms.log");
      const run = folder();
      const marker = `vps-${String(process.pid)}-${String(Date.now())}`;
      // An argument with another marker comes before the marker of the environment on the `ps` line.
      const member = await holder({
        env: holderEnv({ [RUN_MARKER]: marker, TERM_LOG: log }),
        args: [`${RUN_MARKER}=other`],
      });
      // An exact HOME of the run that another environment entry follows.
      const home = await holder({ env: holderEnv({ HOME: run, TERM_LOG: log }) });
      const problem = await sweepRun(
        { markers: [marker], folders: [run] },
        // `ps axeww` reads the environment of each process, which a loaded host can make slow.
        Date.now() + MEMBER_SWEEP_MS,
        "darwin",
      );
      expect(problem).toContain(String(member.pid));
      expect(problem).toContain(String(home.pid));
      expect(alive(member.pid)).toBe(true);
      expect(alive(home.pid)).toBe(true);
      expect(existsSync(log)).toBe(false);
    },
  );

  it.skipIf(!LINUX)(
    "sweepRun sends no signal to a confirmed member",
    { timeout: MEMBER_TEST_MS },
    async () => {
      const log = join(folder(), "terms.log");
      const marker = `vps-${String(process.pid)}-${String(Date.now())}`;
      const member = await holder({ env: holderEnv({ [RUN_MARKER]: marker, TERM_LOG: log }) });
      const problem = await sweepRun(
        { markers: [marker], folders: [] },
        Date.now() + MEMBER_SWEEP_MS,
        "linux",
      );
      expect(problem).toContain(String(member.pid));
      expect(alive(member.pid)).toBe(true);
      expect(existsSync(log)).toBe(false);
    },
  );

  it.skipIf(!POSIX)("stopLeader signals only the process of an unreported child", async () => {
    // The leader starts a holder in its own process group and prints the id of the holder.
    let held = 0;
    const release = releaseAfterTest(folder(), () => [held]);
    const leader = await holder({
      env: holderEnv({ VPS_RELEASE: release }),
      detached: true,
      code: [
        HELD_SPAWN,
        "console.log(String(held.pid));",
        "setInterval(() => undefined, 1_000);",
      ].join(" "),
    });
    held = Number(leader.line);
    const start = await recordStart(leader.child, { deadline: Date.now() + 2_000 });
    // A handle that does not send the signal: the stop records no signal.
    const refusing = {
      pid: leader.child.pid,
      get exitCode() {
        return leader.child.exitCode;
      },
      get signalCode() {
        return leader.child.signalCode;
      },
      kill: () => false,
    };
    const refused = await stopLeader({
      child: refusing,
      start,
      signals: ["SIGTERM"],
      graceMs: 1_000,
      deadline: Date.now() + 3_000,
    });
    expect(refused).toMatchObject({ sent: "no signal", exited: false });
    expect(refused.reason).toContain("did not send SIGTERM");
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
    let held = 0;
    const release = releaseAfterTest(folder(), () => [held]);
    const leader = await holder({
      env: holderEnv({ VPS_RELEASE: release }),
      detached: true,
      code: [
        HELD_SPAWN,
        "console.log(String(held.pid));",
        "setTimeout(() => process.exit(0), 100);",
      ].join(" "),
    });
    held = Number(leader.line);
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
    const ids = {
      live: "0b8f1c2e-4d5a-4b6c-8d7e-9f0a1b2c3d4e",
      ended: "1c9e2d3f-5e6b-4c7d-9e8f-0a1b2c3d4e5f",
      kept: "2d0f3e4a-6f7c-4d8e-8f9a-1b2c3d4e5f6a",
    };
    const list = {
      daemon: { pid: 1 },
      reports: [
        {
          units: [
            { id: ids.live, state: "ready", policy: { hold: "leases" } },
            { id: ids.ended, state: "exited", policy: { hold: "leases" } },
            { id: ids.kept, state: "ready", policy: { hold: "detached" } },
          ],
        },
      ],
    };
    const units = [
      { id: ids.live, state: "ready", hold: "leases" },
      { id: ids.ended, state: "exited", hold: "leases" },
      { id: ids.kept, state: "ready", hold: "detached" },
    ];
    expect(daemonUnitsToStop(JSON.stringify(list))).toEqual({
      ids: [ids.live],
      units,
      daemon: true,
    });
    expect(daemonUnitsToStop(JSON.stringify({ daemon: null, reports: [] }))).toEqual({
      ids: [],
      units: [],
      daemon: false,
    });
    expect(daemonUnitsToStop("not json")).toHaveProperty("failure");
    // A unit without a known state or hold policy, with an id that is not a unit id of the pinned form (a key or a
    // label, which `omp ps stop` would resolve to another unit), or with a key or a label of the unit id form (which
    // `omp ps stop <id>` can resolve to that unit instead), authorizes no stop: the listing fails.
    for (const [unit, problem] of [
      [{ id: ids.live, policy: { hold: "leases" } }, ids.live],
      [{ id: ids.live, state: "sleeping", policy: { hold: "leases" } }, ids.live],
      [{ id: ids.live, state: "ready" }, ids.live],
      [{ id: ids.live, state: "ready", policy: { hold: "forever" } }, ids.live],
      [{ id: "predict", state: "ready", policy: { hold: "leases" } }, "unit id"],
      [{ id: ids.live, key: ids.kept, state: "ready", policy: { hold: "leases" } }, "key"],
      [
        {
          id: ids.live,
          label: ids.ended.toUpperCase(),
          state: "ready",
          policy: { hold: "leases" },
        },
        "label",
      ],
    ] as const)
      expect(
        daemonUnitsToStop(JSON.stringify({ daemon: null, reports: [{ units: [unit] }] })),
      ).toEqual({ failure: expect.stringContaining(problem) });
    // The pinned `omp ps stop <id>` takes a unit with that key or label when the id is gone, so the cleanup decides
    // each stop on the most recent listing: a live unit is stopped, a unit that ended or left the list is skipped, and
    // a unit that became detached fails the cleanup.
    expect(stopDecision(units, ids.live)).toBe("stop");
    expect(stopDecision(units, ids.ended)).toBe("skip");
    expect(stopDecision([units[1], units[2]], ids.live)).toBe("skip");
    expect(stopDecision([{ ...units[0], hold: "detached" }], ids.live)).toEqual({
      failure: expect.stringContaining(`the unit ${ids.live} became detached`),
    });
    // Each stop is then checked twice. Its JSON output must report the listed unit, ended and not detached: a stub
    // stop that stopped the detached unit by name reports that unit instead, and a field that is not a string fails
    // before its value is formatted. Then a second listing: the stop of the listed unit passes, also when the daemon
    // dropped the settled unit from its list. A stub stop that stopped the detached unit by name, beside the listed
    // unit or in its place, fails, and so does one that stopped a unit that the first listing did not name.
    const report = (unit: Readonly<Record<string, unknown>>): string =>
      JSON.stringify(unit, null, 2);
    const leases = { hold: "leases" };
    expect(
      stoppedUnitProblem(report({ id: ids.live, state: "exited", policy: leases }), ids.live),
    ).toBeUndefined();
    for (const [output, problem] of [
      [report({ id: ids.kept, state: "exited", policy: leases }), `reported the unit ${ids.kept}`],
      [report({ id: ids.live, state: "ready", policy: leases }), "reported the state ready"],
      [
        report({ id: ids.live, state: "exited", policy: { hold: "detached" } }),
        "reported a detached unit",
      ],
      [report({ id: ids.live, state: "exited" }), "reported no known hold policy"],
      [
        report({ id: ids.live, state: "exited", policy: { hold: "forever" } }),
        "reported no known hold policy",
      ],
      [report({ id: { toString: null }, state: "exited" }), "reported no string unit id"],
      [report({ id: ids.live, state: ["exited"] }), "reported no string state"],
      ["Stopped predict", "printed no unit"],
    ] as const)
      expect(stoppedUnitProblem(output, ids.live)).toContain(problem);
    const stoppedLive = { id: ids.live, state: "exited", hold: "leases" };
    const fresh = "3e1a4f5b-7a8d-4e9f-9a0b-2c3d4e5f6a7b";
    expect(stopProblem(units, [stoppedLive, units[1], units[2]], ids.live)).toBeUndefined();
    expect(stopProblem(units, [units[1], units[2]], ids.live)).toBeUndefined();
    for (const [after, problem] of [
      [[units[0], units[1], { ...units[2], state: "exited" }], "ready, not ended"],
      [[{ ...stoppedLive, hold: "detached" }, units[1], units[2]], "the stopped unit is detached"],
      [[stoppedLive, units[1], { ...units[2], state: "exited" }], `the unit ${ids.kept}, detached`],
      [
        [stoppedLive, units[1]],
        `the unit ${ids.kept}, detached and ready in the first listing, is not listed`,
      ],
      [
        [stoppedLive, units[1], units[2], { id: fresh, state: "stopping", hold: "leases" }],
        `the unit ${fresh}, which the first listing did not name`,
      ],
    ] as const)
      expect(stopProblem(units, after, ids.live)).toContain(problem);
  });

  it.skipIf(!POSIX)("stopLeader sends nothing when the start time differs", async () => {
    const dir = folder();
    const count = join(dir, "count");
    // The first call gives the start of the spawn; each later call gives another start.
    const identity = script(
      dir,
      "ps",
      [
        `if [ -f ${shellQuote(count)} ]; then echo "$PPID Thu Dec  3 10:00:01 2026"; exit 0; fi`,
        `: > ${shellQuote(count)}`,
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
        `if [ -f ${shellQuote(count)} ]; then echo 'ps stub: refused' >&2; exit 1; fi`,
        `: > ${shellQuote(count)}`,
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

  it.skipIf(!POSIX)(
    "runBounded runs the identity check before it stops a late call",
    { timeout: MEMBER_TEST_MS },
    async () => {
      const dir = folder();
      const calls = join(dir, "calls.log");
      const pids = join(dir, "pids.log");
      const hungPid = join(dir, "hung.pid");
      // Each program, and the identity program that waits, records its id and ends at the release, which the
      // teardown makes and keeps until they end or its wait expires, even when no stop reaches them.
      const release = releaseAfterTest(dir, () =>
        [pids, hungPid].flatMap((file) =>
          existsSync(file)
            ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(Number)
            : [],
        ),
      );
      const program = [
        "-e",
        `require("node:fs").appendFileSync(process.env.VPS_PIDS, process.pid + "\\n"); ${RELEASE_EXIT}`,
      ];
      const env = holderEnv({ VPS_PIDS: pids, VPS_RELEASE: release });
      const identity = script(
        dir,
        "ps",
        [`echo "$*" >> ${shellQuote(calls)}`, 'echo "$PPID Thu Dec  3 10:00:00 2026"'].join("\n"),
      );
      const late = await runBounded({
        program: BUN_RUNTIME,
        argv: program,
        env,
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
      expect(alive(Number(logged[0].split(" ").pop()))).toBe(false);

      // A second identity program answers at the spawn and then sleeps past the end of the identity read.
      const count = join(dir, "count");
      const slow = script(
        dir,
        "slow-ps",
        [
          `if [ -f ${shellQuote(count)} ]; then exec sleep 4; fi`,
          `: > ${shellQuote(count)}`,
          'echo "$PPID Thu Dec  3 10:00:00 2026"',
        ].join("\n"),
      );
      const unverified = await runBounded({
        program: BUN_RUNTIME,
        argv: program,
        env,
        deadline: Date.now() + 3_500,
        reserveMs: 2_000,
        maxBytes: 1_024,
        stop: "leader",
        platform: "darwin",
        identityProgram: slow,
      });
      const child = Number(readFileSync(pids, "utf8").trim().split("\n").pop());
      expect(unverified.ok).toBe(false);
      if (unverified.ok) return;
      expect(unverified.failure).toContain("stop not verified");
      expect(alive(child)).toBe(true);

      // A third identity program answers at the spawn; its second call, the check before the stop, records its id,
      // marks its start, and then waits for the release, at most `LIFETIME_MS`. Once that query runs, the caller
      // lowers the deadline of the call: the query must see the lowered deadline and end, so the call settles long
      // before its first deadline, sends no signal, and has no proof of an empty group.
      const hungCount = join(dir, "hung-count");
      const hungStarted = join(dir, "hung-started");
      const hung = script(
        dir,
        "hung-ps",
        [
          `if [ -f ${shellQuote(hungCount)} ]; then`,
          `  echo "$$" > ${shellQuote(hungPid)}`,
          `  : > ${shellQuote(hungStarted)}`,
          "  polls=0",
          `  while [ ! -f ${shellQuote(release)} ] && [ "$polls" -lt ${String(LIFETIME_MS / 50)} ]; do`,
          "    sleep 0.05",
          "    polls=$((polls + 1))",
          "  done",
          "  exit 0",
          "fi",
          `: > ${shellQuote(hungCount)}`,
          'echo "$PPID Thu Dec  3 10:00:00 2026"',
        ].join("\n"),
      );
      const firstDeadline = Date.now() + 20_000;
      const lowered = startBounded({
        program: BUN_RUNTIME,
        argv: program,
        env,
        deadline: firstDeadline,
        reserveMs: 18_500,
        maxBytes: 1_024,
        stop: "leader",
        platform: "darwin",
        identityProgram: hung,
      });
      // The query is another process that marks its start in a file, so no event of this process reports it.
      const until = Date.now() + READY_MS;
      while (!existsSync(hungStarted) && Date.now() < until) {
        const pause = Promise.withResolvers<void>();
        setTimeout(pause.resolve, 50);
        await pause.promise;
      }
      expect(existsSync(hungStarted)).toBe(true);
      const loweredAt = Date.now();
      lowered.abort(loweredAt + 600);
      const result = await lowered.settled;
      const settledAt = Date.now();
      const hungChild = Number(readFileSync(pids, "utf8").trim().split("\n").pop());
      expect(settledAt - loweredAt).toBeLessThan(3_000);
      expect(settledAt).toBeLessThan(firstDeadline - 10_000);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure).toContain("stop not verified");
      expect(result.failure).toContain("the runner sent no signal");
      expect(result.groupEmpty).toBe(false);
      expect(alive(hungChild)).toBe(true);
    },
  );

  it.skipIf(!POSIX)("runBounded handles a cutoff crossed during launch", async () => {
    const deadline = 1_000;
    try {
      const timers = vi.spyOn(globalThis, "setTimeout");
      vi.spyOn(Date, "now")
        .mockReturnValueOnce(deadline - 1)
        .mockReturnValue(deadline + 2);
      const result = await runBounded({
        program: BUN_RUNTIME,
        argv: ["-e", "process.exit(0)"],
        env: holderEnv(),
        deadline,
        reserveMs: 0,
        maxBytes: 1_000,
        stop: "none",
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.pid).toBeGreaterThan(0);
      expect(result.failure).toMatch(/^timed out/);
      expect(timers.mock.calls.find(([, delay = 0]) => delay < 0)).toBeUndefined();
    } finally {
      vi.restoreAllMocks();
    }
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
    // Below the limit, a character whose bytes come in two chunks is decoded whole: the decoder of the runner gets
    // the chunk boundary inside the character.
    const decode = utf8Decoder();
    expect(
      [decode(Buffer.from([0x61, 0xc3])), decode(Buffer.from([0xa9, 0x62])), decode()].join(""),
    ).toBe("aéb");
  });

  it.skipIf(!LINUX)(
    "sweepRun skips an unreadable process outside the run",
    { timeout: MEMBER_TEST_MS },
    async () => {
      const run = folder();
      const other = folder();
      const holderProcess = await holder({ env: holderEnv() });
      const readFile = unreadableHolder(holderProcess.pid, {
        reparent: true,
        cmdline: `gpg-agent\0--homedir\0${other}/gnupg\0`,
      });
      const problem = await sweepRun(
        { markers: [`vps-unmatched-${String(process.pid)}`], folders: [run] },
        Date.now() + SCAN_MS,
        "linux",
        readFile,
      );
      expect(problem).toBeUndefined();
      expect(alive(holderProcess.pid)).toBe(true);
    },
  );

  it.skipIf(!LINUX)(
    "scanRun counts an unreadable process that names a run folder",
    { timeout: MEMBER_TEST_MS },
    async () => {
      const run = folder();
      const holderProcess = await holder({ env: holderEnv() });
      const readFile = unreadableHolder(holderProcess.pid, {
        reparent: true,
        cmdline: `gpg-agent\0--homedir\0${run}/gnupg\0`,
      });
      const scan = await scanRun(
        { markers: [`vps-unmatched-${String(process.pid)}`], folders: [run] },
        Date.now() + SCAN_MS,
        "linux",
        readFile,
      );
      expect("failure" in scan).toBe(false);
      if ("failure" in scan) return;
      expect(scan.possible).toContain(holderProcess.pid);
    },
  );

  it.skipIf(!LINUX)(
    "scanRun counts an unreadable descendant of this program",
    { timeout: MEMBER_TEST_MS },
    async () => {
      const holderProcess = await holder({ env: holderEnv() });
      const readFile = unreadableHolder(holderProcess.pid, {
        reparent: false,
        cmdline: "bun\0-e\0setInterval(() => undefined, 1_000)\0",
      });
      const scan = await scanRun(
        { markers: [`vps-unmatched-${String(process.pid)}`], folders: [folder()] },
        Date.now() + SCAN_MS,
        "linux",
        readFile,
      );
      expect("failure" in scan).toBe(false);
      if ("failure" in scan) return;
      expect(scan.possible).toContain(holderProcess.pid);
    },
  );

  it.skipIf(!LINUX)(
    "scanRun counts a process whose command line cannot be read",
    { timeout: MEMBER_TEST_MS },
    async () => {
      const holderProcess = await holder({ env: holderEnv() });
      const readFile = unreadableHolder(holderProcess.pid, { reparent: true, cmdline: "EACCES" });
      const scan = await scanRun(
        { markers: [`vps-unmatched-${String(process.pid)}`], folders: [folder()] },
        Date.now() + SCAN_MS,
        "linux",
        readFile,
      );
      expect("failure" in scan).toBe(false);
      if ("failure" in scan) return;
      expect(scan.possible).toContain(holderProcess.pid);
    },
  );

  it.skipIf(!LINUX)(
    "runBounded sends no signal when the identity read before its stop does not settle",
    { timeout: MEMBER_TEST_MS },
    async () => {
      const dir = folder();
      const pids = join(dir, "pids.log");
      const release = releaseAfterTest(dir, () =>
        existsSync(pids) ? readFileSync(pids, "utf8").split("\n").filter(Boolean).map(Number) : [],
      );
      // The read at the spawn is the real `/proc` read; the read before the stop never settles, and it marks its
      // start (`stopRead`).
      const reads: string[] = [];
      const stopRead = Promise.withResolvers<void>();
      const readFile = (path: string): Promise<Buffer> => {
        reads.push(path);
        if (reads.length === 1) return readFileAsync(path);
        stopRead.resolve();
        return Promise.withResolvers<Buffer>().promise;
      };
      // `Date` stands still from the start, so only the test moves the clock to the cutoff; timers and processes
      // stay real, because the call needs a real child and its real work timer.
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const deadline = Date.now() + 3_000;
        let settled = false;
        const call = runBounded({
          program: BUN_RUNTIME,
          argv: [
            "-e",
            `require("node:fs").appendFileSync(process.env.VPS_PIDS, process.pid + "\\n"); ${RELEASE_EXIT}`,
          ],
          env: holderEnv({ VPS_PIDS: pids, VPS_RELEASE: release }),
          deadline,
          reserveMs: 2_000,
          maxBytes: 1_024,
          stop: "leader",
          platform: "linux",
          readFile,
        }).finally(() => {
          settled = true;
        });
        // A call that ends without the second read fails here.
        expect(
          await Promise.race([stopRead.promise.then(() => true), call.then(() => false)]),
        ).toBe(true);
        // Real time passes and the clock stands still: the stalled read holds the call. The pause is real, because
        // the call runs on real timers.
        const pause = Promise.withResolvers<void>();
        setTimeout(pause.resolve, 200);
        await pause.promise;
        expect(settled, "the call ended before the clock reached its cutoff").toBe(false);
        vi.setSystemTime(deadline);
        const late = await call;
        expect(late.ok).toBe(false);
        if (late.ok) return;
        expect(late.failure).toContain("the identity read did not end by its cutoff");
        expect(late.failure).toContain("the runner sent no signal");
        expect(late.groupEmpty).toBe(false);
        expect(reads).toEqual([`/proc/${String(late.pid)}/stat`, `/proc/${String(late.pid)}/stat`]);
        const child = Number(readFileSync(pids, "utf8").trim());
        expect(child).toBe(late.pid);
        expect(alive(child)).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    },
  );
});

describe("processSweep concrete per-PID read failures", () => {
  it.skipIf(!LINUX)(
    "preserves the first concrete /proc read failure when another PID read stalls",
    { timeout: MEMBER_TEST_MS },
    async () => {
      let failedPid: number | undefined;
      let failedAt: number | undefined;
      const started = Date.now();
      const result = await scanRun(
        { markers: ["sweep-concrete-eio"], folders: [] },
        started + SCAN_MS,
        "linux",
        (path) => {
          if (path === `/proc/${String(process.pid)}/stat`) {
            return Promise.resolve(readFileSync(path));
          }
          const match = /^\/proc\/(\d+)\/environ$/.exec(path);
          if (match !== null) {
            const pid = Number(match[1]);
            if (failedPid === undefined) {
              failedPid = pid;
              failedAt = Date.now();
              return Promise.reject(Object.assign(new Error("EIO"), { code: "EIO" }));
            }
            return new Promise<Buffer>(() => {});
          }
          return Promise.resolve(readFileSync(path));
        },
      );
      expect(failedPid).toBeDefined();
      expect(failedAt).toBeDefined();
      expect(Date.now() - failedAt!).toBeLessThan(2_000);
      expect(result).toEqual({
        failure: `/proc/${String(failedPid)}/environ cannot be read (EIO)`,
      });
    },
  );

  it.skipIf(!LINUX)(
    "preserves a later concrete /proc read failure at cutoff instead of replacing it with a generic cutoff failure",
    { timeout: MEMBER_TEST_MS },
    async () => {
      let stalledPid: number | undefined;
      let failedPid: number | undefined;
      const failedInjected = Promise.withResolvers<void>();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      const nudge = setInterval(() => {
        vi.advanceTimersByTime(50);
      }, 50);
      try {
        const scanPromise = scanRun(
          { markers: ["sweep-concrete-eio-at-cutoff"], folders: [] },
          Date.now() + SCAN_MS,
          "linux",
          (path) => {
            if (path === `/proc/${String(process.pid)}/stat`) {
              return Promise.resolve(readFileSync(path));
            }
            const match = /^\/proc\/(\d+)\/environ$/.exec(path);
            if (match !== null) {
              const pid = Number(match[1]);
              if (stalledPid === undefined) {
                stalledPid = pid;
                return new Promise<Buffer>(() => {});
              }
              if (failedPid === undefined) {
                failedPid = pid;
                failedInjected.resolve();
                return Promise.reject(Object.assign(new Error("EIO"), { code: "EIO" }));
              }
              return Promise.resolve(Buffer.from(""));
            }
            return Promise.resolve(readFileSync(path));
          },
        );
        const injected = await Promise.race([
          failedInjected.promise.then(() => true),
          scanPromise.then(() => false),
        ]);
        expect(injected).toBe(true);
        await new Promise<void>((resolve) => setImmediate(resolve));
        clearInterval(nudge);
        vi.advanceTimersByTime(SCAN_MS + 100);
        const result = await scanPromise;
        expect(stalledPid).toBeDefined();
        expect(failedPid).toBeDefined();
        expect(result).toEqual({
          failure: `/proc/${String(failedPid)}/environ cannot be read (EIO)`,
        });
      } finally {
        clearInterval(nudge);
        vi.useRealTimers();
      }
    },
  );
});
