import * as childProcess from "node:child_process";
import { once } from "node:events";
import type * as FsModule from "node:fs";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createInterface } from "node:readline";
import { Cause, Effect, Exit, Fiber } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  captureWithin,
  HostProcess,
  PROCESS_STOP_GRACE_MS,
  processFailureSummary,
  type ProcessOptions,
} from "../../src/engine-native/exec";
import { which } from "../../src/engine-native/which";
import { hostOs } from "../../src/engine-native/os";
import {
  endFixture,
  fixtureLifeline,
  processEnded,
  untilTrue,
  watchFixtureChild,
  type FixtureChild,
  type FixtureLifeline,
} from "../lib/goldenResources";
import { BOUNDED_IDLE_SCRIPT, TEST_TIMEOUT_MS } from "../lib/spawnTimeout";

vi.mock("node:child_process", async (importOriginal) => {
  const original = await importOriginal<typeof childProcess>();
  return { ...original, spawn: vi.fn(original.spawn) };
});
// A passthrough spy: a case reads which paths the PATH search checked.
vi.mock("node:fs", async (importOriginal) => {
  const original = await importOriginal<typeof FsModule>();
  return { ...original, statSync: vi.fn(original.statSync) };
});

const POSIX = process.platform !== "win32";
const { spawn: realSpawn } = await vi.importActual<typeof childProcess>("node:child_process");

/** `command args` through the live process service. */
const run = (command: string, args: ReadonlyArray<string>, options?: ProcessOptions) =>
  Effect.gen(function* () {
    const hostProcess = yield* HostProcess;
    return yield* hostProcess.run(command, args, options);
  }).pipe(Effect.provide(HostProcess.layer));

/** Whether `pid` still runs: only operating-system evidence ends it (`processEnded`). */
function isRunning(pid: number): boolean {
  return !processEnded(pid);
}

/** Whether a process of the group `pgid` runs; a zombie counts until a parent reaps it. */
function groupRuns(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (cause) {
    return !(cause instanceof Error && "code" in cause && cause.code === "ESRCH");
  }
}

/** The pid in `path` once its record is complete (written whole, by rename), else 0. */
function recordedPid(path: string): number {
  const text = existsSync(path) ? readFileSync(path, "utf8") : "";
  return /^\d+$/.test(text) ? Number(text) : 0;
}

function publishPids(path: string, value = "String(process.pid)"): string {
  const pending = JSON.stringify(`${path}.pending`);
  return [
    `require('node:fs').writeFileSync(${pending}, ${value});`,
    `require('node:fs').renameSync(${pending}, ${JSON.stringify(path)});`,
  ].join(" ");
}

/**
 * The `-e` code of a launcher that starts a holder of its stdout pipe, records
 * the holder pid in `record` (whole, by rename), and then writes past the
 * output budget. The holder starts `detached` (outside the Windows job of the
 * launcher), runs the guard of `lifeline`, and writes its own pid to
 * `holder.pid` in the lifeline folder. With `record` in a missing folder, the
 * launcher throws after it starts the holder.
 */
function budgetLauncher(lifeline: FixtureLifeline, record: string): string {
  const lifetime = TEST_TIMEOUT_MS * 2;
  const holderPid = join(dirname(lifeline.path), "holder.pid");
  const holder = [
    lifeline.guard,
    publishPids(holderPid),
    `setTimeout(() => {}, ${lifetime});`,
  ].join(" ");
  return [
    lifeline.guard,
    "const { spawn } = require('node:child_process');",
    `const holder = spawn(process.execPath, ['-e', ${JSON.stringify(holder)}], { detached: true, stdio: ['ignore', 'inherit', 'ignore'] });`,
    publishPids(record, "String(holder.pid)"),
    "process.stdout.write('x'.repeat(1_153_434));",
    `setTimeout(() => {}, ${lifetime});`,
  ].join(" ");
}

/** A PATH holding exactly the named shims, so resolution is the same on every host. */
const withPath = async <A>(names: ReadonlyArray<string>, use: () => Promise<A>): Promise<A> => {
  const dir = mkdtempSync(join(tmpdir(), "docks-exec-"));
  const savedPath = process.env["PATH"];
  try {
    for (const name of names) {
      const shim = join(dir, name);
      writeFileSync(shim, "");
      chmodSync(shim, 0o755);
    }
    process.env["PATH"] = dir;
    return await use();
  } finally {
    // Assigning `undefined` would write the string "undefined" into the environment.
    if (savedPath === undefined) delete process.env["PATH"];
    else process.env["PATH"] = savedPath;
    rmSync(dir, { recursive: true, force: true });
  }
};

