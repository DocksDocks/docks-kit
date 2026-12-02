/**
 * A failed omp pipeline (plan #294): the run prints the `--- Failures ---`
 * ledger of the failures recorded before the failure, prints no summary, and
 * fails. When a cleanup step then throws, such as the ledger write or the
 * terminal release, the seams report that later error, as `finally` did.
 * The plugin pass is an Effect; its failure here is the bridged `omp` child
 * that rejects (`ompChild.ts spawnOmp`).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Exit } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Ctx } from "../../src/engine-native";
import type { LegacyStepFailed } from "../../src/engine-native/bridge";
import type * as OmpPluginsModule from "../../src/engine-native/ompPlugins";

const mocks = vi.hoisted(() => ({
  syncPlugins: vi.fn<(ctx: Ctx) => Effect.Effect<number | undefined, LegacyStepFailed>>(),
}));

vi.mock("../../src/engine-native/ompPlugins", async (importOriginal) => ({
  ...(await importOriginal<typeof OmpPluginsModule>()),
  syncPlugins: mocks.syncPlugins,
}));
vi.mock("../../src/engine-native/bun", () => ({
  bunBootstrap: async () => ({ kind: "ready", executable: "bun" }),
}));

import { engineFailureDetail } from "../../src/engine";
import { runEngineNative } from "../../src/engine-native";
import { bridgePromise } from "../../src/engine-native/bridge";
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
/** The step of the bridged `omp` child that the failing plugin pass starts. */
const OMP_CHILD = "omp plugin list --json";

/** The plugin pass after it recorded `ledger` (when given): its `omp` child rejects. */
const failingPluginPass = (ctx: Ctx, ledger?: string) =>
  Effect.suspend(() => {
    if (ledger !== undefined) recordFailure(ctx, ledger);
    return bridgePromise(OMP_CHILD, () => Promise.reject(PASS_FAILURE));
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
      expect.objectContaining({
        _tag: "Fail",
        error: expect.objectContaining({ _tag: "LegacyStepFailed", step: OMP_CHILD }),
      }),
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
      Effect.suspend(() => {
        // Draw a progress line, so the release erases it, then fail the pass.
        ctx.terminalLease?.update("Syncing omp plugins...");
        failErase = true;
        return failingPluginPass(ctx);
      }),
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
});
