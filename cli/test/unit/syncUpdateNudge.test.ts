import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Deferred, Effect, Layer } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { installedVersionNudge, runSyncNudges, updateNudge } from "../../src/commands/sync";
import {
  HostArgumentRefused,
  HostProcess,
  ProcessStopFailed,
  type ProcessOptions,
  type ProcessResult,
  SPAWN_SYNC_MAX_OUTPUT,
} from "../../src/engine-native/exec";
import { makeLogger } from "../../src/engine-native/logger";
import { KIT_VERSION } from "../../src/kitVersion";
import { runPublicCli } from "../lib/goldenExecution";
import { makeStubDir } from "../lib/goldenResources";
import { SPAWN_TIMEOUT_MS } from "../lib/spawnTimeout";

let kitCheckout = "";

interface RecordedRun {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly options: ProcessOptions | undefined;
}

/** A process service that records each git child and answers with the next scripted run. */
const recordingProcess = (
  calls: Array<RecordedRun>,
  answers: Array<Effect.Effect<ProcessResult, HostArgumentRefused | ProcessStopFailed>>,
) =>
  Layer.succeed(
    HostProcess,
    HostProcess.of({
      run: (command, args, options) =>
        Effect.suspend(() => {
          calls.push({ command, args: [...args], options });
          return answers.shift() ?? Effect.die(new Error("unexpected child"));
        }),
    }),
  );

const gitResult = (stdout: string, extra: Partial<ProcessResult> = {}) =>
  Effect.succeed<ProcessResult>({ exitCode: 0, stdout, stderr: "", ...extra });

beforeEach(() => {
  kitCheckout = mkdtempSync(join(tmpdir(), "docks-kit-nudge-"));
  writeFileSync(join(kitCheckout, "package.json"), '{ "name": "docks-kit" }\n');
  mkdirSync(join(kitCheckout, ".git"));
  vi.stubEnv("DOCKS_KIT_HOME", kitCheckout);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(kitCheckout, { recursive: true, force: true });
});

/** The stderr of `nudge` with the process service `layer`. */
async function stderrOf(
  nudge: typeof updateNudge,
  layer: Layer.Layer<HostProcess>,
): Promise<string> {
  const stderr: Array<string> = [];
  await Effect.runPromise(
    nudge(makeLogger({ stderr: (chunk) => stderr.push(chunk), progress: () => {} })).pipe(
      Effect.provide(Layer.mergeAll(BunServices.layer, layer)),
    ),
  );
  return stderr.join("");
}

const runNudge = (layer: Layer.Layer<HostProcess>): Promise<string> => stderrOf(updateNudge, layer);
const runVersionNudge = (layer: Layer.Layer<HostProcess>): Promise<string> =>
  stderrOf(installedVersionNudge, layer);

describe("sync update nudge", () => {
  it("runs git through the process service", async () => {
    const calls: Array<RecordedRun> = [];

    expect(await runNudge(recordingProcess(calls, [gitResult(""), gitResult("0\n")]))).toBe("");

    expect(calls).toEqual([
      {
        command: "git",
        args: ["-C", kitCheckout, "fetch", "--quiet"],
        // A writer on an interrupt; only its deadline stop on Windows does not wait.
        options: { stdio: "ignore", timeoutMs: 4000, group: "shared", waitAtDeadline: false },
      },
      {
        command: "git",
        args: ["-C", kitCheckout, "rev-list", "--count", "HEAD..@{u}"],
        options: {
          stdio: ["ignore", "pipe", "ignore"],
          group: "shared",
          writer: false,
          maxOutputBytes: SPAWN_SYNC_MAX_OUTPUT,
        },
      },
    ]);
  });

  it("warns when the kit checkout is behind its upstream", async () => {
    expect(await runNudge(recordingProcess([], [gitResult(""), gitResult("3\n")]))).toContain(
      "kit checkout is 3 commit(s) behind its upstream — run: docks-kit update",
    );
  });

  it("goes on to rev-list after a fetch that the deadline stopped but that exited 0", async () => {
    const calls: Array<RecordedRun> = [];
    const output = await runNudge(
      recordingProcess(calls, [gitResult("", { timedOut: true }), gitResult("2\n")]),
    );

    expect(calls.map((call) => call.args[2])).toEqual(["fetch", "rev-list"]);
    expect(output).toContain("kit checkout is 2 commit(s) behind its upstream");
  });

  it.each([null, 0])(
    "gives no warning for a rev-list output past its budget, with exit code %s",
    async (exitCode) => {
      const overflow = Object.assign(new Error("spawn git ENOBUFS"), { code: "ENOBUFS" });

      expect(
        await runNudge(
          recordingProcess(
            [],
            [gitResult(""), gitResult("7".repeat(64), { exitCode, error: overflow })],
          ),
        ),
      ).toBe("");
    },
  );

  it("prints the encoder's text and exits 2 for a refused argument", async () => {
    const refusal =
      'argument "a%b" contains a percent sign (%), which cannot be escaped on a cmd command line; the caller must pass the value another way.';
    const errors: Array<string> = [];
    vi.spyOn(console, "error").mockImplementation((...args: Array<unknown>) => {
      errors.push(args.map(String).join(" "));
    });
    vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`process.exit(${String(code)})`);
    });

    await expect(
      runNudge(recordingProcess([], [Effect.fail(new HostArgumentRefused({ message: refusal }))])),
    ).rejects.toThrow("process.exit(2)");
    expect(errors).toEqual([refusal]);
  });

  it("warns about a failed stop of git and lets the sync go on", async () => {
    const failed = new ProcessStopFailed({
      command: "git",
      message: "cannot stop git",
      cause: undefined,
    });

    expect(await runNudge(recordingProcess([], [Effect.fail(failed)]))).toContain(
      "cannot stop git",
    );
  });
});

