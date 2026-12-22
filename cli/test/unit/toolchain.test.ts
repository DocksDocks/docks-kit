import { spawn } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { BunServices } from "@effect/platform-bun";
import { Effect, Fiber, Layer } from "effect";
import { Command } from "effect/cli";
import { afterAll, describe, expect, it, vi } from "vitest";
import { toolchainCommand } from "../../src/commands/toolchain";
import type { Ctx } from "../../src/engine-native";
import type { ProbeResult, ToolId } from "../../src/engine-native/deps";
import { EngineContext } from "../../src/engine-native/engineCtx";
import { HostProcess } from "../../src/engine-native/exec";
import {
  MANAGED_TOOLS,
  modeToolchain,
  type ToolchainOperation,
} from "../../src/engine-native/modes";
import { makeEngineServices, type DependencyManager } from "../../src/engine-native/services";
import { report } from "../../src/engine-native/toolchain";
import { BUN_RUNTIME, cliEntry } from "../lib/cliEntry";
import { runPublicCli } from "../lib/goldenExecution";
import { cleanupTemporaryDirs, makeStubDir, temporaryDir } from "../lib/goldenResources";
import { pinPlaceholder } from "../lib/goldenSnapshot";
import { awaitProcessGroup } from "../lib/processGroup";
import { SPAWN_TIMEOUT_MS } from "../lib/spawnTimeout";
import { floorVersion, verifiedVersion } from "../lib/toolchainManifest";

/** Run `operation` in the run context `ctx`, on the real file system. */
const runMode = (ctx: Ctx, operation: ToolchainOperation): Promise<number> =>
  Effect.runPromise(
    modeToolchain(operation).pipe(
      Effect.provideService(EngineContext, ctx),
      Effect.provide(Layer.mergeAll(BunServices.layer, HostProcess.layer)),
    ),
  );

const ENSURE_BUN = {
  op: "ensure",
  tool: "bun",
  verbose: false,
  dryRun: false,
} satisfies ToolchainOperation;

afterAll(cleanupTemporaryDirs);

