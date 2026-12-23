import type * as FsModule from "node:fs";
import {
  accessSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, win32 } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { Effect } from "effect";
import { describe, expect, it, vi } from "vitest";
import {
  DEPENDENCIES,
  hostProbeExecutor,
  resolveDependency,
  resolvePath,
  resolveVersion,
  VERSION_PROBE_LIMIT_MS,
  type ProbeExecutor,
} from "../../src/engine-native/deps";
import {
  capture,
  HostProcess,
  liveHostProcess,
  type CaptureOutcome,
} from "../../src/engine-native/exec";
import { which, windowsSearchDirectory } from "../../src/engine-native/which";
import { hostOs } from "../../src/engine-native/os";
import {
  makeDependencyManager,
  makeEngineServices,
  makePlatform,
} from "../../src/engine-native/services";
import { verifiedVersion } from "../lib/toolchainManifest";

vi.mock("node:fs", async (importOriginal) => {
  const original = await importOriginal<typeof FsModule>();
  return {
    ...original,
    accessSync: vi.fn(original.accessSync),
    statSync: vi.fn(original.statSync),
  };
});

/** `capture` through the live process service. */
const captured = (cmd: string, args: ReadonlyArray<string>) =>
  Effect.runPromise(capture(cmd, args).pipe(Effect.provide(HostProcess.layer)));

