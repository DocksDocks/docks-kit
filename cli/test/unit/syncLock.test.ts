/**
 * Spec for the sync lock (plans #161 and #164). `engineSync` takes
 * `<kitCacheDir(home)>/sync-lock.db` as a scoped `kitLock.ts` lock, unless
 * the run is a dry run.
 * When another holder keeps the lock past the wait bound, the run prints
 * `another docks-kit sync holds <path>; run sync again after it ends` and
 * returns exit code 1.
 *
 * A writing sync also takes a folder lock in each omp folder that it writes:
 * the omp agent folder and the omp data root. Syncs of different homes can
 * share these folders. It takes no lock in the old pi-intercom folder.
 *
 * Wait bound seam: both call sites read `DOCKS_KIT_SYNC_LOCK_WAIT_MS` from
 * `process.env` at the start of the run. Unset or empty means `SYNC_LOCK_WAIT_MS`
 * (120 000 ms); a non-negative safe integer is the wait in ms. These tests
 * set it to a small value, so that a held lock ends the run quickly.
 *
 * Each test holds the lock in this process; a second acquire in the same
 * process finds the lock held (`kitLock.test.ts`).
 */
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { setImmediate as nextTurn, setTimeout as realTimeout } from "node:timers/promises";
import { BunServices } from "@effect/platform-bun";
import { Cause, Clock, Deferred, Effect, Exit, Fiber, FileSystem, Layer, Option } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import { runEngineNative } from "../../src/engine-native";
import { kitCacheDir } from "../../src/engine-native/cachePaths";
import { HostProcess, liveHostProcess } from "../../src/engine-native/exec";
import { releaseKitLock, tryAcquireKitLock } from "../../src/engine-native/kitLock";
import { ompPaths } from "../../src/engine-native/ompPaths";
import { p } from "../../src/engine-native/pathJoin";
import {
  makeDependencyManager,
  makeEngineServices,
  type EngineServices,
  type Logger,
} from "../../src/engine-native/services";
import { folderLockPaths, homeAndFolderLocks } from "../../src/engine-native/syncLocks";
import { payloadText } from "../../src/payload";
import { engineLayer, runEngine } from "../lib/engineRun";
import { OMP_PATH_ENV_KEYS } from "../../src/engine-native/ompPaths";
import { TEST_TIMEOUT_MS } from "../lib/spawnTimeout";

/** The `omp` children of one sync, with the environment that each one got. */
type OmpSpawns = Array<{ args: Array<string>; env: NodeJS.ProcessEnv | undefined }>;

/** A process service that records each `omp` child in `spawned` and runs every other child. */
const recordingOmp = (spawned: OmpSpawns): Layer.Layer<HostProcess> =>
  Layer.succeed(
    HostProcess,
    HostProcess.of({
      run: (command, args, options) =>
        command === "omp"
          ? Effect.sync(() => {
              spawned.push({ args: [...args], env: options?.env });
              return { exitCode: 0, stdout: "", stderr: "" };
            })
          : liveHostProcess.run(command, args, options),
    }),
  );

const WAIT_MS = "100";
const SYNC = { command: "sync", dryRun: false, verbose: false } as const;
const DRY_RUN_SYNC = { ...SYNC, dryRun: true } as const;
const WAIT_ERROR = "DOCKS_KIT_SYNC_LOCK_WAIT_MS must be a non-negative safe integer";

const ENV_KEYS = [
  "HOME",
  "USERPROFILE",
  "DOCKS_KIT_HOME",
  "DOCKS_KIT_SYNC_LOCK_WAIT_MS",
  ...OMP_PATH_ENV_KEYS,
] as const;

/**
 * A fiber of a case that did not settle by the teardown deadline. It may
 * still write in the folders of the case, so `withHome` and
 * `withSharedFolder` keep their folder and rethrow.
 */
class FiberNotJoined extends Error {}

/** End of a released fake: the run goes on with a defect, never with a result. */
const RELEASED_BY_TEARDOWN = Effect.die(new Error("released by the case teardown"));

/**
 * The teardown of a case with a waiting fake, also after a failed assertion:
 * complete `release`, interrupt `fiber`, and await its end within 2 s, then
 * throw `caseError`. A late fiber throws `FiberNotJoined` with `caseError` as
 * its cause.
 */
async function settleReleased(
  release: Deferred.Deferred<void>,
  name: string,
  fiber: Fiber.Fiber<unknown, unknown>,
  caseError: unknown,
): Promise<void> {
  await Effect.runPromise(Deferred.succeed(release, undefined));
  const settled = await Effect.runPromise(
    Fiber.interrupt(fiber).pipe(Effect.timeoutOption("2 seconds")),
  );
  if (Option.isNone(settled)) {
    throw new FiberNotJoined(`${name} did not settle by the teardown deadline`, {
      cause: caseError,
    });
  }
  if (caseError !== undefined) throw caseError;
}

