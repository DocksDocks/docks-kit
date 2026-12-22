import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as FsModule from "node:fs";
import type * as OsModule from "node:os";
import { basename, join, sep } from "node:path";

/** The callback form of `node:fs mkdtemp`, which the bootstrap calls. */
type Mkdtemp = (
  prefix: string,
  callback: (error: NodeJS.ErrnoException | null, folder: string) => void,
) => void;

const mocks = vi.hoisted(() => ({
  mkdtemp: vi.fn<Mkdtemp>(),
  rmSync: vi.fn(),
  tmpdir: vi.fn(() => ""),
}));

vi.mock("node:fs", async () => {
  const actual = await vi.importActual<typeof FsModule>("node:fs");
  return { ...actual, mkdtemp: mocks.mkdtemp, rmSync: mocks.rmSync };
});
vi.mock("node:os", async () => {
  const actual = await vi.importActual<typeof OsModule>("node:os");
  return { ...actual, tmpdir: mocks.tmpdir };
});

import { Cause, Deferred, Effect, Exit, Fiber, Layer, Option } from "effect";
import { engineFailureDetail } from "../../src/engine";
import { bunBootstrap } from "../../src/engine-native/bun";
import type { Ctx } from "../../src/engine-native";
import type { BunRuntimeState } from "../../src/engine-native/engineCtx";
import type { ProbeExecutor } from "../../src/engine-native/deps";
import { errnoCode } from "../../src/engine-native/errorText";
import { HostProcess, type ProcessOptions, type ProcessResult } from "../../src/engine-native/exec";
import { hostOs } from "../../src/engine-native/os";
import {
  makeDependencyManager,
  makeEngineServices,
  makePlatform,
  type EngineServices,
} from "../../src/engine-native/services";
import { runEngine } from "../lib/engineRun";
import { verifiedVersion } from "../lib/toolchainManifest";

/** The installer children of the bootstrap; each test scripts their results. */
const processRun =
  vi.fn<
    (
      command: string,
      args: ReadonlyArray<string>,
      options?: ProcessOptions,
    ) => Promise<ProcessResult>
  >();

/**
 * The child that a test makes wait instead of `processRun`, with the
 * deferred that it completes once it waits, the case-owned release that ends
 * its wait, and the interrupt flag.
 */
let waitingChild:
  | {
      readonly command: string;
      readonly started: Deferred.Deferred<void>;
      readonly release: Deferred.Deferred<void>;
      interrupted: boolean;
    }
  | undefined;

/** The end of a released fake: the run goes on with a defect, never with a result. */
const RELEASED_BY_TEARDOWN = Effect.die(new Error("released by the case teardown"));

/**
 * The teardown of a case with a waiting fake, also after a failed assertion:
 * complete the release of the fake, then interrupt each started fiber and
 * await its end within 2 s. A late fiber fails the case with `caseError` as
 * its cause; else `caseError` fails it.
 */
async function settleReleased(
  release: Deferred.Deferred<void>,
  fibers: ReadonlyArray<readonly [string, Fiber.Fiber<unknown, unknown> | undefined]>,
  caseError: unknown,
): Promise<void> {
  await Effect.runPromise(Deferred.succeed(release, undefined));
  const late: Array<string> = [];
  for (const [name, fiber] of fibers) {
    if (fiber === undefined) continue;
    const settled = await Effect.runPromise(
      Fiber.interrupt(fiber).pipe(Effect.timeoutOption("2 seconds")),
    );
    if (Option.isNone(settled)) late.push(name);
  }
  if (late.length > 0) {
    throw new Error(`${late.join(" and ")} did not settle by the teardown deadline`, {
      cause: caseError,
    });
  }
  if (caseError !== undefined) throw caseError;
}

/** Whether `fiber` ends within 2 s with an interruption alone; a fiber that waits on gives false. */
async function interruptedWithin(fiber: Fiber.Fiber<unknown, unknown>): Promise<boolean> {
  const settled = await Effect.runPromise(
    Fiber.await(fiber).pipe(Effect.timeoutOption("2 seconds")),
  );
  return (
    Option.isSome(settled) &&
    Exit.isFailure(settled.value) &&
    Cause.hasInterruptsOnly(settled.value.cause)
  );
}

