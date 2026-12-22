/**
 * A failed omp pipeline (plan #294): the run prints the `--- Failures ---`
 * ledger of the failures recorded before the failure, prints no summary, and
 * fails. When a cleanup step then throws, such as the ledger write or the
 * terminal release, the seams report that later error, as `finally` did.
 * The test injects a typed failure of the plugin pass: a mock of
 * `syncPlugins` fails with `ProcessStopFailed`. The ledger, the summary, and
 * the cleanup are those of the real pipeline.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Cause, Effect, Exit } from "effect";
import { PlatformError } from "effect/PlatformError";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Ctx, EngineFailure } from "../../src/engine-native";
import { ProcessStopFailed } from "../../src/engine-native/exec";
import type { LoggerWriteFailed } from "../../src/engine-native/logger";
import type * as OmpPluginsModule from "../../src/engine-native/ompPlugins";

const mocks = vi.hoisted(() => ({
  syncPlugins:
    vi.fn<(ctx: Ctx) => Effect.Effect<number | undefined, ProcessStopFailed | LoggerWriteFailed>>(),
}));

vi.mock("../../src/engine-native/ompPlugins", async (importOriginal) => ({
  ...(await importOriginal<typeof OmpPluginsModule>()),
  syncPlugins: mocks.syncPlugins,
}));
vi.mock("../../src/engine-native/bun", async () => {
  // The hoisted factory runs before the static imports of this file.
  const effect = await import("effect");
  return { bunBootstrap: () => effect.Effect.succeed({ kind: "ready", executable: "bun" }) };
});

import { engineFailureDetail } from "../../src/engine";
import { runEngineNative } from "../../src/engine-native";
import { recordFailure } from "../../src/engine-native/engineCtx";
import { errnoCode } from "../../src/engine-native/errorText";
import { nodeError } from "../../src/engine-native/fileText";
import { makeEngineServices } from "../../src/engine-native/services";
import { engineLayer } from "../lib/engineRun";
import { OMP_PATH_ENV_KEYS } from "../../src/engine-native/ompPaths";

const ENV_KEYS = ["HOME", "USERPROFILE", "DOCKS_KIT_HOME", ...OMP_PATH_ENV_KEYS] as const;

let home = "";
let previous = new Map<string, string | undefined>();

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "sync-pipeline-failure-"));
  previous = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  // engineHome reads USERPROFILE on win32, so both keys point at the temp home.
  process.env["HOME"] = home;
  process.env["USERPROFILE"] = home;
  mocks.syncPlugins.mockReset();
});

afterEach(() => {
  for (const [key, value] of previous) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(home, { recursive: true, force: true });
});

const LEDGER_ENTRY = "omp plugin link failed";
const PASS_FAILURE = new Error("plugin pass broke");
/** The step of the injected failure; the mock names it, so no assertion reads it. */
const INJECTED_STEP = "injected plugin pass failure";

/** The plugin pass after it recorded `ledger` (when given): it fails with a typed failure. */
const failingPluginPass = (ctx: Ctx, ledger?: string) =>
  Effect.suspend(() => {
    const failed = Effect.fail(
      new ProcessStopFailed({
        command: INJECTED_STEP,
        message: PASS_FAILURE.message,
        cause: PASS_FAILURE,
      }),
    );
    return ledger === undefined ? failed : Effect.andThen(recordFailure(ctx, ledger), failed);
  });

/** Run a dry-run sync with the logger sinks of `options` and return its exit. */
function failedSync(options: Parameters<typeof makeEngineServices>[0]) {
  return Effect.runPromiseExit(
    runEngineNative({ command: "sync", dryRun: true, verbose: false }).pipe(
      Effect.provide(engineLayer(makeEngineServices(options))),
    ),
  );
}

describe("a failed omp pipeline", () => {
  it("prints the ledger recorded before the failure, no summary, and fails", async () => {
    const stdout: Array<string> = [];
    mocks.syncPlugins.mockImplementation((ctx) => failingPluginPass(ctx, LEDGER_ENTRY));

    const exit = await failedSync({
      sinks: { stdout: (chunk) => void stdout.push(chunk), stderr: () => {} },
    });

    expect(stdout).toContain("--- Failures ---\n");
    expect(stdout).toContain(`- ${LEDGER_ENTRY}\n`);
    expect(stdout).not.toContain("--- Sync complete ---\n");
    expect(Exit.isFailure(exit) && exit.cause.reasons).toEqual([
      expect.objectContaining({ _tag: "Fail" }),
    ]);
    expect(Exit.isFailure(exit) && engineFailureDetail(exit.cause)).toBe("plugin pass broke");
  });

  it("reports a ledger write error that follows the failure", async () => {
    const writeFailure = new Error("ledger write failed");
    mocks.syncPlugins.mockImplementation((ctx) => failingPluginPass(ctx, LEDGER_ENTRY));

    const exit = await failedSync({
      sinks: {
        stdout: (chunk) => {
          if (chunk === "--- Failures ---\n") throw writeFailure;
        },
        stderr: () => {},
      },
    });

    expect(Exit.isFailure(exit) && engineFailureDetail(exit.cause)).toBe("ledger write failed");
  });

  it("reports a terminal release error that follows the failure", async () => {
    const releaseFailure = new Error("progress closed");
    const agentDir = join(home, ".omp", "agent");
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(agentDir, "config.yml"), "[unterminated\n");
    let failErase = false;

    const exit = await failedSync({
      sinks: {
        stdout: () => {},
        stderr: () => {},
        progress: (chunk) => {
          if (chunk.includes("Syncing omp...")) {
            failErase = true;
            return;
          }
          if (failErase && chunk === "\r\x1b[2K") throw releaseFailure;
        },
      },
    });

    expect(Exit.isFailure(exit) && engineFailureDetail(exit.cause)).toBe("progress closed");
  });

  it("fails the run with a ledger write error that a stream callback reports after the failure", async () => {
    const callbackFailure = new Error("ledger write EIO");
    // The callback runs after the write call returned, as a stream reports a late error.
    const stdout = {
      write: (chunk: string, callback?: (error?: Error | null) => void) => {
        queueMicrotask(() => callback?.(chunk === "--- Failures ---\n" ? callbackFailure : null));
        return true;
      },
    };
    mocks.syncPlugins.mockImplementation((ctx) => failingPluginPass(ctx, LEDGER_ENTRY));

    const exit = await failedSync({ sinks: { stdout, stderr: () => {} } });

    expect(Exit.isFailure(exit) && exit.cause.reasons.at(-1)).toMatchObject({
      error: { _tag: "LoggerWriteFailed", message: "ledger write EIO" },
    });
    expect(Exit.isFailure(exit) && engineFailureDetail(exit.cause)).toBe("ledger write EIO");
  });
});