// The warning that an older `docks-kit` on PATH gets from a CLI of version `running`.
const olderKit = (installed: string, running: string = KIT_VERSION): string =>
  `docks-kit on PATH is ${installed}, older than the ${running} skills that this sync deploys`;

describe("sync version nudge", () => {
  it.each(["0.9.0\n", " 0.9.0\t\r\n"])("warns for an older docks-kit on PATH: %j", async (line) => {
    const calls: Array<RecordedRun> = [];
    // Older by number but larger as text: a string comparison would give no warning.
    const output = await runVersionNudge(recordingProcess(calls, [gitResult(line)]));

    expect(calls).toEqual([
      {
        command: "docks-kit",
        args: ["--version"],
        // The 4 s deadline bounds a hung `docks-kit`; its own process group lets the deadline end a launcher's install.
        options: {
          stdio: ["ignore", "pipe", "ignore"],
          timeoutMs: 4000,
          writer: false,
          maxOutputBytes: SPAWN_SYNC_MAX_OUTPUT,
        },
      },
    ]);
    expect(output).toContain(olderKit("0.9.0"));
  });

  it("warns for a prerelease of the running version", async () => {
    const installed = `${KIT_VERSION}-rc.1+build.7`;
    const output = await runVersionNudge(recordingProcess([], [gitResult(`${installed}\n`)]));

    expect(output).toContain(olderKit(installed));
  });

  it.each([
    { label: "an equal version", answer: gitResult(`${KIT_VERSION}\n`) },
    { label: "a newer version", answer: gitResult("99.0.0\n") },
    { label: "a failed probe", answer: gitResult("0.0.1\n", { exitCode: 1 }) },
    { label: "an unreadable version", answer: gitResult("docks-kit 0.0.1\n") },
    { label: "multiple version lines", answer: gitResult("0.0.1\n0.0.2\n") },
    { label: "a leading blank line", answer: gitResult("\n0.0.1\n") },
    { label: "a trailing blank line", answer: gitResult("0.0.1\r\n \r\n") },
    { label: "a partial release", answer: gitResult("0.1\n") },
    { label: "a vendor field", answer: gitResult("0.0.1.windows.1\n") },
    { label: "a padded patch number", answer: gitResult("0.0.01\n") },
    { label: "an empty prerelease identifier", answer: gitResult("0.0.1-rc..1\n") },
    { label: "a zero-padded prerelease number", answer: gitResult("0.0.1-rc.01\n") },
    { label: "an empty build identifier", answer: gitResult("0.0.1+build..\n") },
  ])("gives no warning for $label", async ({ answer }) => {
    expect(await runVersionNudge(recordingProcess([], [answer]))).toBe("");
  });

  it("runs no probe outside a kit checkout", async () => {
    rmdirSync(join(kitCheckout, ".git"));
    const calls: Array<RecordedRun> = [];

    expect(await runVersionNudge(recordingProcess(calls, []))).toBe("");
    expect(calls).toEqual([]);
  });

  it("runs both nudges concurrently and prints warnings in deterministic order", async () => {
    const versionFinished = Deferred.makeUnsafe<void>();
    const started: Array<string> = [];
    const concurrentProcess = Layer.succeed(
      HostProcess,
      HostProcess.of({
        run: (command, args) => {
          started.push(command);
          if (command === "docks-kit") {
            return Deferred.succeed(versionFinished, undefined).pipe(
              Effect.as<ProcessResult>({ exitCode: 0, stdout: "0.0.1\n", stderr: "" }),
            );
          }
          if (args[2] === "fetch") {
            return Deferred.await(versionFinished).pipe(
              Effect.as<ProcessResult>({ exitCode: 0, stdout: "", stderr: "" }),
            );
          }
          return Effect.succeed<ProcessResult>({ exitCode: 0, stdout: "3\n", stderr: "" });
        },
      }),
    );

    const output = await stderrOf(runSyncNudges, concurrentProcess);
    const updateIndex = output.indexOf("kit checkout is 3 commit(s) behind");
    const versionIndex = output.indexOf(olderKit("0.0.1"));
    expect(started).toContain("git");
    expect(started).toContain("docks-kit");
    expect(updateIndex).toBeGreaterThanOrEqual(0);
    expect(versionIndex).toBeGreaterThan(updateIndex);
  });

  it("joins both probes and prefers the update-nudge refusal over a faster version-nudge refusal", async () => {
    const versionFinished = Deferred.makeUnsafe<void>();
    let gitCompleted = false;
    const errors: Array<string> = [];
    vi.spyOn(console, "error").mockImplementation((...args: Array<unknown>) => {
      errors.push(args.map(String).join(" "));
    });
    vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`process.exit(${String(code)})`);
    });
    const concurrentProcess = Layer.succeed(
      HostProcess,
      HostProcess.of({
        run: (command) => {
          if (command === "docks-kit") {
            return Deferred.succeed(versionFinished, undefined).pipe(
              Effect.andThen(Effect.fail(new HostArgumentRefused({ message: "version refusal" }))),
            );
          }
          return Deferred.await(versionFinished).pipe(
            Effect.andThen(Effect.sync(() => void (gitCompleted = true))),
            Effect.andThen(Effect.fail(new HostArgumentRefused({ message: "update refusal" }))),
          );
        },
      }),
    );

    await expect(stderrOf(runSyncNudges, concurrentProcess)).rejects.toThrow("process.exit(2)");
    expect(gitCompleted).toBe(true);
    expect(errors).toEqual(["update refusal"]);
  });

  it("emits the update-nudge warning before bailing on a faster version-nudge refusal", async () => {
    const versionFinished = Deferred.makeUnsafe<void>();
    const errors: Array<string> = [];
    vi.spyOn(console, "error").mockImplementation((...args: Array<unknown>) => {
      errors.push(args.map(String).join(" "));
    });
    vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`process.exit(${String(code)})`);
    });
    const stderr: Array<string> = [];
    const concurrentProcess = Layer.succeed(
      HostProcess,
      HostProcess.of({
        run: (command, args) => {
          if (command === "docks-kit") {
            return Deferred.succeed(versionFinished, undefined).pipe(
              Effect.andThen(Effect.fail(new HostArgumentRefused({ message: "version refusal" }))),
            );
          }
          if (args[2] === "fetch") {
            return Deferred.await(versionFinished).pipe(
              Effect.as<ProcessResult>({ exitCode: 0, stdout: "", stderr: "" }),
            );
          }
          return Effect.succeed<ProcessResult>({ exitCode: 0, stdout: "2\n", stderr: "" });
        },
      }),
    );

    await expect(
      Effect.runPromise(
        runSyncNudges(
          makeLogger({ stderr: (chunk) => stderr.push(chunk), progress: () => {} }),
        ).pipe(Effect.provide(Layer.mergeAll(BunServices.layer, concurrentProcess))),
      ),
    ).rejects.toThrow("process.exit(2)");
    expect(stderr.join("")).toContain("kit checkout is 2 commit(s) behind");
    expect(errors).toEqual(["version refusal"]);
  });
});