/** Run `body` with a temporary HOME and a small sync lock wait; restore the environment after. */
async function withHome(body: (home: string) => Promise<void>): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), "sync-lock-"));
  const previous = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
  let keep = false;
  try {
    for (const key of ENV_KEYS) delete process.env[key];
    // engineHome reads USERPROFILE on win32, so both keys point at the temp home.
    process.env["HOME"] = home;
    process.env["USERPROFILE"] = home;
    process.env["DOCKS_KIT_SYNC_LOCK_WAIT_MS"] = WAIT_MS;
    await body(home);
  } catch (error) {
    keep = error instanceof FiberNotJoined;
    throw error;
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (!keep) rmSync(home, { recursive: true, force: true });
  }
}

/**
 * Services that record each printed line and answer every dependency probe
 * without a host process: Bun is present, every other tool is missing.
 */
function recordingServices(records: Array<string>): EngineServices {
  const base = makeEngineServices();
  const logger: Logger = {
    ...base.logger,
    change: (message) => Effect.sync(() => void records.push(message)),
    verbose: () => Effect.void,
    warn: (message) => Effect.sync(() => void records.push(message)),
    err: (message) => Effect.sync(() => void records.push(message)),
    echo: (message) => Effect.sync(() => void records.push(message)),
  };
  const bun = "/opt/stub/bin/bun";
  return {
    ...base,
    logger,
    deps: makeDependencyManager(base.platform, {
      commandExists: (name) => name === "bun",
      capture: () => Effect.succeed(""),
      which: (name) => (name === "bun" ? bun : ""),
    }),
  };
}

/**
 * The services of `recordingServices`, with omp and git present, so that a
 * sync runs its `omp` commands. `beforePipelines` runs when the sync starts
 * its pipelines, after it took its locks.
 */
function ompServices(records: Array<string>, beforePipelines: () => void): EngineServices {
  const base = recordingServices(records);
  const present: Record<string, true> = { bun: true, omp: true, git: true };
  return {
    ...base,
    logger: {
      ...base.logger,
      withTerminal: (message, use) =>
        Effect.sync(beforePipelines).pipe(Effect.andThen(base.logger.withTerminal(message, use))),
    },
    deps: makeDependencyManager(base.platform, {
      commandExists: (name) => Object.hasOwn(present, name),
      capture: () => Effect.succeed(""),
      which: (name) => (Object.hasOwn(present, name) ? `/opt/stub/bin/${name}` : ""),
    }),
  };
}

function syncLock(home: string): string {
  return join(kitCacheDir(home), "sync-lock.db");
}

function heldLine(home: string): string {
  return `another docks-kit sync holds ${syncLock(home)}; run sync again after it ends`;
}

/** Every entry below `home`: a directory as `<dir>`, a file as its bytes in base64. */
function snapshot(home: string): Record<string, string> {
  const entries: Record<string, string> = {};
  for (const name of readdirSync(home, { recursive: true, encoding: "utf8" }).sort()) {
    const path = join(home, name);
    entries[name] = lstatSync(path).isDirectory() ? "<dir>" : readFileSync(path).toString("base64");
  }
  return entries;
}

/** Hold the sync lock of `home` while `body` runs, as another sync does. */
async function holdingLock(home: string, body: () => Promise<void>): Promise<void> {
  const held = tryAcquireKitLock(syncLock(home), { privateDirectory: true });
  if (held === undefined) throw new Error(`expected a free lock at ${syncLock(home)}`);
  try {
    await body();
  } finally {
    releaseKitLock(held);
  }
}

/** Try the sync lock of `home` once, release it when the try took it, and return the result kind. */
function probe(home: string): string {
  return probeLock(syncLock(home), true);
}

/** Try the lock at `path` once, release it when the try took it, and return the result kind. */
function probeLock(path: string, privateDirectory: boolean): string {
  const lock = tryAcquireKitLock(path, { privateDirectory });
  if (lock === undefined) return "held";
  releaseKitLock(lock);
  return "acquired";
}

/** The lock file that a writing sync takes inside an omp folder. */
const FOLDER_LOCK = ".docks-kit-sync-lock.db";

function heldLineFor(lock: string): string {
  return `another docks-kit sync holds ${lock}; run sync again after it ends`;
}

