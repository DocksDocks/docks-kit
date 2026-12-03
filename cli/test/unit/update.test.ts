import { afterEach, describe, expect, it, vi } from "vitest";
import { Effect, Layer } from "effect";
import * as childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import {
  packageManagerForHome,
  packageUpdateResult,
  resolveGlobalPackageHome,
  samePackageHome,
  updateCheckout,
  updatePackage,
} from "../../src/commands/update";
import {
  HostArgumentRefused,
  HostProcess,
  liveHostProcess,
  type ProcessOptions,
  type ProcessResult,
} from "../../src/engine-native/exec";
import { hostOs } from "../../src/engine-native/os";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const spawnCalls: Array<{
  command: string;
  args: Array<string>;
  options: Record<string, unknown>;
}> = [];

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

/** A process service that records each child and answers with the scripted stdout. */
const recordingProcess = (
  calls: Array<RecordedSpawn>,
  stdoutFor: (command: string, args: ReadonlyArray<string>) => string,
): Layer.Layer<HostProcess> =>
  Layer.succeed(
    HostProcess,
    HostProcess.of({
      run: (command, args) =>
        Effect.sync((): ProcessResult => {
          calls.push({ command, args: [...args] });
          return { exitCode: 0, stdout: stdoutFor(command, args), stderr: "" };
        }),
    }),
  );

/** A clean checkout on a branch with an upstream, already at the latest commit. */
const currentCheckoutStdout = (_command: string, args: ReadonlyArray<string>): string => {
  if (args.includes("@{u}")) return "origin/main";
  if (args.at(-1) === "HEAD") return "0123456789abcdef0123456789abcdef01234567";
  return "";
};

const roots: Array<string> = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const scratchRoot = (label: string): string => {
  const root = mkdtempSync(join(tmpdir(), `docks-update-${label}-`));
  roots.push(root);
  return root;
};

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
): Promise<void> =>
  Effect.runPromise(
    updatePackage(installed.home, false).pipe(
      Effect.provide(
        recordingProcess(calls, (command, args) =>
          command === "bun" && args.join(" ") === "pm -g ls"
            ? `${installed.globalDir} node_modules\n`
            : "",
        ),
      ),
    ),
  );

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
    const errors: Array<string> = [];
    vi.spyOn(console, "error").mockImplementation((...args: Array<unknown>) => {
      errors.push(args.map(String).join(" "));
    });
    vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`process.exit(${String(code)})`);
    });
    const calls: Array<RecordedSpawn> = [];
    await expect(runPackageUpdate(installed, calls)).rejects.toThrow("process.exit(1)");
    expect(errors).toEqual([message(installed.home)]);
    expect(calls.some((call) => call.args.at(-1) === "sync")).toBe(false);
  });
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
const movedCheckoutStdout = (touched: ReadonlyArray<string>) => {
  let headQueries = 0;
  return (_command: string, args: ReadonlyArray<string>): string => {
    if (args.includes("@{u}")) return "origin/main";
    if (args.at(-1) === "HEAD") return headQueries++ === 0 ? BEFORE_HEAD : AFTER_HEAD;
    if (args.includes("--count")) return "1";
    if (args.includes("--name-only")) return [...touched, "README.md"].join("\n");
    return "";
  };
};

const isInstall = (call: RecordedSpawn): boolean =>
  call.command === process.execPath && call.args.join(" ") === "install --frozen-lockfile";

describe("checkout dependency reinstall", () => {
  it.each(["package.json", "bun.lock"])(
    "reinstalls in the checkout before the chained sync when the pull changes %s",
    async (file) => {
      const home = scratchRoot("deps");
      // The lockfile that the install reads, and the folder that a real install creates.
      writeFileSync(join(home, "bun.lock"), "lock 1\n");
      mkdirSync(join(home, "node_modules"));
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
      // The install left the lockfile as it read it, so the launchers' stamp records it.
      expect(readFileSync(join(home, "node_modules", ".docks-kit-bun.lock"), "utf8")).toBe(
        "lock 1\n",
      );
    },
  );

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

  it("fails without a chained sync when the reinstall fails or the lockfile changes during it", async () => {
    const home = scratchRoot("depsfail");
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const errors: Array<string> = [];
    vi.spyOn(console, "error").mockImplementation((...args: Array<unknown>) => {
      errors.push(args.map(String).join(" "));
    });
    vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`process.exit(${String(code)})`);
    });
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

    // A successful install during which bun.lock changes refuses before the sync and writes no stamp.
    errors.splice(0);
    writeFileSync(join(home, "bun.lock"), "lock 1\n");
    mkdirSync(join(home, "node_modules"));
    const changedCalls: Array<RecordedCwdSpawn> = [];
    await expect(
      Effect.runPromise(
        updateCheckout(home, false).pipe(
          Effect.provide(
            cwdRecordingProcess(
              changedCalls,
              movedCheckoutStdout(["bun.lock"]),
              (command, args) => {
                if (isInstall({ command, args })) writeFileSync(join(home, "bun.lock"), "lock 2\n");
                return 0;
              },
            ),
          ),
        ),
      ),
    ).rejects.toThrow("process.exit(1)");
    expect(errors).toEqual([
      "bun.lock changed during the install; run docks-kit again to install it.",
    ]);
    expect(changedCalls.filter(isInstall)).toHaveLength(1);
    expect(changedCalls.some((call) => call.args.at(-1) === "sync")).toBe(false);
    expect(existsSync(join(home, "node_modules", ".docks-kit-bun.lock"))).toBe(false);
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
    const errors: Array<string> = [];
    vi.spyOn(console, "error").mockImplementation((...args: Array<unknown>) => {
      errors.push(args.map(String).join(" "));
    });
    vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`process.exit(${String(code)})`);
    });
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

  const statusOutcome = async (script: string): Promise<string> => {
    const errors: Array<string> = [];
    vi.spyOn(console, "error").mockImplementation((...args: Array<unknown>) => {
      errors.push(args.map(String).join(" "));
    });
    vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`process.exit(${String(code)})`);
    });
    const home = scratchRoot("status");
    await expect(
      Effect.runPromise(updateCheckout(home, false).pipe(Effect.provide(statusPrinting(script)))),
    ).rejects.toThrow("process.exit(2)");
    return (errors[0] ?? "").replace(home, "<home>");
  };

  it("takes the git status failed branch for 1.1 MiB on stdout", async () => {
    expect(await statusOutcome("process.stdout.write('x'.repeat(1_153_434))")).toMatch(
      /^git status failed in <home>: x+$/,
    );
  });

  it("takes the dirty checkout branch for 600 KiB on each pipe", async () => {
    expect(
      await statusOutcome(
        "process.stdout.write(' M a'.repeat(153_600)); process.stderr.write('e'.repeat(614_400))",
      ),
    ).toBe(
      "kit checkout <home> has local changes - commit or stash them, then re-run docks-kit update",
    );
  });
});