function runSync(dryRun: boolean, options: Parameters<typeof makeEngineServices>[0]) {
  return Effect.runPromiseExit(
    runEngineNative({ command: "sync", dryRun, verbose: false }).pipe(
      Effect.provide(engineLayer(makeEngineServices(options))),
    ),
  );
}

function expectSyncFailure(
  exit: Exit.Exit<number, EngineFailure>,
  stdout: ReadonlyArray<string>,
  kind: "enotdir" | "lock-eexist",
) {
  expect(Exit.isFailure(exit)).toBe(true);
  if (!Exit.isFailure(exit)) return;
  const failure = exit.cause.reasons.find(Cause.isFailReason);
  if (kind === "enotdir") {
    expect(failure?.error).toBeInstanceOf(PlatformError);
    if (failure?.error instanceof PlatformError) {
      expect(failure.error.reason._tag).toBe("BadResource");
      expect(errnoCode(nodeError(failure.error))).toBe("ENOTDIR");
    }
    expect(engineFailureDetail(exit.cause)).toContain("ENOTDIR");
  } else {
    expect(failure?.error).toMatchObject({ _tag: "LockAcquireError" });
    expect(engineFailureDetail(exit.cause)).toContain("EEXIST");
  }
  expect(stdout.join("")).not.toContain("Sync complete");
  expect(mocks.syncPlugins).not.toHaveBeenCalled();
}

describe.skipIf(process.platform === "win32")("sync ENOTDIR failures", () => {
  it.each([
    ["dry-run", true, "enotdir"],
    ["apply", false, "lock-eexist"],
  ] as const)(
    "fails during %s when ~/.omp/agent is a regular file",
    async (_mode, dryRun, kind) => {
      const ompRoot = join(home, ".omp");
      mkdirSync(ompRoot, { recursive: true });
      const agentFile = join(ompRoot, "agent");
      writeFileSync(agentFile, "not a directory\n");
      const stdout: Array<string> = [];

      const exit = await runSync(dryRun, {
        sinks: { stdout: (chunk) => void stdout.push(chunk), stderr: () => {} },
      });

      expectSyncFailure(exit, stdout, kind);
      expect(readFileSync(agentFile, "utf8")).toBe("not a directory\n");
      const entries = readdirSync(ompRoot);
      expect(
        dryRun ? entries : entries.filter((name) => name !== ".docks-kit-sync-lock.db"),
      ).toEqual(["agent"]);
    },
  );

  it.each([
    ["dry-run", true, "enotdir"],
    ["apply", false, "lock-eexist"],
  ] as const)(
    "fails during %s when PI_CODING_AGENT_DIR is a regular file",
    async (_mode, dryRun, kind) => {
      const agentFile = join(home, "agent-file");
      writeFileSync(agentFile, "not a directory\n");
      process.env["PI_CODING_AGENT_DIR"] = agentFile;
      const stdout: Array<string> = [];

      const exit = await runSync(dryRun, {
        sinks: { stdout: (chunk) => void stdout.push(chunk), stderr: () => {} },
      });

      expectSyncFailure(exit, stdout, kind);
      expect(readFileSync(agentFile, "utf8")).toBe("not a directory\n");
      expect(existsSync(join(home, ".omp", "agent"))).toBe(false);
    },
  );

  it.each([
    ["dry-run", true],
    ["apply", false],
  ] as const)(
    "fails with ENOTDIR during %s when config.yml symlinks through a regular file",
    async (_mode, dryRun) => {
      const agentDir = join(home, ".omp", "agent");
      mkdirSync(agentDir, { recursive: true });
      const blocker = join(home, "blocker");
      writeFileSync(blocker, "not a directory\n");
      symlinkSync(join(blocker, "config.yml"), join(agentDir, "config.yml"));
      const stdout: Array<string> = [];

      const exit = await runSync(dryRun, {
        sinks: { stdout: (chunk) => void stdout.push(chunk), stderr: () => {} },
      });

      expectSyncFailure(exit, stdout, "enotdir");
      const entries = readdirSync(agentDir);
      if (dryRun) {
        expect(entries).toEqual(["config.yml"]);
      } else {
        expect(entries.filter((name) => name !== ".docks-kit-sync-lock.db")).toEqual([
          "config.yml",
        ]);
      }
      for (const sibling of ["AGENTS.md", "mcp.json", "models.yml", "config.yml.bak"]) {
        expect(existsSync(join(agentDir, sibling))).toBe(false);
      }
    },
  );
});
