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
  vi.stubEnv("DOCKS_KIT_ENGINE", "");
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

const runEngine = (args: ReadonlyArray<string>) =>
  Effect.runPromise(
    Effect.provide(engine(args), Layer.mergeAll(BunServices.layer, EngineServicesLive)),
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

      await expect(runEngine(["toolchain"])).rejects.toThrow("exit 37");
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

    await expect(runEngine(["toolchain"])).rejects.toThrow("exit 2");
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

  it("rejects a removed Bash engine before running the native engine", async () => {
    vi.stubEnv("DOCKS_KIT_ENGINE", "bash");

    await expect(runEngine(["toolchain"])).rejects.toThrow("exit 2");
    expect(console.error).toHaveBeenCalledWith(
      "bash engine removed — recover at tag bash-engine-final",
    );
    expect(mocks.runEngineNative).not.toHaveBeenCalled();
  });

  it("maps a failed EngineNative step to a user-facing CLI failure with the original message", async () => {
    mocks.runEngineNative.mockReturnValue(
      Effect.fail(
        new LoggerWriteFailed({
          message: "native engine failed",
          cause: new Error("native engine failed"),
        }),
      ),
    );

    await expect(runEngine(["toolchain"])).rejects.toMatchObject({
      _tag: "UserError",
      message: "engine operation 'toolchain' failed: native engine failed",
    });
  });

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

    await expect(runEngine(["sync"])).rejects.toMatchObject({
      _tag: "UserError",
      message: "engine operation 'sync' failed: plugin pass failed",
    });
  });

  it("maps a defect of the run, such as a stream write error, to the same CLI failure", async () => {
    mocks.runEngineNative.mockReturnValue(Effect.die(new Error("write EIO")));

    await expect(runEngine(["sync"])).rejects.toMatchObject({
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

      await expect(runEngine(["sync"])).rejects.toMatchObject({
        _tag: "UserError",
        message: `engine operation 'sync' failed: ENOENT: no such file or directory, open '${missing}'`,
      });
    } finally {
      rmSync(owned, { recursive: true, force: true });
    }
  });

  it("reports the default operation and unknown cause when the native engine fails silently", async () => {
    mocks.runEngineNative.mockReturnValue(Effect.die(new Error("")));

    await expect(runEngine([])).rejects.toMatchObject({
      _tag: "UserError",
      message: "engine operation 'default' failed: unknown error",
    });
  });

  it("runs the public engine with env globals disabled", async () => {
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
    // The raw channel reads DOCKS_KIT_VERBOSE; the public seam must ignore it.
    vi.stubEnv("DOCKS_KIT_VERBOSE", "1");
    const advice = "Restart omp to load any refreshed plugins, skills, or tools.\n";
    const platform = makePlatform("linux");
    const dryRun = async (args: ReadonlyArray<string>): Promise<Array<string>> => {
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
          engine(args),
          Layer.mergeAll(BunServices.layer, HostProcess.layer, engineServicesLayer(services)),
        ),
      );
      return stdout;
    };

    try {
      expect(await dryRun(["sync", "--dry-run"])).not.toContain(advice);
      // The same line is the verbose-only output that the flag selects.
      expect(await dryRun(["sync", "--dry-run", "--verbose"])).toContain(advice);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