/** Run `body` with a folder outside HOME, as a folder of another home; remove it after. */
async function withSharedFolder(body: (folder: string) => Promise<void>): Promise<void> {
  const folder = realpathSync.native(mkdtempSync(join(tmpdir(), "sync-shared-")));
  let keep = false;
  try {
    await body(folder);
  } catch (error) {
    keep = error instanceof FiberNotJoined;
    throw error;
  } finally {
    if (!keep) rmSync(folder, { recursive: true, force: true });
  }
}

/**
 * Hold the lock inside `folder`, as a sync of another home that shares the
 * folder does. As in a sync, the lock does not change the folder mode.
 */
async function holdingFolderLock(
  folder: string,
  body: (lock: string) => Promise<void>,
): Promise<void> {
  const lock = join(folder, FOLDER_LOCK);
  const held = tryAcquireKitLock(lock, { privateDirectory: false });
  if (held === undefined) throw new Error(`expected a free lock at ${lock}`);
  try {
    await body(lock);
  } finally {
    releaseKitLock(held);
  }
}

describe("sync under the sync lock", () => {
  it("exits 1 with the held line and leaves HOME unchanged while another sync holds the lock", async () => {
    await withHome(async (home) => {
      await holdingLock(home, async () => {
        const before = snapshot(home);
        const records: Array<string> = [];

        expect(await runEngine(SYNC, recordingServices(records))).toBe(1);

        expect(records).toContain(heldLine(home));
        expect(snapshot(home)).toEqual(before);
      });
    });
  });

  it("ends an interrupted run with no wait for the stalled progress draw of its lease", async () => {
    await withHome(async () => {
      // A progress stream whose write callbacks stay pending, as a stalled terminal.
      const pending: Array<() => void> = [];
      const draws: Array<string> = [];
      // Once the cleanup starts, every write completes at once, also one that comes later.
      let draining = false;
      const stalled = {
        write: (chunk: string, callback?: (error?: Error | null) => void) => {
          draws.push(chunk);
          if (callback === undefined) return true;
          if (draining) queueMicrotask(() => callback(null));
          else pending.push(() => callback(null));
          return true;
        },
      };
      // The `omp` child of the plugin pass waits, so the pipeline holds its lease until the
      // interrupt or the release of the case; every other child answers at once.
      const ompStarted = Deferred.makeUnsafe<void>();
      const release = Deferred.makeUnsafe<void>();
      const waiting = HostProcess.of({
        run: (command) =>
          command === "omp"
            ? Deferred.succeed(ompStarted, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.andThen(RELEASED_BY_TEARDOWN),
              )
            : Effect.succeed({ exitCode: 0, stdout: "", stderr: "" }),
      });
      // The dependency fixture of this file: Bun, omp, and git are present on every runner.
      const present: Record<string, true> = { bun: true, omp: true, git: true };
      const base = makeEngineServices({
        sinks: { progress: stalled, stdout: () => {}, stderr: () => {} },
        process: waiting,
      });
      const services: EngineServices = {
        ...base,
        deps: makeDependencyManager(base.platform, {
          commandExists: (name) => Object.hasOwn(present, name),
          capture: () => Effect.succeed(""),
          which: (name) => (Object.hasOwn(present, name) ? `/opt/stub/bin/${name}` : ""),
        }),
      };
      const fiber = Effect.runFork(
        runEngineNative(SYNC).pipe(
          Effect.provide(engineLayer(services, Layer.succeed(HostProcess, waiting))),
        ),
      );
      let caseError: unknown;
      try {
        // The run reaches the omp child, or the case fails at once when the run ends first.
        const reached = await Effect.runPromise(
          Effect.race(
            Deferred.await(ompStarted).pipe(Effect.as("omp")),
            Fiber.await(fiber).pipe(Effect.as("ended")),
          ).pipe(Effect.timeoutOption(TEST_TIMEOUT_MS - 5_000)),
        );
        expect(Option.getOrUndefined(reached), "fake reached").toBe("omp");
        // The lease drew its progress line, and that write is still pending.
        expect(draws.some((chunk) => chunk.includes("Syncing omp..."))).toBe(true);
        expect(pending.length).toBeGreaterThan(0);

        const interrupted = await Effect.runPromise(
          Fiber.interrupt(fiber).pipe(Effect.timeoutOption("2 seconds")),
        );
        expect(Option.isSome(interrupted), "interrupt bound").toBe(true);

        const exit = await Effect.runPromise(Fiber.await(fiber));
        expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
        // The run ended while the draw of the lease still waits for its callback.
        expect(pending.length).toBeGreaterThan(0);
      } catch (error) {
        caseError = error;
      }
      draining = true;
      for (const done of pending.splice(0)) done();
      await settleReleased(release, "the interrupted sync", fiber, caseError);
    });
  });

  it("takes no lock in a dry run", async () => {
    await withHome(async (home) => {
      await holdingLock(home, async () => {
        const records: Array<string> = [];

        expect(await runEngine(DRY_RUN_SYNC, recordingServices(records))).toBe(0);

        expect(records).not.toContain(heldLine(home));
      });
    });
  });

  it("exits 2 when the lock wait is not a non-negative safe integer", async () => {
    await withHome(async (home) => {
      const before = snapshot(home);
      // `Number` makes the first value Infinity and rounds the second.
      for (const waitMs of ["9".repeat(400), String(Number.MAX_SAFE_INTEGER + 1)]) {
        process.env["DOCKS_KIT_SYNC_LOCK_WAIT_MS"] = waitMs;
        const records: Array<string> = [];

        expect(await runEngine(SYNC, recordingServices(records))).toBe(2);

        expect(records).toContain(WAIT_ERROR);
        expect(snapshot(home)).toEqual(before);
      }
    });
  });
});

