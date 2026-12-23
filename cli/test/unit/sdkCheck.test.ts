import * as childProcess from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type BunCall,
  type BunResult,
  Stopped,
  allowListEnv,
  bunRunner,
  companionPinMismatches,
  countResult,
  nativeAddon,
  sdkCheck,
  sdkDeclarations,
  stopOnSignal,
} from "../../scripts/sdk-check";
import { tempDir } from "../lib/extensions/harness";
import { BOUNDED_IDLE_SCRIPT } from "../lib/spawnTimeout";

vi.mock("node:child_process", async (importOriginal) => {
  const original = await importOriginal<typeof childProcess>();
  return { ...original, spawn: vi.fn(original.spawn) };
});

afterEach(() => {
  vi.unstubAllEnvs();
});

const ADDON = nativeAddon(process.platform, process.arch);

function lockedCheckout(): string {
  const checkout = tempDir("sdk-check-");
  mkdirSync(join(checkout, "cli", "sdk-check"), { recursive: true });
  writeFileSync(join(checkout, "cli", "sdk-check", "package.json"), JSON.stringify(CHECK_MANIFEST));
  writeFileSync(join(checkout, "cli", "sdk-check", "bun.lock"), "{}\n");
  return checkout;
}

async function checkLines(
  checkout: string,
  run: (call: BunCall) => BunResult | Promise<BunResult>,
  execPath = join(tempDir("sdk-bun-"), "bun"),
  results: Array<boolean> = [],
  errors?: Array<string>,
): Promise<ReadonlyArray<string>> {
  const lines: Array<string> = [];
  const log = vi.spyOn(console, "log").mockImplementation((line: unknown) => {
    lines.push(String(line));
  });
  const error = vi.spyOn(console, "error").mockImplementation((line: unknown) => {
    errors?.push(String(line));
  });
  try {
    results.push(await sdkCheck(checkout, { execPath, run: async (call) => run(call) }));
  } finally {
    log.mockRestore();
    error.mockRestore();
  }
  return lines;
}

function writeInstall(project: string, addon: boolean): void {
  const modules = join(project, "node_modules");
  mkdirSync(join(modules, "@oh-my-pi", "pi-coding-agent"), { recursive: true });
  writeFileSync(
    join(modules, "@oh-my-pi", "pi-coding-agent", "package.json"),
    JSON.stringify(SDK_MANIFEST),
  );
  if (!addon) return;
  mkdirSync(join(modules, ADDON.leaf), { recursive: true });
  writeFileSync(join(modules, ADDON.leaf, ADDON.file), "addon");
}

const FAILED: BunResult = { ok: false, stdout: "", output: "" };
const INSTALLED: BunResult = { ok: true, stdout: "", output: "" };
const RUN_LOCK = join("cli", "sdk-check", "check-sdk.lock");

const SDK_MANIFEST = {
  name: "@oh-my-pi/pi-coding-agent",
  version: "19.2.1",
  dependencies: { "@oh-my-pi/omptype": "19.2.1", "@oh-my-pi/pi-ai": "19.2.1", zod: "4.6.6" },
};
const CHECK_MANIFEST = {
  devDependencies: {
    "@oh-my-pi/omptype": "19.2.1",
    "@oh-my-pi/pi-ai": "19.2.1",
    "@oh-my-pi/pi-coding-agent": "19.2.1",
  },
};

describe("SDK declarations", () => {
  it("names an @oh-my-pi key and an npm alias to an @oh-my-pi package in the given sections", () => {
    const manifest = {
      dependencies: { effect: "4.1.7", wire: "npm:@oh-my-pi/pi-wire@19.2.1" },
      devDependencies: { "@oh-my-pi/pi-ai": "19.2.1", vitest: "npm:vitest@5.1.2" },
      peerDependencies: { "@oh-my-pi/pi-tui": "19.2.1" },
    };
    expect(sdkDeclarations(manifest, ["dependencies", "devDependencies"])).toEqual([
      "dependencies aliases wire to npm:@oh-my-pi/pi-wire@19.2.1",
      "devDependencies names @oh-my-pi/pi-ai",
    ]);
  });
});

