import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BunServices } from "@effect/platform-bun";
import { Deferred, Effect, Layer } from "effect";
import * as childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { windowsBunPath } from "../../src/update/bunSnapshot";
import { updateCheckout as checkoutUpdate } from "../../src/update/checkout";
import { updatePackage as packageUpdate } from "../../src/update/package";
import {
  packageManagerForHome,
  packageUpdateResult,
  resolveGlobalPackageHome,
  samePackageHome,
} from "../../src/update/packageManager";
import { VERSION_PROBE_LIMIT_MS } from "../../src/engine-native/deps";
import {
  HostArgumentRefused,
  HostProcess,
  liveHostProcess,
  type ProcessOptions,
  type ProcessResult,
} from "../../src/engine-native/exec";
import { hostOs } from "../../src/engine-native/os";
import * as os from "../../src/engine-native/os";
import type { Ctx } from "../../src/engine-native";
import {
  EngineContext,
  type BunBootstrapFailure,
  type BunRuntimeState,
} from "../../src/engine-native/engineCtx";
import { ompSync, ompWriteFolders } from "../../src/engine-native/ompSync";
import {
  makeDependencyManager,
  makeEngineServices,
  makePlatform,
} from "../../src/engine-native/services";
import {
  chmodSync,
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, win32 } from "node:path";
import { OMP_PATH_ENV_KEYS } from "../../src/engine-native/ompPaths";
import { BUN_RUNTIME } from "../lib/cliEntry";
import { SPAWN_TIMEOUT_MS } from "../lib/spawnTimeout";

const updateCheckout = (home: string, skipSync: boolean) =>
  checkoutUpdate(home, skipSync).pipe(Effect.provide(BunServices.layer));

const updatePackage = (home: string, skipSync: boolean) =>
  packageUpdate(home, skipSync).pipe(Effect.provide(BunServices.layer));

const spawnCalls: Array<{
  command: string;
  args: Array<string>;
  options: Record<string, unknown>;
}> = [];

const fsWriteHook = vi.hoisted(
  (): {
    onFdWrite?: (fd: number, data: unknown, write: typeof writeFileSync) => void;
  } => ({}),
);
vi.mock("node:fs", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs")>();
  return {
    ...original,
    writeFileSync: ((
      file: Parameters<typeof writeFileSync>[0],
      data: Parameters<typeof writeFileSync>[1],
      options?: Parameters<typeof writeFileSync>[2],
    ) => {
      if (typeof file === "number" && fsWriteHook.onFdWrite !== undefined) {
        fsWriteHook.onFdWrite(file, data, original.writeFileSync);
        return;
      }
      if (options === undefined) original.writeFileSync(file, data);
      else original.writeFileSync(file, data, options);
    }) as typeof writeFileSync,
  };
});

/**
 * `spawn` records each call while `recordSpawns` is set, and gives a child
 * that exits 0 at once; else it starts the real child.
 */
const spawnRecorder = vi.hoisted(() => ({ recordSpawns: false }));
vi.mock("node:child_process", async (importOriginal) => {
  const original = await importOriginal<typeof childProcess>();
  return {
    ...original,
    spawn: (command: string, args: Array<string>, options: Record<string, unknown>) => {
      if (!spawnRecorder.recordSpawns) return original.spawn(command, args, options);
      spawnCalls.push({ command, args, options });
      const child = Object.assign(new EventEmitter(), {
        pid: 1,
        stdin: null,
        stdout: null,
        stderr: null,
        exitCode: 0,
        signalCode: null,
      });
      process.nextTick(() => {
        child.emit("exit", 0, null);
        child.emit("close", 0, null);
      });
      return child;
    },
  };
});

/** `resolveGlobalPackageHome` with a synchronous capture function. */
const resolveHome = (
  manager: "npm" | "bun",
  capture: (
    command: string,
    args: ReadonlyArray<string>,
  ) => { readonly status: number | null; readonly stdout: string; readonly error?: Error },
) =>
  Effect.runSync(
    resolveGlobalPackageHome(manager, (command, args) => Effect.sync(() => capture(command, args))),
  );

describe("package update target", () => {
  it("resolves the npm global package root that the selected manager writes", () => {
    const capture = (command: string, args: ReadonlyArray<string>) => {
      expect(command).toBe("npm");
      expect(args).toEqual(["root", "-g"]);
      return { status: 0, stdout: "C:\\new-prefix\\lib\\node_modules\n" };
    };

    expect(resolveHome("npm", capture)).toEqual({
      ok: true,
      home: "C:\\new-prefix\\lib\\node_modules/docks-kit",
    });
  });

  it("resolves the Bun global package root that the selected manager reports", () => {
    const capture = (command: string, args: ReadonlyArray<string>) => {
      expect(command).toBe("bun");
      expect(args).toEqual(["pm", "-g", "ls"]);
      return {
        status: 0,
        stdout: "C:\\new-bun\\install\\global node_modules (1)\n└── docks-kit@0.15.1\n",
      };
    };

    expect(resolveHome("bun", capture)).toEqual({
      ok: true,
      home: "C:\\new-bun\\install\\global/node_modules/docks-kit",
    });
  });

  it("resolves the Bun 1.4.2 global package root with an installed-count annotation", () => {
    const capture = () => ({
      status: 0,
      stdout:
        "/home/u/.bun/install/global node_modules (64 installed)\n├── bun@1.3.14\n└── docks-kit@0.16.3\n",
    });

    expect(resolveHome("bun", capture)).toEqual({
      ok: true,
      home: "/home/u/.bun/install/global/node_modules/docks-kit",
    });
  });

  it("resolves the Bun global package root without an annotation", () => {
    const capture = () => ({
      status: 0,
      stdout: "/home/u/.bun/install/global node_modules\n└── docks-kit@0.16.3\n",
    });

    expect(resolveHome("bun", capture)).toEqual({
      ok: true,
      home: "/home/u/.bun/install/global/node_modules/docks-kit",
    });
  });

  it("rejects Bun output without a global package root header", () => {
    const capture = () => ({
      status: 0,
      stdout:
        "/home/u/.bun/install/global node_modules unexpected text\n├── bun@1.3.14\n└── docks-kit@0.16.3\n",
    });

    expect(resolveHome("bun", capture)).toEqual({
      ok: false,
      diagnostic: "bun pm -g ls did not report its global package root",
    });
  });

  it.each([
    ["npm", ["root", "-g"]],
    ["bun", ["pm", "-g", "ls"]],
  ] as const)("reports %s global-root probe failures", (manager, args) => {
    expect(
      resolveHome(manager, (command, actualArgs) => {
        expect(command).toBe(manager);
        expect(actualArgs).toEqual(args);
        return { status: 7, stdout: "" };
      }),
    ).toEqual({
      ok: false,
      diagnostic: `${manager} ${args.join(" ")} failed: exit 7`,
    });
  });

  it("rejects an empty npm global root instead of treating it as an install directory", () => {
    expect(resolveHome("npm", () => ({ status: 0, stdout: " \n" }))).toEqual({
      ok: false,
      diagnostic: "npm root -g failed: empty output",
    });
  });

  it("reports a global-root probe that could not start", () => {
    expect(
      resolveHome("bun", () => ({
        status: null,
        stdout: "",
        error: new Error("command not found on PATH: bun"),
      })),
    ).toEqual({
      ok: false,
      diagnostic: "bun pm -g ls failed: command not found on PATH: bun",
    });
  });

  const linux = hostOs("linux");
  const windows = hostOs("windows");

  it.each([
    {
      name: "POSIX backslashes are filename characters",
      home: "/tmp/package\\.bun\\node_modules/docks-kit",
      environment: {},
      host: linux,
      manager: "npm",
    },
    {
      name: "POSIX .bun segment",
      home: "/home/u/.bun/install/global/node_modules/docks-kit",
      environment: {},
      host: linux,
      manager: "bun",
    },
    {
      name: "Windows .bun segment with backslashes",
      home: "C:\\Users\\u\\.bun\\install\\global\\node_modules\\docks-kit",
      environment: {},
      host: windows,
      manager: "bun",
    },
    {
      name: "Windows .bun segment with mixed separators",
      home: "C:\\Users\\u\\.bun\\install\\global/node_modules/docks-kit",
      environment: {},
      host: windows,
      manager: "bun",
    },
    {
      name: "Windows Bun install root",
      home: "D:\\tools\\bun\\install\\global/node_modules/docks-kit",
      environment: { BUN_INSTALL: "D:\\tools\\bun" },
      host: windows,
      manager: "bun",
    },
    {
      name: "custom global root",
      home: "/opt/custom/node_modules/docks-kit",
      environment: { BUN_INSTALL_GLOBAL_DIR: "/opt/custom" },
      host: linux,
      manager: "bun",
    },
    {
      name: "custom global root with a trailing slash",
      home: "/opt/custom/node_modules/docks-kit",
      environment: { BUN_INSTALL_GLOBAL_DIR: "/opt/custom/" },
      host: linux,
      manager: "bun",
    },
    {
      name: "Windows custom global root with different casing",
      home: "c:\\tools\\bun\\global\\node_modules\\docks-kit",
      environment: { BUN_INSTALL_GLOBAL_DIR: "C:\\Tools\\Bun\\global" },
      host: windows,
      manager: "bun",
    },
    {
      name: "custom root itself",
      home: "/opt/custom",
      environment: { BUN_INSTALL_GLOBAL_DIR: "/opt/custom/" },
      host: linux,
      manager: "bun",
    },
    {
      name: "sibling prefix is not contained",
      home: "/opt/custom2/node_modules/docks-kit",
      environment: { BUN_INSTALL_GLOBAL_DIR: "/opt/custom" },
      host: linux,
      manager: "npm",
    },
    {
      name: "POSIX root casing remains significant",
      home: "/opt/Custom/node_modules/docks-kit",
      environment: { BUN_INSTALL_GLOBAL_DIR: "/opt/custom" },
      host: linux,
      manager: "npm",
    },
    {
      name: "Windows npm global home",
      home: "C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules/docks-kit",
      environment: {},
      host: windows,
      manager: "npm",
    },
  ] as const)("classifies $name as $manager", ({ home, environment, host, manager }) => {
    expect(packageManagerForHome(home, environment, host)).toBe(manager);
  });
});

interface RecordedSpawn {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
}

const recordingProcess = (
  calls: Array<RecordedSpawn>,
  answerFor: (
    command: string,
    args: ReadonlyArray<string>,
    options?: ProcessOptions,
  ) => string | ProcessResult,
): Layer.Layer<HostProcess> =>
  Layer.succeed(
    HostProcess,
    HostProcess.of({
      run: (command, args, options) =>
        Effect.sync((): ProcessResult => {
          calls.push({ command, args: [...args] });
          const answer = answerFor(command, args, options);
          return typeof answer === "string" ? { exitCode: 0, stdout: answer, stderr: "" } : answer;
        }),
    }),
  );

const ZERO_OID = "0000000000000000000000000000000000000000";

const expectNoPrivateUpdateRefs = (
  checkout: string,
  runGit: (cwd: string, args: ReadonlyArray<string>) => string,
): void => {
  expect(runGit(checkout, ["for-each-ref", "refs/docks-kit"])).toBe("");
  const refsDir = join(checkout, ".git", "refs", "docks-kit");
  if (existsSync(refsDir)) {
    expect(readdirSync(refsDir).filter((name) => name.startsWith("update-"))).toEqual([]);
  }
};

/** A clean checkout on a branch with an upstream, already at the latest commit. */
const currentCheckoutStdout = (_command: string, args: ReadonlyArray<string>): string => {
  if (args.includes("status")) {
    return "# branch.oid 0123456789abcdef0123456789abcdef01234567\n# branch.head main\n# branch.upstream origin/main\n# branch.ab +0 -0\n";
  }
  if (args.includes("config")) {
    return args.at(-1)?.endsWith(".remote") ? "origin\n" : "refs/heads/main\n";
  }
  if (args.includes("rev-parse") && args.includes("--verify")) {
    return "0123456789abcdef0123456789abcdef01234567\n";
  }
  if (args.includes("symbolic-ref")) return "refs/heads/main\n";
  return "";
};

const roots: Array<string> = [];