describe("DependencyManager registry", () => {
  it("captures successful stdout and strips only trailing newlines", async () => {
    await expect(
      captured(process.execPath, ["-e", 'process.stdout.write(" kept  \\r\\n\\n")']),
    ).resolves.toBe(" kept  ");
  });

  it("returns empty output for a non-zero exit", async () => {
    await expect(
      captured(process.execPath, ["-e", 'process.stdout.write("discarded"); process.exitCode = 7']),
    ).resolves.toBe("");
  });

  it("returns empty output for a spawn error", async () => {
    await expect(captured("docks-kit-command-that-does-not-exist", [])).resolves.toBe("");
  });

  it("returns empty output when spawn rejects invalid arguments synchronously", async () => {
    await expect(captured("\0", [])).resolves.toBe("");
  });

  it("resolves bare POSIX tools and Windows command shims from a real PATH directory", () => {
    const directory = mkdtempSync(join(tmpdir(), "docks-exec-"));
    const previousPath = process.env["PATH"];
    const posixTool = join(directory, "docks-posix-tool");
    const windowsTool = join(directory, "docks-windows-tool.cmd");
    const firstWindowsTool = join(directory, "docks-windows-first.exe");
    const laterWindowsTool = join(directory, "docks-windows-first.cmd");
    try {
      writeFileSync(posixTool, "#!/bin/sh\nexit 0\n");
      chmodSync(posixTool, 0o755);
      writeFileSync(windowsTool, "@echo off\r\n");
      chmodSync(windowsTool, 0o644);
      writeFileSync(firstWindowsTool, "");
      writeFileSync(laterWindowsTool, "");
      chmodSync(firstWindowsTool, 0o644);
      chmodSync(laterWindowsTool, 0o644);
      process.env["PATH"] = directory;

      expect(which("docks-posix-tool", [""])).toBe(posixTool);
      expect(which("docks-windows-tool", [".exe", ".cmd", ".bat", ""])).toBe(windowsTool);
      expect(which(join(directory, "docks-windows-tool"), [".exe", ".cmd", ".bat", ""])).toBe(
        windowsTool,
      );
      expect(which("docks-windows-first", [".exe", ".cmd", ".bat", ""])).toBe(firstWindowsTool);
    } finally {
      if (previousPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = previousPath;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("splits a Windows PATH on semicolons outside quotes and strips one quote pair", () => {
    const directory = mkdtempSync(join(tmpdir(), "docks-exec-"));
    const previousPath = process.env["PATH"];
    const windowsTool = join(directory, "docks-windows-tool.cmd");
    const posixTool = join(directory, "docks-posix-tool");
    const semicolonDirectory = join(directory, "Tools;WithSemicolon");
    const semicolonTool = join(semicolonDirectory, "docks-semicolon-tool.exe");
    try {
      writeFileSync(windowsTool, "@echo off\r\n");
      writeFileSync(posixTool, "#!/bin/sh\nexit 0\n");
      chmodSync(posixTool, 0o755);
      mkdirSync(semicolonDirectory);
      writeFileSync(semicolonTool, "");
      const quoted = [`"${semicolonDirectory}"`, `"${directory}"`, "/docks-missing-dir"];
      process.env["PATH"] = quoted.join(";");

      expect(which("docks-semicolon-tool", [".exe", ".cmd", ".bat", ""])).toBe(semicolonTool);
      expect(which("docks-windows-tool", [".exe", ".cmd", ".bat", ""])).toBe(windowsTool);
      process.env["PATH"] = [`"${directory}"`, "/docks-missing-dir"].join(delimiter);
      expect(which("docks-posix-tool", [""])).toBe("");
    } finally {
      if (previousPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = previousPath;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each([
    ["C:", "C:bun.exe"],
    ["d:", "d:bun.exe"],
    ["C:tools", "C:tools\\bun.exe"],
    ["C:\\", "C:\\bun.exe"],
    ["\\tools", "\\tools\\bun.exe"],
    ["\\\\server\\share", "\\\\server\\share\\bun.exe"],
  ])("keeps the Windows search directory %s on its original volume and path", (dir, expected) => {
    const path = win32.join(windowsSearchDirectory(dir), "bun.exe");
    expect(path).toBe(expected);
    expect(win32.isAbsolute(path)).toBe(win32.isAbsolute(dir));
  });

  it.each([
    ["C:", "/fixture-home", "/fixture-home/.bun/bin/bun.exe"],
    ["", "D:", ""],
  ])("never searches a drive root for BUN_INSTALL=%s and home=%s", (install, home, expected) => {
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("BUN_INSTALL", install);
    try {
      const manager = makeDependencyManager(makePlatform("win32"), {
        commandExists: () => true,
        capture: () => Effect.succeed(""),
        which: (name) => {
          if (/^[A-Za-z]:[\\/]/.test(name)) return "/wrong-drive-root/bun.exe";
          return name === "/fixture-home/.bun/bin/bun.exe" ? name : "";
        },
      });
      expect(Effect.runSync(manager.path("bun"))).toBe(expected);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("preserves a resolved Windows shim path in dependency probes", async () => {
    const executable = "C:/tools/npm.cmd";
    const exec: ProbeExecutor = {
      commandExists: () => true,
      capture: () => Effect.succeed(""),
      which: (name) => (name === "npm" ? executable : ""),
    };

    expect(await Effect.runPromise(resolvePath(DEPENDENCIES.npm, exec, "win32"))).toBe(executable);
  });

  it("gives an executable Linux git hint", () => {
    expect(DEPENDENCIES.git.installHint("linux")).toBe(
      "sudo apt install -y git (or your distro's package manager)",
    );
  });

  it("gives a pinned download-then-run Bun hint on every host", () => {
    const pin = verifiedVersion("bun");
    const posixHint = `tmp=$(mktemp -d) && curl -fsSL https://bun.sh/install -o "$tmp/install.sh" && bash "$tmp/install.sh" bun-v${pin}`;

    expect(DEPENDENCIES.bun.installHint("linux")).toBe(posixHint);
    expect(DEPENDENCIES.bun.installHint("darwin")).toBe(posixHint);
    expect(DEPENDENCIES.bun.installHint("win32")).toBe(
      `curl.exe -fsSL https://bun.sh/install.ps1 -o "$env:TEMP/install.ps1"; if ($LASTEXITCODE -eq 0) { powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$env:TEMP/install.ps1" -Version ${pin} }`,
    );
    for (const platform of ["linux", "darwin", "win32"] as const) {
      const hint = DEPENDENCIES.bun.installHint(platform);
      expect(hint, platform).toContain(pin);
      expect(hint, platform).toContain("https://bun.sh/install");
      expect(hint, platform).not.toMatch(/\|\s*(?:bash|sh|iex)\b/);
    }
  });

  it("directs users to Node.js when an npm-installed kit cannot find npm", () => {
    const warnings: Array<string> = [];
    const manager = makeDependencyManager(makePlatform("linux"));
    const logger = makeEngineServices({
      sinks: { stderr: (chunk) => void warnings.push(stripVTControlCharacters(chunk)) },
    }).logger;

    Effect.runSync(manager.warnMissing("npm", logger, "skipping the npm-global update"));

    expect(warnings).toEqual([
      "[warn] npm not installed — ships with Node.js — install via https://nodejs.org (or your package manager) (skipping the npm-global update)\n",
    ]);
  });

  it("gives platform-correct jq hints", () => {
    expect(DEPENDENCIES.jq.installHint("darwin")).toBe("brew install jq");
    expect(DEPENDENCIES.jq.installHint("linux")).toBe("sudo apt install -y jq");
  });

  it("does not capture a Bun version when Bun is absent", async () => {
    const captureFn = vi.fn(() => Effect.succeed(""));
    const exec: ProbeExecutor = {
      commandExists: () => false,
      capture: captureFn,
      which: () => "",
    };
    const version = DEPENDENCIES.bun.version;
    if (version === undefined) throw new Error("Bun version probe is not registered");

    expect(await Effect.runPromise(version(exec, "linux"))).toBe("");
    expect(captureFn).not.toHaveBeenCalled();
  });

  it("uses the resolved BUN_INSTALL executable for the Bun version probe", async () => {
    const previousHome = process.env["HOME"];
    const previousBunInstall = process.env["BUN_INSTALL"];
    const calls: Array<[string, ReadonlyArray<string>]> = [];
    try {
      process.env["HOME"] = "/fixture-home";
      process.env["BUN_INSTALL"] = "/custom-bun";
      const manager = makeDependencyManager(makePlatform("linux"), {
        commandExists: () => false,
        capture: (cmd, args) =>
          Effect.sync(() => {
            calls.push([cmd, args]);
            return "1.4.0";
          }),
        which: (name) => (name === "/custom-bun/bin/bun" ? name : ""),
      });

      expect(await Effect.runPromise(manager.version("bun"))).toBe("1.4.0");
      expect(calls).toEqual([["/custom-bun/bin/bun", ["--version"]]]);
    } finally {
      if (previousHome === undefined) delete process.env["HOME"];
      else process.env["HOME"] = previousHome;
      if (previousBunInstall === undefined) delete process.env["BUN_INSTALL"];
      else process.env["BUN_INSTALL"] = previousBunInstall;
    }
  });

  it("finds a POSIX Bun that only the installer link in <home>/.local/bin holds", async () => {
    // install.sh links the Bun it used into ~/.local/bin, and the launchers search there.
    vi.stubEnv("HOME", "/fixture-home");
    vi.stubEnv("USERPROFILE", "/fixture-home");
    vi.stubEnv("BUN_INSTALL", "");
    try {
      const linked = "/fixture-home/.local/bin/bun";
      const calls: Array<string> = [];
      const manager = makeDependencyManager(makePlatform("linux"), {
        commandExists: () => false,
        capture: (cmd) =>
          Effect.sync(() => {
            calls.push(cmd);
            return "1.4.5";
          }),
        which: (name) => (name === linked ? name : ""),
      });

      expect(Effect.runSync(manager.probe("bun"))).toEqual({ state: "present", path: linked });
      expect(await Effect.runPromise(manager.version("bun"))).toBe("1.4.5");
      expect(calls).toEqual([linked]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("reads the Bun version from the search list of the manager's host, not the runner's", async () => {
    // A Windows manager on a POSIX runner: only the Windows candidate, which ends in bun.exe, exists.
    vi.stubEnv("HOME", "/fixture-home");
    vi.stubEnv("USERPROFILE", "/fixture-home");
    vi.stubEnv("BUN_INSTALL", "");
    try {
      const windowsBun = "/fixture-home/.bun/bin/bun.exe";
      const manager = makeDependencyManager(makePlatform("win32"), {
        commandExists: () => false,
        capture: (cmd) => Effect.succeed(cmd === windowsBun ? "1.4.5" : ""),
        which: (name) => (name === windowsBun ? name : ""),
      });

      expect(Effect.runSync(manager.probe("bun"))).toEqual({ state: "present", path: windowsBun });
      expect(await Effect.runPromise(manager.version("bun"))).toBe("1.4.5");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("rejects relative POSIX bun paths from PATH and BUN_INSTALL fallbacks", () => {
    const previousHome = process.env["HOME"];
    const previousUserProfile = process.env["USERPROFILE"];
    const previousBunInstall = process.env["BUN_INSTALL"];
    try {
      // engineHome reads USERPROFILE on Windows and HOME elsewhere.
      process.env["HOME"] = "/fixture-home";
      process.env["USERPROFILE"] = "/fixture-home";
      process.env["BUN_INSTALL"] = "relative-bun";
      const fallback = "/fixture-home/.bun/bin/bun";
      const withFallback = makeDependencyManager(makePlatform("linux"), {
        commandExists: () => true,
        capture: () => Effect.succeed(""),
        which: (name) =>
          name === "bun"
            ? "relative/bin/bun"
            : name === "relative-bun/bin/bun" || name === fallback
              ? name
              : "",
      });
      expect(Effect.runSync(withFallback.probe("bun"))).toEqual({
        state: "present",
        path: fallback,
      });

      const onlyRelative = makeDependencyManager(makePlatform("linux"), {
        commandExists: () => true,
        capture: () => Effect.succeed(""),
        which: (name) => (name === "bun" ? "relative/bin/bun" : ""),
      });
      expect(Effect.runSync(onlyRelative.probe("bun"))).toEqual({ state: "missing" });
    } finally {
      if (previousHome === undefined) delete process.env["HOME"];
      else process.env["HOME"] = previousHome;
      if (previousUserProfile === undefined) delete process.env["USERPROFILE"];
      else process.env["USERPROFILE"] = previousUserProfile;
      if (previousBunInstall === undefined) delete process.env["BUN_INSTALL"];
      else process.env["BUN_INSTALL"] = previousBunInstall;
    }
  });

  it("treats an executor's missing verdict as missing even if its PATH resolver finds a tool", async () => {
    const manager = makeDependencyManager(makePlatform("linux"), {
      commandExists: () => false,
      capture: () => Effect.succeed("9.9.9"),
      which: () => "/host/git",
    });

    expect(Effect.runSync(manager.probe("git"))).toEqual({ state: "missing" });
    expect(await Effect.runPromise(manager.path("git"))).toBe("");
  });

  it("probes presence without running the version command", () => {
    const captureVersion = vi.fn(() => Effect.succeed("9.9.9"));
    const manager = makeDependencyManager(makePlatform("linux"), {
      commandExists: () => true,
      capture: captureVersion,
      which: (name) => `/stub/${name}`,
    });
    expect(Effect.runSync(manager.probe("git"))).toEqual({ state: "present", path: "/stub/git" });
    expect(captureVersion).not.toHaveBeenCalled();
  });

  it("reads a version probe that does not answer within the limit as no version", async () => {
    const bounded: Array<[string, ReadonlyArray<string>, number]> = [];
    const exec: ProbeExecutor = {
      commandExists: () => true,
      capture: () => Effect.succeed("git version 2.53.0"),
      captureWithin: (cmd, args, timeoutMs) =>
        Effect.sync(() => {
          bounded.push([cmd, args, timeoutMs]);
          return { kind: "timed-out" } as const;
        }),
      which: (name) => `/stub/${name}`,
    };

    expect(await Effect.runPromise(resolveVersion(DEPENDENCIES.git, exec))).toBe("");
    expect(bounded).toEqual([["git", ["--version"], VERSION_PROBE_LIMIT_MS]]);
  });

  it("bounds Bun and omp version reads", async () => {
    const bun = "/custom-bun/bin/bun";
    const bounded: Array<[string, ReadonlyArray<string>, number]> = [];
    const unboundedCapture = vi.fn(() => Effect.succeed("9.9.9"));
    const manager = (outcome: CaptureOutcome) =>
      makeDependencyManager(makePlatform("linux"), {
        commandExists: (name) => name === "omp",
        which: (name) => (name === bun ? bun : name === "omp" ? "/stub/omp" : ""),
        capture: unboundedCapture,
        captureWithin: (cmd, args, timeoutMs) =>
          Effect.sync(() => {
            bounded.push([cmd, args, timeoutMs]);
            return outcome;
          }),
      });

    vi.stubEnv("BUN_INSTALL", "/custom-bun");
    try {
      const stalled = manager({ kind: "timed-out" });
      expect({
        bun: await Effect.runPromise(stalled.version("bun")),
        omp: await Effect.runPromise(stalled.version("omp")),
      }).toEqual({ bun: "", omp: "" });
      expect(bounded).toEqual([
        [bun, ["--version"], VERSION_PROBE_LIMIT_MS],
        ["omp", ["--version"], VERSION_PROBE_LIMIT_MS],
      ]);

      for (const [tool, stdout, version] of [
        ["bun", "1.2.3", "1.2.3"],
        ["omp", " omp/7.8.9 ", "7.8.9"],
        ["omp", "ompv7.8.9", "7.8.9"],
        ["omp", "7.8.9", "7.8.9"],
      ] as const) {
        const answering = manager({ kind: "output", stdout });
        expect(await Effect.runPromise(answering.version(tool)), stdout).toBe(version);
      }
      expect(unboundedCapture).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("reads the version from the bounded probe output, and an empty one from a failed probe", async () => {
    const answering = (outcome: CaptureOutcome): ProbeExecutor => ({
      commandExists: () => true,
      capture: () => Effect.succeed("unbounded capture must not run"),
      captureWithin: () => Effect.succeed(outcome),
      which: (name) => `/stub/${name}`,
    });

    expect(
      await Effect.runPromise(
        resolveVersion(
          DEPENDENCIES.git,
          answering({ kind: "output", stdout: "git version 2.53.0" }),
        ),
      ),
    ).toBe("git version 2.53.0");
    expect(
      await Effect.runPromise(resolveVersion(DEPENDENCIES.git, answering({ kind: "failed" }))),
    ).toBe("");
  });

  it("reuses the resolved Bun probe without a second findBun walk", async () => {
    const whichSpy = vi.fn((name: string) => (name === "bun" ? "/usr/local/bin/bun" : ""));
    const captureSpy = vi.fn(() => Effect.succeed("1.5.0"));
    const exec: ProbeExecutor = {
      commandExists: () => false,
      capture: captureSpy,
      which: whichSpy,
    };

    expect(await Effect.runPromise(resolveVersion(DEPENDENCIES.bun, exec, "linux"))).toBe("1.5.0");
    expect(whichSpy).toHaveBeenCalledTimes(1);
    expect(captureSpy).toHaveBeenCalledWith("bun", ["--version"]);

    vi.stubEnv("HOME", "/fixture-home");
    vi.stubEnv("BUN_INSTALL", "/custom-bun");
    try {
      const fallbackPath = "/custom-bun/bin/bun";
      const fallbackWhich = vi.fn((name: string) => (name === fallbackPath ? fallbackPath : ""));
      const fallbackCapture = vi.fn(() => Effect.succeed("1.5.1"));
      const fallbackExec: ProbeExecutor = {
        commandExists: () => false,
        capture: fallbackCapture,
        which: fallbackWhich,
      };
      expect(await Effect.runPromise(resolveVersion(DEPENDENCIES.bun, fallbackExec, "linux"))).toBe(
        "1.5.1",
      );
      expect(fallbackWhich.mock.calls.map(([name]) => name)).toEqual(["bun", fallbackPath]);
      expect(fallbackCapture).toHaveBeenCalledWith(fallbackPath, ["--version"]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("walks PATH once in pathProbe for the default hostProbeExecutor", async () => {
    const directory = mkdtempSync(join(tmpdir(), "docks-deps-probe-"));
    const previousPath = process.env["PATH"];
    const suffix = hostOs().executableSuffixes[0] ?? "";
    const tool = join(directory, `git${suffix}`);
    try {
      writeFileSync(tool, "#!/bin/sh\nexit 0\n");
      chmodSync(tool, 0o755);
      process.env["PATH"] = directory;
      vi.mocked(statSync).mockClear();
      vi.mocked(accessSync).mockClear();

      const result = await Effect.runPromise(
        resolveDependency(DEPENDENCIES.git, hostProbeExecutor(liveHostProcess)),
      );
      expect(result).toEqual({ state: "present", path: tool });
      const statCalls = vi
        .mocked(statSync)
        .mock.calls.filter(([candidate]) => String(candidate) === tool);
      expect(statCalls).toHaveLength(1);
      if (process.platform !== "win32") {
        const accessCalls = vi
          .mocked(accessSync)
          .mock.calls.filter(([candidate]) => String(candidate) === tool);
        expect(accessCalls).toHaveLength(1);
      }
    } finally {
      if (previousPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = previousPath;
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
