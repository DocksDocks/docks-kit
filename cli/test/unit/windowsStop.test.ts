/**
 * The Windows stop policy of the process service (`exec.ts`), on the Windows
 * runners only: every Windows stop kills the direct child through its handle.
 * A writer is then waited for until its `exit` at an interrupt; a read-only
 * probe is not waited for, and a probe whose kill fails reads as no version.
 * Each case controls the deadline, the result of the kill, and the `exit`
 * notification of the child apart from each other: the spawn of the case
 * gives a real child whose `exit` and `close` events wait until the case
 * releases them, or whose kill gives false.
 */
import * as childProcess from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { BunServices } from "@effect/platform-bun";
import { Effect, Exit, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { updateNudge } from "../../src/commands/sync";
import { VERSION_PROBE_LIMIT_MS } from "../../src/engine-native/deps";
import { HostProcess, type ProcessOptions } from "../../src/engine-native/exec";
import { makeLogger } from "../../src/engine-native/logger";
import { BUN_RUNTIME, cliEntry } from "../lib/cliEntry";
import {
  childEnv,
  endFixture,
  fixtureLifeline,
  makeStubDir,
  processIsAlive,
  untilTrue,
  watchFixtureChild,
  type FixtureChild,
  type FixtureLifeline,
} from "../lib/goldenResources";
import { TEST_TIMEOUT_MS } from "../lib/spawnTimeout";

// Every launch function records its calls, so a case can show that no taskkill.exe ran.
vi.mock("node:child_process", async (importOriginal) => {
  const original = await importOriginal<typeof childProcess>();
  return {
    ...original,
    spawn: vi.fn(original.spawn),
    spawnSync: vi.fn(original.spawnSync),
    execFile: vi.fn(original.execFile),
    execFileSync: vi.fn(original.execFileSync),
    exec: vi.fn(original.exec),
    execSync: vi.fn(original.execSync),
  };
});

/** The command of every child that this test process launched since the last reset. */
const launchedCommands = (): Array<string> =>
  [
    childProcess.spawn,
    childProcess.spawnSync,
    childProcess.execFile,
    childProcess.execFileSync,
    childProcess.exec,
    childProcess.execSync,
  ].flatMap((launch) => vi.mocked(launch).mock.calls.map((call) => String(call[0])));

/** `command args` through the live process service. */
const run = (command: string, args: ReadonlyArray<string>, options?: ProcessOptions) =>
  Effect.flatMap(HostProcess, (hostProcess) => hostProcess.run(command, args, options)).pipe(
    Effect.provide(HostProcess.layer),
  );

const { spawn: realSpawn } = await vi.importActual<typeof childProcess>("node:child_process");

/** The arguments of a child that runs until a stop ends it, past every bound of a case. */
const WAITS = ["-e", `setTimeout(() => {}, ${TEST_TIMEOUT_MS * 2})`];

/** One child of a case: the real process, its teardown handle, and the releases of its held events. */
interface Controlled {
  readonly child: childProcess.ChildProcess;
  /** The child for the teardown, watched from its spawn, with the real `kill` kept before a case replaces it. */
  readonly watched: FixtureChild;
  /** Give the held `exit` notification, and let later ones pass. */
  readonly releaseExit: () => void;
  /** Give the held `close` notification, and let later ones pass. */
  readonly releaseClose: () => void;
}

/**
 * Replace the next spawn that `matches` with a real waiting child, or, with
 * `keepCommand`, run the spawn as asked. With `holdExit`, its `exit` and
 * `close` events each wait until their own release; with `killFails`, its
 * `kill` gives false and kills nothing.
 */
function controlNextSpawn(
  matches: (args: ReadonlyArray<unknown>) => boolean,
  options: {
    readonly holdExit?: boolean;
    readonly killFails?: boolean;
    readonly keepCommand?: boolean;
  },
): Promise<Controlled> {
  const { promise, resolve: started } = Promise.withResolvers<Controlled>();
  let taken = false;
  vi.mocked(childProcess.spawn).mockImplementation(((...args: Parameters<typeof realSpawn>) => {
    if (taken || !matches(args)) return realSpawn(...args);
    taken = true;
    const spawnOptions = (args.find((arg) => typeof arg === "object" && !Array.isArray(arg)) ??
      {}) as childProcess.SpawnOptions;
    const child =
      options.keepCommand === true
        ? realSpawn(...args)
        : realSpawn(process.execPath, WAITS, { stdio: spawnOptions.stdio ?? "ignore" });
    const held = { exit: [] as Array<() => void>, close: [] as Array<() => void> };
    const released = { exit: options.holdExit !== true, close: options.holdExit !== true };
    const emit = child.emit.bind(child);
    child.emit = ((event: string, ...rest: Array<unknown>) => {
      if ((event !== "exit" && event !== "close") || released[event]) return emit(event, ...rest);
      held[event].push(() => emit(event, ...rest));
      return true;
    }) as typeof child.emit;
    const stop = child.kill.bind(child);
    if (options.killFails === true) child.kill = () => false;
    const releaseOf = (event: "exit" | "close") => (): void => {
      released[event] = true;
      for (const notify of held[event].splice(0)) notify();
    };
    started({
      child,
      watched: watchFixtureChild(child, () => stop()),
      releaseExit: releaseOf("exit"),
      releaseClose: releaseOf("close"),
    });
    return child;
  }) as typeof childProcess.spawn);
  return promise;
}

/** The pid in the record `path`, once it is a complete positive number; else 0. */
function positivePid(path: string): number {
  const text = existsSync(path) ? readFileSync(path, "utf8") : "";
  return /^\d+$/.test(text) ? Number(text) : 0;
}

/**
 * The `jq` stub of the public probe case: `jq --version` records the pid of
 * its runner in the file that `PROBE_RUNNER_RECORD` names, then waits until
 * the lifeline file that `PROBE_LIFELINE` names is gone, with a hard lifetime.
 */
const WAITING_JQ = `if (args[0] === "--version") {
  const { existsSync, renameSync, writeFileSync } = await import("node:fs")
  // The runner records its own pid: on Windows it runs under cmd.exe, and the case waits for both.
  const record = process.env["PROBE_RUNNER_RECORD"]
  writeFileSync(\`\${record}.pending\`, String(process.pid))
  renameSync(\`\${record}.pending\`, record)
  setTimeout(() => process.exit(1), ${TEST_TIMEOUT_MS * 2})
  setInterval(() => {
    if (!existsSync(process.env["PROBE_LIFELINE"])) process.exit(0)
  }, 50)
  await new Promise(() => {})
}`;

/**
 * A preload of the public CLI: the kill of the `jq` probe gives false, kills
 * nothing, and writes `<PROBE_PID_RECORD>.killed`; the pid of the probe goes
 * whole, by rename, to the file that `PROBE_PID_RECORD` names; and the 60 s
 * probe deadline (`VERSION_PROBE_LIMIT_MS`) becomes 500 ms, counted from the
 * pid record of the runner (`PROBE_RUNNER_RECORD`), at the latest from
 * `TEST_TIMEOUT_MS / 3`. It patches the module object before any ESM import of
 * `node:child_process`.
 */
const PROBE_KILL_FAILS_PRELOAD = `import { createRequire } from "node:module"
const require = createRequire(import.meta.url)
const childProcess = require("node:child_process")
const { existsSync, renameSync, writeFileSync } = require("node:fs")
const spawn = childProcess.spawn
childProcess.spawn = function (command, args, options) {
  const child = spawn.call(this, command, args, options)
  if (/(^|[\\\\/" ])jq(\\.cmd|\\.exe)?($|[" ])/i.test([command, ...(args ?? [])].join(" "))) {
    const record = process.env["PROBE_PID_RECORD"]
    // The marker records that the stop tried the kill; the kill kills nothing.
    child.kill = () => {
      writeFileSync(\`\${record}.killed\`, "")
      return false
    }
    writeFileSync(\`\${record}.pending\`, String(child.pid))
    renameSync(\`\${record}.pending\`, record)
  }
  return child
}
const setTimeoutOf = globalThis.setTimeout
const clearTimeoutOf = globalThis.clearTimeout
const cleared = new WeakSet()
globalThis.clearTimeout = (handle) => {
  if (typeof handle === "object" && handle !== null) cleared.add(handle)
  return clearTimeoutOf(handle)
}
globalThis.setTimeout = (callback, ms, ...rest) => {
  if (ms !== ${VERSION_PROBE_LIMIT_MS}) return setTimeoutOf(callback, ms, ...rest)
  // The caller holds the outer bound; the short deadline starts once the runner runs.
  const runner = process.env["PROBE_RUNNER_RECORD"]
  const outer = setTimeoutOf(() => {
    clearInterval(poll)
    callback(...rest)
  }, ${TEST_TIMEOUT_MS / 3})
  const poll = setInterval(() => {
    if (cleared.has(outer)) return clearInterval(poll)
    if (!existsSync(runner)) return
    clearInterval(poll)
    clearTimeoutOf(outer)
    setTimeoutOf(() => {
      if (!cleared.has(outer)) callback(...rest)
    }, 500)
  }, 20)
  return outer
}
`;

/** Whether the interrupt `pending` is still waiting after `ms` milliseconds. */
async function stillWaiting(pending: Promise<unknown>, ms: number): Promise<boolean> {
  const waiting = Symbol("waiting");
  const outcome = await Promise.race([pending, sleep(ms, waiting)]);
  return outcome === waiting;
}

describe.skipIf(process.platform !== "win32")("Windows stop policy", () => {
  let folder = "";
  let lifeline: FixtureLifeline | undefined;
  /** The children of the case, each with its real stop in its teardown handle. */
  const owned: Array<Controlled> = [];
  /** The pid record files of the case; a record can come late. */
  const recorded: Array<string> = [];

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "docks-windows-stop-"));
  });

  afterEach(async () => {
    vi.mocked(childProcess.spawn).mockReset();
    vi.mocked(childProcess.spawn).mockImplementation(realSpawn);
    vi.unstubAllEnvs();
    const children = owned.splice(0);
    const records = recorded.splice(0);
    const fixture = lifeline;
    lifeline = undefined;
    // Held notifications pass from here on, so the teardown sees each real `close`.
    for (const { releaseExit, releaseClose } of children) {
      releaseExit();
      releaseClose();
    }
    await endFixture({
      folder,
      lifeline: fixture,
      children: children.map(({ watched }) => watched),
      records,
    });
  }, TEST_TIMEOUT_MS);

  it(
    "runs no taskkill.exe at a deadline or an interrupt, with a stub first on PATH and in SystemRoot",
    async () => {
      // Stubs at both places where the base looked for taskkill.exe.
      const systemRoot = join(folder, "SystemRoot");
      mkdirSync(join(systemRoot, "System32"), { recursive: true });
      writeFileSync(join(systemRoot, "System32", "taskkill.exe"), "");
      const bin = join(folder, "bin");
      mkdirSync(bin);
      writeFileSync(join(bin, "taskkill.exe"), "");
      vi.stubEnv("SystemRoot", systemRoot);
      vi.stubEnv("PATH", `${bin}${delimiter}${process.env["PATH"] ?? ""}`);

      // A deadline stop of a read-only probe and of a writer, then an interrupt stop.
      await Effect.runPromise(run(process.execPath, WAITS, { timeoutMs: 200, writer: false }));
      await Effect.runPromise(run(process.execPath, WAITS, { timeoutMs: 200 }));
      const fiber = Effect.runFork(run(process.execPath, WAITS));
      await vi.waitFor(() => expect(vi.mocked(childProcess.spawn).mock.calls).toHaveLength(3));
      await Effect.runPromise(Fiber.interrupt(fiber));

      expect(launchedCommands()).toHaveLength(3);
      expect(launchedCommands().filter((command) => /taskkill/i.test(command))).toEqual([]);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "gives the deadline result and the partial output of a probe before its held-back exit",
    async () => {
      const fixture = fixtureLifeline(folder);
      lifeline = fixture;
      const lifetime = TEST_TIMEOUT_MS * 2;
      const descendantPid = join(folder, "descendant");
      recorded.push(descendantPid);
      const descendantCode = `${fixture.guard} setTimeout(() => {}, ${lifetime});`;
      // The descendant holds stdout past the deadline; the probe prints its partial output.
      const code = [
        fixture.guard,
        "const { spawn } = require('node:child_process');",
        "const { renameSync, writeFileSync } = require('node:fs');",
        `const descendant = spawn(process.execPath, ['-e', ${JSON.stringify(descendantCode)}], { stdio: ['ignore', 'inherit', 'ignore'] });`,
        `writeFileSync(${JSON.stringify(`${descendantPid}.pending`)}, String(descendant.pid));`,
        `renameSync(${JSON.stringify(`${descendantPid}.pending`)}, ${JSON.stringify(descendantPid)});`,
        "process.stdout.write('partial\\n');",
        `setTimeout(() => {}, ${lifetime});`,
      ].join(" ");
      const controlled = controlNextSpawn(() => true, { holdExit: true, keepCommand: true });

      const result = Effect.runPromise(
        run(process.execPath, ["-e", code], {
          stdio: ["ignore", "pipe", "ignore"],
          timeoutMs: 3_000,
          writer: false,
        }),
      );
      const started = await controlled;
      owned.push(started);
      // The case owns the descendant, by a complete positive pid, before it waits for the result.
      await untilTrue(
        () => positivePid(descendantPid) > 0,
        performance.now() + TEST_TIMEOUT_MS / 4,
        "the record of the descendant",
      );
      expect(positivePid(descendantPid), "descendant recorded").toBeGreaterThan(0);
      const late = Symbol("late");
      expect(await Promise.race([result, sleep(TEST_TIMEOUT_MS / 2, late)])).toStrictEqual({
        exitCode: null,
        timedOut: true,
        stdout: "partial\n",
        stderr: "",
      });
      // Only after the deadline result does the case give the exit notification.
      const exitSeen = once(started.child, "exit");
      started.releaseExit();
      expect(await stillWaiting(exitSeen, TEST_TIMEOUT_MS / 4)).toBe(false);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "waits for the delayed exit of an interrupted writer before its scope closes",
    async () => {
      const controlled = controlNextSpawn(() => true, { holdExit: true });
      const fiber = Effect.runFork(
        Effect.flatMap(HostProcess, (hostProcess) =>
          hostProcess.run(process.execPath, WAITS, { stdio: ["ignore", "pipe", "pipe"] }),
        ).pipe(Effect.provide(HostProcess.layer)),
      );
      const started = await controlled;
      owned.push(started);
      const interrupted = Effect.runPromise(Fiber.interrupt(fiber));
      // The kill ends the process; its exit notification waits.
      expect(await stillWaiting(interrupted, 500)).toBe(true);

      // The exit alone ends the scope; the close stays held.
      started.releaseExit();
      expect(await stillWaiting(interrupted, TEST_TIMEOUT_MS / 2)).toBe(false);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "gives the deadline result of a writer only after its held-back exit, while its close stays held",
    async () => {
      const controlled = controlNextSpawn(() => true, { holdExit: true });
      const observed = await Effect.runPromise(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(
            run(process.execPath, WAITS, { timeoutMs: 60_000, stdio: ["ignore", "pipe", "pipe"] }),
          );
          const started = yield* Effect.promise(() => controlled);
          owned.push(started);
          yield* TestClock.adjust(60_000);
          const { promise: result, resolve: settle } = Promise.withResolvers<unknown>();
          fiber.addObserver(settle);
          const heldAtDeadline = yield* Effect.promise(() => stillWaiting(result, 500));
          started.releaseExit();
          const heldAfterExit = yield* Effect.promise(() =>
            stillWaiting(result, TEST_TIMEOUT_MS / 2),
          );
          const exit = heldAfterExit ? undefined : yield* Effect.promise(() => result);
          return { heldAtDeadline, heldAfterExit, exit };
        }).pipe(Effect.provide(TestClock.layer())),
      );

      expect(observed.heldAtDeadline).toBe(true);
      expect(observed.heldAfterExit).toBe(false);
      expect(observed.exit).toStrictEqual(
        Exit.succeed({ exitCode: null, timedOut: true, stdout: "", stderr: "" }),
      );
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "waits for the delayed exit of an interrupted nudge git fetch",
    async () => {
      const kit = join(folder, "kit");
      mkdirSync(join(kit, ".git"), { recursive: true });
      writeFileSync(join(kit, "package.json"), '{ "name": "docks-kit" }\n');
      // The process service resolves git on PATH before the spawn that the case replaces.
      const bin = join(folder, "bin");
      mkdirSync(bin);
      writeFileSync(join(bin, "git.exe"), "");
      vi.stubEnv("DOCKS_KIT_HOME", kit);
      vi.stubEnv("PATH", bin);

      const controlled = controlNextSpawn(
        (args) => (args[1] as ReadonlyArray<string> | undefined)?.includes("fetch") === true,
        { holdExit: true },
      );
      const logger = makeLogger({ stderr: () => {}, progress: () => {} });
      const fiber = Effect.runFork(
        updateNudge(logger).pipe(
          Effect.provide(Layer.mergeAll(BunServices.layer, HostProcess.layer)),
        ),
      );
      const started = await controlled;
      owned.push(started);
      const interrupted = Effect.runPromise(Fiber.interrupt(fiber));
      // On an interrupt the fetch is a writer: the stop waits for its exit.
      expect(await stillWaiting(interrupted, 500)).toBe(true);

      // The exit alone ends the scope; the close stays held.
      started.releaseExit();
      expect(await stillWaiting(interrupted, TEST_TIMEOUT_MS / 2)).toBe(false);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "warns and goes on when the deadline kill of the nudge git fetch fails, while the fetch runs",
    async () => {
      const kit = join(folder, "kit");
      mkdirSync(join(kit, ".git"), { recursive: true });
      writeFileSync(join(kit, "package.json"), '{ "name": "docks-kit" }\n');
      const bin = join(folder, "bin");
      mkdirSync(bin);
      writeFileSync(join(bin, "git.exe"), "");
      vi.stubEnv("DOCKS_KIT_HOME", kit);
      vi.stubEnv("PATH", bin);

      const controlled = controlNextSpawn(
        (args) => (args[1] as ReadonlyArray<string> | undefined)?.includes("fetch") === true,
        { killFails: true },
      );
      const warnings: Array<string> = [];
      const logger = makeLogger({
        stderr: (chunk) => void warnings.push(chunk),
        progress: () => {},
      });
      const nudge = Effect.runPromise(
        updateNudge(logger).pipe(
          Effect.provide(Layer.mergeAll(BunServices.layer, HostProcess.layer)),
        ),
      );
      const started = await controlled;
      owned.push(started);
      const { child } = started;

      // The 4 s deadline kill fails; the nudge warns and ends with no wait for the fetch.
      expect(await stillWaiting(nudge, TEST_TIMEOUT_MS / 2)).toBe(false);
      expect(warnings.join("")).toContain("cannot stop git");
      expect(child.pid !== undefined && processIsAlive(child.pid)).toBe(true);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "prints unknown and exits 0 in the public toolchain check with no wait for a probe whose kill failed",
    async () => {
      const fixture = fixtureLifeline(folder);
      lifeline = fixture;
      mkdirSync(join(folder, "bin"));
      const stubs = makeStubDir({ jq: WAITING_JQ }, { nativeHost: true, dir: join(folder, "bin") });
      const home = join(folder, "home");
      mkdirSync(home);
      const preload = join(folder, "probe-kill-fails.mjs");
      writeFileSync(preload, PROBE_KILL_FAILS_PRELOAD);
      const probePid = join(folder, "probe.pid");
      const runnerPid = join(folder, "probe-runner.pid");
      // The probe ends with the CLI (its job object); the runner of the probe ends with the lifeline.
      recorded.push(probePid, runnerPid);
      const cli = realSpawn(
        BUN_RUNTIME,
        ["--no-env-file", "--preload", preload, resolve(cliEntry()), "toolchain", "check"],
        {
          // Outside the case folder: no process of the case may run in the folder that the teardown removes.
          cwd: tmpdir(),
          // The public path: no inherited engine selection, and one spelling per key.
          env: childEnv({
            DOCKS_KIT_ENGINE: "",
            HOME: home,
            USERPROFILE: home,
            PATH: stubs,
            PROBE_PID_RECORD: probePid,
            PROBE_RUNNER_RECORD: runnerPid,
            PROBE_LIFELINE: fixture.path,
          }),
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      const stop = cli.kill.bind(cli);
      owned.push({
        child: cli,
        watched: watchFixtureChild(cli, () => stop()),
        releaseExit: () => {},
        releaseClose: () => {},
      });
      let stdout = "";
      cli.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        stdout += chunk;
      });
      const closed = once(cli, "close") as Promise<[number | null, NodeJS.Signals | null]>;
      const deadline = performance.now() + TEST_TIMEOUT_MS / 3;
      // The case owns the probe and its runner before it waits for the exit of the CLI.
      await untilTrue(() => positivePid(probePid) > 0, deadline, "the record of the probe");
      expect(positivePid(probePid), "probe recorded").toBeGreaterThan(0);
      await untilTrue(() => positivePid(runnerPid) > 0, deadline, "the record of the runner");
      expect(positivePid(runnerPid), "runner registered").toBeGreaterThan(0);
      const late = Symbol("late");
      const ending = await Promise.race([closed, sleep(TEST_TIMEOUT_MS / 3, late)]);
      if (ending === late) throw new Error("the CLI did not exit while its probe runs");

      expect(ending[0]).toBe(0);
      const jq = stdout.split("\n").find((line) => line.startsWith("jq "));
      expect(jq?.trim().split(/\s+/).at(-1)).toBe("unknown");
      // The deadline stop tried the kill, and the kill failed. The CLI exited with no
      // wait for the probe (the bound above). The probe does not outlive the CLI: the
      // runtime of the CLI ends a child that it did not detach when it exits, through
      // its job object (libuv `uv__job_create`, Bun `global_job`).
      expect(existsSync(`${probePid}.killed`)).toBe(true);
    },
    TEST_TIMEOUT_MS,
  );
});
