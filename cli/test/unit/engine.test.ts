import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Effect, FileSystem, Layer } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as EngineNativeModule from "../../src/engine-native";

const mocks = vi.hoisted(() => ({ runEngineNative: vi.fn() }));

vi.mock("../../src/engine-native", () => ({ runEngineNative: mocks.runEngineNative }));

import { engine } from "../../src/engine";
import { HostProcess } from "../../src/engine-native/exec";
import { failureText } from "../../src/engine-native/errorText";
import { LoggerWriteFailed } from "../../src/engine-native/logger";
import {
  makeDependencyManager,
  makeEngineServices,
  makePlatform,
} from "../../src/engine-native/services";
import { engineServicesLayer, EngineServicesLive } from "../../src/services";

beforeEach(() => {
  mocks.runEngineNative.mockReset();
  vi.stubEnv("DOCKS_KIT_HOME", "");
  vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  vi.spyOn(process, "arch", "get").mockReturnValue("x64");
  vi.spyOn(process, "exit").mockImplementation((code) => {
    throw new Error(`exit ${String(code)}`);
  });
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

type EngineOperation = EngineNativeModule.EngineOperation;

const SYNC: EngineOperation = { command: "sync", dryRun: false, verbose: false };
const TOOLCHAIN_CHECK: EngineOperation = { command: "toolchain", op: "check", verbose: false };

const runEngine = (operation: EngineOperation) =>
  Effect.runPromise(
    Effect.provide(engine(operation), Layer.mergeAll(BunServices.layer, EngineServicesLive)),
  );

describe("supported host boundary", () => {
  it.each([
    ["linux", "x64"],
    ["linux", "arm64"],
    ["darwin", "arm64"],
    ["win32", "x64"],
  ] as const)(
    "admits %s/%s and exits with the native engine's failure code",
    async (platform, arch) => {
      vi.spyOn(process, "platform", "get").mockReturnValue(platform);
      vi.spyOn(process, "arch", "get").mockReturnValue(arch);
      mocks.runEngineNative.mockReturnValue(Effect.succeed(37));

      await expect(runEngine(TOOLCHAIN_CHECK)).rejects.toThrow("exit 37");
      expect(console.error).not.toHaveBeenCalled();
    },
  );
});

describe("unsupported host boundary", () => {
  it.each([
    ["darwin", "x64"],
    ["win32", "arm64"],
    ["freebsd", "arm64"],
    ["linux", "ia32"],
    ["win32", "ia32"],
  ] as const)("rejects unsupported %s/%s hosts", async (platform, arch) => {
    vi.spyOn(process, "platform", "get").mockReturnValue(platform);
    vi.spyOn(process, "arch", "get").mockReturnValue(arch);

    await expect(runEngine(TOOLCHAIN_CHECK)).rejects.toThrow("exit 2");
    expect(console.error).toHaveBeenCalledWith(
      `unsupported host ${platform}/${arch}; docks-kit supports Linux on x64 and arm64, macOS on arm64, and Windows on x64`,
    );
    expect(mocks.runEngineNative).not.toHaveBeenCalled();
  });
});

describe("EngineNative Effect seam", () => {
  beforeEach(() => {
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    vi.spyOn(process, "arch", "get").mockReturnValue("x64");
  });

  it.each([
    [SYNC, "sync"],
    [{ command: "sync", dryRun: true, verbose: true }, "sync --dry-run --verbose"],
    [TOOLCHAIN_CHECK, "toolchain check"],
    [{ command: "toolchain", op: "check", verbose: true }, "toolchain check --verbose"],
    [
      { command: "toolchain", op: "ensure", tool: "bun", verbose: false, dryRun: false },
      "toolchain ensure bun",
    ],
    [
      { command: "toolchain", op: "ensure", tool: "bun", verbose: true, dryRun: true },
      "toolchain ensure bun --verbose --dry-run",
    ],
    [{ command: "toolchain", op: "outdated", refresh: false }, "toolchain outdated"],
    [{ command: "toolchain", op: "outdated", refresh: true }, "toolchain outdated --refresh"],
  ] as const satisfies ReadonlyArray<readonly [EngineOperation, string]>)(
    "maps a failed EngineNative step to a user-facing CLI failure that names %j as '%s'",
    async (operation, words) => {
      mocks.runEngineNative.mockReturnValue(
        Effect.fail(
          new LoggerWriteFailed({
            message: "native engine failed",
            cause: new Error("native engine failed"),
          }),
        ),
      );

      await expect(runEngine(operation)).rejects.toMatchObject({
        _tag: "UserError",
        message: `engine operation '${words}' failed: native engine failed`,
      });
    },
  );

  it("prints the message that a bridged step captured, without reading its cause again", async () => {
    // A message getter that answers once and then throws.
    let reads = 0;
    const cause = new Error("unused");
    Object.defineProperty(cause, "message", {
      get: () => {
        reads += 1;
        if (reads > 1) throw new Error("message read twice");
        return "plugin pass failed";
      },
    });
    mocks.runEngineNative.mockReturnValue(
      // A failing Effect pass that keeps the message that it captured once.
      Effect.failSync(() => new LoggerWriteFailed({ message: failureText(cause), cause })).pipe(
        Effect.as(0),
      ),
    );

    await expect(runEngine(SYNC)).rejects.toMatchObject({
      _tag: "UserError",
      message: "engine operation 'sync' failed: plugin pass failed",
    });
  });

  it("maps a defect of the run, such as a stream write error, to the same CLI failure", async () => {
    mocks.runEngineNative.mockReturnValue(Effect.die(new Error("write EIO")));

    await expect(runEngine(SYNC)).rejects.toMatchObject({
      _tag: "UserError",
      message: "engine operation 'sync' failed: write EIO",
    });
  });

  it("prints the Node error message of a failed file operation, as the bridged pass did", async () => {
    const owned = mkdtempSync(join(tmpdir(), "docks-kit-engine-test-"));
    try {
      const missing = join(owned, "AGENTS.md");
      mocks.runEngineNative.mockReturnValue(
        Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readFile(missing)).pipe(Effect.as(0)),
      );

      await expect(runEngine(SYNC)).rejects.toMatchObject({
        _tag: "UserError",
        message: `engine operation 'sync' failed: ENOENT: no such file or directory, open '${missing}'`,
      });
    } finally {
      rmSync(owned, { recursive: true, force: true });
    }
  });

  it("reports an unknown cause when the native engine fails silently", async () => {
    mocks.runEngineNative.mockReturnValue(Effect.die(new Error("")));

    await expect(runEngine(SYNC)).rejects.toMatchObject({
      _tag: "UserError",
      message: "engine operation 'sync' failed: unknown error",
    });
  });

  it("prints the verbose-only output of a dry run only with the verbose flag", async () => {
    const actual = await vi.importActual<typeof EngineNativeModule>("../../src/engine-native");
    mocks.runEngineNative.mockImplementation(actual.runEngineNative);
    const home = mkdtempSync(join(tmpdir(), "engine-public-"));
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    for (const key of [
      "PI_CODING_AGENT_DIR",
      "PI_CONFIG_DIR",
      "OMP_PROFILE",
      "PI_PROFILE",
      "XDG_DATA_HOME",
    ]) {
      vi.stubEnv(key, undefined);
    }
    const advice = "Restart omp to load any refreshed plugins, skills, or tools.\n";
    const platform = makePlatform("linux");
    const dryRun = async (verbose: boolean): Promise<Array<string>> => {
      const stdout: Array<string> = [];
      const services = {
        ...makeEngineServices({
          sinks: { stdout: (chunk) => void stdout.push(chunk), stderr: () => {} },
        }),
        platform,
        deps: makeDependencyManager(platform, {
          commandExists: (name) => name === "bun",
          capture: () => Effect.succeed(""),
          which: (name) => (name === "bun" ? "/opt/stub/bin/bun" : ""),
        }),
      };
      await Effect.runPromise(
        Effect.provide(
          engine({ command: "sync", dryRun: true, verbose }),
          Layer.mergeAll(BunServices.layer, HostProcess.layer, engineServicesLayer(services)),
        ),
      );
      return stdout;
    };

    try {
      expect(await dryRun(false)).not.toContain(advice);
      // The same line is the verbose-only output that the flag selects.
      expect(await dryRun(true)).toContain(advice);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
