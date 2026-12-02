/**
 * A failed omp pipeline (plan #294): the run prints the `--- Failures ---`
 * ledger of the failures recorded before the failure, prints no summary, and
 * fails. When a cleanup step then throws, such as the ledger write or the
 * terminal release, the seams report that later error, as `finally` did.
 * The test injects a typed failure of the plugin pass: a mock of
 * `syncPlugins` fails with `ProcessStopFailed`. The ledger, the summary, and
 * the cleanup are those of the real pipeline.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Exit } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Ctx } from "../../src/engine-native";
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
import { recordFailure } from "../../src/engine-native/failures";
import { makeEngineServices } from "../../src/engine-native/services";
import { engineLayer } from "../lib/engineRun";

const ENV_KEYS = [
  "HOME",
  "USERPROFILE",
  "DOCKS_KIT_HOME",
  "DRY_RUN",
  "DOCKS_KIT_VERBOSE",
  "PI_CODING_AGENT_DIR",
  "OMP_PROFILE",
  "PI_PROFILE",
  "PI_CONFIG_DIR",
  "XDG_DATA_HOME",
] as const;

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
    runEngineNative(["sync", "--dry-run"]).pipe(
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
    let failErase = false;
    mocks.syncPlugins.mockImplementation((ctx) =>
      // Draw a progress line, so the release erases it, then fail the pass.
      (ctx.terminalLease?.update("Syncing omp plugins...") ?? Effect.void).pipe(
        Effect.andThen(
          Effect.sync(() => {
            failErase = true;
          }),
        ),
        Effect.andThen(failingPluginPass(ctx)),
      ),
    );

    const exit = await failedSync({
      sinks: {
        stdout: () => {},
        stderr: () => {},
        progress: (chunk) => {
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