describe("folder lock paths", () => {
  it("takes one lock per real folder, in the sorted order of the lock paths", async () => {
    await withSharedFolder(async (base) => {
      const first = join(base, "a");
      const second = join(base, "b");
      const link = join(base, "link-to-a");
      mkdirSync(first);
      mkdirSync(second);
      symlinkSync(first, link, "junction");

      expect(Effect.runSync(folderLockPaths([second, link, first]))).toEqual([
        join(first, FOLDER_LOCK),
        join(second, FOLDER_LOCK),
      ]);
    });
  });
});

describe("folder locks of a shared omp folder", () => {
  it("makes a sync of another home wait while a sync holds the shared omp agent folder", async () => {
    await withHome(async (home) => {
      await withSharedFolder(async (shared) => {
        process.env["PI_CODING_AGENT_DIR"] = shared;

        await holdingFolderLock(shared, async (lock) => {
          const before = snapshot(shared);
          const records: Array<string> = [];

          expect(await runEngine(SYNC, recordingServices(records))).toBe(1);

          expect(records).toContain(heldLineFor(lock));
          expect(snapshot(shared)).toEqual(before);
        });
        expect(probe(home)).toBe("acquired");
      });
    });
  });

  it("keeps the mode of a held omp agent folder and writes nothing into it", async () => {
    await withHome(async () => {
      await withSharedFolder(async (shared) => {
        // A mode other than 0700, so that a chmod to 0700 shows.
        chmodSync(shared, 0o755);
        process.env["PI_CODING_AGENT_DIR"] = shared;

        await holdingFolderLock(shared, async (lock) => {
          const mode = statSync(shared).mode;
          const before = snapshot(shared);
          const records: Array<string> = [];

          expect(await runEngine(SYNC, recordingServices(records))).toBe(1);

          expect(records).toContain(heldLineFor(lock));
          expect(snapshot(shared)).toEqual(before);
          expect(statSync(shared).mode).toBe(mode);
        });
      });
    });
  });

  it("does not wait for a lock in the old pi-intercom folder and leaves that folder unchanged", async () => {
    await withHome(async (home) => {
      await withSharedFolder(async (shared) => {
        // The old pi-intercom root `~/.pi/agent` links to a folder that
        // another home also uses, and a holder keeps a lock in its `intercom`
        // folder. The sync no longer writes or locks that folder.
        const intercom = join(shared, "intercom");
        mkdirSync(intercom);
        chmodSync(intercom, 0o755);
        mkdirSync(p(home, ".pi"));
        symlinkSync(shared, p(home, ".pi", "agent"), "junction");

        await holdingFolderLock(intercom, async (lock) => {
          const mode = statSync(intercom).mode;
          const before = snapshot(intercom);
          const records: Array<string> = [];

          expect(await runEngine(SYNC, recordingServices(records))).toBe(0);

          expect(records).not.toContain(heldLineFor(lock));
          expect(snapshot(intercom)).toEqual(before);
          expect(statSync(intercom).mode).toBe(mode);
        });
      });
    });
  });

  // omp reads XDG_DATA_HOME only on Linux and macOS.
  it.skipIf(process.platform === "win32")(
    "makes a sync of another home wait while a sync holds the shared omp data root",
    async () => {
      await withHome(async (home) => {
        await withSharedFolder(async (shared) => {
          // omp uses `$XDG_DATA_HOME/omp` as its data root only when it exists.
          const dataRoot = join(shared, "omp");
          mkdirSync(dataRoot);
          process.env["XDG_DATA_HOME"] = shared;

          await holdingFolderLock(dataRoot, async (lock) => {
            const before = snapshot(shared);
            const records: Array<string> = [];

            expect(await runEngine(SYNC, recordingServices(records))).toBe(1);

            expect(records).toContain(heldLineFor(lock));
            expect(snapshot(shared)).toEqual(before);
          });
          expect(probe(home)).toBe("acquired");
        });
      });
    },
  );

  it("makes syncs of two homes meet at a missing omp data root that PI_CONFIG_DIR puts outside both homes", async () => {
    await withHome(async (firstHome) => {
      await withSharedFolder(async (shared) => {
        // Both homes and `shared` are in the same temporary folder, so one
        // PI_CONFIG_DIR value points both homes at `shared/root`.
        const configDir = join("..", basename(shared), "root");
        const dataRoot = join(shared, "root");
        process.env["PI_CONFIG_DIR"] = configDir;

        // The first sync creates the missing data root and takes its lock.
        expect(await runEngine(SYNC, recordingServices([]))).toBe(0);
        expect(existsSync(join(dataRoot, FOLDER_LOCK))).toBe(true);

        await withHome(async (secondHome) => {
          process.env["PI_CONFIG_DIR"] = configDir;

          await holdingFolderLock(dataRoot, async (lock) => {
            const records: Array<string> = [];

            expect(await runEngine(SYNC, recordingServices(records))).toBe(1);

            expect(records).toContain(heldLineFor(lock));
          });
          expect(probe(secondHome)).toBe("acquired");
        });
        expect(probe(firstHome)).toBe("acquired");
      });
    });
  });

  it.skipIf(process.platform === "win32")(
    "writes each deployed file into the omp agent folder that its lock names when PI_CONFIG_DIR holds a symbolic link and ..",
    async () => {
      await withHome(async (home) => {
        await withSharedFolder(async (shared) => {
          mkdirSync(join(shared, "deep"));
          symlinkSync(join(shared, "deep"), join(home, "link"));
          process.env["PI_CONFIG_DIR"] = "link/../omp-root";
          const lockedAgentDir = join(shared, "omp-root", "agent");

          expect(await runEngine(SYNC, recordingServices([]))).toBe(0);

          expect(
            ["AGENTS.md", "mcp.json", "config.yml", "models.yml", FOLDER_LOCK].filter((name) =>
              existsSync(join(lockedAgentDir, name)),
            ),
          ).toEqual(["AGENTS.md", "mcp.json", "config.yml", "models.yml", FOLDER_LOCK]);
          expect(existsSync(join(home, "omp-root"))).toBe(false);
        });
      });
    },
  );

  it("takes no omp folder lock in a dry run", async () => {
    await withHome(async (home) => {
      await withSharedFolder(async (shared) => {
        process.env["PI_CODING_AGENT_DIR"] = shared;

        await holdingFolderLock(shared, async (lock) => {
          const before = { home: snapshot(home), shared: snapshot(shared) };
          const records: Array<string> = [];

          expect(await runEngine(DRY_RUN_SYNC, recordingServices(records))).toBe(0);

          expect(records).not.toContain(heldLineFor(lock));
          expect({ home: snapshot(home), shared: snapshot(shared) }).toEqual(before);
        });
      });
    });
  });
});