describe("public sync version nudge", () => {
  const nativeHost = { nativeHost: true } as const;

  // The golden stubs, with a `docks-kit` first on PATH that logs its arguments to the argv log and prints `0.0.1`.
  function stubsWithOlderKit(): string {
    const stubs = makeStubDir({}, nativeHost);
    const script = join(stubs, "docks-kit-stub.mjs");
    writeFileSync(
      script,
      [
        'import { appendFileSync } from "node:fs"',
        'appendFileSync(process.env["GOLDEN_ARGV_LOG"], `docks-kit\\t${process.argv.slice(2).join(" ")}\\n`)',
        'console.log("0.0.1")',
        "",
      ].join("\n"),
    );
    if (process.platform === "win32") {
      writeFileSync(
        join(stubs, "docks-kit.cmd"),
        `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`,
      );
    } else {
      const launcher = join(stubs, "docks-kit");
      writeFileSync(launcher, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
      chmodSync(launcher, 0o755);
    }
    return stubs;
  }

  const argvLog = (home: string): string => readFileSync(join(home, ".golden-argv.log"), "utf8");

  it(
    "warns on stderr for an older docks-kit on PATH",
    () => {
      const run = runPublicCli(["sync"], "home-fresh", stubsWithOlderKit(), {
        ...nativeHost,
        env: { DOCKS_KIT_HOME: kitCheckout },
      });

      expect(run.exitCode, run.stderr).toBe(0);
      // `runPublicCli` spells the package version `<VERSION>` in the output.
      expect(run.stderr).toContain(olderKit("0.0.1", "<VERSION>"));
      expect(argvLog(run.home)).toMatch(/^docks-kit\t--version$/m);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "starts no docks-kit child on --dry-run",
    () => {
      const run = runPublicCli(["sync", "--dry-run"], "home-fresh", stubsWithOlderKit(), {
        ...nativeHost,
        env: { DOCKS_KIT_HOME: kitCheckout },
      });

      expect(run.exitCode, run.stderr).toBe(0);
      expect(run.stderr).not.toContain("docks-kit on PATH is");
      expect(argvLog(run.home)).not.toMatch(/^docks-kit\t/m);
    },
    SPAWN_TIMEOUT_MS,
  );
});
