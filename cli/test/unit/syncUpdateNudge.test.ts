import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Effect, Layer } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { updateNudge } from "../../src/commands/sync";
import {
  HostArgumentRefused,
  HostProcess,
  ProcessStopFailed,
  type ProcessOptions,
  type ProcessResult,
  SPAWN_SYNC_MAX_OUTPUT,
} from "../../src/engine-native/exec";
import { makeLogger } from "../../src/engine-native/logger";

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

async function runNudge(layer: Layer.Layer<HostProcess>): Promise<string> {
  const stderr: Array<string> = [];
  await Effect.runPromise(
    updateNudge(makeLogger({ stderr: (chunk) => stderr.push(chunk), progress: () => {} })).pipe(
      Effect.provide(Layer.mergeAll(BunServices.layer, layer)),
    ),
  );
  return stderr.join("");
}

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