afterEach(() => {
  fsWriteHook.onFdWrite = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const scratchRoot = (label: string, parent = tmpdir()): string => {
  const root = mkdtempSync(join(parent, `docks-update-${label}-`));
  roots.push(root);
  return root;
};

const kitPluginManifest = (home: string): string =>
  join(home, ".docks-kit", "omp-plugin", "package.json");

type KitPluginState = "manifest" | "folder" | "absent";

const useUserHome = (label: string, kitPlugin: KitPluginState): string => {
  const home = scratchRoot(label);
  if (kitPlugin !== "absent") {
    mkdirSync(join(home, ".docks-kit", "omp-plugin"), { recursive: true });
  }
  if (kitPlugin === "manifest") {
    writeFileSync(kitPluginManifest(home), '{ "name": "docks-kit-omp" }\n');
  }
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  return home;
};

beforeEach(() => {
  const home = useUserHome("home", "manifest");
  for (const key of OMP_PATH_ENV_KEYS) vi.stubEnv(key, undefined);
  const configRoot = `${home}/.omp`;
  const agentDir = `${configRoot}/agent`;
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(
    join(agentDir, ".docks-kit-full-sync.json"),
    JSON.stringify({
      version: 1,
      agentDir,
      configRoot,
      dataRoot: configRoot,
    }),
  );
});

/** A Bun global install whose package.json declares `bin`, with the named files present. */
const bunGlobalPackage = (
  bin: unknown,
  files: ReadonlyArray<string>,
): { readonly globalDir: string; readonly home: string } => {
  const globalDir = join(scratchRoot("package"), ".bun", "install", "global");
  const home = join(globalDir, "node_modules", "docks-kit");
  mkdirSync(home, { recursive: true });
  writeFileSync(
    join(home, "package.json"),
    `${JSON.stringify({ name: "docks-kit", version: "0.26.0", bin }, null, 2)}\n`,
  );
  for (const file of files) {
    mkdirSync(join(home, file, ".."), { recursive: true });
    writeFileSync(join(home, file), "#!/usr/bin/env bun\n");
  }
  return { globalDir, home };
};

const runPackageUpdate = async (
  installed: { readonly globalDir: string; readonly home: string },
  calls: Array<RecordedSpawn>,
  skipSync = false,
): Promise<void> =>
  Effect.runPromise(
    updatePackage(installed.home, skipSync).pipe(
      Effect.provide(
        recordingProcess(calls, (command, args) =>
          command === "bun" && args.join(" ") === "pm -g ls"
            ? `${installed.globalDir} node_modules\n`
            : "",
        ),
      ),
    ),
  );

const captureFailure = (): Array<string> => {
  const errors: Array<string> = [];
  vi.spyOn(console, "error").mockImplementation((...args: Array<unknown>) => {
    errors.push(args.map(String).join(" "));
  });
  vi.spyOn(process, "exit").mockImplementation((code) => {
    throw new Error(`process.exit(${String(code)})`);
  });
  return errors;
};

// The chained sync runs the entry of the code that the update just installed:
// a checkout's TypeScript source, or the file the installed package's `bin`
// names, so an @latest that predates the bundle still syncs.
describe("chained sync entry", () => {
  it("runs the TypeScript source for a checkout update", async () => {
    const home = scratchRoot("checkout");
    const calls: Array<RecordedSpawn> = [];
    await Effect.runPromise(
      updateCheckout(home, false).pipe(
        Effect.provide(recordingProcess(calls, currentCheckoutStdout)),
      ),
    );
    expect(calls.at(-1)).toEqual({
      command: process.execPath,
      args: [join(home, "cli", "src", "main.ts"), "sync"],
    });
  });

  it("runs the source for a checkout that holds a stale bundle", async () => {
    const home = scratchRoot("stale");
    mkdirSync(join(home, "cli", "src"), { recursive: true });
    mkdirSync(join(home, "cli", "dist"), { recursive: true });
    writeFileSync(join(home, "cli", "src", "main.ts"), "");
    writeFileSync(join(home, "cli", "dist", "docks-kit.js"), "#!/usr/bin/env bun\n");
    const calls: Array<RecordedSpawn> = [];
    await Effect.runPromise(
      updateCheckout(home, false).pipe(
        Effect.provide(recordingProcess(calls, currentCheckoutStdout)),
      ),
    );
    expect(calls.at(-1)).toEqual({
      command: process.execPath,
      args: [join(home, "cli", "src", "main.ts"), "sync"],
    });
  });

  it("runs the bundle that the installed package's bin names", async () => {
    const installed = bunGlobalPackage({ "docks-kit": "cli/dist/docks-kit.js" }, [
      "cli/dist/docks-kit.js",
      "cli/src/main.ts",
    ]);
    const calls: Array<RecordedSpawn> = [];
    await runPackageUpdate(installed, calls);
    expect(calls[0]).toEqual({
      command: "bun",
      args: ["add", "-g", "--no-cache", "docks-kit@latest"],
    });
    expect(calls.at(-1)).toEqual({
      command: process.execPath,
      args: [join(installed.home, "cli", "dist", "docks-kit.js"), "sync"],
    });
  });

  it("runs the source when the installed package's bin still names it", async () => {
    const installed = bunGlobalPackage({ "docks-kit": "cli/src/main.ts" }, ["cli/src/main.ts"]);
    const calls: Array<RecordedSpawn> = [];
    await runPackageUpdate(installed, calls);
    expect(calls.at(-1)).toEqual({
      command: process.execPath,
      args: [join(installed.home, "cli", "src", "main.ts"), "sync"],
    });
  });

  it("reads a string bin", async () => {
    const installed = bunGlobalPackage("cli/dist/docks-kit.js", ["cli/dist/docks-kit.js"]);
    const calls: Array<RecordedSpawn> = [];
    await runPackageUpdate(installed, calls);
    expect(calls.at(-1)).toEqual({
      command: process.execPath,
      args: [join(installed.home, "cli", "dist", "docks-kit.js"), "sync"],
    });
  });

  it.each([
    {
      name: "a bin file that does not exist",
      bin: { "docks-kit": "cli/dist/docks-kit.js" },
      message: (home: string) =>
        `global package update completed, but the docks-kit bin ${join(home, "cli", "dist", "docks-kit.js")} named by ${join(home, "package.json")} does not exist`,
    },
    {
      name: "a manifest without a docks-kit bin",
      bin: { other: "cli/dist/docks-kit.js" },
      message: (home: string) =>
        `global package update completed, but ${join(home, "package.json")} names no docks-kit bin`,
    },
  ])("fails without a chained sync for $name", async ({ bin, message }) => {
    const installed = bunGlobalPackage(bin, ["cli/src/main.ts"]);
    const errors = captureFailure();
    const calls: Array<RecordedSpawn> = [];
    await expect(runPackageUpdate(installed, calls)).rejects.toThrow("process.exit(1)");
    expect(errors).toEqual([message(installed.home)]);
    expect(calls.some((call) => call.args.at(-1) === "sync")).toBe(false);
  });
});

type UpdateRoute = "checkout" | "package";

const runRoute = (
  route: UpdateRoute,
  skipSync: boolean,
  calls: Array<RecordedSpawn>,
): Promise<void> =>
  route === "checkout"
    ? Effect.runPromise(
        updateCheckout(scratchRoot("checkout"), skipSync).pipe(
          Effect.provide(recordingProcess(calls, currentCheckoutStdout)),
        ),
      )
    : runPackageUpdate(
        bunGlobalPackage({ "docks-kit": "cli/dist/docks-kit.js" }, ["cli/dist/docks-kit.js"]),
        calls,
        skipSync,
      );

const chainsSync = (calls: ReadonlyArray<RecordedSpawn>): boolean =>
  calls.some((call) => call.command === process.execPath && call.args.at(-1) === "sync");

const captureLog = (): Array<string> => {
  const lines: Array<string> = [];
  vi.spyOn(console, "log").mockImplementation((...args: Array<unknown>) => {
    lines.push(args.map(String).join(" "));
  });
  return lines;
};

type MissingTool = "omp" | "git" | undefined;

const fullSyncCtx = (home: string, missingTool: MissingTool): Ctx => {
  const platform = makePlatform(hostOs().id === "windows" ? "win32" : "linux");
  const discard = (): void => undefined;
  const bunRuntime = Deferred.makeUnsafe<BunRuntimeState, BunBootstrapFailure>();
  Deferred.doneUnsafe(bunRuntime, Effect.succeed({ kind: "ready", executable: "bun" }));
  const services = {
    ...makeEngineServices({ sinks: { stderr: discard, stdout: discard } }),
    deps: makeDependencyManager(platform, {
      commandExists: (name) => name !== missingTool,
      capture: () => Effect.succeed(""),
      which: (name) => `/usr/bin/${name}`,
    }),
    platform,
  };
  return {
    repoDir: join(import.meta.dirname, "..", "..", ".."),
    home,
    dryRun: false,
    verbose: false,
    services,
    bunRuntime,
    nextStepTriggers: { ompRestart: false },
    failures: [],
  };
};

const ompInventoryProcess = (inventoryExitCode: number): Layer.Layer<HostProcess> =>
  Layer.succeed(
    HostProcess,
    HostProcess.of({
      run: (_command, args) =>
        Effect.sync((): ProcessResult => {
          const list = args[0] === "plugin" && args[1] === "list";
          return {
            exitCode: list ? inventoryExitCode : 0,
            stdout: list && inventoryExitCode === 0 ? '{"npm":[],"marketplace":[]}' : "",
            stderr: "",
          };
        }),
    }),
  );

describe("plugin-only update route", () => {
  it.each(["checkout", "package"] as const)(
    "chains sync for a %s update when the active target has a receipt",
    async (route) => {
      const logs = captureLog();
      const calls: Array<RecordedSpawn> = [];
      await runRoute(route, false, calls);
      expect(chainsSync(calls)).toBe(true);
      expect(logs.join("\n")).not.toContain("omp plugin upgrade docks-kit-omp");
    },
  );

  it.each(["checkout", "package"] as const)(
    "leaves a plugin-only profile unchanged on a %s update despite a full-sync receipt elsewhere",
    async (route) => {
      vi.stubEnv("OMP_PROFILE", "plugin-only");
      const calls: Array<RecordedSpawn> = [];
      await runRoute(route, false, calls);
      expect(chainsSync(calls)).toBe(false);

      vi.stubEnv("OMP_PROFILE", "default");
      await runRoute(route, true, calls);
      expect(chainsSync(calls)).toBe(false);
    },
  );

  it.each(["missing", "malformed", "wrong target"] as const)(
    "does not trust a shared legacy manifest when the active receipt is %s",
    async (state) => {
      const home = useUserHome("custom", "manifest");
      const agentDir = join(home, "custom-agent");
      vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
      mkdirSync(agentDir);
      const path = join(agentDir, ".docks-kit-full-sync.json");
      if (state === "malformed") writeFileSync(path, "{");
      if (state === "wrong target") {
        const configRoot = `${home}/.omp`;
        writeFileSync(
          path,
          JSON.stringify({
            version: 1,
            agentDir: join(configRoot, "agent"),
            configRoot,
            dataRoot: configRoot,
          }),
        );
      }
      const calls: Array<RecordedSpawn> = [];
      await runRoute("package", false, calls);
      expect(chainsSync(calls)).toBe(false);
    },
  );

  it.each([
    { route: "checkout", home: "no kit plugin folder", kitPlugin: "absent" },
    { route: "package", home: "no kit plugin folder", kitPlugin: "absent" },
    { route: "package", home: "a kit plugin folder without package.json", kitPlugin: "folder" },
  ] as const)(
    "plugin-only: runs no sync for a $route update from a home with $home, and prints both update commands",
    async ({ route, kitPlugin }) => {
      const home = useUserHome("plugin", kitPlugin);
      const logs = captureLog();
      const calls: Array<RecordedSpawn> = [];
      await runRoute(route, false, calls);
      expect(chainsSync(calls)).toBe(false);
      expect(logs.join("\n")).toContain("omp plugin upgrade docks-kit-omp");
      expect(logs.join("\n")).toContain("docks-kit sync");
      expect(existsSync(kitPluginManifest(home))).toBe(false);
    },
  );

  it.each(["checkout", "package"] as const)(
    "plugin-only: --no-sync prints both update commands and no bare sync hint for a %s update without the kit plugin folder",
    async (route) => {
      useUserHome("nosync", "absent");
      const printed = captureLog();
      const calls: Array<RecordedSpawn> = [];
      await runRoute(route, true, calls);
      expect(chainsSync(calls)).toBe(false);
      expect(printed.join("\n")).toContain("omp plugin upgrade docks-kit-omp");
      expect(printed).not.toContain("Run: docks-kit sync");
      expect(printed).not.toContain("Kit updated. Run: docks-kit sync");
    },
  );

  it.each([
    { state: "without omp", missingTool: "omp", inventoryExitCode: 0 },
    { state: "without git", missingTool: "git", inventoryExitCode: 0 },
    { state: "with a failed inventory read", missingTool: undefined, inventoryExitCode: 1 },
  ] as const)(
    "plugin-only: chains the sync of a package update after a full sync $state",
    async ({ missingTool, inventoryExitCode }) => {
      const home = useUserHome("sync", "absent");
      vi.stubEnv("PI_CONFIG_DIR", ".omp-custom");
      vi.stubEnv("OMP_PROFILE", "full");
      await Effect.runPromise(
        Effect.flatMap(ompWriteFolders(), ompSync).pipe(
          Effect.provideService(EngineContext, fullSyncCtx(home, missingTool)),
          Effect.provide(Layer.mergeAll(BunServices.layer, ompInventoryProcess(inventoryExitCode))),
        ),
      );
      expect(existsSync(kitPluginManifest(home))).toBe(true);

      captureLog();
      const calls: Array<RecordedSpawn> = [];
      await runRoute("package", false, calls);
      expect(chainsSync(calls)).toBe(true);

      vi.stubEnv("OMP_PROFILE", "plugin-only");
      const otherCalls: Array<RecordedSpawn> = [];
      await runRoute("package", false, otherCalls);
      expect(chainsSync(otherCalls)).toBe(false);
    },
  );
});

interface RecordedCwdSpawn extends RecordedSpawn {
  readonly cwd: string | undefined;
}

/** A process service that records each child with its cwd and answers with the scripted stdout and status. */
const cwdRecordingProcess = (
  calls: Array<RecordedCwdSpawn>,
  stdoutFor: (command: string, args: ReadonlyArray<string>) => string,
  statusFor: (command: string, args: ReadonlyArray<string>) => number = () => 0,
): Layer.Layer<HostProcess> =>
  Layer.succeed(
    HostProcess,
    HostProcess.of({
      run: (command, args, options?: ProcessOptions) =>
        Effect.sync((): ProcessResult => {
          calls.push({ command, args: [...args], cwd: options?.cwd });
          return {
            exitCode: statusFor(command, args),
            stdout: stdoutFor(command, args),
            stderr: "",
          };
        }),
    }),
  );

const BEFORE_HEAD = "0123456789abcdef0123456789abcdef01234567";
const AFTER_HEAD = "89abcdef0123456789abcdef0123456789abcdef";

/** A clean checkout whose pull moves HEAD and whose diff lists the named files. */
const movedCheckoutStdout = (touched: ReadonlyArray<string>, separator = "\n") => {
  return (_command: string, args: ReadonlyArray<string>): string => {
    if (args.includes("status")) {
      return `# branch.oid ${BEFORE_HEAD}\n# branch.head main\n# branch.upstream origin/main\n# branch.ab +0 -0\n`;
    }
    if (args.includes("config")) {
      return args.at(-1)?.endsWith(".remote") ? "origin\n" : "refs/heads/main\n";
    }
    if (args.includes("rev-parse") && args.includes("--verify")) return `${AFTER_HEAD}\n`;
    if (args.includes("symbolic-ref")) return "refs/heads/main\n";
    if (args.includes("rev-parse") && args.at(-1) === "HEAD") return AFTER_HEAD;
    if (args.includes("--left-right")) return "0\t1";
    if (args.includes("--name-only")) return [...touched, "README.md"].join(separator);
    return "";
  };
};

const isInstall = (call: RecordedSpawn): boolean =>
  call.command === process.execPath && call.args.join(" ") === "install --frozen-lockfile";

const expectInstallOnlyRecovery = (errors: ReadonlyArray<string>, home: string) => {
  const stderr = errors.join("\n");
  expect(stderr).toContain("bun install --frozen-lockfile");
  expect(stderr).toContain(home);
  expect(stderr).not.toContain("docks-kit sync");
};

const expectPreMergeRecovery = (errors: ReadonlyArray<string>, skipSync: boolean) => {
  const stderr = errors.join("\n");
  expect(stderr).toContain("update aborted before merge:");
  expect(stderr).toContain(
    `then re-run '${skipSync ? "docks-kit update --no-sync" : "docks-kit update"}'`,
  );
  expect(stderr).not.toContain("dependencies changed");
  expect(stderr).not.toContain("bun install --frozen-lockfile");
  expect(stderr).not.toContain("docks-kit sync");
};

it("native update refuses a missing runtime only when it needs Bun", async () => {
  vi.stubGlobal("Bun", { isStandaloneExecutable: true });
  vi.stubEnv("PATH", scratchRoot("empty-path"));
  vi.stubEnv("BUN_INSTALL", undefined);
  useUserHome("native", "absent");

  const home = scratchRoot("checkout");
  const calls: Array<RecordedSpawn> = [];
  const logs = captureLog();
  const errors = captureFailure();
  const run = (stdoutFor: typeof currentCheckoutStdout) =>
    Effect.runPromise(
      updateCheckout(home, true).pipe(Effect.provide(recordingProcess(calls, stdoutFor))),
    );

  await run(currentCheckoutStdout);
  expect(logs.join("\n")).toContain("Already at the latest version");
  expect(errors).toEqual([]);

  await expect(run(movedCheckoutStdout(["package.json"]))).rejects.toThrow("process.exit(1)");
  expect(errors.join("\n")).toMatch(/^(?=.*\bBun\b).*\bPATH\b/m);
  expectPreMergeRecovery(errors, true);
  expect(calls.some((call) => call.args.includes("--name-only"))).toBe(true);
  expect(calls.some((call) => call.args.includes("merge"))).toBe(false);
  expect(calls.filter((call) => call.command !== "git")).toEqual([]);
});

it("asks to restore a missing checkout entry when native sync has a valid Bun", async () => {
  const home = scratchRoot("sparse");
  const bin = scratchRoot("interpreter");
  const runtime = join(bin, hostOs().bunExecutableName);
  writeFileSync(runtime, "", { mode: 0o755 });
  vi.stubEnv("PATH", bin);
  vi.stubGlobal("Bun", { isStandaloneExecutable: true });
  const errors = captureFailure();
  const calls: Array<RecordedSpawn> = [];
  await expect(
    Effect.runPromise(
      updateCheckout(home, false).pipe(
        Effect.provide(recordingProcess(calls, currentCheckoutStdout)),
      ),
    ),
  ).rejects.toThrow("process.exit(1)");
  const message = errors.join("\n");
  expect(message).toContain(join(home, "cli", "src", "main.ts"));
  expect(message).toMatch(/restore/i);
  expect(message).not.toContain("PATH");
  expect(calls.filter((call) => call.command !== "git")).toEqual([]);
});

it("native update pins a Windows Bun path before the checkout changes drive", () => {
  const caller = "C:\\work";
  const checkout = "D:\\kit";
  for (const [candidate, expected] of [
    ["\\tools\\bun.cmd", "C:\\tools\\bun.cmd"],
    ["/tools/bun.exe", "C:\\tools\\bun.exe"],
    ["E:\\bin\\bun.exe", "E:\\bin\\bun.exe"],
    ["\\\\server\\share\\bun.cmd", "\\\\server\\share\\bun.cmd"],
  ] as const) {
    const command = windowsBunPath(candidate, caller);
    expect(command).toBe(expected);
    expect(win32.resolve(checkout, command)).toBe(expected);
  }
  for (const candidate of ["", "bin\\bun.exe", "C:bun.cmd"]) {
    expect(windowsBunPath(candidate, caller)).toBe("");
  }
});

it.runIf(process.platform === "win32").each(["bun.cmd", "bun.exe"])(
  "keeps the caller's drive for a frozen install with a rooted %s",
  async (name) => {
    const tools = scratchRoot("volume", join(process.cwd(), "node_modules"));
    const runtime = join(tools, name);
    writeFileSync(runtime, "");
    vi.stubGlobal("Bun", { isStandaloneExecutable: true });
    vi.stubEnv("PATH", tools.slice(2));
    vi.stubEnv("BUN_INSTALL", undefined);
    const home = scratchRoot("checkout");
    writeFileSync(join(home, "bun.lock"), "lock\n");
    const calls: Array<RecordedCwdSpawn> = [];
    await Effect.runPromise(
      updateCheckout(home, true).pipe(
        Effect.provide(cwdRecordingProcess(calls, movedCheckoutStdout(["bun.lock"]))),
      ),
    );
    const installs = calls.filter((call) => call.command !== "git");
    expect(installs).toEqual([
      { command: runtime, args: ["install", "--frozen-lockfile"], cwd: home },
    ]);
    const other = tools.toUpperCase().startsWith("D:") ? "C:\\kit" : "D:\\kit";
    for (const install of installs) expect(win32.resolve(other, install.command)).toBe(runtime);
  },
);

it.each(["relative", "current", "configured", "default"] as const)(
  "refuses a Windows Bun found only in the %s directory before installing",
  async (location) => {
    const install =
      location === "default"
        ? join(useUserHome("fallback", "manifest"), ".bun")
        : scratchRoot(location, location === "relative" ? "node_modules" : undefined);
    const fallback = location === "configured" || location === "default";
    const tools = fallback ? join(install, "bin") : install;
    if (fallback) mkdirSync(tools, { recursive: true });
    writeFileSync(join(tools, "bun.exe"), "");
    vi.spyOn(os, "hostOs").mockReturnValue(hostOs("windows"));
    if (location !== "relative") useCurrentDirectory(tools);
    vi.stubGlobal("Bun", { isStandaloneExecutable: true });
    vi.stubEnv("PATH", tools);
    vi.stubEnv("BUN_INSTALL", location === "configured" ? install : undefined);
    const home = scratchRoot("checkout");
    const calls: Array<RecordedSpawn> = [];
    const errors = captureFailure();
    await expect(
      Effect.runPromise(
        updateCheckout(home, true).pipe(
          Effect.provide(recordingProcess(calls, movedCheckoutStdout(["bun.lock"]))),
        ),
      ),
    ).rejects.toThrow("process.exit(1)");
    expect(errors.join("\n")).toMatch(/absolute directory.*PATH/);
    expect(errors.join("\n")).toContain("run the updater from a different directory");
    expectPreMergeRecovery(errors, true);
    expect(calls.some((call) => call.args.includes("merge"))).toBe(false);
    expect(calls.filter((call) => call.command !== "git")).toEqual([]);
  },
);

function useCurrentDirectory(directory: string): void {
  const real = realpathSync.native;
  vi.spyOn(realpathSync, "native").mockImplementation((path) =>
    real(path === "." ? directory : path),
  );
}

it.each(["current folder", "extra suffix", "fallback suffix"] as const)(
  "starts the selected Windows Bun for a frozen install despite a competing %s",
  async (conflict) => {
    const current = scratchRoot("current");
    writeFileSync(join(current, "bun.lock"), "lock\n");
    const install = scratchRoot("tools");
    const tools = join(install, "bin");
    mkdirSync(tools);
    const runtime = join(tools, "bun.exe");
    writeFileSync(runtime, "");
    const windows = hostOs("windows");
    vi.spyOn(os, "hostOs").mockReturnValue(windows);
    vi.stubGlobal("Bun", { isStandaloneExecutable: true });
    if (conflict === "current folder") {
      writeFileSync(join(current, "bun.exe"), "");
      useCurrentDirectory(current);
    } else {
      writeFileSync(`${runtime}.cmd`, "");
    }
    const fallback = conflict === "fallback suffix";
    vi.stubEnv("PATH", fallback ? "" : `${current};${tools}`);
    vi.stubEnv("BUN_INSTALL", fallback ? install : undefined);
    const stdout = movedCheckoutStdout(["bun.lock"]);
    const service = HostProcess.of({
      run: (command, args, options) =>
        command === "git"
          ? Effect.succeed({ stdout: stdout(command, args), stderr: "", exitCode: 0 })
          : liveHostProcess.run(command, args, options),
    });
    spawnCalls.length = 0;
    spawnRecorder.recordSpawns = true;
    try {
      await Effect.runPromise(
        updateCheckout(current, true).pipe(Effect.provide(Layer.succeed(HostProcess, service))),
      );
    } finally {
      spawnRecorder.recordSpawns = false;
    }
    expect(spawnCalls.map(({ command, args }) => [command, ...args])).toEqual([
      [runtime, "install", "--frozen-lockfile"],
    ]);
  },
);

it.each([
  { profile: "default", skipSync: true },
  { profile: "plugin-only", skipSync: false },
])(
  "reports a directory bin before bun pm without suggesting sync for $profile",
  async ({ profile, skipSync }) => {
    const installed = bunGlobalPackage("old.js", ["old.js"]);
    const tools = scratchRoot("manager");
    writeFileSync(join(tools, hostOs().bunExecutableName), "", { mode: 0o755 });
    vi.stubGlobal("Bun", { isStandaloneExecutable: true });
    vi.stubEnv("PATH", tools);
    vi.stubEnv("OMP_PROFILE", profile);
    const calls: Array<RecordedSpawn> = [];
    const errors = captureFailure();
    const directory = join(installed.home, "dist");
    const service = recordingProcess(calls, (_command, args) => {
      if (args[0] === "add") {
        mkdirSync(directory);
        writeFileSync(join(installed.home, "package.json"), JSON.stringify({ bin: "dist" }));
      }
      return `${installed.globalDir} node_modules\n`;
    });
    await expect(
      Effect.runPromise(updatePackage(installed.home, skipSync).pipe(Effect.provide(service))),
    ).rejects.toThrow("process.exit(1)");
    const message = errors.join("\n");
    expect(message).toContain("global package update completed");
    expect(message).toContain(directory);
    expect(message).not.toContain("docks-kit sync");
    expect(message).toContain(skipSync ? "'docks-kit update --no-sync'" : "'docks-kit update'");
    expect(calls.map((call) => call.args[0])).toEqual(["add"]);
  },
);

it("refuses a native global update when bun on PATH is a hard link to the CLI", async () => {
  const suffix = hostOs().id === "windows" ? ".exe" : "";
  const bin = `docks-kit${suffix}`;
  const installed = bunGlobalPackage(bin, [bin]);
  const cli = join(installed.home, bin);
  chmodSync(cli, 0o755);
  linkSync(cli, join(installed.home, `bun${suffix}`));
  vi.stubEnv("PATH", installed.home);
  vi.stubEnv("BUN_INSTALL", undefined);
  vi.stubGlobal("Bun", { isStandaloneExecutable: true });

  const calls: Array<RecordedSpawn> = [];
  const errors = captureFailure();
  const execPath = process.execPath;
  try {
    process.execPath = cli;
    await expect(runPackageUpdate(installed, calls, true)).rejects.toThrow("process.exit(1)");
  } finally {
    process.execPath = execPath;
  }

  expect(errors).toContainEqual(expect.stringMatching(/^(?=.*\bBun\b).*\bPATH\b/m));
  expect(calls).toEqual([]);
});

describe("checkout update", () => {
  it("refuses a timed-out Git version even after a zero exit", async () => {
    const home = scratchRoot("version");
    const calls: Array<RecordedSpawn> = [];
    let versionOptions: ProcessOptions | undefined;
    const children = recordingProcess(calls, (command, args, options) => {
      if (args[0] !== "--version") return currentCheckoutStdout(command, args);
      versionOptions = options;
      return { exitCode: 0, timedOut: true, stdout: "", stderr: "" };
    });
    const errors: Array<string> = [];
    vi.spyOn(console, "error").mockImplementation((...args: Array<unknown>) => {
      errors.push(args.map(String).join(" "));
    });
    vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`process.exit(${String(code)})`);
    });

    await expect(
      Effect.runPromise(updateCheckout(home, false).pipe(Effect.provide(children))),
    ).rejects.toThrow("process.exit(2)");
    expect(errors.join("\n")).toContain("git --version timed out");
    expect(calls).toEqual([{ command: "git", args: ["--version"] }]);
    expect(versionOptions).toMatchObject({ timeoutMs: VERSION_PROBE_LIMIT_MS, group: "shared" });
  });

  it("reads clean status, upstream, and pre-pull HEAD in one porcelain v2 call", async () => {
    const home = scratchRoot("porcelain");
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const calls: Array<RecordedSpawn> = [];

    await Effect.runPromise(
      updateCheckout(home, true).pipe(
        Effect.provide(recordingProcess(calls, currentCheckoutStdout)),
      ),
    );

    const gitArgs = calls.filter((call) => call.command === "git").map((call) => call.args);
    const fetchSpec = gitArgs[4]?.[5] ?? "";
    const tempRefMatch = /^\+refs\/heads\/main:(refs\/docks-kit\/update-\d+-[0-9a-f]{12})$/.exec(
      fetchSpec,
    );
    expect(tempRefMatch).not.toBeNull();
    const tempRef = tempRefMatch?.[1] ?? "";
    expect(gitArgs).toEqual([
      ["--version"],
      [
        "-C",
        home,
        "--no-optional-locks",
        "status",
        "--porcelain=v2",
        "--branch",
        "--untracked-files=normal",
        "--ignore-submodules=none",
      ],
      ["-C", home, "config", "--get", "--", "branch.main.remote"],
      ["-C", home, "config", "--get-all", "--", "branch.main.merge"],
      ["-C", home, "fetch", "--", "origin", `+refs/heads/main:${tempRef}`],
      ["-C", home, "rev-parse", "--verify", `${tempRef}^{commit}`],
      ["-C", home, "update-ref", "-d", tempRef],
    ]);
  });

  it("uses private-ref fetch, rev-list, diff, branch checks, and ff-only merge on a fast-forward update", async () => {
    const home = scratchRoot("ff-sequence");
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const calls: Array<RecordedSpawn> = [];

    await Effect.runPromise(
      updateCheckout(home, true).pipe(
        Effect.provide(recordingProcess(calls, movedCheckoutStdout(["cli/src/a.ts"]))),
      ),
    );

    const gitArgs = calls.filter((call) => call.command === "git").map((call) => call.args);
    const fetchSpec = gitArgs[4]?.[5] ?? "";
    const tempRefMatch = /^\+refs\/heads\/main:(refs\/docks-kit\/update-\d+-[0-9a-f]{12})$/.exec(
      fetchSpec,
    );
    expect(tempRefMatch).not.toBeNull();
    const tempRef = tempRefMatch?.[1] ?? "";
    expect(gitArgs).toEqual([
      ["--version"],
      [
        "-C",
        home,
        "--no-optional-locks",
        "status",
        "--porcelain=v2",
        "--branch",
        "--untracked-files=normal",
        "--ignore-submodules=none",
      ],
      ["-C", home, "config", "--get", "--", "branch.main.remote"],
      ["-C", home, "config", "--get-all", "--", "branch.main.merge"],
      ["-C", home, "fetch", "--", "origin", `+refs/heads/main:${tempRef}`],
      ["-C", home, "rev-parse", "--verify", `${tempRef}^{commit}`],
      ["-C", home, "rev-list", "--left-right", "--count", `${BEFORE_HEAD}...${AFTER_HEAD}`],
      [
        "-C",
        home,
        "diff",
        "--name-only",
        BEFORE_HEAD,
        AFTER_HEAD,
        "--",
        "bun.lock",
        "package.json",
      ],
      ["-C", home, "symbolic-ref", "--quiet", "HEAD"],
      ["-C", home, "merge", "--ff-only", AFTER_HEAD],
      ["-C", home, "symbolic-ref", "--quiet", "HEAD"],
      ["-C", home, "rev-parse", "HEAD"],
      ["-C", home, "update-ref", "-d", tempRef],
    ]);
  });

  it("refuses diverged history without running diff or merge", async () => {
    const home = scratchRoot("diverged");
    const errors = captureFailure();
    const calls: Array<RecordedSpawn> = [];
    const diverged = recordingProcess(calls, (_command, args) => {
      if (args.includes("status")) {
        return `# branch.oid ${BEFORE_HEAD}\n# branch.head main\n# branch.upstream origin/main\n# branch.ab +2 -1\n`;
      }
      if (args.includes("config")) {
        return args.at(-1)?.endsWith(".remote") ? "origin\n" : "refs/heads/main\n";
      }
      if (args.includes("rev-parse") && args.includes("--verify")) return `${AFTER_HEAD}\n`;
      if (args.includes("--left-right")) return "2\t1";
      return "";
    });

    await expect(
      Effect.runPromise(updateCheckout(home, true).pipe(Effect.provide(diverged))),
    ).rejects.toThrow("process.exit(2)");
    expect(errors.join("\n")).toContain(
      "git pull --ff-only failed (diverged history?):\nlocal branch and origin/main have diverged",
    );
    expect(calls.some((call) => call.args.includes("diff") || call.args.includes("merge"))).toBe(
      false,
    );
  });

  it("treats a locally ahead checkout as already at the latest version without merging", async () => {
    const home = scratchRoot("ahead-only");
    const logs = captureLog();
    const calls: Array<RecordedSpawn> = [];
    const aheadOnly = recordingProcess(calls, (_command, args) => {
      if (args.includes("status")) {
        return `# branch.oid ${BEFORE_HEAD}\n# branch.head main\n# branch.upstream origin/main\n# branch.ab +2 -0\n`;
      }
      if (args.includes("config")) {
        return args.at(-1)?.endsWith(".remote") ? "origin\n" : "refs/heads/main\n";
      }
      if (args.includes("rev-parse") && args.includes("--verify")) return `${AFTER_HEAD}\n`;
      if (args.includes("--left-right")) return "2\t0";
      return "";
    });

    await Effect.runPromise(updateCheckout(home, true).pipe(Effect.provide(aheadOnly)));
    expect(logs.join("\n")).toContain(
      `Already at the latest version (${BEFORE_HEAD.slice(0, 7)}, upstream origin/main).`,
    );
    expect(calls.some((call) => call.args.includes("diff") || call.args.includes("merge"))).toBe(
      false,
    );
  });

  it("bails with context when git fetch, private-ref rev-parse, merge --ff-only, or rev-parse HEAD fails", async () => {
    for (const stage of [
      "fetch",
      "rev-parse-verify-fail",
      "rev-parse-verify-empty",
      "rev-parse-verify-zero-oid",
      "rev-parse-verify-bad-oid",
      "merge",
      "rev-parse-head",
    ] as const) {
      const home = scratchRoot(`fail-${stage}`);
      const errors = captureFailure();
      const calls: Array<RecordedSpawn> = [];
      const failing = recordingProcess(calls, (command, args) => {
        const isVerify = args.includes("rev-parse") && args.includes("--verify");
        if (stage === "rev-parse-verify-empty" && isVerify) {
          return { exitCode: 0, stdout: "", stderr: `${stage} boom` };
        }
        if (stage === "rev-parse-verify-zero-oid" && isVerify) {
          return { exitCode: 0, stdout: `${ZERO_OID}\n`, stderr: "" };
        }
        if (stage === "rev-parse-verify-bad-oid" && isVerify) {
          return { exitCode: 0, stdout: "not-a-commit-oid\n", stderr: "" };
        }
        const matched =
          (stage === "fetch" && args.includes("fetch")) ||
          (stage === "rev-parse-verify-fail" && isVerify) ||
          (stage === "merge" && args.includes("merge")) ||
          (stage === "rev-parse-head" && args.includes("rev-parse") && args.at(-1) === "HEAD");
        if (matched) {
          return { exitCode: 1, stdout: "", stderr: `${stage} boom` };
        }
        return movedCheckoutStdout(["cli/src/a.ts"])(command, args);
      });

      await expect(
        Effect.runPromise(updateCheckout(home, true).pipe(Effect.provide(failing))),
      ).rejects.toThrow("process.exit(2)");
      const expectedPrefix =
        stage === "fetch"
          ? "git fetch failed:"
          : stage.startsWith("rev-parse-verify-")
            ? "git rev-parse --verify refs/docks-kit/update-"
            : stage === "merge"
              ? "git merge --ff-only failed:"
              : "git rev-parse HEAD failed:";
      expect(errors.join("\n")).toContain(expectedPrefix);
      expect(calls.some((call) => call.args.includes("update-ref"))).toBe(true);
    }
  });

  it.each([
    {
      name: "detached HEAD",
      status: `# branch.oid ${BEFORE_HEAD}\n# branch.head (detached)\n# branch.upstream origin/main\n# branch.ab +0 -0\n`,
      remote: "origin\n",
      merge: "refs/heads/main\n",
    },
    {
      name: "missing branch.head header",
      status: `# branch.oid ${BEFORE_HEAD}\n# branch.upstream origin/main\n# branch.ab +0 -0\n`,
      remote: "origin\n",
      merge: "refs/heads/main\n",
    },
    {
      name: "missing branch remote config",
      status: `# branch.oid ${BEFORE_HEAD}\n# branch.head main\n# branch.upstream origin/main\n# branch.ab +0 -0\n`,
      remote: undefined,
      merge: "refs/heads/main\n",
    },
    {
      name: "missing branch merge config",
      status: `# branch.oid ${BEFORE_HEAD}\n# branch.head main\n# branch.upstream origin/main\n# branch.ab +0 -0\n`,
      remote: "origin\n",
      merge: undefined,
    },
  ] as const)(
    "refuses a checkout with $name without fetching or merging",
    async ({ status, remote, merge }) => {
      const home = scratchRoot("missing-branch-config");
      const errors = captureFailure();
      const calls: Array<RecordedSpawn> = [];
      const incomplete = recordingProcess(calls, (_command, args) => {
        if (args.includes("status")) return status;
        if (args.includes("config")) {
          const value = args.at(-1)?.endsWith(".remote") ? remote : merge;
          return value === undefined ? { exitCode: 1, stdout: "", stderr: "" } : value;
        }
        return "";
      });

      await expect(
        Effect.runPromise(updateCheckout(home, true).pipe(Effect.provide(incomplete))),
      ).rejects.toThrow("process.exit(2)");
      expect(errors.join("\n")).toContain("current branch has no upstream");
      expect(calls.some((call) => call.args.includes("fetch") || call.args.includes("merge"))).toBe(
        false,
      );
    },
  );

  it(
    "rejects a deleted remote upstream branch instead of using a stale tracking ref",
    async () => {
      const sandbox = scratchRoot("deleted-remote-branch");
      const remote = join(sandbox, "remote.git");
      const checkout = join(sandbox, "checkout");
      const pusher = join(sandbox, "pusher");
      mkdirSync(checkout, { recursive: true });

      const runGit = (cwd: string, args: ReadonlyArray<string>): string => {
        const res = childProcess.spawnSync("git", args, {
          cwd,
          encoding: "utf8",
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: "Test",
            GIT_AUTHOR_EMAIL: "test@example.com",
            GIT_COMMITTER_NAME: "Test",
            GIT_COMMITTER_EMAIL: "test@example.com",
          },
        });
        expect(res.status, `git ${args.join(" ")}: ${res.stderr}`).toBe(0);
        return res.stdout.trim();
      };

      runGit(sandbox, ["init", "--bare", "-b", "main", remote]);
      runGit(checkout, ["init", "-b", "main"]);
      writeFileSync(join(checkout, "README.md"), "v1\n");
      runGit(checkout, ["add", "README.md"]);
      runGit(checkout, ["commit", "-m", "base"]);
      runGit(checkout, ["remote", "add", "origin", remote]);
      runGit(checkout, ["push", "-u", "origin", "main"]);
      const headBefore = runGit(checkout, ["rev-parse", "HEAD"]);

      runGit(sandbox, ["clone", remote, pusher]);
      writeFileSync(join(pusher, "README.md"), "v2\n");
      runGit(pusher, ["add", "README.md"]);
      runGit(pusher, ["commit", "-m", "newer upstream commit"]);
      runGit(pusher, ["push", "origin", "main"]);

      runGit(checkout, ["fetch", "origin"]);
      runGit(remote, ["symbolic-ref", "HEAD", "refs/heads/placeholder"]);
      runGit(remote, ["update-ref", "-d", "refs/heads/main"]);

      const logs = captureLog();
      const errors = captureFailure();
      await expect(
        Effect.runPromise(
          updateCheckout(checkout, true).pipe(Effect.provideService(HostProcess, liveHostProcess)),
        ),
      ).rejects.toThrow("process.exit(2)");

      expect(errors.join("\n")).toContain("git fetch failed:");
      expect(logs.join("\n")).not.toContain("Already at the latest version");
      expect(runGit(checkout, ["rev-parse", "HEAD"])).toBe(headBefore);
      expectNoPrivateUpdateRefs(checkout, runGit);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "updates from a non-default remote and branch name and rejects it once deleted",
    async () => {
      const sandbox = scratchRoot("non-default-remote");
      const remote = join(sandbox, "remote.git");
      const checkout = join(sandbox, "checkout");
      const pusher = join(sandbox, "pusher");
      mkdirSync(checkout, { recursive: true });

      const runGit = (cwd: string, args: ReadonlyArray<string>): string => {
        const res = childProcess.spawnSync("git", args, {
          cwd,
          encoding: "utf8",
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: "Test",
            GIT_AUTHOR_EMAIL: "test@example.com",
            GIT_COMMITTER_NAME: "Test",
            GIT_COMMITTER_EMAIL: "test@example.com",
          },
        });
        expect(res.status, `git ${args.join(" ")}: ${res.stderr}`).toBe(0);
        return res.stdout.trim();
      };

      runGit(sandbox, ["init", "--bare", "-b", "release/v2", remote]);
      runGit(checkout, ["init", "-b", "local-work"]);
      writeFileSync(join(checkout, "README.md"), "v1\n");
      runGit(checkout, ["add", "README.md"]);
      runGit(checkout, ["commit", "-m", "base"]);
      runGit(checkout, ["remote", "add", "upstream-kit", remote]);
      runGit(checkout, ["push", "-u", "upstream-kit", "local-work:refs/heads/release/v2"]);

      runGit(sandbox, ["clone", "-b", "release/v2", remote, pusher]);
      writeFileSync(join(pusher, "README.md"), "v2\n");
      runGit(pusher, ["add", "README.md"]);
      runGit(pusher, ["commit", "-m", "release bump"]);
      runGit(pusher, ["push", "origin", "release/v2"]);
      const expectedHead = runGit(pusher, ["rev-parse", "HEAD"]);

      const logs = captureLog();
      const errors = captureFailure();
      await Effect.runPromise(
        updateCheckout(checkout, true).pipe(Effect.provideService(HostProcess, liveHostProcess)),
      );

      expect(errors).toEqual([]);
      expect(runGit(checkout, ["rev-parse", "HEAD"])).toBe(expectedHead);
      expect(logs.join("\n")).toContain("1 commit(s) from upstream-kit/release/v2");
      expectNoPrivateUpdateRefs(checkout, runGit);

      logs.length = 0;
      await Effect.runPromise(
        updateCheckout(checkout, true).pipe(Effect.provideService(HostProcess, liveHostProcess)),
      );
      expect(errors).toEqual([]);
      expect(logs.join("\n")).toContain(
        `Already at the latest version (${expectedHead.slice(0, 7)}, upstream upstream-kit/release/v2).`,
      );
      expectNoPrivateUpdateRefs(checkout, runGit);

      runGit(remote, ["symbolic-ref", "HEAD", "refs/heads/placeholder"]);
      runGit(remote, ["update-ref", "-d", "refs/heads/release/v2"]);

      logs.length = 0;
      await expect(
        Effect.runPromise(
          updateCheckout(checkout, true).pipe(Effect.provideService(HostProcess, liveHostProcess)),
        ),
      ).rejects.toThrow("process.exit(2)");

      expect(errors.join("\n")).toContain("git fetch failed:");
      expect(logs.join("\n")).not.toContain("Already at the latest version");
      expectNoPrivateUpdateRefs(checkout, runGit);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "updates a branch tracking a local '.' remote upstream",
    async () => {
      const sandbox = scratchRoot("local-dot-remote");
      const checkout = join(sandbox, "checkout");
      mkdirSync(checkout, { recursive: true });

      const runGit = (cwd: string, args: ReadonlyArray<string>): string => {
        const res = childProcess.spawnSync("git", args, {
          cwd,
          encoding: "utf8",
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: "Test",
            GIT_AUTHOR_EMAIL: "test@example.com",
            GIT_COMMITTER_NAME: "Test",
            GIT_COMMITTER_EMAIL: "test@example.com",
          },
        });
        expect(res.status, `git ${args.join(" ")}: ${res.stderr}`).toBe(0);
        return res.stdout.trim();
      };

      runGit(checkout, ["init", "-b", "main"]);
      writeFileSync(join(checkout, "README.md"), "v1\n");
      runGit(checkout, ["add", "README.md"]);
      runGit(checkout, ["commit", "-m", "base"]);
      runGit(checkout, ["checkout", "-b", "topic"]);
      runGit(checkout, ["branch", "--set-upstream-to=main"]);

      runGit(checkout, ["checkout", "main"]);
      writeFileSync(join(checkout, "README.md"), "v2\n");
      runGit(checkout, ["add", "README.md"]);
      runGit(checkout, ["commit", "-m", "advance main"]);
      const mainHead = runGit(checkout, ["rev-parse", "HEAD"]);
      runGit(checkout, ["checkout", "topic"]);

      const logs = captureLog();
      const errors = captureFailure();
      await Effect.runPromise(
        updateCheckout(checkout, true).pipe(Effect.provideService(HostProcess, liveHostProcess)),
      );

      expect(errors).toEqual([]);
      expect(runGit(checkout, ["rev-parse", "HEAD"])).toBe(mainHead);
      expect(logs.join("\n")).toContain("1 commit(s) from main");
      expectNoPrivateUpdateRefs(checkout, runGit);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "recomputes commit count and reinstalls when HEAD fast-forwards past target before merge",
    async () => {
      const sandbox = scratchRoot("concurrent-ff");
      const remote = join(sandbox, "remote.git");
      const checkout = join(sandbox, "checkout");
      const pusher = join(sandbox, "pusher");
      mkdirSync(checkout, { recursive: true });

      const runGit = (cwd: string, args: ReadonlyArray<string>): string => {
        const res = childProcess.spawnSync("git", args, {
          cwd,
          encoding: "utf8",
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: "Test",
            GIT_AUTHOR_EMAIL: "test@example.com",
            GIT_COMMITTER_NAME: "Test",
            GIT_COMMITTER_EMAIL: "test@example.com",
          },
        });
        expect(res.status, `git ${args.join(" ")}: ${res.stderr}`).toBe(0);
        return res.stdout.trim();
      };

      runGit(sandbox, ["init", "--bare", "-b", "main", remote]);
      runGit(checkout, ["init", "-b", "main"]);
      writeFileSync(
        join(checkout, "package.json"),
        `${JSON.stringify({ name: "docks-kit", version: "0.1.0" }, null, 2)}\n`,
      );
      writeFileSync(join(checkout, "bun.lock"), "lock-v1\n");
      writeFileSync(join(checkout, "README.md"), "v1\n");
      writeFileSync(join(checkout, ".git", "info", "exclude"), "node_modules\n");
      runGit(checkout, ["add", "."]);
      runGit(checkout, ["commit", "-m", "base"]);
      runGit(checkout, ["remote", "add", "origin", remote]);
      runGit(checkout, ["push", "-u", "origin", "main"]);
      const headBefore = runGit(checkout, ["rev-parse", "HEAD"]);

      const nodeModules = join(checkout, "node_modules");
      const stamp = join(nodeModules, ".docks-kit-bun.lock");
      mkdirSync(nodeModules, { recursive: true });
      writeFileSync(stamp, "lock-v1\n");

      runGit(sandbox, ["clone", remote, pusher]);
      writeFileSync(join(pusher, "README.md"), "v2\n");
      runGit(pusher, ["add", "README.md"]);
      runGit(pusher, ["commit", "-m", "readme change"]);
      runGit(pusher, ["push", "origin", "main"]);
      const targetCommit = runGit(pusher, ["rev-parse", "HEAD"]);

      writeFileSync(
        join(pusher, "package.json"),
        `${JSON.stringify({ name: "docks-kit", version: "0.1.1" }, null, 2)}\n`,
      );
      runGit(pusher, ["add", "package.json"]);
      runGit(pusher, ["commit", "-m", "package.json change"]);
      const secondCommit = runGit(pusher, ["rev-parse", "HEAD"]);

      const logs = captureLog();
      const errors = captureFailure();
      const bunInstalls: Array<{
        readonly args: ReadonlyArray<string>;
        readonly cwd: string | undefined;
        readonly stampPresent: boolean;
        readonly head: string;
      }> = [];
      let raced = false;
      const processLayer = Layer.succeed(
        HostProcess,
        HostProcess.of({
          run: (command, args, options) => {
            if (command === "git") {
              if (!raced && args.includes("merge") && args.includes(targetCommit)) {
                raced = true;
                runGit(pusher, ["push", "origin", "main"]);
                runGit(checkout, ["fetch", "origin", "refs/heads/main"]);
                runGit(checkout, ["merge", "--ff-only", secondCommit]);
              }
              return liveHostProcess.run(command, args, options);
            }
            return Effect.sync((): ProcessResult => {
              bunInstalls.push({
                args: [...args],
                cwd: options?.cwd,
                stampPresent: existsSync(stamp),
                head: runGit(checkout, ["rev-parse", "HEAD"]),
              });
              return { exitCode: 0, stdout: "", stderr: "" };
            });
          },
        }),
      );

      await Effect.runPromise(updateCheckout(checkout, true).pipe(Effect.provide(processLayer)));

      expect(raced).toBe(true);
      expect(errors).toEqual([]);
      expect(logs.join("\n")).toContain(
        `Updated ${headBefore.slice(0, 7)}..${secondCommit.slice(0, 7)} (2 commit(s) from origin/main).`,
      );
      expect(bunInstalls).toEqual([
        {
          args: ["install", "--frozen-lockfile"],
          cwd: checkout,
          stampPresent: false,
          head: secondCommit,
        },
      ]);
      expect(readFileSync(stamp, "utf8")).toBe("lock-v1\n");
    },
    SPAWN_TIMEOUT_MS,
  );

  it("bails when post-merge HEAD is not a descendant of pre-update HEAD", async () => {
    const home = scratchRoot("unexpected-head");
    const logs = captureLog();
    const errors = captureFailure();
    const calls: Array<RecordedSpawn> = [];
    const unexpectedHead = "fedcba9876543210fedcba9876543210fedcba98";
    const service = recordingProcess(calls, (command, args) => {
      if (args.includes("rev-parse") && args.at(-1) === "HEAD") return unexpectedHead;
      if (args.includes("merge-base")) return { exitCode: 1, stdout: "", stderr: "" };
      return movedCheckoutStdout(["cli/src/a.ts"])(command, args);
    });

    await expect(
      Effect.runPromise(updateCheckout(home, true).pipe(Effect.provide(service))),
    ).rejects.toThrow("process.exit(2)");

    expect(errors.join("\n")).toContain(
      `HEAD moved unexpectedly from ${BEFORE_HEAD.slice(0, 7)} to ${unexpectedHead.slice(0, 7)} during update`,
    );
    expect(logs.join("\n")).not.toContain("Updated ");
    expect(calls.some(isInstall)).toBe(false);
  });

  it("refuses a checkout with multiple configured branch merge refs without fetching or merging", async () => {
    const home = scratchRoot("multi-upstream-config");
    const errors = captureFailure();
    const calls: Array<RecordedSpawn> = [];
    const multiConfig = recordingProcess(calls, (_command, args) => {
      if (args.includes("status")) {
        return `# branch.oid ${BEFORE_HEAD}\n# branch.head main\n# branch.upstream origin/main\n# branch.ab +0 -0\n`;
      }
      if (args.includes("config")) {
        return args.at(-1)?.endsWith(".remote")
          ? "origin\n"
          : "refs/heads/main\nrefs/heads/extra\n";
      }
      return "";
    });

    await expect(
      Effect.runPromise(updateCheckout(home, true).pipe(Effect.provide(multiConfig))),
    ).rejects.toThrow("process.exit(2)");
    expect(errors.join("\n")).toContain(
      "current branch has multiple configured upstream merge refs - update manually",
    );
    expect(calls.some((call) => call.args.includes("fetch") || call.args.includes("merge"))).toBe(
      false,
    );
  });

  it(
    "resolves layered global and local branch.main.remote config to the effective local remote",
    async () => {
      const sandbox = scratchRoot("layered-remote-config");
      const remote = join(sandbox, "remote.git");
      const backupRemote = join(sandbox, "backup.git");
      const checkout = join(sandbox, "checkout");
      const pusher = join(sandbox, "pusher");
      const globalConfig = join(sandbox, "global.gitconfig");
      mkdirSync(checkout, { recursive: true });
      writeFileSync(globalConfig, '[branch "main"]\n\tremote = backup\n');
      vi.stubEnv("GIT_CONFIG_GLOBAL", globalConfig);

      const runGit = (cwd: string, args: ReadonlyArray<string>): string => {
        const res = childProcess.spawnSync("git", args, {
          cwd,
          encoding: "utf8",
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: "Test",
            GIT_AUTHOR_EMAIL: "test@example.com",
            GIT_COMMITTER_NAME: "Test",
            GIT_COMMITTER_EMAIL: "test@example.com",
          },
        });
        expect(res.status, `git ${args.join(" ")}: ${res.stderr}`).toBe(0);
        return res.stdout.trim();
      };

      runGit(sandbox, ["init", "--bare", "-b", "main", remote]);
      runGit(sandbox, ["init", "--bare", "-b", "main", backupRemote]);
      runGit(checkout, ["init", "-b", "main"]);
      writeFileSync(join(checkout, "README.md"), "v1\n");
      runGit(checkout, ["add", "README.md"]);
      runGit(checkout, ["commit", "-m", "base"]);
      runGit(checkout, ["remote", "add", "origin", remote]);
      runGit(checkout, ["remote", "add", "backup", backupRemote]);
      runGit(checkout, ["push", "-u", "origin", "main"]);
      runGit(checkout, ["push", "backup", "main"]);
      expect(
        runGit(checkout, ["config", "--get-all", "--", "branch.main.remote"]).split("\n"),
      ).toEqual(["backup", "origin"]);

      runGit(sandbox, ["clone", remote, pusher]);
      writeFileSync(join(pusher, "README.md"), "v2-from-origin\n");
      runGit(pusher, ["add", "README.md"]);
      runGit(pusher, ["commit", "-m", "origin advance"]);
      runGit(pusher, ["push", "origin", "main"]);
      const expectedHead = runGit(pusher, ["rev-parse", "HEAD"]);

      const logs = captureLog();
      const errors = captureFailure();
      await Effect.runPromise(
        updateCheckout(checkout, true).pipe(Effect.provideService(HostProcess, liveHostProcess)),
      );

      expect(errors).toEqual([]);
      expect(runGit(checkout, ["rev-parse", "HEAD"])).toBe(expectedHead);
      expect(readFileSync(join(checkout, "README.md"), "utf8").replaceAll("\r\n", "\n")).toBe(
        "v2-from-origin\n",
      );
      expect(logs.join("\n")).toContain("1 commit(s) from origin/main");
      expectNoPrivateUpdateRefs(checkout, runGit);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "retains the private update ref through the final merge-base OID consumer and deletes it on exit",
    async () => {
      const sandbox = scratchRoot("retain-temp-ref");
      const remote = join(sandbox, "remote.git");
      const checkout = join(sandbox, "checkout");
      const pusher = join(sandbox, "pusher");
      mkdirSync(checkout, { recursive: true });

      const runGit = (cwd: string, args: ReadonlyArray<string>): string => {
        const res = childProcess.spawnSync("git", args, {
          cwd,
          encoding: "utf8",
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: "Test",
            GIT_AUTHOR_EMAIL: "test@example.com",
            GIT_COMMITTER_NAME: "Test",
            GIT_COMMITTER_EMAIL: "test@example.com",
          },
        });
        expect(res.status, `git ${args.join(" ")}: ${res.stderr}`).toBe(0);
        return res.stdout.trim();
      };

      runGit(sandbox, ["init", "--bare", "-b", "main", remote]);
      runGit(checkout, ["init", "-b", "main"]);
      writeFileSync(join(checkout, "README.md"), "v1\n");
      runGit(checkout, ["add", "README.md"]);
      runGit(checkout, ["commit", "-m", "base"]);
      runGit(checkout, ["remote", "add", "origin", remote]);
      runGit(checkout, ["push", "-u", "origin", "main"]);

      runGit(sandbox, ["clone", remote, pusher]);
      writeFileSync(join(pusher, "README.md"), "v2\n");
      runGit(pusher, ["add", "README.md"]);
      runGit(pusher, ["commit", "-m", "target commit"]);
      runGit(pusher, ["push", "origin", "main"]);
      const targetCommit = runGit(pusher, ["rev-parse", "HEAD"]);

      writeFileSync(join(pusher, "README.md"), "v3\n");
      runGit(pusher, ["add", "README.md"]);
      runGit(pusher, ["commit", "-m", "concurrent commit"]);
      const secondCommit = runGit(pusher, ["rev-parse", "HEAD"]);

      const logs = captureLog();
      const errors = captureFailure();
      const retainedDuring: Array<string> = [];
      let raced = false;
      const processLayer = Layer.succeed(
        HostProcess,
        HostProcess.of({
          run: (command, args, options) => {
            if (command === "git") {
              const hasPrivateRef = () =>
                runGit(checkout, ["for-each-ref", "refs/docks-kit"]) !== "";
              if (args.includes("rev-list") && args.includes("--left-right")) {
                if (hasPrivateRef()) retainedDuring.push("rev-list");
              } else if (
                args.includes("diff") &&
                args.includes("--name-only") &&
                args.includes(targetCommit)
              ) {
                if (hasPrivateRef()) retainedDuring.push("diff");
              } else if (args.includes("merge") && args.includes(targetCommit)) {
                if (hasPrivateRef()) retainedDuring.push("merge");
                if (!raced) {
                  raced = true;
                  runGit(pusher, ["push", "origin", "main"]);
                  runGit(checkout, ["fetch", "origin", "refs/heads/main"]);
                  runGit(checkout, ["merge", "--ff-only", secondCommit]);
                }
              } else if (args.includes("merge-base") && args.includes(targetCommit)) {
                if (hasPrivateRef()) retainedDuring.push("merge-base-target");
              }
            }
            return liveHostProcess.run(command, args, options);
          },
        }),
      );

      await Effect.runPromise(updateCheckout(checkout, true).pipe(Effect.provide(processLayer)));

      expect(errors).toEqual([]);
      expect(retainedDuring).toEqual(["rev-list", "diff", "merge", "merge-base-target"]);
      expect(logs.join("\n")).toContain(`2 commit(s) from origin/main`);
      expectNoPrivateUpdateRefs(checkout, runGit);
    },
    SPAWN_TIMEOUT_MS,
  );

  it.skipIf(process.platform === "win32")(
    "warns on stderr naming the leftover private ref when a reference-transaction hook blocks deletion without masking success or primary failure",
    async () => {
      const sandbox = scratchRoot("ref-cleanup-hook-failure");
      const remote = join(sandbox, "remote.git");
      const checkout = join(sandbox, "checkout");
      const pusher = join(sandbox, "pusher");
      const hooksDir = join(sandbox, "hooks");
      mkdirSync(checkout, { recursive: true });
      mkdirSync(hooksDir, { recursive: true });

      const hookPath = join(hooksDir, "reference-transaction");
      writeFileSync(
        hookPath,
        [
          "#!/bin/sh",
          'if [ "$1" = "prepared" ]; then',
          "  while read -r _old new ref; do",
          '    case "$new:$ref" in',
          "      0000000000000000000000000000000000000000:refs/docks-kit/update-*|0000000000000000000000000000000000000000000000000000000000000000:refs/docks-kit/update-*)",
          '        echo "blocked deletion of $ref" >&2',
          "        exit 1",
          "        ;;",
          "    esac",
          "  done",
          "fi",
          "",
        ].join("\n"),
        { mode: 0o755 },
      );

      const runGit = (cwd: string, args: ReadonlyArray<string>): string => {
        const res = childProcess.spawnSync("git", args, {
          cwd,
          encoding: "utf8",
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: "Test",
            GIT_AUTHOR_EMAIL: "test@example.com",
            GIT_COMMITTER_NAME: "Test",
            GIT_COMMITTER_EMAIL: "test@example.com",
          },
        });
        expect(res.status, `git ${args.join(" ")}: ${res.stderr}`).toBe(0);
        return res.stdout.trim();
      };

      runGit(sandbox, ["init", "--bare", "-b", "main", remote]);
      runGit(checkout, ["init", "-b", "main"]);
      writeFileSync(join(checkout, "README.md"), "v1\n");
      runGit(checkout, ["add", "README.md"]);
      runGit(checkout, ["commit", "-m", "base"]);
      runGit(checkout, ["remote", "add", "origin", remote]);
      runGit(checkout, ["push", "-u", "origin", "main"]);
      runGit(checkout, ["config", "core.hooksPath", hooksDir]);

      runGit(sandbox, ["clone", remote, pusher]);
      writeFileSync(join(pusher, "README.md"), "v2\n");
      runGit(pusher, ["add", "README.md"]);
      runGit(pusher, ["commit", "-m", "upstream advance"]);
      runGit(pusher, ["push", "origin", "main"]);
      const upstreamHead = runGit(pusher, ["rev-parse", "HEAD"]);

      const logs = captureLog();
      const errors = captureFailure();
      await Effect.runPromise(
        updateCheckout(checkout, true).pipe(Effect.provideService(HostProcess, liveHostProcess)),
      );

      expect(runGit(checkout, ["rev-parse", "HEAD"])).toBe(upstreamHead);
      expect(logs.join("\n")).toContain("1 commit(s) from origin/main");
      const leftoverAfterSuccess = runGit(checkout, [
        "for-each-ref",
        "--format=%(refname)",
        "refs/docks-kit",
      ])
        .split("\n")
        .filter((line) => line !== "");
      expect(leftoverAfterSuccess).toHaveLength(1);
      const firstRef = leftoverAfterSuccess[0] ?? "";
      expect(firstRef).toMatch(/^refs\/docks-kit\/update-\d+-[0-9a-f]{12}$/);
      expect(errors.join("\n")).toContain(firstRef);
      expect(errors.join("\n")).toContain(`blocked deletion of ${firstRef}`);

      writeFileSync(join(checkout, "LOCAL.md"), "local\n");
      runGit(checkout, ["add", "LOCAL.md"]);
      runGit(checkout, ["commit", "-m", "local divergence"]);
      const divergedLocalHead = runGit(checkout, ["rev-parse", "HEAD"]);

      writeFileSync(join(pusher, "UPSTREAM.md"), "upstream\n");
      runGit(pusher, ["add", "UPSTREAM.md"]);
      runGit(pusher, ["commit", "-m", "upstream divergence"]);
      runGit(pusher, ["push", "origin", "main"]);

      errors.length = 0;
      const events: Array<string> = [];
      vi.spyOn(process, "exit").mockImplementation((code) => {
        events.push(`exit:${String(code)}`);
        throw new Error(`process.exit(${String(code)})`);
      });
      const trackingProcess = Layer.succeed(
        HostProcess,
        HostProcess.of({
          run: (command, args, options) => {
            if (command === "git" && args.includes("update-ref")) events.push("update-ref");
            return liveHostProcess.run(command, args, options);
          },
        }),
      );

      await expect(
        Effect.runPromise(updateCheckout(checkout, true).pipe(Effect.provide(trackingProcess))),
      ).rejects.toThrow("process.exit(2)");

      expect(events).toEqual(["update-ref", "exit:2"]);
      expect(runGit(checkout, ["rev-parse", "HEAD"])).toBe(divergedLocalHead);
      const leftoverAfterFailure = runGit(checkout, [
        "for-each-ref",
        "--format=%(refname)",
        "refs/docks-kit",
      ])
        .split("\n")
        .filter((line) => line !== "" && line !== firstRef);
      expect(leftoverAfterFailure).toHaveLength(1);
      const secondRef = leftoverAfterFailure[0] ?? "";
      expect(secondRef).toMatch(/^refs\/docks-kit\/update-\d+-[0-9a-f]{12}$/);
      const failureStderr = errors.join("\n");
      expect(failureStderr).toContain(
        "git pull --ff-only failed (diverged history?):\nlocal branch and origin/main have diverged",
      );
      expect(failureStderr).toContain(secondRef);
      expect(failureStderr).toContain(`blocked deletion of ${secondRef}`);
    },
    SPAWN_TIMEOUT_MS,
  );

  it("warns on stderr when temp-ref cleanup fails with a typed Effect error without masking success or primary exit code", async () => {
    const refusal = "refused cleanup argument";
    const home = scratchRoot("cleanup-effect-error");
    const logs = captureLog();
    const errors = captureFailure();
    let cleanupRef = "";
    const successProcess = Layer.succeed(
      HostProcess,
      HostProcess.of({
        run: (command, args) => {
          if (command === "git" && args.includes("update-ref")) {
            cleanupRef = args.at(-1) ?? "";
            return Effect.fail(new HostArgumentRefused({ message: refusal }));
          }
          return Effect.succeed({
            exitCode: 0,
            stdout: currentCheckoutStdout(command, args),
            stderr: "",
          });
        },
      }),
    );

    await Effect.runPromise(updateCheckout(home, true).pipe(Effect.provide(successProcess)));

    expect(cleanupRef).toMatch(/^refs\/docks-kit\/update-\d+-[0-9a-f]{12}$/);
    expect(logs.join("\n")).toContain("Already at the latest version");
    expect(errors.join("\n")).toContain(cleanupRef);
    expect(errors.join("\n")).toContain(refusal);

    const failHome = scratchRoot("cleanup-effect-error-primary");
    const stamp = join(failHome, "node_modules", ".docks-kit-bun.lock");
    mkdirSync(stamp, { recursive: true });
    errors.length = 0;
    let primaryCleanupRef = "";
    const primaryFailProcess = Layer.succeed(
      HostProcess,
      HostProcess.of({
        run: (command, args) => {
          if (command === "git" && args.includes("update-ref")) {
            primaryCleanupRef = args.at(-1) ?? "";
            return Effect.fail(new HostArgumentRefused({ message: refusal }));
          }
          return Effect.succeed({
            exitCode: 0,
            stdout: movedCheckoutStdout(["bun.lock"])(command, args),
            stderr: "",
          });
        },
      }),
    );

    await expect(
      Effect.runPromise(updateCheckout(failHome, true).pipe(Effect.provide(primaryFailProcess))),
    ).rejects.toThrow("process.exit(1)");

    expect(primaryCleanupRef).toMatch(/^refs\/docks-kit\/update-\d+-[0-9a-f]{12}$/);
    const stderr = errors.join("\n");
    expect(stderr).toContain(`update aborted before merge: could not remove ${stamp}`);
    expect(stderr).toContain(primaryCleanupRef);
    expect(stderr).toContain(refusal);
  });

  it(
    "ignores a concurrent git fetch overwriting .git/FETCH_HEAD and merges its own private-ref OID",
    async () => {
      const sandbox = scratchRoot("concurrent-fetch-head");
      const remote = join(sandbox, "remote.git");
      const checkout = join(sandbox, "checkout");
      const pusher = join(sandbox, "pusher");
      mkdirSync(checkout, { recursive: true });

      const runGit = (cwd: string, args: ReadonlyArray<string>): string => {
        const res = childProcess.spawnSync("git", args, {
          cwd,
          encoding: "utf8",
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: "Test",
            GIT_AUTHOR_EMAIL: "test@example.com",
            GIT_COMMITTER_NAME: "Test",
            GIT_COMMITTER_EMAIL: "test@example.com",
          },
        });
        expect(res.status, `git ${args.join(" ")}: ${res.stderr}`).toBe(0);
        return res.stdout.trim();
      };

      runGit(sandbox, ["init", "--bare", "-b", "main", remote]);
      runGit(checkout, ["init", "-b", "main"]);
      writeFileSync(join(checkout, "README.md"), "v1\n");
      runGit(checkout, ["add", "README.md"]);
      runGit(checkout, ["commit", "-m", "base"]);
      runGit(checkout, ["remote", "add", "origin", remote]);
      runGit(checkout, ["push", "-u", "origin", "main"]);
      const headBefore = runGit(checkout, ["rev-parse", "HEAD"]);

      runGit(sandbox, ["clone", remote, pusher]);
      writeFileSync(join(pusher, "README.md"), "v2-main\n");
      runGit(pusher, ["add", "README.md"]);
      runGit(pusher, ["commit", "-m", "main upstream"]);
      runGit(pusher, ["push", "origin", "main"]);
      const expectedMain = runGit(pusher, ["rev-parse", "HEAD"]);

      runGit(pusher, ["checkout", "-b", "decoy", headBefore]);
      writeFileSync(join(pusher, "DECOY.txt"), "decoy\n");
      runGit(pusher, ["add", "DECOY.txt"]);
      runGit(pusher, ["commit", "-m", "decoy branch"]);
      runGit(pusher, ["push", "origin", "decoy"]);
      const decoyCommit = runGit(pusher, ["rev-parse", "HEAD"]);

      const logs = captureLog();
      const errors = captureFailure();
      const gitCalls: Array<ReadonlyArray<string>> = [];
      let hijacked = false;
      const processLayer = Layer.succeed(
        HostProcess,
        HostProcess.of({
          run: (command, args, options) => {
            if (command === "git") gitCalls.push([...args]);
            return liveHostProcess.run(command, args, options).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  if (command === "git" && args.includes("fetch") && !hijacked) {
                    hijacked = true;
                    runGit(checkout, ["fetch", "origin", "refs/heads/decoy"]);
                    expect(runGit(checkout, ["rev-parse", "FETCH_HEAD"])).toBe(decoyCommit);
                  }
                }),
              ),
            );
          },
        }),
      );

      await Effect.runPromise(updateCheckout(checkout, true).pipe(Effect.provide(processLayer)));

      expect(hijacked).toBe(true);
      expect(errors).toEqual([]);
      expect(runGit(checkout, ["rev-parse", "HEAD"])).toBe(expectedMain);
      expect(existsSync(join(checkout, "DECOY.txt"))).toBe(false);
      expect(
        gitCalls.some((args) => args.includes("rev-parse") && args.at(-1) === "FETCH_HEAD"),
      ).toBe(false);
      expect(logs.join("\n")).toContain(
        `Updated ${headBefore.slice(0, 7)}..${expectedMain.slice(0, 7)} (1 commit(s) from origin/main).`,
      );
      expectNoPrivateUpdateRefs(checkout, runGit);

      logs.length = 0;
      await Effect.runPromise(
        updateCheckout(checkout, true).pipe(Effect.provideService(HostProcess, liveHostProcess)),
      );
      expect(errors).toEqual([]);
      expect(logs.join("\n")).toContain(
        `Already at the latest version (${expectedMain.slice(0, 7)}, upstream origin/main).`,
      );
      expectNoPrivateUpdateRefs(checkout, runGit);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "cleans up created private update refs from .git/refs when rev-parse fails after fetch",
    async () => {
      const sandbox = scratchRoot("private-ref-cleanup");
      const remote = join(sandbox, "remote.git");
      const checkout = join(sandbox, "checkout");
      const pusher = join(sandbox, "pusher");
      mkdirSync(checkout, { recursive: true });

      const runGit = (cwd: string, args: ReadonlyArray<string>): string => {
        const res = childProcess.spawnSync("git", args, {
          cwd,
          encoding: "utf8",
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: "Test",
            GIT_AUTHOR_EMAIL: "test@example.com",
            GIT_COMMITTER_NAME: "Test",
            GIT_COMMITTER_EMAIL: "test@example.com",
          },
        });
        expect(res.status, `git ${args.join(" ")}: ${res.stderr}`).toBe(0);
        return res.stdout.trim();
      };

      runGit(sandbox, ["init", "--bare", "-b", "main", remote]);
      runGit(checkout, ["init", "-b", "main"]);
      writeFileSync(join(checkout, "README.md"), "v1\n");
      runGit(checkout, ["add", "README.md"]);
      runGit(checkout, ["commit", "-m", "base"]);
      runGit(checkout, ["remote", "add", "origin", remote]);
      runGit(checkout, ["push", "-u", "origin", "main"]);

      runGit(sandbox, ["clone", remote, pusher]);
      writeFileSync(join(pusher, "README.md"), "v2\n");
      runGit(pusher, ["add", "README.md"]);
      runGit(pusher, ["commit", "-m", "upstream"]);
      runGit(pusher, ["push", "origin", "main"]);

      const errors = captureFailure();
      let sawCreatedRef = false;
      const processLayer = Layer.succeed(
        HostProcess,
        HostProcess.of({
          run: (command, args, options) => {
            if (command === "git" && args.includes("rev-parse") && args.includes("--verify")) {
              sawCreatedRef = runGit(checkout, ["for-each-ref", "refs/docks-kit"]) !== "";
              return Effect.succeed({ exitCode: 1, stdout: "", stderr: "verify boom" });
            }
            return liveHostProcess.run(command, args, options);
          },
        }),
      );

      await expect(
        Effect.runPromise(updateCheckout(checkout, true).pipe(Effect.provide(processLayer))),
      ).rejects.toThrow("process.exit(2)");

      expect(sawCreatedRef).toBe(true);
      expect(errors.join("\n")).toContain("git rev-parse --verify refs/docks-kit/update-");
      expectNoPrivateUpdateRefs(checkout, runGit);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses before invalidating the install stamp if checkout switches branches before merge",
    async () => {
      const sandbox = scratchRoot("branch-switch-before-stamp");
      const remote = join(sandbox, "remote.git");
      const checkout = join(sandbox, "checkout");
      const pusher = join(sandbox, "pusher");
      mkdirSync(checkout, { recursive: true });

      const runGit = (cwd: string, args: ReadonlyArray<string>): string => {
        const res = childProcess.spawnSync("git", args, {
          cwd,
          encoding: "utf8",
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: "Test",
            GIT_AUTHOR_EMAIL: "test@example.com",
            GIT_COMMITTER_NAME: "Test",
            GIT_COMMITTER_EMAIL: "test@example.com",
          },
        });
        expect(res.status, `git ${args.join(" ")}: ${res.stderr}`).toBe(0);
        return res.stdout.trim();
      };

      runGit(sandbox, ["init", "--bare", "-b", "main", remote]);
      runGit(checkout, ["init", "-b", "main"]);
      writeFileSync(
        join(checkout, "package.json"),
        `${JSON.stringify({ name: "docks-kit", version: "0.1.0" }, null, 2)}\n`,
      );
      writeFileSync(join(checkout, "bun.lock"), "lock-v1\n");
      writeFileSync(join(checkout, ".git", "info", "exclude"), "node_modules\n");
      runGit(checkout, ["add", "."]);
      runGit(checkout, ["commit", "-m", "base"]);
      runGit(checkout, ["branch", "other"]);
      runGit(checkout, ["remote", "add", "origin", remote]);
      runGit(checkout, ["push", "-u", "origin", "main"]);
      const headBefore = runGit(checkout, ["rev-parse", "HEAD"]);

      const nodeModules = join(checkout, "node_modules");
      const stamp = join(nodeModules, ".docks-kit-bun.lock");
      mkdirSync(nodeModules, { recursive: true });
      writeFileSync(stamp, "lock-v1\n");

      runGit(sandbox, ["clone", remote, pusher]);
      writeFileSync(join(pusher, "bun.lock"), "lock-v2\n");
      runGit(pusher, ["add", "bun.lock"]);
      runGit(pusher, ["commit", "-m", "lock bump"]);
      runGit(pusher, ["push", "origin", "main"]);

      const logs = captureLog();
      const errors = captureFailure();
      const nonGitCalls: Array<RecordedSpawn> = [];
      const gitCalls: Array<ReadonlyArray<string>> = [];
      let switched = false;
      const processLayer = Layer.succeed(
        HostProcess,
        HostProcess.of({
          run: (command, args, options) => {
            if (command !== "git") {
              nonGitCalls.push({ command, args: [...args] });
              return Effect.succeed({ exitCode: 0, stdout: "", stderr: "" });
            }
            gitCalls.push([...args]);
            return liveHostProcess.run(command, args, options).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  if (!switched && args.includes("diff") && args.includes("--name-only")) {
                    switched = true;
                    runGit(checkout, ["checkout", "other"]);
                  }
                }),
              ),
            );
          },
        }),
      );

      await expect(
        Effect.runPromise(updateCheckout(checkout, false).pipe(Effect.provide(processLayer))),
      ).rejects.toThrow("process.exit(2)");

      expect(switched).toBe(true);
      expect(errors.join("\n")).toContain(
        "HEAD changed from refs/heads/main to refs/heads/other before merge - update aborted",
      );
      expect(existsSync(stamp)).toBe(true);
      expect(readFileSync(stamp, "utf8")).toBe("lock-v1\n");
      expect(runGit(checkout, ["rev-parse", "refs/heads/other"])).toBe(headBefore);
      expect(runGit(checkout, ["rev-parse", "refs/heads/main"])).toBe(headBefore);
      expect(gitCalls.some((args) => args.includes("merge"))).toBe(false);
      expect(nonGitCalls).toEqual([]);
      expect(logs.join("\n")).not.toContain("Updated ");
      expectNoPrivateUpdateRefs(checkout, runGit);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses before mutating the other branch if checkout switches branches before merge",
    async () => {
      const sandbox = scratchRoot("branch-switch-before-merge");
      const remote = join(sandbox, "remote.git");
      const checkout = join(sandbox, "checkout");
      const pusher = join(sandbox, "pusher");
      mkdirSync(checkout, { recursive: true });

      const runGit = (cwd: string, args: ReadonlyArray<string>): string => {
        const res = childProcess.spawnSync("git", args, {
          cwd,
          encoding: "utf8",
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: "Test",
            GIT_AUTHOR_EMAIL: "test@example.com",
            GIT_COMMITTER_NAME: "Test",
            GIT_COMMITTER_EMAIL: "test@example.com",
          },
        });
        expect(res.status, `git ${args.join(" ")}: ${res.stderr}`).toBe(0);
        return res.stdout.trim();
      };

      runGit(sandbox, ["init", "--bare", "-b", "main", remote]);
      runGit(checkout, ["init", "-b", "main"]);
      writeFileSync(join(checkout, "README.md"), "v1\n");
      runGit(checkout, ["add", "README.md"]);
      runGit(checkout, ["commit", "-m", "base"]);
      runGit(checkout, ["branch", "other"]);
      runGit(checkout, ["remote", "add", "origin", remote]);
      runGit(checkout, ["push", "-u", "origin", "main"]);
      const headBefore = runGit(checkout, ["rev-parse", "HEAD"]);

      runGit(sandbox, ["clone", remote, pusher]);
      writeFileSync(join(pusher, "README.md"), "v2\n");
      runGit(pusher, ["add", "README.md"]);
      runGit(pusher, ["commit", "-m", "upstream commit"]);
      runGit(pusher, ["push", "origin", "main"]);

      const logs = captureLog();
      const errors = captureFailure();
      const nonGitCalls: Array<RecordedSpawn> = [];
      const gitCalls: Array<ReadonlyArray<string>> = [];
      let switched = false;
      const processLayer = Layer.succeed(
        HostProcess,
        HostProcess.of({
          run: (command, args, options) => {
            if (command !== "git") {
              nonGitCalls.push({ command, args: [...args] });
              return Effect.succeed({ exitCode: 0, stdout: "", stderr: "" });
            }
            gitCalls.push([...args]);
            return liveHostProcess.run(command, args, options).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  if (!switched && args.includes("diff") && args.includes("--name-only")) {
                    switched = true;
                    runGit(checkout, ["checkout", "other"]);
                  }
                }),
              ),
            );
          },
        }),
      );

      await expect(
        Effect.runPromise(updateCheckout(checkout, false).pipe(Effect.provide(processLayer))),
      ).rejects.toThrow("process.exit(2)");

      expect(switched).toBe(true);
      expect(errors.join("\n")).toContain(
        "HEAD changed from refs/heads/main to refs/heads/other before merge - update aborted",
      );
      expect(runGit(checkout, ["rev-parse", "refs/heads/other"])).toBe(headBefore);
      expect(runGit(checkout, ["rev-parse", "refs/heads/main"])).toBe(headBefore);
      expect(gitCalls.some((args) => args.includes("merge"))).toBe(false);
      expect(nonGitCalls).toEqual([]);
      expect(logs.join("\n")).not.toContain("Updated ");
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses before install or sync when post-merge HEAD moves to a sibling descendant excluding target",
    async () => {
      const sandbox = scratchRoot("sibling-descendant");
      const remote = join(sandbox, "remote.git");
      const checkout = join(sandbox, "checkout");
      const pusher = join(sandbox, "pusher");
      mkdirSync(checkout, { recursive: true });

      const runGit = (cwd: string, args: ReadonlyArray<string>): string => {
        const res = childProcess.spawnSync("git", args, {
          cwd,
          encoding: "utf8",
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: "Test",
            GIT_AUTHOR_EMAIL: "test@example.com",
            GIT_COMMITTER_NAME: "Test",
            GIT_COMMITTER_EMAIL: "test@example.com",
          },
        });
        expect(res.status, `git ${args.join(" ")}: ${res.stderr}`).toBe(0);
        return res.stdout.trim();
      };

      runGit(sandbox, ["init", "--bare", "-b", "main", remote]);
      runGit(checkout, ["init", "-b", "main"]);
      writeFileSync(
        join(checkout, "package.json"),
        `${JSON.stringify({ name: "docks-kit", version: "0.1.0" }, null, 2)}\n`,
      );
      writeFileSync(join(checkout, "bun.lock"), "lock-v1\n");
      writeFileSync(join(checkout, "README.md"), "v1\n");
      runGit(checkout, ["add", "."]);
      runGit(checkout, ["commit", "-m", "base"]);
      runGit(checkout, ["remote", "add", "origin", remote]);
      runGit(checkout, ["push", "-u", "origin", "main"]);
      const headBefore = runGit(checkout, ["rev-parse", "HEAD"]);

      runGit(checkout, ["checkout", "-b", "sibling"]);
      writeFileSync(join(checkout, "SIBLING.txt"), "sibling\n");
      runGit(checkout, ["add", "SIBLING.txt"]);
      runGit(checkout, ["commit", "-m", "sibling commit"]);
      const siblingCommit = runGit(checkout, ["rev-parse", "HEAD"]);
      runGit(checkout, ["checkout", "main"]);

      runGit(sandbox, ["clone", remote, pusher]);
      writeFileSync(join(pusher, "README.md"), "v2\n");
      writeFileSync(join(pusher, "bun.lock"), "lock-v2\n");
      runGit(pusher, ["add", "README.md", "bun.lock"]);
      runGit(pusher, ["commit", "-m", "upstream commit"]);
      runGit(pusher, ["push", "origin", "main"]);
      const targetCommit = runGit(pusher, ["rev-parse", "HEAD"]);

      const logs = captureLog();
      const errors = captureFailure();
      const nonGitCalls: Array<RecordedSpawn> = [];
      let resetToSibling = false;
      const processLayer = Layer.succeed(
        HostProcess,
        HostProcess.of({
          run: (command, args, options) => {
            if (command !== "git") {
              nonGitCalls.push({ command, args: [...args] });
              return Effect.succeed({ exitCode: 0, stdout: "", stderr: "" });
            }
            return liveHostProcess.run(command, args, options).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  if (!resetToSibling && args.includes("merge") && args.includes(targetCommit)) {
                    resetToSibling = true;
                    runGit(checkout, ["reset", "--hard", siblingCommit]);
                  }
                }),
              ),
            );
          },
        }),
      );

      await expect(
        Effect.runPromise(updateCheckout(checkout, false).pipe(Effect.provide(processLayer))),
      ).rejects.toThrow("process.exit(2)");

      expect(resetToSibling).toBe(true);
      expect(errors.join("\n")).toContain(
        `HEAD moved unexpectedly from ${headBefore.slice(0, 7)} to ${siblingCommit.slice(0, 7)} without incorporating ${targetCommit.slice(0, 7)} during update`,
      );
      expect(logs.join("\n")).not.toContain("Updated ");
      expect(nonGitCalls).toEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it("refuses before install or sync when HEAD switches or detaches after merge", async () => {
    for (const afterRef of [
      { name: "other branch", result: "refs/heads/other\n", actual: "refs/heads/other" },
      {
        name: "detached HEAD",
        result: { exitCode: 1, stdout: "", stderr: "" },
        actual: "detached HEAD",
      },
    ] as const) {
      const home = scratchRoot(`post-merge-ref-${afterRef.name.replaceAll(" ", "-")}`);
      const logs = captureLog();
      const errors = captureFailure();
      const calls: Array<RecordedSpawn> = [];
      let sawMerge = false;
      const service = recordingProcess(calls, (command, args) => {
        if (args.includes("merge")) sawMerge = true;
        if (sawMerge && args.includes("symbolic-ref")) return afterRef.result;
        return movedCheckoutStdout(["bun.lock"])(command, args);
      });

      await expect(
        Effect.runPromise(updateCheckout(home, false).pipe(Effect.provide(service))),
      ).rejects.toThrow("process.exit(2)");

      expect(errors.join("\n")).toContain(
        `HEAD changed from refs/heads/main to ${afterRef.actual} after merge - update aborted`,
      );
      expect(logs.join("\n")).not.toContain("Updated ");
      expect(calls.filter((call) => call.command !== "git")).toEqual([]);
    }
  });

  it("refuses a checkout whose porcelain v2 status reports no upstream", async () => {
    const home = scratchRoot("no-upstream");
    const errors = captureFailure();
    const calls: Array<RecordedSpawn> = [];
    const noUpstream = recordingProcess(calls, (_command, args) =>
      args.includes("status") ? `# branch.oid ${BEFORE_HEAD}\n# branch.head main\n` : "",
    );

    await expect(
      Effect.runPromise(updateCheckout(home, true).pipe(Effect.provide(noUpstream))),
    ).rejects.toThrow("process.exit(2)");
    expect(errors.join("\n")).toContain("current branch has no upstream");
  });

  it("refuses a checkout whose upstream tracking ref was deleted", async () => {
    const home = scratchRoot("deleted-upstream");
    const errors = captureFailure();
    const calls: Array<RecordedSpawn> = [];
    const deletedUpstream = recordingProcess(calls, (_command, args) =>
      args.includes("status")
        ? `# branch.oid ${BEFORE_HEAD}\n# branch.head main\n# branch.upstream origin/main\n`
        : "",
    );

    await expect(
      Effect.runPromise(updateCheckout(home, true).pipe(Effect.provide(deletedUpstream))),
    ).rejects.toThrow("process.exit(2)");
    expect(errors.join("\n")).toContain("current branch has no upstream");
    expect(calls.some((call) => call.args.includes("fetch") || call.args.includes("merge"))).toBe(
      false,
    );
  });

  it("refuses a checkout with an unborn HEAD", async () => {
    const home = scratchRoot("unborn-head");
    const errors = captureFailure();
    const calls: Array<RecordedSpawn> = [];
    const unbornHead = recordingProcess(calls, (_command, args) =>
      args.includes("status") ? "# branch.oid (initial)\n# branch.head main\n" : "",
    );

    await expect(
      Effect.runPromise(updateCheckout(home, true).pipe(Effect.provide(unbornHead))),
    ).rejects.toThrow("process.exit(2)");
    expect(errors.join("\n")).toContain("unborn HEAD");
    expect(calls.some((call) => call.args.includes("fetch") || call.args.includes("merge"))).toBe(
      false,
    );
  });

  it(
    "completes cleanly when the pulled commit removes lazy updater modules",
    () => {
      const repoRoot = resolve(import.meta.dirname, "..", "..", "..");
      const sandbox = scratchRoot("prepull-imports");
      const remote = join(sandbox, "remote.git");
      const checkout = join(sandbox, "checkout");
      const pusher = join(sandbox, "pusher");
      const userHome = join(sandbox, "home");
      mkdirSync(checkout, { recursive: true });
      mkdirSync(userHome, { recursive: true });

      const runGit = (cwd: string, args: ReadonlyArray<string>) => {
        const res = childProcess.spawnSync("git", args, {
          cwd,
          encoding: "utf8",
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: "Test",
            GIT_AUTHOR_EMAIL: "test@example.com",
            GIT_COMMITTER_NAME: "Test",
            GIT_COMMITTER_EMAIL: "test@example.com",
          },
        });
        expect(res.status, `git ${args.join(" ")}: ${res.stderr}`).toBe(0);
      };

      runGit(sandbox, ["init", "--bare", "-b", "main", remote]);
      runGit(checkout, ["init", "-b", "main"]);
      cpSync(join(repoRoot, "package.json"), join(checkout, "package.json"));
      cpSync(join(repoRoot, "cli", "src"), join(checkout, "cli", "src"), { recursive: true });
      cpSync(join(repoRoot, "cli", "docs"), join(checkout, "cli", "docs"), { recursive: true });
      cpSync(join(repoRoot, "SoT"), join(checkout, "SoT"), { recursive: true });
      writeFileSync(join(checkout, ".git", "info", "exclude"), "node_modules\n");
      runGit(checkout, ["add", "."]);
      runGit(checkout, ["commit", "-m", "base"]);
      runGit(checkout, ["remote", "add", "origin", remote]);
      runGit(checkout, ["push", "-u", "origin", "main"]);

      runGit(sandbox, ["clone", remote, pusher]);
      rmSync(join(pusher, "cli", "src", "engine-native", "ompFullSync.ts"));
      rmSync(join(pusher, "cli", "src", "engine-native", "ompKitPlugin.ts"));
      runGit(pusher, ["add", "-A"]);
      runGit(pusher, ["commit", "-m", "remove lazy updater modules"]);
      runGit(pusher, ["push", "origin", "main"]);

      symlinkSync(
        join(repoRoot, "node_modules"),
        join(checkout, "node_modules"),
        process.platform === "win32" ? "junction" : "dir",
      );

      const result = childProcess.spawnSync(
        BUN_RUNTIME,
        ["--no-env-file", join(checkout, "cli", "src", "main.ts"), "update", "--no-sync"],
        {
          encoding: "utf8",
          timeout: SPAWN_TIMEOUT_MS,
          env: {
            ...process.env,
            HOME: userHome,
            USERPROFILE: userHome,
            DOCKS_KIT_HOME: checkout,
            PI_CODING_AGENT_DIR: "",
            PI_CONFIG_DIR: "",
            OMP_PROFILE: "",
            XDG_CONFIG_HOME: "",
            XDG_DATA_HOME: "",
          },
        },
      );

      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
      expect(result.stdout).toContain("omp plugin upgrade docks-kit-omp");
      expect(existsSync(join(checkout, "cli", "src", "engine-native", "ompFullSync.ts"))).toBe(
        false,
      );
    },
    SPAWN_TIMEOUT_MS,
  );
});

