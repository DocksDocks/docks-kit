import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { BunServices } from "@effect/platform-bun";
import { Effect, Layer } from "effect";
import { afterAll, describe, expect, it } from "vitest";
import type { Ctx } from "../../src/engine-native";
import type { ProbeResult } from "../../src/engine-native/deps";
import { EngineContext } from "../../src/engine-native/engineCtx";
import { HostProcess } from "../../src/engine-native/exec";
import { modeToolchain } from "../../src/engine-native/modes";
import { makeEngineServices } from "../../src/engine-native/services";
import { report } from "../../src/engine-native/toolchain";
import { BUN_RUNTIME, cliEntry } from "../lib/cliEntry";
import { runEngine } from "../lib/engineRun";
import { runPublicCli } from "../lib/goldenExecution";
import { cleanupTemporaryDirs, makeStubDir, REPO_DIR, temporaryDir } from "../lib/goldenResources";
import { SPAWN_TIMEOUT_MS } from "../lib/spawnTimeout";
import { floorVersion, verifiedVersion } from "../lib/toolchainManifest";

/** Run the toolchain mode `args` in the run context `ctx`, on the real file system. */
const runMode = (ctx: Ctx, args: ReadonlyArray<string>): Promise<number> =>
  Effect.runPromise(
    modeToolchain(args).pipe(
      Effect.provideService(EngineContext, ctx),
      Effect.provide(Layer.mergeAll(BunServices.layer, HostProcess.layer)),
    ),
  );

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
        const [floor, verified] = [floorVersion("omp"), verifiedVersion("omp")].map((version) =>
          version.replaceAll(".", "\\."),
        );
        expect(omp).toMatch(
          new RegExp(`^omp\\s+check\\s+\\?\\s+${floor}\\s+${verified}\\s+unknown$`),
        );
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
      expect(bun).toMatch(/^bun\s+managed\s+\d+\.\d+\.\d+\s/);
      expect(bun).not.toContain("missing");
    },
    SPAWN_TIMEOUT_MS,
  );
});

describe("public toolchain operands", () => {
  it.each(["check", "outdated"])(
    "rejects extra operands after %s before printing a report",
    (operation) => {
      const nativeHost = { nativeHost: true } as const;
      const stubs = makeStubDir({}, nativeHost);
      const run = runPublicCli(["toolchain", operation, "extra"], "home-fresh", stubs, nativeHost);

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
  it.each([
    ["0.0.1", "below-floor"],
    ["999.0.0", "above-verified"],
    ["", "unknown"],
  ])("classifies installed Bun version %j as %s", async (version, status) => {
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
              tool === "bun" ? { state: "present", path: "/stub/bun" } : { state: "missing" },
            ),
          version: (tool) => Effect.succeed(tool === "bun" ? version : ""),
        },
      },
      nextStepTriggers: { ompRestart: false },
      failures: [],
    };

    await Effect.runPromise(report(ctx));

    const bun = stdout
      .join("")
      .split("\n")
      .find((line) => line.startsWith("bun "));
    const cells = bun?.trim().split(/\s+/);
    expect(cells?.slice(0, 3)).toEqual(["bun", "managed", version || "?"]);
    expect(cells?.at(-1)).toBe(status);
  });
});

