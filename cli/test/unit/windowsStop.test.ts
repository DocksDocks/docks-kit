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
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { BunServices } from "@effect/platform-bun";
import { Effect, Fiber, Layer } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { updateNudge } from "../../src/commands/sync";
import { VERSION_PROBE_LIMIT_MS } from "../../src/engine-native/deps";
import { HostProcess, type ProcessOptions } from "../../src/engine-native/exec";
import { makeLogger } from "../../src/engine-native/logger";
import { makeEngineServices } from "../../src/engine-native/services";
import { runEngine } from "../lib/engineRun";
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

/** One child of a case: the real process, and the release of its held events. */
interface Controlled {
  readonly child: childProcess.ChildProcess;
  readonly release: () => void;
}

/**
 * Replace the next spawn that `matches` with a real waiting child, or, with
 * `keepCommand`, run the spawn as asked. With `holdExit`, its `exit` and
 * `close` events wait until `release`, and later ones pass; with `killFails`,
 * its `kill` gives false and kills nothing.
 */
function controlNextSpawn(
  matches: (args: ReadonlyArray<unknown>) => boolean,
  options: {
    readonly holdExit?: boolean;
    readonly killFails?: boolean;
    readonly keepCommand?: boolean;
  },
): Promise<Controlled> {
  const { promise, resolve } = Promise.withResolvers<Controlled>();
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
    const held: Array<() => void> = [];
    let released = false;
    if (options.holdExit === true) {
      const emit = child.emit.bind(child);
      child.emit = ((event: string, ...rest: Array<unknown>) => {
        if (released || (event !== "exit" && event !== "close")) return emit(event, ...rest);
        held.push(() => emit(event, ...rest));
        return true;
      }) as typeof child.emit;
    }
    if (options.killFails === true) child.kill = () => false;
    const release = (): void => {
      released = true;
      for (const emit of held.splice(0)) emit();
    };
    resolve({ child, release });
    return child;
  }) as typeof childProcess.spawn);
  return promise;
}

/** End a child of a case that its stop did not end. */
function endChild(child: childProcess.ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  try {
    process.kill(child.pid);
  } catch {
    // The child has ended meanwhile.
  }
}

/** Whether the interrupt `pending` is still waiting after `ms` milliseconds. */
async function stillWaiting(pending: Promise<unknown>, ms: number): Promise<boolean> {
  const waiting = Symbol("waiting");
  const outcome = await Promise.race([pending, sleep(ms, waiting)]);
  return outcome === waiting;
}

describe.skipIf(process.platform !== "win32")("Windows stop policy", () => {
  let folder = "";
  const children: Array<childProcess.ChildProcess> = [];

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "docks-windows-stop-"));
  });

  afterEach(() => {
    vi.mocked(childProcess.spawn).mockReset();
    vi.mocked(childProcess.spawn).mockImplementation(realSpawn);
    vi.useRealTimers();
    vi.unstubAllEnvs();
    for (const child of children.splice(0)) endChild(child);
    rmSync(folder, { recursive: true, force: true });
  });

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
      const lifetime = TEST_TIMEOUT_MS * 2;
      const descendantPid = join(folder, "descendant");
      // The descendant holds stdout past the deadline; the probe prints its partial output.
      const code = [
        "const { spawn } = require('node:child_process');",
        "const { writeFileSync } = require('node:fs');",
        `const descendant = spawn(process.execPath, ['-e', 'setTimeout(() => {}, ${lifetime})'], { stdio: ['ignore', 'inherit', 'ignore'] });`,
        `writeFileSync(${JSON.stringify(descendantPid)}, String(descendant.pid));`,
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
      const { child, release } = await controlled;
      children.push(child);
      try {
        expect(await result).toStrictEqual({
          exitCode: null,
          timedOut: true,
          stdout: "partial\n",
          stderr: "",
        });
        // Only after the deadline result does the case give the exit notification.
        const exited = once(child, "exit");
        release();
        await exited;
      } finally {
        const pid = Number(readFileSync(descendantPid, "utf8"));
        if (pid > 0) {
          try {
            process.kill(pid);
          } catch {
            // The descendant has ended meanwhile.
          }
        }
      }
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
      const { child, release } = await controlled;
      children.push(child);

      const interrupted = Effect.runPromise(Fiber.interrupt(fiber));
      // The kill ends the process; its exit notification waits.
      expect(await stillWaiting(interrupted, 500)).toBe(true);

      release();
      await interrupted;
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
      const { child, release } = await controlled;
      children.push(child);

      const interrupted = Effect.runPromise(Fiber.interrupt(fiber));
      // On an interrupt the fetch is a writer: the stop waits for its exit.
      expect(await stillWaiting(interrupted, 500)).toBe(true);

      release();
      await interrupted;
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "prints unknown in the toolchain check for a probe whose kill fails at its deadline, while the probe runs",
    async () => {
      const bin = join(folder, "bin");
      mkdirSync(bin);
      writeFileSync(join(bin, "jq.exe"), "");
      vi.stubEnv("PATH", bin);
      const controlled = controlNextSpawn(
        (args) => String(args[0]).toLowerCase().endsWith("jq.exe"),
        { killFails: true },
      );
      const stdout: Array<string> = [];
      const services = makeEngineServices({
        sinks: { stdout: (chunk) => void stdout.push(chunk), stderr: () => {} },
      });
      // The fake clock moves with the real one; the case moves it past the probe deadline.
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });

      const code = runEngine(["toolchain", "check"], services);
      const { child } = await controlled;
      children.push(child);
      vi.advanceTimersByTime(VERSION_PROBE_LIMIT_MS);

      expect(await code).toBe(0);
      const jq = stdout
        .join("")
        .split("\n")
        .find((line) => line.startsWith("jq "));
      expect(jq?.trim().split(/\s+/).at(-1)).toBe("unknown");
      // The kill failed: the probe still runs, and the CLI did not wait for it.
      expect(child.exitCode === null && child.signalCode === null).toBe(true);
    },
    TEST_TIMEOUT_MS,
  );
});