describe("checkout dependency reinstall", () => {
  it.each(["package.json", "bun.lock"])(
    "reinstalls in the checkout before the chained sync when the pull changes %s",
    async (file) => {
      const home = scratchRoot("deps");
      writeFileSync(join(home, "bun.lock"), "lock\n");
      vi.spyOn(console, "log").mockImplementation(() => undefined);
      const calls: Array<RecordedCwdSpawn> = [];
      await Effect.runPromise(
        updateCheckout(home, false).pipe(
          Effect.provide(cwdRecordingProcess(calls, movedCheckoutStdout([file]))),
        ),
      );
      expect(calls.filter((call) => call.command === process.execPath)).toEqual([
        { command: process.execPath, args: ["install", "--frozen-lockfile"], cwd: home },
        {
          command: process.execPath,
          args: [join(home, "cli", "src", "main.ts"), "sync"],
          cwd: undefined,
        },
      ]);
    },
  );

  it("reinstalls on CRLF diff lines and scopes git diff to dependency files", async () => {
    const home = scratchRoot("deps-crlf");
    mkdirSync(join(home, "node_modules"), { recursive: true });
    writeFileSync(join(home, "bun.lock"), "lock-new\n");
    writeFileSync(join(home, "node_modules", ".docks-kit-bun.lock"), "lock-old\n");
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const calls: Array<RecordedCwdSpawn> = [];

    await Effect.runPromise(
      updateCheckout(home, true).pipe(
        Effect.provide(cwdRecordingProcess(calls, movedCheckoutStdout(["bun.lock"], "\r\n"))),
      ),
    );

    const diffCall = calls.find((call) => call.args.includes("--name-only"));
    expect(diffCall?.args).toEqual([
      "-C",
      home,
      "diff",
      "--name-only",
      BEFORE_HEAD,
      AFTER_HEAD,
      "--",
      "bun.lock",
      "package.json",
    ]);
    expect(calls.filter(isInstall)).toHaveLength(1);
    expect(readFileSync(join(home, "node_modules", ".docks-kit-bun.lock"), "utf8")).toBe(
      "lock-new\n",
    );
  });

  it("invalidates the install stamp when bun install fails", async () => {
    const home = scratchRoot("deps-stamp-fail");
    mkdirSync(join(home, "node_modules"), { recursive: true });
    const stamp = join(home, "node_modules", ".docks-kit-bun.lock");
    writeFileSync(join(home, "bun.lock"), "lock-new\n");
    writeFileSync(stamp, "lock-old\n");
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    captureFailure();
    const calls: Array<RecordedCwdSpawn> = [];

    await expect(
      Effect.runPromise(
        updateCheckout(home, true).pipe(
          Effect.provide(
            cwdRecordingProcess(calls, movedCheckoutStdout(["bun.lock"]), (command, args) =>
              isInstall({ command, args }) ? 1 : 0,
            ),
          ),
        ),
      ),
    ).rejects.toThrow("process.exit(1)");

    expect(existsSync(stamp)).toBe(false);
  });

  it("refuses to stamp when bun.lock changes during bun install", async () => {
    const home = scratchRoot("deps-stamp-drift");
    mkdirSync(join(home, "node_modules"), { recursive: true });
    const lock = join(home, "bun.lock");
    const stamp = join(home, "node_modules", ".docks-kit-bun.lock");
    writeFileSync(lock, "lock-before\n");
    writeFileSync(stamp, "lock-old\n");
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const errors = captureFailure();
    const gitOut = movedCheckoutStdout(["bun.lock"]);
    const processLayer = Layer.succeed(
      HostProcess,
      HostProcess.of({
        run: (command, args) =>
          Effect.sync((): ProcessResult => {
            if (isInstall({ command, args })) {
              expect(existsSync(stamp)).toBe(false);
              writeFileSync(lock, "lock-mutated\n");
              return { exitCode: 0, stdout: "", stderr: "" };
            }
            return { exitCode: 0, stdout: gitOut(command, args), stderr: "" };
          }),
      }),
    );

    await expect(
      Effect.runPromise(updateCheckout(home, true).pipe(Effect.provide(processLayer))),
    ).rejects.toThrow("process.exit(1)");

    expect(errors.join("\n")).toContain("bun.lock changed during the install");
    expect(existsSync(stamp)).toBe(false);
  });

  it("fails before bun install when bun.lock cannot be read", async () => {
    const home = scratchRoot("deps-unreadable-lock");
    mkdirSync(join(home, "bun.lock"));
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const errors = captureFailure();
    const calls: Array<RecordedCwdSpawn> = [];

    await expect(
      Effect.runPromise(
        updateCheckout(home, true).pipe(
          Effect.provide(cwdRecordingProcess(calls, movedCheckoutStdout(["bun.lock"]))),
        ),
      ),
    ).rejects.toThrow("process.exit(1)");

    expect(errors.join("\n")).toContain(`could not read ${join(home, "bun.lock")}`);
    expect(calls.some(isInstall)).toBe(false);
  });

  it("advises restoring bun.lock first when bun.lock is missing before install", async () => {
    const home = scratchRoot("deps-missing-lock");
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const errors = captureFailure();
    const calls: Array<RecordedCwdSpawn> = [];

    await expect(
      Effect.runPromise(
        updateCheckout(home, true).pipe(
          Effect.provide(cwdRecordingProcess(calls, movedCheckoutStdout(["package.json"]))),
        ),
      ),
    ).rejects.toThrow("process.exit(1)");

    expect(errors.join("\n")).toContain(`could not read ${join(home, "bun.lock")}`);
    expect(errors.join("\n")).toContain(
      `restore bun.lock in ${home} first, then run 'bun install --frozen-lockfile'`,
    );
    expect(calls.some(isInstall)).toBe(false);
  });

  it("fails before merge and bun install when the old install stamp cannot be deleted", async () => {
    const home = scratchRoot("deps-undeletable-stamp");
    writeFileSync(join(home, "bun.lock"), "lock\n");
    const stamp = join(home, "node_modules", ".docks-kit-bun.lock");
    mkdirSync(stamp, { recursive: true });
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const errors = captureFailure();
    const calls: Array<RecordedCwdSpawn> = [];

    await expect(
      Effect.runPromise(
        updateCheckout(home, true).pipe(
          Effect.provide(cwdRecordingProcess(calls, movedCheckoutStdout(["bun.lock"]))),
        ),
      ),
    ).rejects.toThrow("process.exit(1)");

    expect(errors.join("\n")).toContain(`could not remove ${stamp}`);
    expectPreMergeRecovery(errors, true);
    expect(calls.some((call) => call.args.includes("merge"))).toBe(false);
    expect(calls.some(isInstall)).toBe(false);
  });

  it("refuses to run bun install if the Bun binary inode changes during the merge", async () => {
    const home = scratchRoot("deps-bun-replaced");
    writeFileSync(join(home, "bun.lock"), "lock\n");
    const bin = scratchRoot("bun-bin");
    const runtime = join(bin, hostOs().bunExecutableName);
    writeFileSync(runtime, "original", { mode: 0o755 });
    vi.stubEnv("PATH", bin);
    vi.stubEnv("BUN_INSTALL", undefined);
    vi.stubGlobal("Bun", { isStandaloneExecutable: true });
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const errors = captureFailure();
    const calls: Array<RecordedSpawn> = [];
    const gitOut = movedCheckoutStdout(["bun.lock"]);
    const processLayer = recordingProcess(calls, (command, args) => {
      if (command === "git" && args.includes("merge")) {
        const replacement = join(bin, `${hostOs().bunExecutableName}.replacement`);
        writeFileSync(replacement, "replaced-binary", { mode: 0o755 });
        renameSync(replacement, runtime);
      }
      return gitOut(command, args);
    });

    await expect(
      Effect.runPromise(updateCheckout(home, true).pipe(Effect.provide(processLayer))),
    ).rejects.toThrow("process.exit(1)");

    expect(errors.join("\n")).toContain("Bun changed during the update");
    expect(calls.filter((call) => call.command !== "git")).toEqual([]);
  });

  it("removes partially written temp stamp files when writing to the temp fd fails", async () => {
    const home = scratchRoot("deps-stamp-write-fail");
    const nodeModules = join(home, "node_modules");
    const stamp = join(nodeModules, ".docks-kit-bun.lock");
    mkdirSync(nodeModules, { recursive: true });
    writeFileSync(join(home, "bun.lock"), "lock-new\n");
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const errors = captureFailure();
    let sawTempFile = false;
    fsWriteHook.onFdWrite = (fd, _data, write) => {
      sawTempFile = readdirSync(nodeModules).some((name) => name.endsWith(".tmp"));
      write(fd, "partial");
      const err = Object.assign(new Error("EFBIG: file too large, write"), { code: "EFBIG" });
      throw err;
    };
    const calls: Array<RecordedCwdSpawn> = [];

    await expect(
      Effect.runPromise(
        updateCheckout(home, true).pipe(
          Effect.provide(cwdRecordingProcess(calls, movedCheckoutStdout(["bun.lock"]))),
        ),
      ),
    ).rejects.toThrow("process.exit(1)");

    expect(sawTempFile).toBe(true);
    expect(errors.join("\n")).toContain(`could not write ${stamp}: EFBIG`);
    expect(readdirSync(nodeModules).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    expect(existsSync(stamp)).toBe(false);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0).each([false, true])(
    "keeps HEAD untouched on stamp-removal failure for a package.json-only update and recovers on retry (skipSync=%s)",
    async (skipSync) => {
      const sandbox = scratchRoot("pkg-stamp-recovery");
      const remote = join(sandbox, "remote.git");
      const checkout = join(sandbox, "checkout");
      const pusher = join(sandbox, "pusher");
      mkdirSync(checkout, { recursive: true });

      const runGit = (cwd: string, args: ReadonlyArray<string>): string => {
        const res = childProcess.spawnSync("git", args, {
          cwd,
          encoding: "utf8",
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: "Test",
            GIT_AUTHOR_EMAIL: "test@example.com",
            GIT_COMMITTER_NAME: "Test",
            GIT_COMMITTER_EMAIL: "test@example.com",
          },
        });
        expect(res.status, `git ${args.join(" ")}: ${res.stderr}`).toBe(0);
        return res.stdout.trim();
      };

      runGit(sandbox, ["init", "--bare", "-b", "main", remote]);
      runGit(checkout, ["init", "-b", "main"]);
      writeFileSync(
        join(checkout, "package.json"),
        `${JSON.stringify({ name: "docks-kit", version: "0.1.0" }, null, 2)}\n`,
      );
      writeFileSync(join(checkout, "bun.lock"), "lock-v1\n");
      writeFileSync(join(checkout, ".git", "info", "exclude"), "node_modules\n");
      runGit(checkout, ["add", "."]);
      runGit(checkout, ["commit", "-m", "base"]);
      runGit(checkout, ["remote", "add", "origin", remote]);
      runGit(checkout, ["push", "-u", "origin", "main"]);
      const headBefore = runGit(checkout, ["rev-parse", "HEAD"]);

      const nodeModules = join(checkout, "node_modules");
      const stamp = join(nodeModules, ".docks-kit-bun.lock");
      mkdirSync(nodeModules, { recursive: true });
      writeFileSync(stamp, "lock-v1\n");

      runGit(sandbox, ["clone", remote, pusher]);
      writeFileSync(
        join(pusher, "package.json"),
        `${JSON.stringify({ name: "docks-kit", version: "0.1.1" }, null, 2)}\n`,
      );
      runGit(pusher, ["add", "package.json"]);
      runGit(pusher, ["commit", "-m", "package.json only bump"]);
      runGit(pusher, ["push", "origin", "main"]);
      const headAfter = runGit(pusher, ["rev-parse", "HEAD"]);

      vi.spyOn(console, "log").mockImplementation(() => undefined);
      const errors = captureFailure();
      const bunCalls: Array<{
        readonly args: ReadonlyArray<string>;
        readonly cwd: string | undefined;
        readonly stampPresent: boolean;
        readonly head: string;
      }> = [];
      const processLayer = Layer.succeed(
        HostProcess,
        HostProcess.of({
          run: (command, args, options) => {
            if (command === "git") return liveHostProcess.run(command, args, options);
            return Effect.sync((): ProcessResult => {
              bunCalls.push({
                args: [...args],
                cwd: options?.cwd,
                stampPresent: existsSync(stamp),
                head: runGit(checkout, ["rev-parse", "HEAD"]),
              });
              return { exitCode: 0, stdout: "", stderr: "" };
            });
          },
        }),
      );

      chmodSync(nodeModules, 0o555);
      try {
        await expect(
          Effect.runPromise(updateCheckout(checkout, skipSync).pipe(Effect.provide(processLayer))),
        ).rejects.toThrow("process.exit(1)");
      } finally {
        chmodSync(nodeModules, 0o755);
      }

      const preMergeStderr = errors.join("\n");
      expect(preMergeStderr).toContain(`update aborted before merge: could not remove ${stamp}`);
      expect(preMergeStderr).toContain(
        `- fix the cause, then re-run '${skipSync ? "docks-kit update --no-sync" : "docks-kit update"}'`,
      );
      expectPreMergeRecovery(errors, skipSync);
      expect(runGit(checkout, ["rev-parse", "HEAD"])).toBe(headBefore);
      expect(bunCalls).toEqual([]);
      expect(readFileSync(stamp, "utf8")).toBe("lock-v1\n");

      errors.length = 0;
      await Effect.runPromise(
        updateCheckout(checkout, skipSync).pipe(Effect.provide(processLayer)),
      );

      expect(errors).toEqual([]);
      expect(runGit(checkout, ["rev-parse", "HEAD"])).toBe(headAfter);
      const expectedCalls = [
        {
          args: ["install", "--frozen-lockfile"],
          cwd: checkout,
          stampPresent: false,
          head: headAfter,
        },
        ...(skipSync
          ? []
          : [
              {
                args: [join(checkout, "cli", "src", "main.ts"), "sync"],
                cwd: undefined,
                stampPresent: true,
                head: headAfter,
              },
            ]),
      ];
      expect(bunCalls).toEqual(expectedCalls);
      expect(readFileSync(stamp, "utf8")).toBe("lock-v1\n");
      expect(readdirSync(nodeModules).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it("routes stamp publication failures through phaseFailure and cleans up temp files", async () => {
    const home = scratchRoot("deps-stamp-publish-fail");
    const nodeModules = join(home, "node_modules");
    const stamp = join(nodeModules, ".docks-kit-bun.lock");
    mkdirSync(nodeModules, { recursive: true });
    writeFileSync(join(home, "bun.lock"), "lock-new\n");
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const errors = captureFailure();
    const gitOut = movedCheckoutStdout(["bun.lock"]);
    const processLayer = Layer.succeed(
      HostProcess,
      HostProcess.of({
        run: (command, args) =>
          Effect.sync((): ProcessResult => {
            if (isInstall({ command, args })) {
              mkdirSync(stamp, { recursive: true });
              return { exitCode: 0, stdout: "", stderr: "" };
            }
            return { exitCode: 0, stdout: gitOut(command, args), stderr: "" };
          }),
      }),
    );

    await expect(
      Effect.runPromise(updateCheckout(home, true).pipe(Effect.provide(processLayer))),
    ).rejects.toThrow("process.exit(1)");

    expect(errors.join("\n")).toContain(`could not write ${stamp}`);
    expect(readdirSync(nodeModules).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("chains the sync without a reinstall when the pull changes no dependency file", async () => {
    const home = scratchRoot("nodeps");
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const calls: Array<RecordedCwdSpawn> = [];
    await Effect.runPromise(
      updateCheckout(home, false).pipe(
        Effect.provide(cwdRecordingProcess(calls, movedCheckoutStdout(["cli/src/a.ts"]))),
      ),
    );
    expect(calls.some((call) => call.args.includes("--name-only"))).toBe(true);
    expect(calls.some(isInstall)).toBe(false);
    expect(calls.at(-1)).toEqual({
      command: process.execPath,
      args: [join(home, "cli", "src", "main.ts"), "sync"],
      cwd: undefined,
    });
  });

  it.each([
    { failure: "missing Bun", profile: "plugin-only", skipSync: false },
    { failure: "missing Bun", profile: "default", skipSync: true },
    { failure: "failed install", profile: "plugin-only", skipSync: false },
    { failure: "failed install", profile: "default", skipSync: true },
  ] as const)(
    "omits sync advice after $failure for profile $profile (--no-sync: $skipSync)",
    async ({ failure, profile, skipSync }) => {
      vi.stubEnv("OMP_PROFILE", profile);
      if (failure === "missing Bun") {
        vi.stubGlobal("Bun", { isStandaloneExecutable: true });
        vi.stubEnv("PATH", scratchRoot("empty-path"));
        vi.stubEnv("BUN_INSTALL", undefined);
      }

      const home = scratchRoot("depsfail");
      writeFileSync(join(home, "bun.lock"), "lock\n");
      const logs = captureLog();
      const errors = captureFailure();
      const calls: Array<RecordedCwdSpawn> = [];
      const stdout = movedCheckoutStdout(["bun.lock"]);
      const children = cwdRecordingProcess(calls, stdout, (command, args) =>
        isInstall({ command, args }) ? 1 : 0,
      );
      await expect(
        Effect.runPromise(updateCheckout(home, skipSync).pipe(Effect.provide(children))),
      ).rejects.toThrow("process.exit(1)");
      expect(calls.some(isInstall)).toBe(failure === "failed install");
      if (failure === "missing Bun") {
        expectPreMergeRecovery(errors, skipSync);
        expect(calls.some((call) => call.args.includes("merge"))).toBe(false);
      } else {
        expectInstallOnlyRecovery(errors, home);
      }
      expect(logs.join("\n")).not.toContain("docks-kit sync");
    },
  );

  it("fails without a chained sync when the reinstall fails", async () => {
    const home = scratchRoot("depsfail");
    writeFileSync(join(home, "bun.lock"), "lock\n");
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const errors = captureFailure();
    const calls: Array<RecordedCwdSpawn> = [];
    await expect(
      Effect.runPromise(
        updateCheckout(home, false).pipe(
          Effect.provide(
            cwdRecordingProcess(calls, movedCheckoutStdout(["bun.lock"]), (command, args) =>
              isInstall({ command, args }) ? 1 : 0,
            ),
          ),
        ),
      ),
    ).rejects.toThrow("process.exit(1)");
    expect(errors).toEqual([
      `dependencies changed but 'bun install --frozen-lockfile' failed - fix the error, then run 'bun install --frozen-lockfile' in ${home} and docks-kit sync`,
    ]);
    expect(calls.filter(isInstall)).toEqual([
      { command: process.execPath, args: ["install", "--frozen-lockfile"], cwd: home },
    ]);
    expect(calls.some((call) => call.args.at(-1) === "sync")).toBe(false);
  });
});

describe("package update result", () => {
  it.each([
    [
      "the same root and the same version",
      "0.14.3",
      "0.14.3",
      true,
      { alreadyCurrent: true, message: "Already at the latest version (0.14.3)." },
    ],
    [
      "the same root and different versions",
      "0.14.2",
      "0.14.3",
      true,
      { alreadyCurrent: false, message: "Updated 0.14.2 -> 0.14.3." },
    ],
    [
      "different roots and the same version",
      "0.14.3",
      "0.14.3",
      false,
      {
        alreadyCurrent: false,
        message: "Installed 0.14.3 in the selected global package root.",
      },
    ],
    [
      "different roots and different versions",
      "0.14.2",
      "0.14.3",
      false,
      {
        alreadyCurrent: false,
        message: "Installed 0.14.3 in the selected global package root.",
      },
    ],
    ["a missing before version", "", "0.14.3", false, { alreadyCurrent: false, message: "" }],
    ["a missing after version", "0.14.2", "", false, { alreadyCurrent: false, message: "" }],
  ] as const)("reports %s", (_case, before, after, samePackageRoot, expected) => {
    expect(packageUpdateResult(before, after, samePackageRoot)).toEqual(expected);
  });
});

describe("package home comparison", () => {
  it("matches a Windows kit home against the mixed-separator updated home", () => {
    expect(
      samePackageHome(
        "C:\\Users\\u\\.bun\\install\\global\\node_modules\\docks-kit",
        "c:\\Users\\u\\.bun\\install\\global/node_modules/docks-kit",
        hostOs("windows"),
      ),
    ).toBe(true);
  });

  it("keeps a POSIX backslash as a filename character", () => {
    expect(samePackageHome("/a\\b", "/a/b", hostOs("linux"))).toBe(false);
  });
});

/** A PATH holding exactly the named shims, so resolution is the same on every host. */
const withPath = <A>(names: ReadonlyArray<string>, use: () => A): A => {
  const dir = mkdtempSync(join(tmpdir(), "docks-update-spawn-"));
  const savedPath = process.env["PATH"];
  try {
    for (const name of names) {
      const shim = join(dir, name);
      writeFileSync(shim, "");
      chmodSync(shim, 0o755);
    }
    process.env["PATH"] = dir;
    return use();
  } finally {
    // Assigning `undefined` would write the string "undefined" into the environment.
    if (savedPath === undefined) delete process.env["PATH"];
    else process.env["PATH"] = savedPath;
    rmSync(dir, { recursive: true, force: true });
  }
};

describe("host child spawning (exec HostProcess)", () => {
  const runOnHost = (command: string, args: ReadonlyArray<string>) =>
    Effect.runPromise(liveHostProcess.run(command, args, { host: hostOs("windows") }));

  it("keeps Windows shim arguments verbatim when invoking the command interpreter", async () => {
    spawnCalls.length = 0;
    spawnRecorder.recordSpawns = true;
    try {
      await withPath(["npx.cmd"], () => runOnHost("npx", ["a&b"]));
    } finally {
      spawnRecorder.recordSpawns = false;
    }

    const call = spawnCalls.at(-1);
    expect(call?.args.slice(0, 4)).toEqual(["/d", "/v:off", "/s", "/c"]);
    expect(call?.command).toMatch(/(?:^|[\\/])cmd\.exe$/i);
    expect(call?.args.at(-1)).toContain("a^^^&b");
    // Re-quoting by libuv would invalidate the command line's cmd.exe escaping.
    expect(call?.options["windowsVerbatimArguments"]).toBe(true);
  });

  it("reports an unresolvable Windows tool instead of spawning a pathless name", async () => {
    spawnCalls.length = 0;
    spawnRecorder.recordSpawns = true;
    let res: ProcessResult;
    try {
      // An empty PATH, so a runner that happens to hold this name cannot answer.
      res = await withPath([], () => runOnHost("docks-kit-absent-tool", ["--version"]));
    } finally {
      spawnRecorder.recordSpawns = false;
    }

    expect(spawnCalls).toEqual([]);
    expect(res.exitCode).toBeNull();
    expect(res.error?.message).toBe("command not found on PATH: docks-kit-absent-tool");
  });
});

describe("update children through the process service", () => {
  const refusal =
    'argument "100%" contains a percent sign (%), which cannot be escaped on a cmd command line; the caller must pass the value another way.';

  it("prints the encoder's text and exits 2 for a refused argument", async () => {
    const errors = captureFailure();
    const refusing = Layer.succeed(
      HostProcess,
      HostProcess.of({ run: () => Effect.fail(new HostArgumentRefused({ message: refusal })) }),
    );

    await expect(
      Effect.runPromise(
        updateCheckout(scratchRoot("refused"), false).pipe(Effect.provide(refusing)),
      ),
    ).rejects.toThrow("process.exit(2)");
    expect(errors).toEqual([refusal]);
  });

  it.each([
    { profile: "default", skipSync: false, adviseSync: true },
    { profile: "default", skipSync: true, adviseSync: false },
    { profile: "plugin-only", skipSync: false, adviseSync: false },
  ])(
    "recovers a refused frozen install for $profile (skipSync=$skipSync)",
    async ({ profile, skipSync, adviseSync }) => {
      vi.stubEnv("OMP_PROFILE", profile);
      const home = scratchRoot("refused-install");
      writeFileSync(join(home, "bun.lock"), "lock\n");
      const git = movedCheckoutStdout(["bun.lock"]);
      const errors = captureFailure();
      const logs = captureLog();
      const attempts: Array<ReadonlyArray<string>> = [];
      const children = HostProcess.of({
        run: (command, args) => {
          if (command === "git") {
            return Effect.succeed({ exitCode: 0, stdout: git(command, args), stderr: "" });
          }
          attempts.push(args);
          return Effect.fail(new HostArgumentRefused({ message: refusal }));
        },
      });

      await expect(
        Effect.runPromise(
          updateCheckout(home, skipSync).pipe(Effect.provideService(HostProcess, children)),
        ),
      ).rejects.toThrow("process.exit(2)");
      expect(attempts).toEqual([["install", "--frozen-lockfile"]]);
      const message = errors.join("\n");
      expect(message).toContain(refusal);
      expect(message).toContain(`run 'bun install --frozen-lockfile' in ${home}`);
      expect(message).toMatch(/PATH.*then run/);
      expect(message.includes("docks-kit sync")).toBe(adviseSync);
      expect(logs.join("\n")).not.toContain("docks-kit sync");
    },
  );

  it.each([
    { stage: "add", manager: "bun", skipSync: false, root: false },
    { stage: "pm", manager: "bun", skipSync: true, root: true },
    { stage: "install", manager: "npm", skipSync: true, root: false },
    { stage: "root", manager: "npm", skipSync: false, root: true },
  ])(
    "recovers a launch error from $manager $stage (skipSync=$skipSync)",
    async ({ stage, manager, skipSync, root }) => {
      vi.stubEnv("BUN_INSTALL", undefined);
      vi.stubEnv("BUN_INSTALL_GLOBAL_DIR", undefined);
      const home =
        manager === "bun"
          ? bunGlobalPackage("old.js", ["old.js"]).home
          : scratchRoot("npm", "node_modules");
      const calls: Array<RecordedSpawn> = [];
      const errors = captureFailure();
      const service = recordingProcess(calls, (_command, args) =>
        args[0] === stage
          ? { exitCode: null, stdout: "", stderr: "", error: new Error("launch denied") }
          : "",
      );
      await expect(
        Effect.runPromise(updatePackage(home, skipSync).pipe(Effect.provide(service))),
      ).rejects.toThrow("process.exit(1)");
      const message = errors.join("\n");
      expect(message).toContain(`${manager} ${stage}`);
      expect(message).toContain("launch denied");
      expect(message).toContain(`check the ${manager} installation`);
      expect(message).toContain(skipSync ? "'docks-kit update --no-sync'" : "'docks-kit update'");
      expect(message.includes("global package update completed")).toBe(root);
      expect(message).not.toContain("docks-kit sync");
      expect(calls.map((call) => call.args[0])).toEqual(
        root ? [manager === "bun" ? "add" : "install", stage] : [stage],
      );
    },
  );

  it.each([
    { stage: "add", skipSync: true },
    { stage: "pm", skipSync: false },
    { stage: "sync", skipSync: false },
  ] as const)("recovers a refused package child at $stage", async ({ stage, skipSync }) => {
    const installed = bunGlobalPackage("old.js", ["old.js"]);
    const selected = bunGlobalPackage("new.js", ["new.js"]);
    const errors = captureFailure();
    const logs = captureLog();
    const attempts: Array<string> = [];
    const children = HostProcess.of({
      run: (_command, args) => {
        const phase = args.at(-1) === "sync" ? "sync" : (args[0] ?? "");
        attempts.push(phase);
        if (phase === stage) return Effect.fail(new HostArgumentRefused({ message: refusal }));
        return Effect.succeed({
          exitCode: 0,
          stdout: `${selected.globalDir} node_modules\n`,
          stderr: "",
        });
      },
    });

    await expect(
      Effect.runPromise(
        updatePackage(installed.home, skipSync).pipe(Effect.provideService(HostProcess, children)),
      ),
    ).rejects.toThrow("process.exit(2)");
    const message = errors.join("\n");
    expect(message).toContain(refusal);
    if (stage === "sync") {
      expect(attempts).toEqual(["add", "pm", "sync"]);
      const selectedHome = `${selected.globalDir}/node_modules/docks-kit`;
      expect(message).toContain(`Set DOCKS_KIT_HOME to ${selectedHome}. `);
      expect(message).toContain("launcher first on PATH");
      expect(message).toContain("docks-kit sync");
    } else {
      expect([...logs, message].join("\n")).not.toContain("docks-kit sync");
      if (stage === "pm") {
        expect(attempts).toEqual(["add", "pm"]);
        expect(message).toContain("global package update completed");
        expect(message).toContain("root could not be resolved");
      } else {
        expect(attempts).toEqual(["add"]);
        expect(message).not.toContain("update completed");
        expect(message).toContain("'docks-kit update --no-sync'");
      }
    }
  });

  /**
   * The live process service, with `git status` replaced by a child that
   * prints `script`: the budget of each pipe applies to that child.
   */
  const statusPrinting = (script: string): Layer.Layer<HostProcess> =>
    Layer.succeed(
      HostProcess,
      HostProcess.of({
        run: (command, args, options) =>
          args.includes("status")
            ? liveHostProcess.run(process.execPath, ["-e", script], options)
            : Effect.succeed({ exitCode: 0, stdout: "", stderr: "" }),
      }),
    );

  const statusOutcome = async (script: string, skipSync = false): Promise<string> => {
    const errors = captureFailure();
    const home = scratchRoot("status");
    await expect(
      Effect.runPromise(
        updateCheckout(home, skipSync).pipe(Effect.provide(statusPrinting(script))),
      ),
    ).rejects.toThrow("process.exit(2)");
    return (errors[0] ?? "").replace(home, "<home>");
  };
  it("takes the git status failed branch for 1.1 MiB on stdout", async () => {
    expect(await statusOutcome("process.stdout.write('x'.repeat(1_153_434))")).toMatch(
      /^git status failed in <home>: x+$/,
    );
  });
  it.each([false, true])(
    "keeps the retry flags for a dirty checkout with 600 KiB on each pipe (skipSync=%s)",
    async (skipSync) => {
      expect(
        await statusOutcome(
          "process.stdout.write(' M a'.repeat(153_600)); process.stderr.write('e'.repeat(614_400))",
          skipSync,
        ),
      ).toBe(
        `kit checkout <home> has local changes - commit or stash them, then re-run docks-kit update${skipSync ? " --no-sync" : ""}`,
      );
    },
  );
});