describe("public toolchain ensure", () => {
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
          `[dry-run] install Bun ${verifiedVersion("bun")} (kit-verified)`,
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
  ])(
    "reports a present Bun with %j version without installing it",
    async (version, description) => {
      const stderr: Array<string> = [];
      const services = makeEngineServices({
        sinks: { stderr: (chunk) => void stderr.push(chunk) },
      });
      const ctx = {
        home: "/fixture-home",
        dryRun: false,
        services: {
          ...services,
          deps: {
            ...services.deps,
            probe: () => Effect.succeed({ state: "present" as const, path: "/stub/bun" }),
            path: () => Effect.succeed("/stub/bun"),
            version: () => Effect.succeed(version),
          },
        },
      } as unknown as Ctx;

      expect(await runMode(ctx, ["ensure", "bun", "--verbose"])).toBe(0);
      expect(stderr.map(stripVTControlCharacters)).toEqual([`[ok] bun present (${description})\n`]);
    },
  );

  it("warns about a present Bun below the kit floor without installing it", async () => {
    const stderr: Array<string> = [];
    const services = makeEngineServices({
      sinks: { stderr: (chunk) => void stderr.push(chunk) },
    });
    const ctx = {
      home: "/fixture-home",
      dryRun: false,
      services: {
        ...services,
        deps: {
          ...services.deps,
          probe: () => Effect.succeed({ state: "present" as const, path: "/stub/bun" }),
          path: () => Effect.succeed("/stub/bun"),
          version: () => Effect.succeed("1.4.0"),
        },
      },
    } as unknown as Ctx;

    expect(await runMode(ctx, ["ensure", "bun"])).toBe(0);
    expect(stderr.map(stripVTControlCharacters)).toEqual([
      `[warn] bun 1.4.0 is below the kit floor ${floorVersion("bun")}; run bun upgrade\n`,
    ]);
  });
});

describe("engine toolchain argument errors", () => {
  it.each([
    {
      args: ["invalid-op"],
      diagnostic: "Usage: toolchain [check|ensure <tool> [--dry-run]|outdated [--refresh]]",
    },
    {
      args: ["check", "extra"],
      diagnostic: "Usage: toolchain [check|ensure <tool> [--dry-run]|outdated [--refresh]]",
    },
    {
      args: ["outdated", "extra"],
      diagnostic: "Usage: toolchain [check|ensure <tool> [--dry-run]|outdated [--refresh]]",
    },
    {
      args: ["ensure", "bun", "extra"],
      diagnostic: "Usage: toolchain [check|ensure <tool> [--dry-run]|outdated [--refresh]]",
    },
    {
      args: ["ensure", "not-managed"],
      diagnostic: "toolchain ensure supports managed tools only (bun)",
    },
  ])("exits 2 for $args without printing a report", async ({ args, diagnostic }) => {
    const stdout: Array<string> = [];
    const stderr: Array<string> = [];
    const services = makeEngineServices({
      sinks: {
        stdout: (chunk) => void stdout.push(chunk),
        stderr: (chunk) => void stderr.push(chunk),
      },
    });

    expect(await runEngine(["toolchain", ...args], services)).toBe(2);
    expect(stdout).toEqual([]);
    expect(stderr).toEqual([expect.stringContaining(diagnostic)]);
  });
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

      // BUN_RUNTIME is an absolute path, so the CLI starts without a PATH lookup.
      // Bun is absent for the CLI: no PATH folder holds it, BUN_INSTALL is unset,
      // and the home is empty. The CLI leads its own process group, so the
      // watchdog can stop the stubs with it.
      const child = spawn(
        BUN_RUNTIME,
        ["--no-env-file", cliEntry(), "toolchain", "ensure", "bun"],
        {
          cwd: REPO_DIR,
          detached: true,
          env: {
            HOME: home,
            USERPROFILE: home,
            PATH: stubs,
            TMPDIR: `${root}/lexical/link/..`,
            LC_ALL: "C",
            TERM: "dumb",
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let stderr = "";
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
      child.stdout.resume();
      // A real-time watchdog, not a wait: the child gets its own deadline before
      // the case deadline. On expiry the test kills the process group of the
      // child and waits for the child to exit, so no process of the fixture
      // outlives the case.
      let expired = false;
      const deadline = setTimeout(() => {
        expired = true;
        if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
      }, CHILD_DEADLINE_MS);
      let code: number | null;
      try {
        [code] = (await once(child, "close")) as [number | null];
      } finally {
        clearTimeout(deadline);
      }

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