describe("omp children of a sync", () => {
  // omp reads XDG_DATA_HOME only on Linux and macOS.
  for (const profile of [undefined, "work"]) {
    it.skipIf(process.platform === "win32")(
      `keeps each omp child on the locked config root and fails the sync when the XDG candidate appears after the locks (${profile ?? "default"} profile)`,
      async () => {
        await withHome(async (home) => {
          await withSharedFolder(async (shared) => {
            process.env["XDG_DATA_HOME"] = shared;
            if (profile !== undefined) process.env["OMP_PROFILE"] = profile;
            const configRoot =
              profile === undefined ? p(home, ".omp") : p(home, ".omp", "profiles", profile);
            // omp adopts this candidate as its data root once it exists.
            const candidate =
              profile === undefined
                ? join(shared, "omp")
                : join(shared, "omp", "profiles", profile);
            const spawned: OmpSpawns = [];
            // Another sync, for example one whose PI_CONFIG_DIR is the XDG
            // candidate, creates it after this sync chose its locks.
            const records: Array<string> = [];
            const services = ompServices(records, () => mkdirSync(candidate, { recursive: true }));

            // A later omp process adopts the candidate and does not see the
            // plugins of the locked root, so the sync must not report success.
            expect(await runEngine(SYNC, services, { hostProcess: recordingOmp(spawned) })).toBe(1);
            const moved = `omp data root moved to ${candidate} during the sync; run docks-kit sync again`;
            expect(records).toContain(moved);
            expect(records).toContain("--- Failures ---");
            expect(records.slice(records.indexOf("--- Failures ---"))).toContain(`- ${moved}`);

            expect(existsSync(join(configRoot, FOLDER_LOCK))).toBe(true);
            expect(spawned.length).toBeGreaterThan(0);
            for (const { args, env } of spawned) {
              const childRoot = (
                await Effect.runPromise(
                  ompPaths({ home, env: env ?? process.env, platform: process.platform }).pipe(
                    Effect.provide(BunServices.layer),
                  ),
                )
              ).dataRoot;
              expect({ args, childRoot }).toEqual({ args, childRoot: configRoot });
            }
            // The kit wrote nothing into the unlocked candidate.
            expect(readdirSync(candidate)).toEqual([]);
          });
        });
      },
    );
  }
});