describe("HostProcess host resolution", () => {
  const savedComSpec = process.env["ComSpec"];

  beforeEach(() => {
    process.env["ComSpec"] = "C:\\Windows\\System32\\cmd.exe";
  });

  afterEach(() => {
    if (savedComSpec === undefined) delete process.env["ComSpec"];
    else process.env["ComSpec"] = savedComSpec;
  });

  it("keeps a quoted drive-relative PATH candidate off the drive root", () => {
    vi.stubEnv("PATH", '"C:"');
    try {
      vi.mocked(statSync).mockReturnValueOnce(statSync(import.meta.filename));
      expect(which("bun", [".exe"])).toBe(join("C:.", "bun.exe"));
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("tests the bare name first when it already ends with a Windows suffix and treats backslash paths as explicit", () => {
    const dir = mkdtempSync(join(tmpdir(), "docks-exec-suffix-"));
    const tool = join(dir, "bun.exe");
    const savedPath = process.env["PATH"];
    try {
      writeFileSync(tool, "");
      process.env["PATH"] = dir;
      vi.mocked(statSync).mockClear();

      expect(which(tool, [".exe", ".cmd", ".bat", ""])).toBe(tool);
      const checked = vi.mocked(statSync).mock.calls.map(([candidate]) => String(candidate));
      expect(checked).toEqual([tool]);

      vi.mocked(statSync).mockClear();
      expect(which("sub\\bun.exe", [".exe", ".cmd", ".bat", ""])).toBe("");
      const backslashChecked = vi
        .mocked(statSync)
        .mock.calls.map(([candidate]) => String(candidate));
      expect(backslashChecked.every((candidate) => !candidate.startsWith(dir))).toBe(true);

      if (POSIX) {
        const posixBackslash = join(dir, "tool\\name");
        writeFileSync(posixBackslash, "#!/bin/sh\nexit 0\n");
        chmodSync(posixBackslash, 0o755);
        expect(which("tool\\name", [""])).toBe(posixBackslash);
      }
    } finally {
      if (savedPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = savedPath;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a name a suffix host cannot resolve instead of spawning it", async () => {
    // An empty PATH, so a runner that happens to hold this name cannot answer.
    const result = await withPath([], () =>
      Effect.runPromise(run("docks-kit-absent-tool", ["--version"], { host: hostOs("windows") })),
    );

    expect(result.exitCode).toBeNull();
    expect(result.stdout).toBe("");
    // A pathless spawn would let the parent's current directory answer.
    expect(result.error?.message).toBe("command not found on PATH: docks-kit-absent-tool");
  });

  it("rejects an unrepresentable argument after resolving a Windows command shim", async () => {
    vi.mocked(childProcess.spawn).mockClear();
    const exit = await withPath(["docks-kit-probe.cmd"], () =>
      Effect.runPromiseExit(run("docks-kit-probe", ["bad%arg"], { host: hostOs("windows") })),
    );

    expect(Exit.isFailure(exit) ? exit.cause.reasons[0] : undefined).toMatchObject({
      error: {
        _tag: "HostArgumentRefused",
        message: expect.stringContaining('argument "bad%arg" contains a percent sign (%)'),
      },
    });
    // A refused argument spawns nothing.
    expect(childProcess.spawn).not.toHaveBeenCalled();
  });

  it("hands a Windows host the absolute path of a tool that a relative PATH entry finds", async () => {
    const folder = mkdtempSync(join(process.cwd(), ".docks-exec-which-"));
    const savedPath = process.env["PATH"];
    try {
      writeFileSync(join(folder, "docks-kit-probe.exe"), "");
      process.env["PATH"] = relative(process.cwd(), folder);
      vi.mocked(childProcess.spawn).mockClear();

      await Effect.runPromise(run("docks-kit-probe", [], { host: hostOs("windows") }));

      expect(vi.mocked(childProcess.spawn).mock.calls[0]?.[0]).toBe(
        join(folder, "docks-kit-probe.exe"),
      );
    } finally {
      if (savedPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = savedPath;
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("goes on past a current-directory hit to a later PATH entry of a Windows host", async () => {
    const name = `docks-kit-probe-${crypto.randomUUID()}`;
    const inCurrent = join(process.cwd(), `${name}.exe`);
    const folder = mkdtempSync(join(tmpdir(), "docks-exec-which-"));
    const savedPath = process.env["PATH"];
    try {
      writeFileSync(inCurrent, "");
      writeFileSync(join(folder, `${name}.exe`), "");
      process.env["PATH"] = `.;${folder}`;
      vi.mocked(childProcess.spawn).mockClear();

      await Effect.runPromise(run(name, [], { host: hostOs("windows") }));

      expect(vi.mocked(childProcess.spawn).mock.calls[0]?.[0]).toBe(join(folder, `${name}.exe`));
    } finally {
      if (savedPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = savedPath;
      unlinkSync(inCurrent);
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("skips a hit in the current directory through a linked PATH entry too", async () => {
    const name = `docks-kit-probe-${crypto.randomUUID()}`;
    const inCurrent = join(process.cwd(), `${name}.exe`);
    const folder = mkdtempSync(join(tmpdir(), "docks-exec-which-"));
    const link = join(folder, "current");
    const later = join(folder, "later");
    const savedPath = process.env["PATH"];
    try {
      writeFileSync(inCurrent, "");
      symlinkSync(process.cwd(), link, "junction");
      mkdirSync(later);
      writeFileSync(join(later, `${name}.exe`), "");
      // The second entry names the current directory through a link.
      process.env["PATH"] = `.;${link};${later}`;
      vi.mocked(childProcess.spawn).mockClear();

      await Effect.runPromise(run(name, [], { host: hostOs("windows") }));

      expect(vi.mocked(childProcess.spawn).mock.calls[0]?.[0]).toBe(join(later, `${name}.exe`));
    } finally {
      if (savedPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = savedPath;
      unlinkSync(inCurrent);
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("refuses a bare name, but runs an explicit path, when the real path of the current directory is unknown", async () => {
    const name = `docks-kit-probe-${crypto.randomUUID()}`;
    const folder = mkdtempSync(join(tmpdir(), "docks-exec-which-"));
    const tool = join(folder, `${name}.exe`);
    const savedPath = process.env["PATH"];
    const realNative = realpathSync.native;
    // The host cannot give the real path of the current directory.
    const lookup = vi.spyOn(realpathSync, "native").mockImplementation((path) => {
      if (path === ".") throw Object.assign(new Error("realpath failed"), { code: "EIO" });
      return realNative(path);
    });
    try {
      writeFileSync(tool, "");
      process.env["PATH"] = folder;
      vi.mocked(childProcess.spawn).mockClear();

      const bare = await Effect.runPromise(run(name, [], { host: hostOs("windows") }));
      expect(bare.error?.message).toBe(`command not found on PATH: ${name}`);
      expect(childProcess.spawn).not.toHaveBeenCalled();

      await Effect.runPromise(run(tool, [], { host: hostOs("windows") }));
      expect(vi.mocked(childProcess.spawn).mock.calls[0]?.[0]).toBe(tool);
    } finally {
      lookup.mockRestore();
      if (savedPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = savedPath;
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("refuses a bare name with no PATH search when the real path of the current directory is unknown", async () => {
    const name = `docks-kit-probe-${crypto.randomUUID()}`;
    const folder = mkdtempSync(join(tmpdir(), "docks-exec-which-"));
    const savedPath = process.env["PATH"];
    const realNative = realpathSync.native;
    // The host cannot give the real path of the current directory.
    const lookup = vi.spyOn(realpathSync, "native").mockImplementation((path) => {
      if (path === ".") throw Object.assign(new Error("realpath failed"), { code: "EIO" });
      return realNative(path);
    });
    try {
      writeFileSync(join(folder, `${name}.exe`), "");
      process.env["PATH"] = folder;
      vi.mocked(statSync).mockClear();

      const bare = await Effect.runPromise(run(name, [], { host: hostOs("windows") }));

      expect(bare.error?.message).toBe(`command not found on PATH: ${name}`);
      // The refusal comes before the search: no candidate below the PATH folder is checked.
      const checked = vi
        .mocked(statSync)
        .mock.calls.map(([path]) => String(path))
        .filter((path) => path.startsWith(folder));
      expect(checked).toEqual([]);
    } finally {
      lookup.mockRestore();
      if (savedPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = savedPath;
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("refuses a bare name that a PATH entry finds in the current directory", async () => {
    const name = `docks-kit-probe-${crypto.randomUUID()}`;
    const file = join(process.cwd(), `${name}.exe`);
    const savedPath = process.env["PATH"];
    try {
      writeFileSync(file, "");
      process.env["PATH"] = ".";
      vi.mocked(childProcess.spawn).mockClear();

      const result = await Effect.runPromise(run(name, [], { host: hostOs("windows") }));

      expect(result.error?.message).toBe(`command not found on PATH: ${name}`);
      expect(childProcess.spawn).not.toHaveBeenCalled();
    } finally {
      if (savedPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = savedPath;
      unlinkSync(file);
    }
  });

  it("hands a POSIX host's command through unchanged", async () => {
    // The running interpreter is absolute and present on every host, so the
    // direct-spawn contract is asserted without a PATH lookup.
    const result = await Effect.runPromise(
      run(process.execPath, ["-e", "process.stdout.write('ok')"], {
        host: hostOs("linux"),
        stdio: ["ignore", "pipe", "pipe"],
      }),
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("ok");
    expect(result.error).toBeUndefined();
  });

  it("retains the spawn error when a missing executable closes before its deadline", async () => {
    const result = await Effect.runPromise(
      run(join(tmpdir(), crypto.randomUUID()), [], { host: hostOs("linux"), timeoutMs: 30_000 }),
    );
    expect(result.error).toMatchObject({ code: "ENOENT" });
    expect(result).not.toHaveProperty("timedOut");
  });

  it("returns the child's exit status and both captured streams on failure", async () => {
    const result = await Effect.runPromise(
      run(
        process.execPath,
        [
          "-e",
          "process.stdout.write('before'); process.stderr.write('failure'); process.exitCode = 4",
        ],
        { host: hostOs("linux"), stdio: ["ignore", "pipe", "pipe"], timeoutMs: 30_000 },
      ),
    );

    expect(result).toStrictEqual({
      exitCode: 4,
      stdout: "before",
      stderr: "failure",
    });
  });
});

describe("HostProcess time limit", () => {
  // captureWithin below uses the real clock; the tree test advances the deadline after both reads.
  const idleArgs = ["-e", BOUNDED_IDLE_SCRIPT];

  it("returns both partial streams on timeout and ends the child and its grandchild", async () => {
    const dir = mkdtempSync(join(tmpdir(), "docks-exec-tree-"));
    const lifeline = fixtureLifeline(dir);
    // Both fixture processes end with the lifeline, also when an implementation fails to reap them.
    const lifetime = TEST_TIMEOUT_MS * 2;
    const grandchildCode = `${lifeline.guard} setTimeout(() => {}, ${lifetime});`;
    const startsGrandchild = [
      "-e",
      [
        lifeline.guard,
        "const { spawn } = require('node:child_process');",
        `const grandchild = spawn(process.execPath, ['-e', ${JSON.stringify(grandchildCode)}], { stdio: 'ignore' });`,
        "process.stdout.write(String(grandchild.pid) + '\\n'); process.stderr.write('waiting\\n');",
        `setTimeout(() => {}, ${lifetime});`,
      ].join(" "),
    ];
    let grandchild = 0;
    let watched: FixtureChild | undefined;
    const fixtureBudget = TEST_TIMEOUT_MS - 3000;
    const deadline = performance.now() + fixtureBudget;
    const options = { signal: AbortSignal.timeout(fixtureBudget) };
    vi.mocked(childProcess.spawn).mockClear();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const result = Effect.runPromise(
        run(process.execPath, startsGrandchild, {
          host: hostOs("linux"),
          stdio: ["ignore", "pipe", "pipe"],
          timeoutMs: 1000,
        }),
      );
      const call = vi.mocked(childProcess.spawn).mock.results[0];
      if (call?.type !== "return") throw new Error("test child did not start");
      const child = call.value;
      watched = watchFixtureChild(child);
      // The teardown (`endFixture`) owns the release and the stop of the child.
      if (!child.stdout || !child.stderr || !child.pid) {
        throw new Error("missing child pipes or PID");
      }
      await Promise.all([
        once(createInterface({ input: child.stdout }), "line", options).then(([line]) => {
          const pid = Number(line);
          if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("invalid fixture PID");
          grandchild = pid;
        }),
        once(createInterface({ input: child.stderr }), "line", options),
      ]);
      const completion = Promise.all([result, once(child, "exit", options)]);
      vi.advanceTimersByTime(1000);
      const [outcome] = await completion;
      expect(outcome).toStrictEqual({
        exitCode: null,
        timedOut: true,
        stdout: `${grandchild}\n`,
        stderr: "waiting\n",
      });
      vi.useRealTimers();
      // Windows ends the direct child through its handle; only POSIX ends the whole tree.
      if (POSIX) {
        await vi.waitFor(() => expect(isRunning(grandchild)).toBe(false), {
          timeout: Math.max(0, deadline - performance.now()),
        });
        grandchild = 0;
      }
    } finally {
      vi.useRealTimers();
      await endFixture({
        folder: dir,
        lifeline,
        children: watched === undefined ? [] : [watched],
        pids: [grandchild],
      });
    }
  });

  it.skipIf(!POSIX)(
    "resolves a bounded probe at its deadline with no wait for the exit of the child",
    async () => {
      // The exit and close events of the child are held back, as for a child
      // that the kernel has not reaped yet; the deadline result must not wait for them.
      const held: Array<() => void> = [];
      vi.mocked(childProcess.spawn).mockImplementationOnce((...args) => {
        const child = realSpawn(...args);
        const emit = child.emit.bind(child);
        child.emit = ((event: string, ...rest: Array<unknown>) => {
          if (event !== "exit" && event !== "close") return emit(event, ...rest);
          held.push(() => emit(event, ...rest));
          return true;
        }) as typeof child.emit;
        return child;
      });
      try {
        const result = await Effect.runPromise(
          run(process.execPath, idleArgs, { host: hostOs("linux"), timeoutMs: 200 }),
        );
        expect(result).toStrictEqual({ exitCode: null, timedOut: true, stdout: "", stderr: "" });
        expect(held).toEqual([]);
      } finally {
        for (const release of held.splice(0)) release();
      }
    },
  );

  it("tells a command that does not answer in time from one that answers", async () => {
    const probe = (args: ReadonlyArray<string>, timeoutMs: number) =>
      Effect.runPromise(
        captureWithin(process.execPath, args, timeoutMs).pipe(Effect.provide(HostProcess.layer)),
      );
    await expect(probe(idleArgs, 200)).resolves.toEqual({ kind: "timed-out" });
    await expect(probe(["-e", "process.stdout.write('1.2.3\\n')"], 30_000)).resolves.toEqual({
      kind: "output",
      stdout: "1.2.3",
    });
  });
});

describe("HostProcess output budget", () => {
  it("gives ENOBUFS and the output so far past the budget of one pipe", async () => {
    const result = await Effect.runPromise(
      run(process.execPath, ["-e", "process.stdout.write('x'.repeat(1_153_434))"], {
        stdio: ["ignore", "pipe", "pipe"],
        group: "shared",
        maxOutputBytes: 1024 * 1024,
      }),
    );
    expect(result.error).toMatchObject({ code: "ENOBUFS" });
    expect(result.stdout.length).toBe(1024 * 1024);
  });

  it.skipIf(!POSIX)(
    "drains excess output without stalling graceful SIGTERM shutdown on overflow",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "docks-exec-overflow-grace-"));
      const lifeline = fixtureLifeline(dir);
      const marker = join(dir, "drained");
      const lifetime = TEST_TIMEOUT_MS * 2;
      const script = [
        lifeline.guard,
        `process.on('SIGTERM', () => { process.stdout.write('y'.repeat(4 * 1024 * 1024), () => { require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'done'); process.exit(0); }); });`,
        "process.stdout.write('overflow');",
        `setTimeout(() => {}, ${lifetime});`,
      ].join(" ");
      let watched: FixtureChild | undefined;
      try {
        vi.mocked(childProcess.spawn).mockClear();
        const resultPromise = Effect.runPromise(
          run(process.execPath, ["-e", script], {
            stdio: ["ignore", "pipe", "pipe"],
            maxOutputBytes: 4,
          }),
        );
        const call = vi.mocked(childProcess.spawn).mock.results[0];
        if (call?.type !== "return") throw new Error("test child did not start");
        const child = call.value;
        watched = watchFixtureChild(child);

        const result = await resultPromise;
        expect(child.signalCode).toBeNull();
        expect(result.exitCode).toBe(0);
        expect(existsSync(marker)).toBe(true);
        expect(result.stdout).toBe("over");
        expect(result.error).toMatchObject({ code: "ENOBUFS" });
      } finally {
        await endFixture({
          folder: dir,
          lifeline,
          children: watched === undefined ? [] : [watched],
        });
      }
    },
  );

  it("gives ENOBUFS past the budget with no wait for a descendant that holds the pipe", async () => {
    const dir = mkdtempSync(join(tmpdir(), "docks-exec-budget-"));
    const lifeline = fixtureLifeline(dir);
    const record = join(dir, "grandchild");
    // One deadline for the waits of the case; the teardown keeps its own budget.
    const deadline = performance.now() + TEST_TIMEOUT_MS - 5_000;
    let watched: FixtureChild | undefined;
    let pending: Promise<unknown> = Promise.resolve();
    try {
      vi.mocked(childProcess.spawn).mockClear();
      // The holder keeps the stdout pipe open past the case timeout.
      const result = Effect.runPromise(
        run(process.execPath, ["-e", budgetLauncher(lifeline, record)], {
          stdio: ["ignore", "pipe", "pipe"],
          group: "shared",
          maxOutputBytes: 1024 * 1024,
        }),
      );
      pending = result;
      const call = vi.mocked(childProcess.spawn).mock.results[0];
      if (call?.type !== "return") throw new Error("test child did not start");
      watched = watchFixtureChild(call.value);
      await untilTrue(() => recordedPid(record) > 0, deadline, "the record of the holder");
      const grandchild = recordedPid(record);
      expect(grandchild, "holder recorded").toBeGreaterThan(0);
      const bound = Symbol("bound");
      const outcome = await Promise.race([
        result,
        sleep(Math.max(0, deadline - performance.now()), bound),
      ]);
      if (outcome === bound) throw new Error("the result waited for the pipe of the grandchild");

      expect(outcome.error).toMatchObject({ code: "ENOBUFS" });
      expect(outcome.stdout.length).toBe(1024 * 1024);
      // The stop of a "shared" child reaches the child alone, and the detached holder
      // runs outside the job of the child on Windows, so it still runs here.
      expect(isRunning(grandchild), "holder runs at ENOBUFS").toBe(true);
    } finally {
      await endFixture({
        folder: dir,
        lifeline,
        children: watched === undefined ? [] : [watched],
        records: [record],
      });
      await Promise.race([pending.catch(() => undefined), sleep(2_000)]);
    }
  });

  it("ends an unrecorded descendant when the readiness wait of its fixture fails", async () => {
    const dir = mkdtempSync(join(tmpdir(), "docks-exec-budget-"));
    const lifeline = fixtureLifeline(dir);
    // A record in a missing folder: the launcher throws after it starts the holder.
    const record = join(dir, "missing", "grandchild");
    let watched: FixtureChild | undefined;
    let pending: Promise<unknown> = Promise.resolve();
    let holder = 0;
    let caseError: unknown;
    try {
      vi.mocked(childProcess.spawn).mockClear();
      pending = Effect.runPromise(
        run(process.execPath, ["-e", budgetLauncher(lifeline, record)], {
          stdio: ["ignore", "pipe", "pipe"],
          group: "shared",
          maxOutputBytes: 1024 * 1024,
        }),
      );
      const call = vi.mocked(childProcess.spawn).mock.results[0];
      if (call?.type !== "return") throw new Error("test child did not start");
      watched = watchFixtureChild(call.value);
      // Only this case reads the pid of the holder, to see its end; the teardown gets no pid.
      await untilTrue(
        () => {
          holder = recordedPid(join(dir, "holder.pid"));
          return holder > 0 && isRunning(holder);
        },
        performance.now() + 5_000,
        "the start of the holder",
      );
      const ready = untilTrue(
        () => recordedPid(record) > 0,
        performance.now() + 1_000,
        "readiness",
      );
      await expect(ready).rejects.toThrow("readiness did not happen by its deadline");
    } catch (error) {
      caseError = error;
    }
    // One teardown, with no pid: only the lifeline ends the holder, and the folder waits for that end.
    const unrecordedHolder = holder;
    await endFixture(
      {
        folder: dir,
        lifeline,
        children: watched === undefined ? [] : [watched],
        ends:
          unrecordedHolder > 0
            ? [
                {
                  what: `the end of the unrecorded holder ${unrecordedHolder}`,
                  ended: () => processEnded(unrecordedHolder),
                },
              ]
            : [],
        boundMs: 2_000,
      },
      caseError,
    );
    await Promise.race([pending.catch(() => undefined), sleep(2_000)]);
    if (caseError !== undefined) throw caseError;
    expect(isRunning(unrecordedHolder), "holder gone").toBe(false);
  });

  it("keeps a separate budget for each pipe", async () => {
    const result = await Effect.runPromise(
      run(
        process.execPath,
        [
          "-e",
          "process.stdout.write('o'.repeat(614_400)); process.stderr.write('e'.repeat(614_400))",
        ],
        { stdio: ["ignore", "pipe", "pipe"], group: "shared", maxOutputBytes: 1024 * 1024 },
      ),
    );
    expect(result.error).toBeUndefined();
    expect(result.exitCode).toBe(0);
    expect([result.stdout.length, result.stderr.length]).toEqual([614_400, 614_400]);
  });
});

/**
 * A leader that starts a grandchild, both in the group of the leader. Each
 * writes its pid into `dir` once its `SIGTERM` handler runs, and on `SIGTERM`
 * runs its handler code. The grandchild shares the stdout pipe of the leader.
 */
const groupFixture = (
  dir: string,
  guard: string,
  onLeaderTerm: string,
  onGrandchildTerm: string,
  leaderEnd?: string,
) => {
  const lifetime = TEST_TIMEOUT_MS * 2;
  const grandchild = [
    guard,
    `process.on('SIGTERM', () => { ${onGrandchildTerm} });`,
    publishPids(join(dir, "grandchild")),
    `setTimeout(() => {}, ${lifetime});`,
  ].join(" ");
  return [
    "-e",
    [
      guard,
      "const { spawn } = require('node:child_process');",
      `spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}], { stdio: ['ignore', 'inherit', 'inherit'] });`,
      `process.on('SIGTERM', () => { ${onLeaderTerm} });`,
      publishPids(join(dir, "leader")),
      leaderEnd ?? `setTimeout(() => {}, ${lifetime});`,
    ].join(" "),
  ];
};

// These cases exercise real signals of real processes, so the fixtures keep
// real timers: a fake clock cannot drive the signal delivery of the kernel.
describe.skipIf(!POSIX)("HostProcess stop on interrupt", () => {
  let dir = "";
  let lifeline: FixtureLifeline;
  /** The launchers of the case, kept from their spawn, before any readiness wait. */
  const launchers: Array<FixtureChild> = [];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "docks-exec-stop-"));
    lifeline = fixtureLifeline(dir);
  });

  afterEach(async () => {
    await endFixture({
      folder: dir,
      lifeline,
      children: launchers.splice(0),
      records: [join(dir, "leader"), join(dir, "grandchild")],
    });
  });

  /** Start the fixture, wait until both processes run their handlers, and give the pids. */
  const startGroup = async (onLeaderTerm: string, onGrandchildTerm: string, leaderEnd?: string) => {
    const fixture = groupFixture(dir, lifeline.guard, onLeaderTerm, onGrandchildTerm, leaderEnd);
    vi.mocked(childProcess.spawn).mockClear();
    const fiber = Effect.runFork(
      run(process.execPath, fixture, {
        stdio: ["ignore", "pipe", "pipe"],
      }),
    );
    const call = vi.mocked(childProcess.spawn).mock.results[0];
    if (call?.type !== "return") throw new Error("test leader did not start");
    launchers.push(watchFixtureChild(call.value));
    const pidOf = (name: string) => Number(readFileSync(join(dir, name), "utf8"));
    await vi.waitFor(
      () => {
        expect(existsSync(join(dir, "leader"))).toBe(true);
        expect(existsSync(join(dir, "grandchild"))).toBe(true);
      },
      { timeout: TEST_TIMEOUT_MS / 2 },
    );
    const leader = pidOf("leader");
    const grandchild = pidOf("grandchild");
    return { fiber, leader, grandchild };
  };

  it("sends SIGTERM to the group and completes after the child and its grandchild exit", async () => {
    const { fiber, leader, grandchild } = await startGroup(
      "setTimeout(() => process.exit(0), 300);",
      "setTimeout(() => process.exit(0), 600);",
    );

    await Effect.runPromise(Fiber.interrupt(fiber));

    expect(isRunning(leader)).toBe(false);
    expect(isRunning(grandchild)).toBe(false);
  });

  it("stops a grandchild that holds the pipes after the leader exited on its own", async () => {
    vi.mocked(childProcess.spawn).mockClear();
    const marker = join(dir, "grandchild-term");
    const { fiber, leader, grandchild } = await startGroup(
      "",
      `require('node:fs').writeFileSync(${JSON.stringify(marker)}, ''); setTimeout(() => process.exit(0), 300);`,
      "setTimeout(() => process.exit(0), 100);",
    );
    const call = vi.mocked(childProcess.spawn).mock.results[0];
    if (call?.type !== "return") throw new Error("test leader did not start");
    const child = call.value;
    if (child.exitCode === null && child.signalCode === null) await once(child, "exit");
    // The leader has exited, and its grandchild still holds the pipes of the run.
    expect(isRunning(grandchild)).toBe(true);
    expect(existsSync(marker)).toBe(false);

    await Effect.runPromise(Fiber.interrupt(fiber));

    // The stop reached the grandchild through the group, and waited until it ended.
    expect(existsSync(marker)).toBe(true);
    expect(isRunning(leader)).toBe(false);
    expect(isRunning(grandchild)).toBe(false);
  });

  it("keeps the stop waiting while a member of the group that this process cannot signal runs", async () => {
    const { fiber, leader } = await startGroup("", "");
    const realKill = process.kill.bind(process);
    let refuse = true;
    // A member that this process cannot signal makes kill(-pgid) give EPERM.
    const spy = vi
      .spyOn(process, "kill")
      .mockImplementation((pid: number, signal?: string | number): true => {
        if (refuse && pid === -leader && signal !== 0) {
          throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
        }
        return realKill(pid, signal);
      });
    try {
      let ended = false;
      const interrupted = Effect.runPromise(Fiber.interrupt(fiber)).then(() => {
        ended = true;
      });
      await sleep(500);
      expect(ended).toBe(false);
      expect(groupRuns(leader)).toBe(true);

      refuse = false;
      realKill(-leader, "SIGKILL");
      await interrupted;

      const exit = await Effect.runPromise(Fiber.await(fiber));
      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it("sends SIGKILL to a group that ignores SIGTERM after the grace period", async () => {
    const { fiber, leader } = await startGroup("", "");
    const started = performance.now();

    await Effect.runPromise(Fiber.interrupt(fiber));

    expect(performance.now() - started).toBeGreaterThanOrEqual(PROCESS_STOP_GRACE_MS - 100);
    expect(groupRuns(leader)).toBe(false);
  });

  it("wakes on leader exit instead of sleeping the full poll interval when no descendant remains", async () => {
    const ready = join(dir, "ready");
    const held: Array<() => void> = [];
    const exitCaptured = Promise.withResolvers<void>();
    const enteredWaitLoop = Promise.withResolvers<void>();
    let passThrough = false;
    vi.mocked(childProcess.spawn).mockImplementationOnce((...args) => {
      const child = realSpawn(...args);
      launchers.push(watchFixtureChild(child));
      const emit = child.emit.bind(child);
      child.emit = ((event: string, ...rest: Array<unknown>) => {
        if (passThrough || (event !== "exit" && event !== "close")) return emit(event, ...rest);
        held.push(() => emit(event, ...rest));
        if (event === "exit") exitCaptured.resolve();
        return true;
      }) as typeof child.emit;
      return child;
    });
    const fiber = Effect.runFork(
      run(
        process.execPath,
        [
          "-e",
          `${lifeline.guard} ${publishPids(ready)} setTimeout(() => {}, ${TEST_TIMEOUT_MS * 2});`,
        ],
        { stdio: ["ignore", "pipe", "ignore"] },
      ),
    );
    await vi.waitFor(() => expect(existsSync(ready)).toBe(true), { timeout: TEST_TIMEOUT_MS / 2 });
    const leader = Number(readFileSync(ready, "utf8"));
    const realKill = process.kill.bind(process);
    const realSetTimeout = globalThis.setTimeout;
    let zeroProbes = 0;
    let exitReleased = false;
    const killSpy = vi
      .spyOn(process, "kill")
      .mockImplementation((pid: number, signal?: string | number): true => {
        if (pid === -leader && signal === 0) {
          zeroProbes += 1;
          if (!exitReleased) {
            if (zeroProbes === 2) enteredWaitLoop.resolve();
            return true;
          }
        }
        return realKill(pid, signal);
      });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let settled = false;
      const interrupted = Effect.runPromise(Fiber.interrupt(fiber)).then(() => {
        settled = true;
      });
      await Promise.all([enteredWaitLoop.promise, exitCaptured.promise]);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(zeroProbes).toBe(2);
      expect(settled).toBe(false);

      exitReleased = true;
      passThrough = true;
      for (const release of held.splice(0)) release();
      const timedOut = Symbol("timedOut");
      const outcome = await Promise.race([
        interrupted,
        new Promise<typeof timedOut>((resolve) => realSetTimeout(() => resolve(timedOut), 2_000)),
      ]);
      expect(outcome).not.toBe(timedOut);
      expect(zeroProbes).toBe(3);
      expect(groupRuns(leader)).toBe(false);
    } finally {
      passThrough = true;
      vi.useRealTimers();
      killSpy.mockRestore();
      for (const release of held.splice(0)) release();
    }
  });
});

describe.skipIf(!POSIX)("HostProcess shared group", () => {
  let dir = "";
  let lifeline: FixtureLifeline;
  /** The wrappers of the case, kept from their spawn, before any readiness wait. */
  const wrappers: Array<FixtureChild> = [];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "docks-exec-shared-"));
    lifeline = fixtureLifeline(dir);
  });

  afterEach(async () => {
    // The record holds the wrapper pid and the grandchild pid, when it came at all.
    await endFixture({
      folder: dir,
      lifeline,
      children: wrappers.splice(0),
      records: [join(dir, "pids")],
    });
  });

  const timeoutMs = 4_000;
  const startWrapper = (
    onTerm: string,
    leaderEnd?: string,
    options: ProcessOptions = { timeoutMs },
  ) => {
    const lifetime = TEST_TIMEOUT_MS * 2;
    const marker = join(dir, "grandchild-term");
    const grandchildCode = [
      lifeline.guard,
      "const { writeFileSync } = require('node:fs');",
      `process.on('SIGTERM', () => writeFileSync(${JSON.stringify(marker)}, ''));`,
      `setTimeout(() => {}, ${lifetime});`,
    ].join(" ");
    const wrapper = [
      "-e",
      [
        lifeline.guard,
        "const { spawn } = require('node:child_process');",
        `const grandchild = spawn(process.execPath, ['-e', ${JSON.stringify(grandchildCode)}], { stdio: 'ignore' });`,
        `process.on('SIGTERM', () => { ${onTerm} });`,
        publishPids(join(dir, "pids"), "process.pid + ' ' + grandchild.pid"),
        leaderEnd ?? `setTimeout(() => {}, ${lifetime});`,
      ].join(" "),
    ];

    vi.mocked(childProcess.spawn).mockClear();
    const fiber = Effect.runFork(
      run(process.execPath, wrapper, {
        ...options,
        stdio: ["ignore", "pipe", "ignore"],
        group: "shared",
      }),
    );
    const call = vi.mocked(childProcess.spawn).mock.results[0];
    if (call?.type !== "return") throw new Error("test wrapper did not start");
    wrappers.push(watchFixtureChild(call.value));
    return { child: call.value, marker, fiber };
  };

  it("keeps the group of the CLI and sends SIGTERM to the child alone at its deadline", async () => {
    const pgidOf = (pid: number) =>
      childProcess
        .execFileSync("ps", ["-o", "pgid=", "-p", String(pid)], { encoding: "utf8" })
        .trim();
    const { marker, fiber } = startWrapper("process.stdout.write('term'); process.exit(0);");
    await vi.waitFor(() => expect(existsSync(join(dir, "pids"))).toBe(true), {
      timeout: TEST_TIMEOUT_MS / 2,
    });
    const [wrapperPid, grandchildPid] = readFileSync(join(dir, "pids"), "utf8")
      .split(" ")
      .map(Number);
    const grandchild = grandchildPid ?? 0;
    expect(pgidOf(wrapperPid ?? 0)).toBe(pgidOf(process.pid));

    const result = await Effect.runPromise(Fiber.join(fiber));

    expect(result).toStrictEqual({ exitCode: 0, timedOut: true, stdout: "term", stderr: "" });
    expect(isRunning(wrapperPid ?? 0)).toBe(false);
    expect(existsSync(marker)).toBe(false);
    expect(isRunning(grandchild)).toBe(true);
  });

  it.each([
    { trigger: "at its deadline", options: { timeoutMs } },
    { trigger: "on overflow", options: { maxOutputBytes: 4 } },
    { trigger: "on interruption", options: {} },
  ])(
    "stops a resistant direct child $trigger without stopping its grandchild",
    async ({ trigger, options }) => {
      const waitMs = options.timeoutMs ?? 0;
      const safetyMs = waitMs + PROCESS_STOP_GRACE_MS + 2_000;
      const started = performance.now();
      const { child, marker, fiber } = startWrapper(
        `process.stdout.write('term'); setTimeout(() => process.stdout.write(':resisting'), ${PROCESS_STOP_GRACE_MS / 2});`,
        [
          `setTimeout(() => { require('node:fs').writeSync(1, ':self-exit'); process.exit(42); }, ${safetyMs});`,
          trigger === "on overflow" ? "process.stdout.write('overflow');" : "",
        ].join(" "),
        options,
      );
      if (trigger === "on interruption") {
        await untilTrue(() => existsSync(join(dir, "pids")), started + timeoutMs, "wrapper ready");
      }
      const completed = Fiber.await(fiber);
      const stop =
        trigger === "on interruption"
          ? Effect.andThen(Fiber.interrupt(fiber), completed)
          : completed;
      const cutoff = new AbortController();
      try {
        const exit = await Promise.race([
          Effect.runPromise(stop),
          sleep(TEST_TIMEOUT_MS - 3_000, undefined, { signal: cutoff.signal }),
        ]);
        if (exit === undefined) throw new Error("the shared child outlasted the fixture deadline");
        expect(child.signalCode).toBe("SIGKILL");
        expect(performance.now() - started).toBeGreaterThanOrEqual(
          waitMs + PROCESS_STOP_GRACE_MS - 100,
        );
        const grandchild = Number(readFileSync(join(dir, "pids"), "utf8").split(" ")[1]);
        expect(grandchild).toBeGreaterThan(0);
        expect(existsSync(marker)).toBe(false);
        expect(isRunning(grandchild)).toBe(true);
        if (trigger === "on interruption") {
          expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
          return;
        }
        if (Exit.isFailure(exit)) throw new Error("the shared child returned no process result");
        if (trigger === "on overflow") {
          expect(exit.value).toMatchObject({
            error: { code: "ENOBUFS" },
            exitCode: null,
            stdout: "over",
            stderr: "",
          });
          expect(exit.value.timedOut).toBeUndefined();
        } else {
          expect(exit.value).toStrictEqual({
            exitCode: null,
            timedOut: true,
            stdout: "term:resisting",
            stderr: "",
          });
        }
      } finally {
        cutoff.abort();
      }
    },
  );
});

describe("processFailureSummary", () => {
  it("keeps git's fatal line when the CLI prints more text after it", () => {
    const summary = processFailureSummary({
      exitCode: 1,
      stdout: "",
      stderr:
        "✘ Failed to update marketplace: VcsError: Cloning into '/tmp/clone'...\n" +
        "fatal: unable to access 'https://github.com/DocksDocks/docks.git/': Could not resolve host: github.com\n" +
        "    at VcsError (marketplace.ts:42:11)\n",
    });

    expect(summary).toBe(
      "✘ Failed to update marketplace: VcsError: Cloning into '/tmp/clone'... | " +
        "fatal: unable to access 'https://github.com/DocksDocks/docks.git/': Could not resolve host: github.com",
    );
  });

  it("adds git's fatal line when the first line is itself an Error: line", () => {
    const summary = processFailureSummary({
      exitCode: 1,
      stdout: "",
      stderr:
        "Error: git checkout main failed with status exit status: 128\n" +
        "fatal: unable to read tree abc123\n" +
        "hint: retry later\n",
    });

    expect(summary).toBe(
      "Error: git checkout main failed with status exit status: 128 | fatal: unable to read tree abc123",
    );
  });

  it("falls back to the spawn error when the process printed nothing", () => {
    expect(
      processFailureSummary({
        exitCode: null,
        stdout: "",
        stderr: "",
        error: new Error("spawn omp ENOENT"),
      }),
    ).toBe("spawn omp ENOENT");
    expect(processFailureSummary({ exitCode: 1, stdout: "\n", stderr: "" })).toBe("unknown error");
  });
});