describe("check:sdk", () => {
  it("refuses to install the check package without its lockfile", async () => {
    const checkout = tempDir("sdk-check-");
    mkdirSync(join(checkout, "cli", "sdk-check"), { recursive: true });
    writeFileSync(
      join(checkout, "cli", "sdk-check", "package.json"),
      JSON.stringify(CHECK_MANIFEST),
    );
    const lines: Array<string> = [];
    const log = vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    try {
      expect(await sdkCheck(checkout)).toBe(false);
    } finally {
      log.mockRestore();
    }
    expect(lines).toEqual([
      "[check:sdk] FAIL cli/sdk-check/bun.lock is missing, so no install ran",
    ]);
    expect(existsSync(join(checkout, "cli", "sdk-check", "node_modules"))).toBe(false);
  });

  it("gives each Bun child only PATH and private folders", async () => {
    vi.stubEnv("BUN_CONFIG_NO_VERIFY", "1");
    vi.stubEnv("npm_config_registry", "https://registry.example");
    const checkout = lockedCheckout();
    const calls: Array<BunCall> = [];
    let realRoot = "";
    const lines = await checkLines(checkout, (call) => {
      calls.push(call);
      realRoot = realpathSync.native(dirname(call.cwd));
      return { ok: false, stdout: "", output: "error: IntegrityCheckFailed" };
    });
    expect(lines).toEqual([
      "[check:sdk] ok cli/sdk-check/bun.lock exists, so the install is locked",
      "[check:sdk] FAIL the locked install of cli/sdk-check failed",
    ]);
    const [install] = calls;
    expect(calls).toHaveLength(1);
    expect(install?.args).toEqual([
      "install",
      "--frozen-lockfile",
      "--linker",
      "hoisted",
      "--no-env-file",
    ]);
    const root = dirname(install?.cwd ?? checkout);
    expect(install?.cwd).toBe(join(root, "project"));
    expect(realRoot.startsWith(checkout)).toBe(false);
    expect(install?.env).toEqual(allowListEnv(root));
    expect(Object.keys(install?.env ?? {}).sort()).toEqual(
      [
        "APPDATA",
        "BUN_INSTALL_CACHE_DIR",
        "HOME",
        "LOCALAPPDATA",
        "PATH",
        "PI_NATIVES_DIR",
        "TEMP",
        "TMP",
        "TMPDIR",
        "USERPROFILE",
        "XDG_CACHE_HOME",
        "XDG_CONFIG_HOME",
        "XDG_DATA_HOME",
      ].sort(),
    );
    for (const [name, value] of Object.entries(install?.env ?? {})) {
      if (name !== "PATH") expect(value.startsWith(root), name).toBe(true);
    }
    expect(existsSync(root)).toBe(false);
  });

  it("gives each check child the private environment and the isolation flags", async () => {
    const checkout = lockedCheckout();
    const calls: Array<BunCall> = [];
    await checkLines(checkout, (call) => {
      calls.push(call);
      if (call.args[0] !== "install") return FAILED;
      writeInstall(call.cwd, true);
      return INSTALLED;
    });
    const [install, ...checks] = calls;
    expect(checks).toHaveLength(5);
    for (const call of checks) {
      expect(call.env, call.args.join(" ")).toEqual(install?.env);
      expect(call.cwd).toBe(checkout);
      expect(call.args.slice(0, 2), call.args.join(" ")).toEqual(["--no-env-file", "--no-install"]);
    }
  });

  const ended = childProcess.spawnSync(process.execPath, ["-e", ""]).pid;
  const removal = `When no check:sdk run is active, remove ${RUN_LOCK}`;
  it.each([
    {
      label: "a PID that exists",
      lock: `${process.ppid}\n`,
      line: `${RUN_LOCK} names PID ${process.ppid}, and a process with PID ${process.ppid} exists; it can be another program, or a process that ended and was not yet reaped. ${removal}`,
    },
    {
      label: "a PID that does not exist",
      lock: `${ended}\n`,
      line: `${RUN_LOCK} names PID ${ended}, and no process with PID ${ended} exists. ${removal}`,
    },
    {
      label: "a PID past the safe integer range",
      lock: "9007199254740993\n",
      line: `${RUN_LOCK} names PID 9007199254740993, and no process with PID 9007199254740993 exists. ${removal}`,
    },
    { label: "no PID", lock: "", line: `${RUN_LOCK} names no PID. ${removal}` },
  ])("refuses a lock that holds $label and keeps it", async ({ lock: text, line }) => {
    const checkout = lockedCheckout();
    const lock = join(checkout, RUN_LOCK);
    writeFileSync(lock, text);
    const calls: Array<BunCall> = [];
    const results: Array<boolean> = [];
    const lines = await checkLines(
      checkout,
      (call) => {
        calls.push(call);
        return FAILED;
      },
      undefined,
      results,
    );
    expect(calls).toHaveLength(0);
    expect(results).toEqual([false]);
    expect(lines.at(-1)).toBe(`[check:sdk] FAIL ${line}`);
    expect(readFileSync(lock, "utf8")).toBe(text);
  });

  it("refuses a lock path that it cannot read and keeps it", async () => {
    const checkout = lockedCheckout();
    const lock = join(checkout, RUN_LOCK);
    mkdirSync(lock);
    const calls: Array<BunCall> = [];
    const results: Array<boolean> = [];
    const lines = await checkLines(
      checkout,
      (call) => {
        calls.push(call);
        return FAILED;
      },
      undefined,
      results,
    );
    expect(calls).toHaveLength(0);
    expect(results).toEqual([false]);
    const last = lines.at(-1) ?? "";
    expect(last.startsWith(`[check:sdk] FAIL could not read ${RUN_LOCK}: `), last).toBe(true);
    expect(last).toContain("EISDIR");
    expect(lstatSync(lock).isDirectory()).toBe(true);
  });

  it("holds the checkout lock with its own PID and removes it at the end", async () => {
    const checkout = lockedCheckout();
    const lock = join(checkout, RUN_LOCK);
    const held: Array<string> = [];
    await checkLines(checkout, () => {
      held.push(readFileSync(lock, "utf8"));
      return FAILED;
    });
    expect(held).toEqual([`${process.pid}\n`]);
    expect(existsSync(lock)).toBe(false);
  });

  it("removes the lock, the link, and the temporary project when a signal stops a check child", async () => {
    const checkout = lockedCheckout();
    const linked = join(checkout, "cli", "sdk-check", "node_modules");
    let root = "";
    const results: Array<boolean> = [];
    const lines = await checkLines(
      checkout,
      (call) => {
        if (call.args[0] !== "install") throw new Stopped("SIGINT");
        root = dirname(call.cwd);
        writeInstall(call.cwd, true);
        return INSTALLED;
      },
      undefined,
      results,
    );
    expect(lines.at(-1)).toBe("[check:sdk] FAIL check:sdk stopped by SIGINT");
    expect(results).toEqual([false]);
    expect(existsSync(join(checkout, RUN_LOCK))).toBe(false);
    expect(lstatSync(linked, { throwIfNoEntry: false })).toBe(undefined);
    expect(existsSync(root)).toBe(false);
  });

  it("keeps the exit code and the stop reason of the first signal", () => {
    const stop = new AbortController();
    const codes: Array<number> = [];
    for (const name of ["SIGINT", "SIGTERM"] as const) {
      stopOnSignal(stop, name, (code) => codes.push(code));
    }
    expect(codes).toEqual([130]);
    expect(stop.signal.reason).toBeInstanceOf(Stopped);
    expect(stop.signal.reason).toHaveProperty("signal", "SIGINT");
  });

  it("ends the running Bun child when the stop signal aborts and refuses each later call", async () => {
    const stop = new AbortController();
    const runner = bunRunner(60_000, stop.signal);
    const pidFile = join(tempDir("sdk-child-"), "pid");
    const call = {
      args: [
        "-e",
        `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); ${BOUNDED_IDLE_SCRIPT}`,
      ],
      cwd: dirname(pidFile),
      env: { PATH: process.env["PATH"] ?? "" },
    };
    const reason = new Error("stopped");
    vi.mocked(childProcess.spawn).mockClear();
    const running = runner.run(call);
    const child = vi.mocked(childProcess.spawn).mock.results[0]?.value;
    try {
      const pid = await vi.waitFor(
        () => {
          const text = readFileSync(pidFile, "utf8");
          expect(text).toMatch(/^\d+$/u);
          return Number(text);
        },
        { timeout: 4_000, interval: 20 },
      );
      stop.abort(reason);
      const late = Promise.withResolvers<never>();
      const timer = setTimeout(
        () => late.reject(new Error("the call did not reject within 3 s")),
        3_000,
      );
      try {
        await expect(Promise.race([running, late.promise])).rejects.toBe(reason);
      } finally {
        clearTimeout(timer);
      }
      let probe: unknown;
      try {
        process.kill(pid, 0);
      } catch (error) {
        probe = error instanceof Error && "code" in error ? error.code : error;
      }
      expect(probe).toBe("ESRCH");
      vi.mocked(childProcess.spawn).mockClear();
      await expect(runner.run({ ...call, args: ["-e", ""] })).rejects.toBe(reason);
      expect(childProcess.spawn).not.toHaveBeenCalled();
    } finally {
      stop.abort(reason);
      if (child?.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
  });

  it("stops a Bun child that runs past its deadline", async () => {
    const started = Date.now();
    const result = await bunRunner(200).run({
      args: ["-e", BOUNDED_IDLE_SCRIPT],
      cwd: tempDir("sdk-child-"),
      env: { PATH: process.env["PATH"] ?? "" },
    });
    expect(Date.now() - started).toBeLessThan(4000);
    expect(result.ok).toBe(false);
    expect(result.output).toContain("did not end within 0.2 s");
  });

  it.each(["cleanup", "typed lint"])(
    "reports a %s failure and still removes the temporary project",
    async (failure) => {
      const checkout = lockedCheckout();
      const tools = '{"scratch_new":{}}';
      writeFileSync(join(checkout, "cli", "sdk-check", "hygiene-tools.json"), tools);
      const linked = join(checkout, "cli", "sdk-check", "node_modules");
      const errors: Array<string> = [];
      const diagnostic = "case.ts:4:9: await-thenable";
      let root = "";
      const results: Array<boolean> = [];
      const lines = await checkLines(
        checkout,
        (call) => {
          if (call.args[0] === "install") {
            root = dirname(call.cwd);
            writeInstall(call.cwd, true);
            return INSTALLED;
          }
          if (failure === "typed lint" && call.args.includes("lint")) {
            return { ...FAILED, output: diagnostic };
          }
          if (failure === "cleanup" && lstatSync(linked).isSymbolicLink()) {
            unlinkSync(linked);
            mkdirSync(linked);
            writeFileSync(join(linked, "kept"), "kept");
          }
          const script = call.args.at(-1) ?? "";
          const name = script.endsWith("approval-check.ts") ? "approval" : "catalog";
          const stdout = script.endsWith("tool-schemas.ts")
            ? tools
            : script.endsWith("-check.ts")
              ? `${name}: 1 cases, 0 differences\n`
              : "";
          return { ok: true, stdout, output: stdout };
        },
        undefined,
        results,
        errors,
      );
      const failures = lines.filter((line) => line.includes(" FAIL "));
      if (failure === "typed lint") {
        expect(failures).toEqual(["[check:sdk] FAIL type-aware lint of the repository"]);
        expect(errors).toEqual([diagnostic]);
        expect(lstatSync(linked, { throwIfNoEntry: false })).toBeUndefined();
      } else {
        expect(failures).toHaveLength(1);
        expect(failures[0]).toMatch(
          `[check:sdk] FAIL could not remove ${join("cli", "sdk-check", "node_modules")}: `,
        );
      }
      expect(results).toEqual([false]);
      expect(existsSync(root)).toBe(false);
      expect(existsSync(join(checkout, RUN_LOCK))).toBe(false);
    },
  );

  it.each([
    { label: "a missing addon", addon: false, besideBun: false },
    { label: "an addon beside Bun", addon: true, besideBun: true },
  ])("refuses without the verified native addon: $label", async ({ addon, besideBun }) => {
    const checkout = lockedCheckout();
    const execPath = join(tempDir("sdk-bun-"), "bun");
    if (besideBun) writeFileSync(join(dirname(execPath), ADDON.file), "other addon");
    const calls: Array<BunCall> = [];
    const lines = await checkLines(
      checkout,
      (call) => {
        calls.push(call);
        writeInstall(call.cwd, addon);
        return { ok: true, stdout: "", output: "" };
      },
      execPath,
    );
    expect(calls).toHaveLength(1);
    expect(lines.at(-1)).toBe(
      besideBun
        ? `[check:sdk] FAIL ${join(dirname(execPath), ADDON.file)} could load in place of the verified native addon`
        : `[check:sdk] FAIL the verified native addon ${ADDON.leaf}/${ADDON.file} is not in the install`,
    );
    expect(
      lstatSync(join(checkout, "cli", "sdk-check", "node_modules"), { throwIfNoEntry: false }),
    ).toBe(undefined);
  });

  it.each(["a folder", "a dangling link", "a link to another folder"])(
    "replaces a stale node_modules: %s",
    async (stale) => {
      const checkout = lockedCheckout();
      const linked = join(checkout, "cli", "sdk-check", "node_modules");
      const other = join(tempDir("sdk-other-"), "modules");
      mkdirSync(other);
      writeFileSync(join(other, "kept"), "kept");
      if (stale === "a folder") {
        mkdirSync(linked);
        writeFileSync(join(linked, "stale"), "stale");
      } else {
        symlinkSync(
          stale === "a dangling link" ? join(checkout, "missing") : other,
          linked,
          "junction",
        );
      }
      let project = "";
      const seen: Array<string> = [];
      const lines = await checkLines(checkout, (call) => {
        if (call.args[0] === "install") {
          writeInstall(call.cwd, true);
          project = realpathSync.native(join(call.cwd, "node_modules"));
          return { ok: true, stdout: "", output: "" };
        }
        seen.push(realpathSync.native(linked));
        expect(existsSync(join(linked, "stale"))).toBe(false);
        return FAILED;
      });
      expect(lines).toContain(
        "[check:sdk] ok locked install in a temporary project with an allow-list environment",
      );
      expect(new Set(seen)).toEqual(new Set([project]));
      expect(lstatSync(linked, { throwIfNoEntry: false })).toBe(undefined);
      expect(readFileSync(join(other, "kept"), "utf8")).toBe("kept");
    },
  );

  it("accepts companion pins that equal the pins of the installed SDK", () => {
    expect(companionPinMismatches(CHECK_MANIFEST, SDK_MANIFEST)).toEqual([]);
  });

  it("names a companion that the check package pins at another version or not at all", () => {
    const checkManifest = {
      devDependencies: { "@oh-my-pi/pi-ai": "19.2.0", "@oh-my-pi/pi-coding-agent": "19.2.1" },
    };
    expect(companionPinMismatches(checkManifest, SDK_MANIFEST)).toEqual([
      "@oh-my-pi/omptype undefined, @oh-my-pi/pi-coding-agent requires 19.2.1",
      "@oh-my-pi/pi-ai 19.2.0, @oh-my-pi/pi-coding-agent requires 19.2.1",
    ]);
  });

  it("names a companion that the installed SDK no longer requires", () => {
    const sdkManifest = { ...SDK_MANIFEST, dependencies: { "@oh-my-pi/pi-ai": "19.2.1" } };
    expect(companionPinMismatches(CHECK_MANIFEST, sdkManifest)).toEqual([
      "@oh-my-pi/omptype 19.2.1, @oh-my-pi/pi-coding-agent requires undefined",
    ]);
  });

  it("passes a count check only on exit 0 with its own summary of at least one case and no difference", () => {
    expect(countResult("approval", true, "approval: 12 cases, 0 differences\n")).toEqual({
      ok: true,
      line: "approval: 12 cases, 0 differences",
    });
    expect(countResult("catalog", true, "")).toEqual({
      ok: false,
      line: "catalog: the check printed no count",
    });
    expect(countResult("approval", true, "approval: 0 cases, 0 differences\n").ok).toBe(false);
    expect(countResult("approval", true, "approval: 3 cases, 1 differences\n").ok).toBe(false);
    expect(countResult("approval", false, "approval: 12 cases, 0 differences\n").ok).toBe(false);
    expect(countResult("catalog", true, "approval: 12 cases, 0 differences\n").ok).toBe(false);
  });

  it("runs all 5 checks concurrently and reports them in deterministic order", async () => {
    const checkout = lockedCheckout();
    const tools = '{"scratch_new":{}}';
    writeFileSync(join(checkout, "cli", "sdk-check", "hygiene-tools.json"), tools);
    const pending: Array<{
      readonly call: BunCall;
      readonly done: (result: BunResult) => void;
    }> = [];
    const results: Array<boolean> = [];
    const runPromise = checkLines(
      checkout,
      (call) => {
        if (call.args[0] === "install") {
          writeInstall(call.cwd, true);
          return INSTALLED;
        }
        const deferred = Promise.withResolvers<BunResult>();
        pending.push({ call, done: deferred.resolve });
        if (pending.length === 5) {
          for (const entry of [...pending].reverse()) {
            const script = entry.call.args.at(-1) ?? "";
            const name = script.endsWith("approval-check.ts") ? "approval" : "catalog";
            const stdout = script.endsWith("tool-schemas.ts")
              ? tools
              : script.endsWith("-check.ts")
                ? `${name}: 2 cases, 0 differences\n`
                : "";
            entry.done({ ok: true, stdout, output: stdout });
          }
        }
        return deferred.promise;
      },
      undefined,
      results,
    );
    const lines = await runPromise;
    expect(pending).toHaveLength(5);
    expect(results).toEqual([true]);
    expect(lines).toEqual([
      "[check:sdk] ok cli/sdk-check/bun.lock exists, so the install is locked",
      "[check:sdk] ok locked install in a temporary project with an allow-list environment",
      "[check:sdk] ok @oh-my-pi/omptype and @oh-my-pi/pi-ai are pinned at the versions that @oh-my-pi/pi-coding-agent requires",
      "[check:sdk] ok type check of the extensions and the witness against @oh-my-pi/pi-coding-agent 19.2.1",
      "[check:sdk] ok label, description, and wire schema of scratch_new match cli/sdk-check/hygiene-tools.json",
      "[check:sdk] ok approval: 2 cases, 0 differences",
      "[check:sdk] ok catalog: 2 cases, 0 differences",
      "[check:sdk] ok type-aware lint of the repository",
    ]);
  });

  it("waits for every in-flight check child to settle before removing the link, temp dir, and lock", async () => {
    const checkout = lockedCheckout();
    const linked = join(checkout, "cli", "sdk-check", "node_modules");
    const lock = join(checkout, RUN_LOCK);
    let root = "";
    const slow = Promise.withResolvers<BunResult>();
    const fastSettled: Array<Promise<BunResult>> = [];
    let checksStarted = 0;
    const allStarted = Promise.withResolvers<void>();
    const results: Array<boolean> = [];
    const running = checkLines(
      checkout,
      (call) => {
        if (call.args[0] === "install") {
          root = dirname(call.cwd);
          writeInstall(call.cwd, true);
          return INSTALLED;
        }
        checksStarted += 1;
        if (checksStarted === 5) allStarted.resolve();
        if (checksStarted === 1) {
          const stopped = Promise.reject<BunResult>(new Stopped("SIGINT"));
          fastSettled.push(stopped);
          return stopped;
        }
        if (checksStarted === 5) return slow.promise;
        const failed = Promise.resolve(FAILED);
        fastSettled.push(failed);
        return failed;
      },
      undefined,
      results,
    );
    await allStarted.promise;
    await Promise.allSettled(fastSettled);
    await nextTurn();
    expect(lstatSync(linked, { throwIfNoEntry: false })).not.toBeUndefined();
    expect(existsSync(root)).toBe(true);
    expect(existsSync(lock)).toBe(true);
    slow.resolve(FAILED);
    const lines = await running;
    expect(lines.at(-1)).toBe("[check:sdk] FAIL check:sdk stopped by SIGINT");
    expect(results).toEqual([false]);
    expect(lstatSync(linked, { throwIfNoEntry: false })).toBeUndefined();
    expect(existsSync(root)).toBe(false);
    expect(existsSync(lock)).toBe(false);
  });

  it("reports preceding completed checks in deterministic order before failing when a later check rejects on spawn", async () => {
    const checkout = lockedCheckout();
    const tools = '{"scratch_new":{}}';
    writeFileSync(join(checkout, "cli", "sdk-check", "hygiene-tools.json"), tools);
    const linked = join(checkout, "cli", "sdk-check", "node_modules");
    const lock = join(checkout, RUN_LOCK);
    let root = "";
    const slowLint = Promise.withResolvers<BunResult>();
    const fastSettled: Array<Promise<BunResult>> = [];
    let checksStarted = 0;
    const allStarted = Promise.withResolvers<void>();
    const results: Array<boolean> = [];
    const running = checkLines(
      checkout,
      (call) => {
        if (call.args[0] === "install") {
          root = dirname(call.cwd);
          writeInstall(call.cwd, true);
          return INSTALLED;
        }
        checksStarted += 1;
        if (checksStarted === 5) allStarted.resolve();
        const script = call.args.at(-1) ?? "";
        if (script.endsWith("approval-check.ts")) {
          const failed = Promise.reject<BunResult>(new Error("spawn ENOENT"));
          fastSettled.push(failed);
          return failed;
        }
        if (call.args.includes("lint")) return slowLint.promise;
        if (script.endsWith("tool-schemas.ts")) {
          const schemas = Promise.resolve({ ok: true, stdout: tools, output: tools });
          fastSettled.push(schemas);
          return schemas;
        }
        if (script.endsWith("catalog-check.ts")) {
          const catalog = Promise.resolve({
            ok: true,
            stdout: "catalog: 2 cases, 0 differences\n",
            output: "catalog: 2 cases, 0 differences\n",
          });
          fastSettled.push(catalog);
          return catalog;
        }
        const ok = Promise.resolve({ ok: true, stdout: "", output: "" });
        fastSettled.push(ok);
        return ok;
      },
      undefined,
      results,
    );
    await allStarted.promise;
    await Promise.allSettled(fastSettled);
    await nextTurn();
    expect(lstatSync(linked, { throwIfNoEntry: false })).not.toBeUndefined();
    expect(existsSync(root)).toBe(true);
    expect(existsSync(lock)).toBe(true);
    slowLint.resolve({ ok: true, stdout: "", output: "" });
    const lines = await running;
    expect(results).toEqual([false]);
    expect(lines).toEqual([
      "[check:sdk] ok cli/sdk-check/bun.lock exists, so the install is locked",
      "[check:sdk] ok locked install in a temporary project with an allow-list environment",
      "[check:sdk] ok @oh-my-pi/omptype and @oh-my-pi/pi-ai are pinned at the versions that @oh-my-pi/pi-coding-agent requires",
      "[check:sdk] ok type check of the extensions and the witness against @oh-my-pi/pi-coding-agent 19.2.1",
      "[check:sdk] ok label, description, and wire schema of scratch_new match cli/sdk-check/hygiene-tools.json",
      "[check:sdk] FAIL the temporary install failed: spawn ENOENT",
    ]);
    expect(lstatSync(linked, { throwIfNoEntry: false })).toBeUndefined();
    expect(existsSync(root)).toBe(false);
    expect(existsSync(lock)).toBe(false);
  });
});