/**
 * The longest wait for a sync to reach a checkpoint; below the test timeout.
 * The wait is real time, so it ends whatever clock the sync runs on.
 */
const CHECKPOINT_BOUND_MS = 5_000;

/**
 * Wait until the sync `fiber` reaches `checkpoint`. Fail when the sync ends
 * first or the bound passes, so that the case unwinds through its cleanup and
 * `withHome` restores the environment before the test timeout.
 */
async function reachCheckpoint(
  checkpoint: Promise<void>,
  fiber: Fiber.Fiber<unknown, unknown>,
  name: string,
): Promise<void> {
  const late = Promise.withResolvers<"late">();
  const timer = setTimeout(() => late.resolve("late"), CHECKPOINT_BOUND_MS);
  try {
    const outcome = await Promise.race([
      checkpoint.then(() => "reached" as const),
      Effect.runPromise(Fiber.await(fiber)).then(() => "ended" as const),
      late.promise,
    ]);
    if (outcome === "ended") throw new Error(`the sync ended before ${name}`);
    if (outcome === "late") {
      throw new Error(`the sync did not reach ${name} within ${CHECKPOINT_BOUND_MS} ms`);
    }
  } finally {
    clearTimeout(timer);
  }
}

describe("interrupt of a sync", () => {
  it("keeps the sync lock and the omp folder locks until an interrupted Bun bootstrap stops its probe", async () => {
    await withHome(async (home) => {
      await withSharedFolder(async (shared) => {
        process.env["PI_CODING_AGENT_DIR"] = shared;
        const entered = Deferred.makeUnsafe<void>();
        const stopped = Promise.withResolvers<void>();
        const release = Deferred.makeUnsafe<void>();
        const base = recordingServices([]);
        const services: EngineServices = {
          ...base,
          deps: {
            ...base.deps,
            // The Bun bootstrap, the first pass of the pipeline, waits here on a
            // probe that an interrupt stops; the stop ends when the test opens `stopped`.
            path: (id) =>
              id !== "bun"
                ? base.deps.path(id)
                : Deferred.succeed(entered, undefined).pipe(
                    Effect.andThen(Deferred.await(release)),
                    Effect.andThen(RELEASED_BY_TEARDOWN),
                    Effect.onInterrupt(() => Effect.promise(() => stopped.promise)),
                  ),
          },
        };
        const fiber = Effect.runFork(
          runEngineNative(SYNC).pipe(Effect.provide(engineLayer(services))),
        );
        let caseError: unknown;
        try {
          const reached = await Effect.runPromise(
            Effect.race(
              Deferred.await(entered).pipe(Effect.as("bun")),
              Fiber.await(fiber).pipe(Effect.as("ended")),
            ).pipe(Effect.timeoutOption("2 seconds")),
          );
          expect(Option.getOrUndefined(reached), "fake reached").toBe("bun");
          // The folder locks of the omp agent folder and the omp data root.
          const { agentDir, dataRoot } = await Effect.runPromise(
            ompPaths({ home, env: process.env, platform: process.platform }).pipe(
              Effect.provide(BunServices.layer),
            ),
          );
          const folderLocks = Effect.runSync(folderLockPaths([agentDir, dataRoot]));
          expect(folderLocks).toHaveLength(2);

          let interruptReturned = false;
          const interrupted = Effect.runPromise(
            Fiber.interrupt(fiber).pipe(Effect.timeoutOption("2 seconds")),
          ).then((result) => {
            interruptReturned = true;
            return result;
          });
          for (let turn = 0; turn < 5; turn += 1) await nextTurn();
          expect(interruptReturned).toBe(false);
          expect(probe(home)).toBe("held");
          for (const lock of folderLocks) expect(probeLock(lock, false), lock).toBe("held");

          stopped.resolve();
          expect(Option.isSome(await interrupted), "interrupt bound").toBe(true);
          expect(probe(home)).toBe("acquired");
          for (const lock of folderLocks) expect(probeLock(lock, false), lock).toBe("acquired");
          // The interrupt ended the run before the first pass after the bootstrap.
          expect(existsSync(join(agentDir, "AGENTS.md"))).toBe(false);
        } catch (error) {
          caseError = error;
        }
        // A failed assertion must not leave the sync holding its locks during cleanup.
        stopped.resolve();
        await settleReleased(release, "the interrupted sync", fiber, caseError);
      });
    });
  });

  it.skipIf(process.platform === "win32")(
    "finishes a started deploy write with its chmod before an interrupt ends the sync, under the locks",
    async () => {
      await withHome(async (home) => {
        const agentDir = join(home, ".omp", "agent");
        const target = join(agentDir, "AGENTS.md");
        mkdirSync(agentDir, { recursive: true });
        // A deployed file with other bytes and a wider mode: the sync rewrites it and sets 0600.
        writeFileSync(target, "user text\n");
        chmodSync(target, 0o644);
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const sync = Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          // The write of AGENTS.md waits for the test, inside its started mutation.
          const gated = FileSystem.FileSystem.of({
            ...fs,
            writeFile: (path, data, options) =>
              path.startsWith(`${target}.`)
                ? Effect.andThen(
                    Effect.promise(() => {
                      entered.resolve();
                      return release.promise;
                    }),
                    fs.writeFile(path, data, options),
                  )
                : fs.writeFile(path, data, options),
          });
          return yield* runEngineNative(SYNC).pipe(
            Effect.provideService(FileSystem.FileSystem, gated),
          );
        });
        const fiber = Effect.runFork(sync.pipe(Effect.provide(engineLayer(recordingServices([])))));
        try {
          await reachCheckpoint(entered.promise, fiber, "the AGENTS.md write");
          let interruptReturned = false;
          const interrupted = Effect.runPromise(Fiber.interrupt(fiber)).then(() => {
            interruptReturned = true;
          });
          for (let turn = 0; turn < 5; turn += 1) await nextTurn();
          expect(interruptReturned).toBe(false);
          expect(probe(home)).toBe("held");

          release.resolve();
          await interrupted;
          expect(probe(home)).toBe("acquired");
          expect(readFileSync(target, "utf8")).toBe(payloadText("SoT/.omp/AGENTS.md"));
          expect(statSync(target).mode & 0o777).toBe(0o600);
          // The interrupt ended the run after the started write, before the next file.
          expect(existsSync(join(agentDir, "mcp.json"))).toBe(false);
        } finally {
          // A failed assertion must not leave the sync holding its locks during cleanup.
          release.resolve();
          await Effect.runPromise(Fiber.interrupt(fiber));
        }
      });
    },
  );
});

