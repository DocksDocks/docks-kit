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
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { BunServices } from "@effect/platform-bun";
import { Effect, Fiber, Layer } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { updateNudge } from "../../src/commands/sync";
import { VERSION_PROBE_LIMIT_MS } from "../../src/engine-native/deps";
import { HostProcess } from "../../src/engine-native/exec";
import { makeLogger } from "../../src/engine-native/logger";
import { makeEngineServices } from "../../src/engine-native/services";
import { runEngine } from "../lib/engineRun";
import { TEST_TIMEOUT_MS } from "../lib/spawnTimeout";

vi.mock("node:child_process", async (importOriginal) => {
  const original = await importOriginal<typeof childProcess>();
  return { ...original, spawn: vi.fn(original.spawn) };
});

const { spawn: realSpawn } = await vi.importActual<typeof childProcess>("node:child_process");

/** The arguments of a child that runs until a stop ends it, past every bound of a case. */
const WAITS = ["-e", `setTimeout(() => {}, ${TEST_TIMEOUT_MS * 2})`];

/** One child of a case: the real process, and the release of its held events. */
interface Controlled {
  readonly child: childProcess.ChildProcess;
  readonly release: () => void;
}

/**
 * Replace the next spawn that `matches` with a real waiting child. With
 * `holdExit`, its `exit` and `close` events wait until `release`; with
 * `killFails`, its `kill` gives false and kills nothing.
 */
function controlNextSpawn(
  matches: (args: ReadonlyArray<unknown>) => boolean,
  options: { readonly holdExit?: boolean; readonly killFails?: boolean },
): Promise<Controlled> {
  const { promise, resolve } = Promise.withResolvers<Controlled>();
  let taken = false;
  vi.mocked(childProcess.spawn).mockImplementation(((...args: Parameters<typeof realSpawn>) => {
    if (taken || !matches(args)) return realSpawn(...args);
    taken = true;
    const spawnOptions = (args.find((arg) => typeof arg === "object" && !Array.isArray(arg)) ??
      {}) as childProcess.SpawnOptions;
    const child = realSpawn(process.execPath, WAITS, { stdio: spawnOptions.stdio ?? "ignore" });
    const held: Array<() => void> = [];
    if (options.holdExit === true) {
      const emit = child.emit.bind(child);
      child.emit = ((event: string, ...rest: Array<unknown>) => {
        if (event !== "exit" && event !== "close") return emit(event, ...rest);
        held.push(() => emit(event, ...rest));
        return true;
      }) as typeof child.emit;
    }
    if (options.killFails === true) child.kill = () => false;
    resolve({ child, release: () => held.splice(0).forEach((emit) => emit()) });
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