/** A process service that records each child in `processRun`. */
const recordingProcess = Layer.succeed(
  HostProcess,
  HostProcess.of({
    run: (command, args, options) => {
      const waiting = waitingChild;
      if (waiting?.command === command) {
        return Deferred.succeed(waiting.started, undefined).pipe(
          Effect.andThen(Deferred.await(waiting.release)),
          Effect.andThen(RELEASED_BY_TEARDOWN),
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              waiting.interrupted = true;
            }),
          ),
        );
      }
      return Effect.promise(() => processRun(command, args, options));
    },
  }),
);

/** Run the bootstrap Effect `effect` with the recording process service. */
const run = <A, E>(effect: Effect.Effect<A, E, HostProcess>): Promise<A> =>
  Effect.runPromise(effect.pipe(Effect.provide(recordingProcess)));

const VERIFIED_BUN = verifiedVersion("bun");

interface ProbeState {
  curl: boolean;
  installed: boolean;
  pathBun?: string;
  bunVersion?: string;
  /** When set, the `bun --version` probe waits until an interrupt or its release. */
  versionWait?: {
    readonly started: Deferred.Deferred<void>;
    readonly release: Deferred.Deferred<void>;
    interrupted: boolean;
  };
}

interface TestRig {
  readonly ctx: Ctx;
  readonly lines: Array<string>;
  readonly services: EngineServices;
  readonly state: ProbeState;
}

const originalHome = process.env["HOME"];
const originalBunInstall = process.env["BUN_INSTALL"];

function executor(state: ProbeState, home: string): ProbeExecutor {
  const fallback = `${home}/.bun/bin/bun`;
  const customRoot = process.env["BUN_INSTALL"];
  const custom = customRoot === undefined || customRoot === "" ? fallback : `${customRoot}/bin/bun`;
  return {
    commandExists: (name) => (name === "curl" ? state.curl : false),
    capture: (cmd, args) => {
      if ((cmd === custom || cmd === fallback || cmd === "bun") && args.join(" ") === "--version") {
        const wait = state.versionWait;
        if (wait !== undefined) {
          return Deferred.succeed(wait.started, undefined).pipe(
            Effect.andThen(Deferred.await(wait.release)),
            Effect.andThen(RELEASED_BY_TEARDOWN),
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                wait.interrupted = true;
              }),
            ),
          );
        }
        return Effect.succeed(state.bunVersion ?? "1.4.0");
      }
      return Effect.succeed("");
    },
    which: (name) => {
      if (name === "curl" && state.curl) return "/usr/bin/curl";
      if (name === "bun") return state.pathBun ?? "";
      if (state.installed && (name === custom || name === fallback)) return name;
      return "";
    },
  };
}

function rig(platformId: NodeJS.Platform, state: ProbeState, dryRun = false): TestRig {
  const home = "/home/test";
  process.env["HOME"] = home;
  const platform = makePlatform(platformId);
  const lines: Array<string> = [];
  const base = makeEngineServices({
    sinks: {
      stderr: (chunk) => void lines.push(chunk),
      stdout: (chunk) => void lines.push(chunk),
    },
  });
  const services: EngineServices = {
    logger: base.logger,
    deps: makeDependencyManager(platform, executor(state, home)),
    platform,
  };
  const ctx: Ctx = {
    repoDir: "/repo",
    home,
    dryRun,
    verbose: false,
    services,
    bunRuntime: undefined,
    nextStepTriggers: {
      ompRestart: false,
    },
    failures: [],
  };
  return { ctx, lines, services, state };
}

function expectReady(state: BunRuntimeState): string {
  expect(state.kind).toBe("ready");
  if (state.kind !== "ready") throw new Error("expected ready Bun state");
  return state.executable;
}

beforeEach(async () => {
  const os = await vi.importActual<typeof OsModule>("node:os");
  const privateDir = join(os.tmpdir(), "docks-kit-bun-private");
  mocks.mkdtemp.mockReset().mockImplementation((_prefix, callback) => callback(null, privateDir));
  mocks.rmSync.mockReset();
  processRun.mockReset().mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" });
  waitingChild = undefined;
  mocks.tmpdir.mockReset().mockImplementation(os.tmpdir);
  delete process.env["BUN_INSTALL"];
});