describe("toolchain report", () => {
  it(
    "reports a present tool with an unreadable version as unknown instead of ok",
    () => {
      // The native host pairing puts each stub first on PATH in a form that
      // the host runs (`omp.cmd` on Windows), so a runner's own omp or git
      // cannot shadow it.
      const nativeHost = { nativeHost: true } as const;
      const stubs = makeStubDir(
        { omp: `if (args[0] === "--version") process.exitCode = 9` },
        nativeHost,
      );
      const run = runPublicCli(["toolchain", "check"], "home-fresh", stubs, nativeHost);

      try {
        expect(run.exitCode).toBe(0);
        const omp = run.stdout.split("\n").find((line) => line.startsWith("omp "));
        expect(omp?.split(/\s+/)).toEqual([
          "omp",
          "check",
          "?",
          pinPlaceholder(floorVersion("omp")),
          pinPlaceholder(verifiedVersion("omp")),
          "unknown",
        ]);
        expect(run.stdout).not.toMatch(/^pi-intercom\s/m);
      } finally {
        rmSync(run.home, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  // install.sh links the Bun that it used into <home>/.local/bin, and the POSIX launchers look
  // there. With no Bun on PATH, the doctor must find that Bun too (DocksDocks/docks-kit#199).
  it.skipIf(process.platform === "win32")(
    "reports a Bun that only <home>/.local/bin holds as present",
    () => {
      const nativeHost = { nativeHost: true } as const;
      const stubs = makeStubDir({ bun: null }, nativeHost);
      const home = temporaryDir("toolchain-local-bun-");
      mkdirSync(join(home, ".local", "bin"), { recursive: true });
      symlinkSync(BUN_RUNTIME, join(home, ".local", "bin", "bun"));
      const run = runPublicCli(["toolchain", "check"], "home-fresh", stubs, {
        ...nativeHost,
        reuseHome: home,
        maskTools: ["bun"],
      });

      expect(run.exitCode).toBe(0);
      const bun = run.stdout.split("\n").find((line) => line.startsWith("bun "));
      expect(bun).toMatch(/^bun\s+managed\s+(\d+\.\d+\.\d+|<PIN:[a-z.|]+>)\s/);
      expect(bun).not.toContain("missing");
    },
    SPAWN_TIMEOUT_MS,
  );
});

describe("public toolchain operands", () => {
  it("keeps toolchain help text in sync with MANAGED_TOOLS", async () => {
    const lines: Array<string> = [];
    const record = (...values: Array<unknown>) => void lines.push(values.map(String).join(" "));
    const logSpy = vi.spyOn(console, "log").mockImplementation(record);
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      lines.push(String(chunk));
      return true;
    });
    try {
      await Effect.runPromise(
        Command.runWith(toolchainCommand, { version: "x" })(["--help"]).pipe(
          Effect.provide(BunServices.layer),
        ),
      );
    } finally {
      logSpy.mockRestore();
      writeSpy.mockRestore();
    }
    expect(lines.join("\n")).toContain(`Managed tool for ensure: ${MANAGED_TOOLS.join(", ")}`);
  });

  it.each([
    ["check", ["extra"]],
    ["outdated", ["extra"]],
    ["check", ["--", "--example"]],
    ["outdated", ["--", "--example"]],
  ])(
    "rejects the extra operand of %s %j before printing a report",
    (operation, operand) => {
      const nativeHost = { nativeHost: true } as const;
      const stubs = makeStubDir({}, nativeHost);
      const run = runPublicCli(
        ["toolchain", operation, ...operand],
        "home-fresh",
        stubs,
        nativeHost,
      );

      try {
        expect(run.exitCode).toBe(2);
        expect(run.stdout).toBe("");
        expect(run.stderr).toContain(
          "Usage: toolchain [check|ensure <tool> [--dry-run]|outdated [--refresh]]",
        );
      } finally {
        rmSync(run.home, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT_MS,
  );
});

describe("engine toolchain version report", () => {
  function reportFixture(version: DependencyManager["version"], onlyTool?: ToolId) {
    const stdout: Array<string> = [];
    const services = makeEngineServices({ sinks: { stdout: (chunk) => void stdout.push(chunk) } });
    const ctx: Ctx = {
      repoDir: "/fixture-kit",
      home: "/fixture-home",
      dryRun: false,
      verbose: false,
      services: {
        ...services,
        deps: {
          ...services.deps,
          probe: (tool) =>
            Effect.succeed<ProbeResult>(
              onlyTool === undefined || tool === onlyTool
                ? { state: "present", path: `/stub/${tool}` }
                : { state: "missing" },
            ),
          version,
        },
      },
      nextStepTriggers: { ompRestart: false },
      failures: [],
    };
    return { ctx, stdout };
  }

  it.each([
    ["0.0.1", "below-floor", "0.0.1"],
    [" 1.4.0\t", "below-floor", "1.4.0"],
    ["999.0.0", "above-verified", "999.0.0"],
    ["", "unknown", "?"],
    ["not-a-version", "unknown", "?"],
    ["1.x.2", "unknown", "?"],
    ["1.5.x", "unknown", "?"],
    ["1.5.0-", "unknown", "?"],
    ["1.5.0-01", "unknown", "?"],
    ["99.0.0-rc.01+build", "unknown", "?"],
    ["1.5.0\n1.4.0", "unknown", "?"],
  ])("classifies installed Bun version %j as %s", async (version, status, displayed) => {
    const { ctx, stdout } = reportFixture(
      (tool) => Effect.succeed(tool === "bun" ? version : ""),
      "bun",
    );

    await Effect.runPromise(report(ctx));

    const bun = stdout
      .join("")
      .split("\n")
      .find((line) => line.startsWith("bun "));
    const cells = bun?.trim().split(/\s+/);
    expect(cells?.slice(0, 3)).toEqual(["bun", "managed", displayed]);
    expect(cells?.at(-1)).toBe(status);
  });

  it("orders prereleases and ignores build metadata", async () => {
    const tools = {
      bun: { kind: "managed", floor: "1.5.0", verified: "1.5.0" },
      omp: { kind: "check", floor: "1.5.0-beta.11", verified: "1.5.0-beta.11" },
    };
    const manifest = JSON.stringify({ tools });
    vi.resetModules();
    vi.doMock("../../src/payload", () => ({ payloadText: () => manifest }));
    try {
      const { report: reportWithPins } = await vi.importActual<{ report: typeof report }>(
        "../../src/engine-native/toolchain",
      );
      for (const [tool, installed, status] of [
        ["bun", "1.5.0-rc.1", "below-floor"],
        ["bun", "1.5.0-rc.0", "below-floor"],
        ["bun", "1.5.0-01a", "below-floor"],
        ["bun", "1.5.0+007", "ok"],
        ["bun", "1.5.0+7fa", "ok"],
        ["bun", "1.5.0.windows.1", "ok"],
        ["bun", "1.5", "ok"],
        ["bun", "1.5.1-alpha", "above-verified"],
        ["omp", "1.5.0-beta.2", "below-floor"],
        ["omp", "1.5.0-beta.100", "above-verified"],
        ["omp", "1.5.0-beta.11+build.42", "ok"],
        ["omp", "1.5.0-beta", "below-floor"],
        ["omp", "1.5.0-beta.11.1", "above-verified"],
        ["omp", "1.5.0-beta.-dev", "above-verified"],
        ["omp", "1.5.0", "above-verified"],
      ] as const) {
        const { ctx, stdout } = reportFixture(() => Effect.succeed(installed), tool);
        await Effect.runPromise(reportWithPins(ctx));
        const line = stdout
          .join("")
          .split("\n")
          .find((row) => row.startsWith(`${tool} `));
        const { kind, floor, verified } = tools[tool];
        expect
          .soft(line?.split(/\s+/), installed)
          .toEqual([tool, kind, installed, floor, verified, status]);
      }
    } finally {
      vi.doUnmock("../../src/payload");
      vi.resetModules();
    }
  });

  it("overlaps independent probes and prints sorted rows", async () => {
    const bun = verifiedVersion("bun");
    const omp = verifiedVersion("omp");
    const pending = new Map<ToolId, (output: string) => void>();
    const { ctx, stdout } = reportFixture((tool) =>
      Effect.callback<string>((resume) => {
        pending.set(tool, (output) => resume(Effect.succeed(output)));
      }),
    );
    const run = Effect.runFork(report(ctx));
    try {
      run.currentDispatcher.flush();
      expect([...pending.keys()].sort()).toEqual(["bun", "curl", "git", "jq", "npm", "omp"]);
      for (const [tool, output] of [
        ["omp", omp],
        ["npm", ""],
        ["jq", "jq-1.7.1"],
        ["git", "git version 2.49.0"],
        ["curl", "curl 8.12.1 (fixture)"],
        ["bun", bun],
      ] as const) {
        pending.get(tool)!(output);
        run.currentDispatcher.flush();
      }
      Effect.runSync(Fiber.join(run));
      expect(stdout.join("")).toBe(
        [
          "TOOL                         KIND      INSTALLED      FLOOR     VERIFIED  STATUS",
          `bun                          managed   ${bun.padEnd(14)} ${floorVersion("bun").padEnd(9)} ${bun.padEnd(9)} ok`,
          "curl                         check     8.12.1         -         -         ok",
          "git                          check     2.49.0         -         -         ok",
          "jq                           check     1.7.1          -         -         ok",
          "npm                          check     ?              -         -         unknown",
          `omp                          check     ${omp.padEnd(14)} ${floorVersion("omp").padEnd(9)} ${omp.padEnd(9)} ok`,
          "",
        ].join("\n"),
      );
    } finally {
      await Effect.runPromise(Fiber.interrupt(run));
    }
  });

  it("does not redundantly probe presence when version already answered", async () => {
    const probe = vi.fn(() => Effect.succeed<ProbeResult>({ state: "present", path: "/stub/bun" }));
    const stdout: Array<string> = [];
    const services = makeEngineServices({ sinks: { stdout: (chunk) => void stdout.push(chunk) } });
    const ctx: Ctx = {
      repoDir: "/fixture-kit",
      home: "/fixture-home",
      dryRun: false,
      verbose: false,
      services: {
        ...services,
        deps: {
          ...services.deps,
          probe,
          version: (tool) => Effect.succeed(tool === "bun" ? verifiedVersion("bun") : ""),
        },
      },
      nextStepTriggers: { ompRestart: false },
      failures: [],
    };

    await Effect.runPromise(report(ctx));

    expect(probe).not.toHaveBeenCalledWith("bun");
    expect(probe).toHaveBeenCalledWith("git");
  });
});

describe("public toolchain ensure", () => {
  function presentBunFixture(version: string) {
    const stderr: Array<string> = [];
    const services = makeEngineServices({
      sinks: { stderr: (chunk) => void stderr.push(chunk) },
    });
    const ctx: Ctx = {
      repoDir: "/fixture-kit",
      home: "/fixture-home",
      dryRun: ENSURE_BUN.dryRun,
      verbose: ENSURE_BUN.verbose,
      services: {
        ...services,
        deps: {
          ...services.deps,
          probe: () => Effect.succeed<ProbeResult>({ state: "present", path: "/stub/bun" }),
          path: () => Effect.succeed("/stub/bun"),
          version: () => Effect.succeed(version),
        },
      },
      nextStepTriggers: { ompRestart: false },
      failures: [],
    };
    return { ctx, stderr };
  }

  it(
    "rejects unknown managed tools at the public boundary",
    () => {
      const stubs = makeStubDir();
      const run = runPublicCli(
        ["toolchain", "ensure", "definitely-unknown-tool"],
        "home-fresh",
        stubs,
      );

      try {
        expect(run.exitCode).toBe(2);
        expect(run.stdout).toBe("");
        expect(run.stderr).toBe("toolchain ensure needs a managed tool: bun\n");
      } finally {
        rmSync(run.home, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "previews the Bun install under --dry-run without running the installer",
    () => {
      const nativeHost = { nativeHost: true } as const;
      const stubs = makeStubDir({ bun: null }, nativeHost);
      const bunInstall = temporaryDir("toolchain-bun-install-");
      const run = runPublicCli(["toolchain", "ensure", "bun", "--dry-run"], "home-fresh", stubs, {
        ...nativeHost,
        maskTools: ["bun"],
        env: { BUN_INSTALL: bunInstall },
      });

      try {
        expect(run.exitCode).toBe(0);
        expect(run.stdout).toContain(
          `[dry-run] install Bun ${pinPlaceholder(verifiedVersion("bun"))} (kit-verified)`,
        );
        const argvLog = readFileSync(join(run.home, ".golden-argv.log"), "utf8");
        expect(argvLog.split("\n").filter((line) => line.startsWith("curl\t"))).toEqual([]);
      } finally {
        rmSync(run.home, { recursive: true, force: true });
        rmSync(bunInstall, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it.each([
    [verifiedVersion("bun"), verifiedVersion("bun")],
    ["", "version unknown"],
    ["not-a-version", "version unknown"],
  ])(
    "reports a present Bun with %j version without installing it",
    async (version, description) => {
      const { ctx, stderr } = presentBunFixture(version);

      expect(await runMode(ctx, ENSURE_BUN)).toBe(0);
      expect(stderr.map(stripVTControlCharacters)).toEqual([`[ok] bun present (${description})\n`]);
    },
  );

  it.each(["1.4.0", " 1.4.0\t"])(
    "warns about Bun %j below the kit floor without installing it",
    async (version) => {
      const { ctx, stderr } = presentBunFixture(version);

      expect(await runMode(ctx, ENSURE_BUN)).toBe(0);
      expect(stderr.map(stripVTControlCharacters)).toEqual([
        `[warn] bun 1.4.0 is below the kit floor ${floorVersion("bun")}; run bun upgrade\n`,
      ]);
    },
  );
});

/** The deadline of a spawned CLI child: it ends before the case deadline, so the case can still report and clean up. */
const CHILD_DEADLINE_MS = SPAWN_TIMEOUT_MS - 15_000;

// Linux and macOS only: Bun ignores TMPDIR on Windows, so the case cannot set
// the temporary parent there. The POSIX installer also runs `curl` and then
// `bash`, which these POSIX shell stubs stand in for.
const POSIX_INSTALLER_HOST = process.platform === "linux" || process.platform === "darwin";

describe.runIf(POSIX_INSTALLER_HOST)("public toolchain ensure installer folder", () => {
  it(
    "stages the Bun installer under the TMPDIR parent that the OS resolves",
    async () => {
      const root = temporaryDir("toolchain-bun-tmpdir-");
      // `<root>/lexical/link` points to `<root>/real/leaf`, so the OS reads
      // `<root>/lexical/link/..` as `<root>/real`, and a path join reads it as `<root>/lexical`.
      mkdirSync(join(root, "real", "leaf"), { recursive: true });
      mkdirSync(join(root, "lexical"));
      symlinkSync(join(root, "real", "leaf"), join(root, "lexical", "link"));
      const home = join(root, "home");
      mkdirSync(home);
      // The child PATH holds only the stub folder, and the stubs use only shell
      // builtins, so no installer command can resolve to a program outside the
      // fixture. Each stub writes the physical folder of the installer script, with
      // no line delimiter, to its own file under the fixture home. The `curl` stub
      // does not write its `-o` destination.
      const stubs = join(root, "stubs");
      mkdirSync(stubs);
      const stub = (name: string, body: string): void => {
        writeFileSync(join(stubs, name), `#!/bin/sh\n${body}\n`);
        chmodSync(join(stubs, name), 0o755);
      };
      stub(
        "curl",
        [
          'target=""',
          'while [ "$#" -gt 0 ]; do',
          '  if [ "$1" = "-o" ]; then target="$2"; fi',
          "  shift",
          "done",
          `cd -P -- "\${target%/*}" && printf '%s' "$(pwd -P)" > "$HOME/curl-folder"`,
        ].join("\n"),
      );
      stub("bash", `cd -P -- "\${1%/*}" && printf '%s' "$(pwd -P)" > "$HOME/bash-folder"`);

      // BUN_RUNTIME and the entry are absolute, so the CLI starts in the fixture
      // root without a PATH lookup, and the single relative PATH entry `stubs`
      // resolves there whatever TMPDIR holds. Bun is absent for the CLI: no PATH
      // folder holds it, BUN_INSTALL is unset, and the home is empty. The
      // watchdog asks the CLI to stop its installer groups, and its SIGKILL
      // confirms only the CLI exit.
      const entry = resolve(cliEntry());
      const child = spawn(BUN_RUNTIME, ["--no-env-file", entry, "toolchain", "ensure", "bun"], {
        cwd: root,
        detached: true,
        env: {
          HOME: home,
          USERPROFILE: home,
          PATH: "stubs",
          TMPDIR: `${root}/lexical/link/..`,
          LC_ALL: "C",
          TERM: "dumb",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      // The watchdog observes the child before the test touches a stream. A failed
      // spawn may leave the pipes absent or set them up; either way its `error`
      // rejects this wait, and `?.` skips a pipe that is absent.
      const wait = awaitProcessGroup(child, { deadlineMs: CHILD_DEADLINE_MS });
      let stderr = "";
      child.stderr?.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
      child.stdout?.resume();
      const { code, expired } = await wait;

      expect(expired, `the child did not exit within ${CHILD_DEADLINE_MS} ms`).toBe(false);
      // The stubs install no Bun, so the bootstrap ends with install-failed and exit 1.
      expect(stderr).toContain(`installing Bun ${verifiedVersion("bun")} (kit-verified)`);
      expect(stderr).toContain("Bun install failed");
      expect(code).toBe(1);
      const folder = readFileSync(join(home, "curl-folder"), "utf8");
      expect(readFileSync(join(home, "bash-folder"), "utf8")).toBe(folder);
      expect(basename(folder)).toMatch(/^docks-kit-bun-.+$/);
      expect(dirname(folder)).toBe(realpathSync(join(root, "real")));
    },
    SPAWN_TIMEOUT_MS,
  );
});