describe("lock wait deadline", () => {
  /**
   * Run `attempt` while the test holds the sync lock of `home`, on the test
   * clock with the 100 ms wait of `withHome`: the lock is still held at the
   * try at 50 ms and is released just before the clock reaches the deadline.
   */
  const releasedAtDeadline = <A, E, R>(home: string, attempt: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const held = tryAcquireKitLock(syncLock(home), { privateDirectory: true });
      if (held === undefined) throw new Error(`expected a free lock at ${syncLock(home)}`);
      const fiber = yield* Effect.forkChild(attempt, { startImmediately: true });
      yield* TestClock.adjust(50);
      for (let turn = 0; turn < 10; turn += 1) yield* Effect.yieldNow;
      releaseKitLock(held);
      yield* TestClock.adjust(50);
      return yield* Fiber.await(fiber);
    }).pipe(Effect.provide(TestClock.layer()));

  it("takes a sync lock that its holder releases at the deadline, with one last try", async () => {
    await withHome(async (home) => {
      const records: Array<string> = [];
      const exit = await Effect.runPromise(
        releasedAtDeadline(home, runEngineNative(SYNC)).pipe(
          Effect.provide(engineLayer(recordingServices(records))),
        ),
      );

      expect(exit).toMatchObject({ _tag: "Success", value: 0 });
      expect(records).not.toContain(heldLine(home));
    });
  });

  it("takes a home lock that its holder releases at the deadline on the tier toggle, with one last try", async () => {
    await withHome(async (home) => {
      const exit = await Effect.runPromise(
        releasedAtDeadline(
          home,
          Effect.scoped(homeAndFolderLocks(home, [join(home, "agent")])),
        ).pipe(Effect.provide(BunServices.layer)),
      );

      expect(exit).toMatchObject({ _tag: "Success" });
    });
  });

  const shiftedClock = (
    test: TestClock.TestClock,
    wallStepBackMs: () => number,
    elapsedBeyondTestClockMs: () => number,
    onSleep: () => void = () => {},
  ): Clock.Clock => {
    const wallMs = () =>
      test.currentTimeMillisUnsafe() - wallStepBackMs() + elapsedBeyondTestClockMs();
    const monotonicNanos = () =>
      test.monotonicTimeNanosUnsafe() + BigInt(elapsedBeyondTestClockMs()) * 1_000_000n;
    return {
      currentTimeMillisUnsafe: wallMs,
      currentTimeMillis: Effect.sync(wallMs),
      currentTimeNanosUnsafe: () => BigInt(wallMs()) * 1_000_000n,
      currentTimeNanos: Effect.sync(() => BigInt(wallMs()) * 1_000_000n),
      monotonicTimeNanosUnsafe: monotonicNanos,
      monotonicTimeNanos: Effect.sync(monotonicNanos),
      sleep: (duration) => Effect.andThen(Effect.sync(onSleep), test.sleep(duration)),
    };
  };

  it.each([
    { slowRead: "", readDelayMs: 0 },
    { slowRead: ", after a 1 s kit manifest read", readDelayMs: 1000 },
  ])(
    "ends the wait of a sync at its bound when the wall clock steps back during the wait$slowRead",
    async ({ readDelayMs }) => {
      await withHome(async (home) => {
        const records: Array<string> = [];
        let wallShiftMs = 0;
        const sleepReached = [
          Promise.withResolvers<void>(),
          Promise.withResolvers<void>(),
        ] as const;
        let sleeps = 0;
        const exit = await Effect.runPromise(
          Effect.gen(function* () {
            const held = tryAcquireKitLock(syncLock(home), { privateDirectory: true });
            if (held === undefined) throw new Error(`expected a free lock at ${syncLock(home)}`);
            const clock = shiftedClock(
              yield* TestClock.testClockWith(Effect.succeed),
              () => wallShiftMs,
              () => 0,
              () => {
                sleeps += 1;
                sleepReached[sleeps - 1]?.resolve();
              },
            );
            const sync = Effect.gen(function* () {
              const fs = yield* FileSystem.FileSystem;
              const slowManifestRead = FileSystem.FileSystem.of({
                ...fs,
                readFile: (path) =>
                  readDelayMs > 0 && basename(path) === "package.json"
                    ? Effect.andThen(
                        Effect.promise(() => realTimeout(readDelayMs)),
                        fs.readFile(path),
                      )
                    : fs.readFile(path),
              });
              return yield* runEngineNative(SYNC).pipe(
                Effect.provideService(FileSystem.FileSystem, slowManifestRead),
              );
            });
            const fiber = yield* Effect.forkChild(Effect.provideService(sync, Clock.Clock, clock), {
              startImmediately: true,
            });
            yield* Effect.promise(() => reachCheckpoint(sleepReached[0].promise, fiber, "sleep 1"));
            yield* TestClock.adjust(50);
            yield* Effect.promise(() => reachCheckpoint(sleepReached[1].promise, fiber, "sleep 2"));
            wallShiftMs = 1000;
            yield* TestClock.adjust(50);
            releaseKitLock(held);
            yield* TestClock.adjust(50);
            return yield* Fiber.await(fiber);
          }).pipe(
            Effect.provide(Layer.merge(TestClock.layer(), engineLayer(recordingServices(records)))),
          ),
        );

        expect(exit).toMatchObject({ _tag: "Success", value: 1 });
        expect(records).toContain(heldLine(home));
      });
    },
  );

  it.skipIf(process.platform === "win32")(
    "starts the wait of a sync after the lock folder is ready",
    async () => {
      await withHome(async (home) => {
        const records: Array<string> = [];
        const folder = kitCacheDir(home);
        const attempt = Effect.flatMap(TestClock.testClockWith(Effect.succeed), (test) => {
          chmodSync(folder, 0o755);
          const preparationTookOneSecond = () =>
            (statSync(folder).mode & 0o777) === 0o700 ? 1000 : 0;
          return Effect.provideService(
            runEngineNative(SYNC),
            Clock.Clock,
            shiftedClock(test, () => 0, preparationTookOneSecond),
          );
        });
        const exit = await Effect.runPromise(
          releasedAtDeadline(home, attempt).pipe(
            Effect.provide(engineLayer(recordingServices(records))),
          ),
        );

        expect(exit).toMatchObject({ _tag: "Success", value: 0 });
        expect(records).not.toContain(heldLine(home));
      });
    },
  );
});