afterEach(() => {
  if (originalHome === undefined) delete process.env["HOME"];
  else process.env["HOME"] = originalHome;
  if (originalBunInstall === undefined) delete process.env["BUN_INSTALL"];
  else process.env["BUN_INSTALL"] = originalBunInstall;
});

describe("per-run Bun bootstrap", () => {
  it("returns and memoizes an existing resolved executable", async () => {
    const test = rig("linux", { curl: true, installed: false, pathBun: "/usr/local/bin/bun" });
    expect(expectReady(await run(bunBootstrap(test.ctx, test.services)))).toBe(
      "/usr/local/bin/bun",
    );
    test.state.pathBun = undefined;
    expect(expectReady(await run(bunBootstrap(test.ctx, test.services)))).toBe(
      "/usr/local/bin/bun",
    );
    expect(processRun).not.toHaveBeenCalled();
  });

  it("shares one in-flight deferred result without duplicate warnings or attempts", async () => {
    const test = rig("linux", { curl: false, installed: false });
    const first = bunBootstrap(test.ctx, test.services);
    const second = bunBootstrap(test.ctx, test.services);
    await expect(run(Effect.all([first, second], { concurrency: "unbounded" }))).resolves.toEqual([
      { kind: "deferred", reason: "missing-curl" },
      { kind: "deferred", reason: "missing-curl" },
    ]);
    expect(test.lines.join("").match(/curl not installed/g)).toHaveLength(1);
    expect(test.lines.join("")).toContain(
      "cannot bootstrap Bun; install Bun manually, then re-run sync",
    );
    expect(processRun).not.toHaveBeenCalled();
  });

  it("predicts the pinned POSIX path in dry-run without spawning or removing", async () => {
    process.env["BUN_INSTALL"] = "/custom bun";
    const test = rig("linux", { curl: true, installed: false }, true);
    expect(expectReady(await run(bunBootstrap(test.ctx, test.services)))).toBe(
      "/custom bun/bin/bun",
    );
    expect(test.lines.join("")).toContain(
      `[dry-run] install Bun ${VERIFIED_BUN} (kit-verified) -> /custom bun/bin/bun`,
    );
    expect(processRun).not.toHaveBeenCalled();
    expect(mocks.rmSync).not.toHaveBeenCalled();
  });

  it("predicts the pinned Windows path in dry-run without spawning or removing", async () => {
    process.env["BUN_INSTALL"] = "C:/custom bun";
    const test = rig("win32", { curl: true, installed: false }, true);
    expect(expectReady(await run(bunBootstrap(test.ctx, test.services)))).toBe(
      "C:/custom bun/bin/bun.exe",
    );
    expect(test.lines.join("")).toContain(
      `[dry-run] install Bun ${VERIFIED_BUN} (kit-verified) -> C:/custom bun/bin/bun.exe`,
    );
    expect(processRun).not.toHaveBeenCalled();
    expect(mocks.rmSync).not.toHaveBeenCalled();
  });

  it("defers a POSIX dry-run when curl cannot satisfy the planned bootstrap", async () => {
    const test = rig("linux", { curl: false, installed: false }, true);
    expect(await run(bunBootstrap(test.ctx, test.services))).toEqual({
      kind: "deferred",
      reason: "missing-curl",
    });
    expect(test.lines.join("")).toContain(
      "cannot bootstrap Bun; install Bun manually, then re-run sync",
    );
    expect(test.lines.join("")).not.toContain("[dry-run] install Bun");
    expect(processRun).not.toHaveBeenCalled();
    expect(mocks.rmSync).not.toHaveBeenCalled();
  });

  it.each([
    {
      hostName: "POSIX",
      platformId: "linux",
      installerName: "install.sh",
      expectedExecutable: "/home/test/.bun/bin/bun",
    },
    {
      hostName: "Windows",
      platformId: "win32",
      installerName: "install.ps1",
      expectedExecutable: "/home/test/.bun/bin/bun.exe",
    },
  ] as const)(
    "uses a fresh private directory and never follows the predictable shared-temp symlink on $hostName",
    async ({ platformId, installerName, expectedExecutable }) => {
      const fs = await vi.importActual<typeof FsModule>("node:fs");
      const os = await vi.importActual<typeof OsModule>("node:os");
      const testRoot = fs.mkdtempSync(join(os.tmpdir(), "docks-kit-bun-security-"));
      const sentinel = join(testRoot, "sentinel");
      const predictableSymlink = join(testRoot, installerName);
      fs.writeFileSync(sentinel, "unchanged");
      let symlinkStaged = false;
      try {
        fs.symlinkSync(sentinel, predictableSymlink);
        symlinkStaged = true;
      } catch (cause) {
        const code = errnoCode(cause);
        if (code !== "EPERM" && code !== "EACCES" && code !== "ENOTSUP" && code !== "EINVAL")
          throw cause;
      }
      mocks.tmpdir.mockReturnValue(testRoot);
      let privateDirectory = "";
      mocks.mkdtemp.mockImplementation((prefix, callback) => {
        privateDirectory = fs.mkdtempSync(prefix);
        callback(null, privateDirectory);
      });
      const test = rig(platformId, { curl: true, installed: false });
      let downloadedTo = "";
      processRun.mockImplementation(async (cmd: string, args: ReadonlyArray<string>) => {
        if (cmd === "curl") {
          const flag = args.indexOf("-o");
          const target = flag === -1 ? undefined : args[flag + 1];
          // Never write outside this test's own temporary root. Reading the
          // operand positionally let an argument change send the write to the
          // relative path "undefined", which created a junk file in the
          // repository root.
          if (
            target === undefined ||
            (!target.startsWith(`${testRoot}/`) && !target.startsWith(`${testRoot}${sep}`))
          ) {
            throw new Error(
              `curl stub expected an -o target under ${testRoot}, received ${String(target)}`,
            );
          }
          downloadedTo = target;
          fs.writeFileSync(downloadedTo, "installer");
        } else {
          test.state.pathBun = expectedExecutable;
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      });

      try {
        expect(expectReady(await run(bunBootstrap(test.ctx, test.services)))).toBe(
          expectedExecutable,
        );
        const scriptPath = `${privateDirectory}/${installerName}`;
        expect(mocks.mkdtemp).toHaveBeenCalledWith(
          `${testRoot}/docks-kit-bun-`,
          expect.any(Function),
        );
        expect(
          privateDirectory.startsWith(`${testRoot}/`) ||
            privateDirectory.startsWith(`${testRoot}${sep}`),
        ).toBe(true);
        expect(basename(privateDirectory)).toMatch(/^docks-kit-bun-.+$/);
        expect(downloadedTo).toBe(scriptPath);
        expect(processRun).toHaveBeenNthCalledWith(
          1,
          "curl",
          [
            "-fsSL",
            platformId === "win32" ? "https://bun.sh/install.ps1" : "https://bun.sh/install",
            "-o",
            scriptPath,
          ],
          { stdio: ["ignore", "ignore", "pipe"] },
        );
        expect(processRun).toHaveBeenNthCalledWith(
          2,
          platformId === "win32" ? "powershell.exe" : "bash",
          platformId === "win32"
            ? [
                "-NoProfile",
                "-NonInteractive",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
                scriptPath,
                "-Version",
                VERIFIED_BUN,
              ]
            : [scriptPath, `bun-v${VERIFIED_BUN}`],
          { stdio: ["ignore", "ignore", "pipe"] },
        );
        expect(processRun).toHaveBeenCalledTimes(2);
        expect(privateDirectory).not.toBe(predictableSymlink);
        expect(downloadedTo).not.toBe(predictableSymlink);
        expect(fs.readFileSync(sentinel, "utf8")).toBe("unchanged");
        expect(fs.existsSync(predictableSymlink)).toBe(symlinkStaged);
        expect(mocks.rmSync).toHaveBeenCalledWith(privateDirectory, {
          recursive: true,
          force: true,
        });
      } finally {
        fs.rmSync(testRoot, { recursive: true, force: true });
      }
    },
  );

  it("shapes the Windows installer with a bare pin and explicit PowerShell argv", () => {
    const installer = hostOs("windows").bunInstaller("1.4.0", "C:/Temp/docks-kit-bun-private");

    expect(installer.scriptPath).toBe("C:/Temp/docks-kit-bun-private/install.ps1");
    expect(installer.download.command).toBe("curl");
    expect(installer.download.args).toEqual([
      "-fsSL",
      "https://bun.sh/install.ps1",
      "-o",
      "C:/Temp/docks-kit-bun-private/install.ps1",
    ]);
    expect(installer.run.command).toBe("powershell.exe");
    expect(installer.run.args).toEqual([
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      "C:/Temp/docks-kit-bun-private/install.ps1",
      "-Version",
      "1.4.0",
    ]);
  });

  it("reports transport diagnostics when the Bun installer download fails", async () => {
    const test = rig("linux", { curl: true, installed: false });
    processRun.mockResolvedValueOnce({
      exitCode: 22,
      stdout: "",
      stderr: "curl: (22) server returned 503",
    });

    expect(await run(bunBootstrap(test.ctx, test.services))).toEqual({
      kind: "deferred",
      reason: "download-failed",
    });
    expect(processRun).toHaveBeenCalledTimes(1);
    expect(test.lines.join("")).toContain(
      "Bun installer download failed (curl: (22) server returned 503)",
    );
  });

  it("reports installer diagnostics when Bash rejects the downloaded installer", async () => {
    const test = rig("linux", { curl: true, installed: false });
    processRun
      .mockResolvedValueOnce({ exitCode: 0, stdout: "", stderr: "" })
      .mockResolvedValueOnce({
        error: undefined,
        exitCode: 2,
        stdout: "",
        stderr: "install: unsupported platform",
      });

    expect(await run(bunBootstrap(test.ctx, test.services))).toEqual({
      kind: "deferred",
      reason: "installer-failed",
    });
    expect(test.lines.join("")).toContain("Bun installer failed (install: unsupported platform)");
  });

  it("returns install-failed after a successful download that produces no Bun", async () => {
    const test = rig("linux", { curl: true, installed: false });
    expect(await run(bunBootstrap(test.ctx, test.services))).toEqual({
      kind: "deferred",
      reason: "install-failed",
    });
    expect(mocks.rmSync).toHaveBeenCalledTimes(1);
    expect(test.lines.join("")).toContain("Bun install failed");
  });

  it("fails with the installer folder error in place of the installer outcome when the folder cannot be deleted", async () => {
    const test = rig("linux", { curl: true, installed: false });
    processRun.mockResolvedValueOnce({
      exitCode: 22,
      stdout: "",
      stderr: "curl: (22) server returned 503",
    });
    const nodeError = Object.assign(
      new Error("EACCES: permission denied, rmdir '/tmp/docks-kit-bun-private'"),
      { code: "EACCES" },
    );
    mocks.rmSync.mockImplementationOnce(() => {
      throw nodeError;
    });

    const failed = await run(Effect.flip(bunBootstrap(test.ctx, test.services)));
    expect(failed._tag).toBe("BunInstallFolderFailed");
    expect(failed.message).toBe(nodeError.message);
    expect(engineFailureDetail(Cause.fail(failed))).toBe(nodeError.message);
    expect(test.lines.join("")).not.toContain("Bun installer download failed");
    // A later call of the same run gets the same failure and installs nothing.
    expect(await run(Effect.flip(bunBootstrap(test.ctx, test.services)))).toBe(failed);
    expect(processRun).toHaveBeenCalledTimes(1);
  });

  it("fails with the installer folder error when the folder cannot be made, and starts no installer", async () => {
    const test = rig("linux", { curl: true, installed: false });
    const nodeError = Object.assign(
      new Error("ENOENT: no such file or directory, mkdtemp '/missing-tmp/docks-kit-bun-XXXXXX'"),
      { code: "ENOENT" },
    );
    mocks.mkdtemp.mockImplementationOnce((_prefix, callback) => callback(nodeError, ""));

    const failed = await run(Effect.flip(bunBootstrap(test.ctx, test.services)));
    expect(failed._tag).toBe("BunInstallFolderFailed");
    expect(failed.message).toBe(nodeError.message);
    expect(engineFailureDetail(Cause.fail(failed))).toBe(nodeError.message);
    expect(processRun).not.toHaveBeenCalled();
    expect(mocks.rmSync).not.toHaveBeenCalled();
  });

  it("shares one bootstrap among repeated and concurrent calls of one engine run, and none between two runs", async () => {
    const test = rig("linux", { curl: true, installed: false, pathBun: "/usr/local/bin/bun" });
    const base = test.services.deps;
    const gate = Promise.withResolvers<void>();
    let started = 0;
    const services: EngineServices = {
      ...test.services,
      deps: {
        ...base,
        // Each bootstrap starts with this lookup. It waits at the gate, so the first two calls overlap.
        path: (id) => {
          if (id === "bun") started += 1;
          return Effect.andThen(
            Effect.promise(() => gate.promise),
            base.path(id),
          );
        },
      },
    };
    const ready = { kind: "ready", executable: "/usr/local/bin/bun" };

    // The third task opens the gate after the first two started.
    const overlapping = await run(
      Effect.all(
        [
          bunBootstrap(test.ctx, services),
          bunBootstrap(test.ctx, services),
          Effect.sync(() => gate.resolve()),
        ],
        { concurrency: "unbounded" },
      ),
    );
    expect(overlapping.slice(0, 2)).toEqual([ready, ready]);
    expect(await run(bunBootstrap(test.ctx, services))).toEqual(ready);
    expect(started).toBe(1);

    // Each engine run has its own run context, so each one bootstraps once.
    const ensureBun = {
      command: "toolchain",
      op: "ensure",
      tool: "bun",
      verbose: false,
      dryRun: false,
    } as const;
    expect(await runEngine(ensureBun, services, { hostProcess: recordingProcess })).toBe(0);
    expect(await runEngine(ensureBun, services, { hostProcess: recordingProcess })).toBe(0);
    expect(started).toBe(3);
  });

  it("stops a waiting installer on an interrupt, removes the folder, and gives the interruption to every awaiter", async () => {
    const test = rig("linux", { curl: true, installed: false });
    const child = {
      command: "bash",
      started: Deferred.makeUnsafe<void>(),
      release: Deferred.makeUnsafe<void>(),
      interrupted: false,
    };
    waitingChild = child;

    const claimer = Effect.runFork(
      bunBootstrap(test.ctx, test.services).pipe(Effect.provide(recordingProcess)),
    );
    let awaiter: typeof claimer | undefined;
    let later: typeof claimer | undefined;
    let caseError: unknown;
    try {
      const reached = await Effect.runPromise(
        Deferred.await(child.started).pipe(Effect.timeoutOption("2 seconds")),
      );
      expect(Option.isSome(reached), "fake reached").toBe(true);
      awaiter = Effect.runFork(
        bunBootstrap(test.ctx, test.services).pipe(Effect.provide(recordingProcess)),
      );
      const interrupted = await Effect.runPromise(
        Fiber.interrupt(claimer).pipe(Effect.timeoutOption("2 seconds")),
      );
      expect(Option.isSome(interrupted), "interrupt bound").toBe(true);

      expect(child.interrupted).toBe(true);
      expect(mocks.rmSync).toHaveBeenCalledTimes(1);
      for (const fiber of [claimer, awaiter]) {
        expect(await interruptedWithin(fiber), "awaiter gets the interruption").toBe(true);
      }
      // A later call of the same run gets the same interruption and starts no installer.
      later = Effect.runFork(
        bunBootstrap(test.ctx, test.services).pipe(Effect.provide(recordingProcess)),
      );
      expect(await interruptedWithin(later), "later call gets the interruption").toBe(true);
      expect(processRun).toHaveBeenCalledTimes(1);
    } catch (error) {
      caseError = error;
    }
    await settleReleased(
      child.release,
      [
        ["the interrupted bootstrap", claimer],
        ["the awaiting bootstrap", awaiter],
        ["the later bootstrap", later],
      ],
      caseError,
    );
  });

  it("stops a waiting bun --version probe on an interrupt and gives the interruption to every awaiter", async () => {
    const wait = {
      started: Deferred.makeUnsafe<void>(),
      release: Deferred.makeUnsafe<void>(),
      interrupted: false,
    };
    const test = rig("linux", { curl: true, installed: false, versionWait: wait });
    processRun.mockImplementation(async (cmd) => {
      if (cmd === "bash") test.state.pathBun = "/usr/local/bin/bun";
      return { exitCode: 0, stdout: "", stderr: "" };
    });

    const claimer = Effect.runFork(
      bunBootstrap(test.ctx, test.services).pipe(Effect.provide(recordingProcess)),
    );
    let awaiter: typeof claimer | undefined;
    let caseError: unknown;
    try {
      const reached = await Effect.runPromise(
        Deferred.await(wait.started).pipe(Effect.timeoutOption("2 seconds")),
      );
      expect(Option.isSome(reached), "fake reached").toBe(true);
      awaiter = Effect.runFork(
        bunBootstrap(test.ctx, test.services).pipe(Effect.provide(recordingProcess)),
      );
      const interrupted = await Effect.runPromise(
        Fiber.interrupt(claimer).pipe(Effect.timeoutOption("2 seconds")),
      );
      expect(Option.isSome(interrupted), "interrupt bound").toBe(true);

      expect(wait.interrupted).toBe(true);
      expect(mocks.rmSync).toHaveBeenCalledTimes(1);
      for (const fiber of [claimer, awaiter]) {
        expect(await interruptedWithin(fiber), "awaiter gets the interruption").toBe(true);
      }
    } catch (error) {
      caseError = error;
    }
    await settleReleased(
      wait.release,
      [
        ["the interrupted bootstrap", claimer],
        ["the awaiting bootstrap", awaiter],
      ],
      caseError,
    );
  });

  it("ends an interrupted waiter while the first bootstrap holds and before its failed cleanup", async () => {
    const test = rig("linux", { curl: true, installed: false });
    let curlStarted = false;
    const release = Promise.withResolvers<void>();
    processRun.mockImplementation(async (cmd) => {
      if (cmd === "curl") {
        curlStarted = true;
        await release.promise;
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    });
    const cleanupError = Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    mocks.rmSync.mockImplementationOnce(() => {
      throw cleanupError;
    });
    const claimer = Effect.runFork(
      bunBootstrap(test.ctx, test.services).pipe(Effect.provide(recordingProcess)),
    );
    let waiter: typeof claimer | undefined;
    let caseError: unknown;
    try {
      // Bounded, so a bootstrap that never starts curl fails here and reaches the teardown.
      await vi.waitFor(() => expect(curlStarted).toBe(true));
      waiter = Effect.runFork(
        bunBootstrap(test.ctx, test.services).pipe(Effect.provide(recordingProcess)),
      );
      Effect.runFork(Fiber.interrupt(waiter));
      // The waiter waits interruptibly, so it ends with its interruption while the first bootstrap holds.
      const settled = await Effect.runPromise(
        Fiber.await(waiter).pipe(Effect.timeoutOption("1 second")),
      );
      expect(
        Option.isSome(settled) &&
          Exit.isFailure(settled.value) &&
          Cause.hasInterruptsOnly(settled.value.cause),
      ).toBe(true);
      expect(mocks.rmSync).not.toHaveBeenCalled();
    } catch (error) {
      caseError = error;
    }
    // The teardown runs also after a failed assertion: it releases curl, then
    // settles each fiber within its own deadline before the next case starts.
    release.resolve();
    const late: Array<string> = [];
    if (waiter !== undefined) {
      const interrupted = await Effect.runPromise(
        Fiber.interrupt(waiter).pipe(Effect.timeoutOption("2 seconds")),
      );
      if (Option.isNone(interrupted)) late.push("the interrupted waiter");
    }
    const claimed = await Effect.runPromise(
      Fiber.await(claimer).pipe(Effect.timeoutOption("2 seconds")),
    );
    if (Option.isNone(claimed)) late.push("the first bootstrap");
    if (late.length > 0) {
      throw new Error(`${late.join(" and ")} did not settle by the teardown deadline`, {
        cause: caseError,
      });
    }
    if (caseError !== undefined) throw caseError;
    // The exit from the bounded wait: the first bootstrap fails on its cleanup.
    const failed = await Effect.runPromise(Effect.flip(Option.getOrThrow(claimed)));
    expect(failed._tag).toBe("BunInstallFolderFailed");
  });
});
