import * as childProcess from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captureWithin, processFailureSummary, spawnProcess } from "../../src/engine-native/exec";
import { hostOs } from "../../src/engine-native/os";
import { TEST_TIMEOUT_MS } from "../lib/spawnTimeout";

vi.mock("node:child_process", async (importOriginal) => {
  const original = await importOriginal<typeof childProcess>();
  return { ...original, spawn: vi.fn(original.spawn) };
});

/**
 * Whether `pid` still runs. A killed orphan can stay a zombie until an init
 * process reaps it, so on Linux a zombie counts as ended.
 */
function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (process.platform !== "linux") return true;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) !== "Z";
  } catch {
    return false;
  }
}

function stopFixtureProcess(pid: number): void {
  if (pid <= 0 || !isRunning(pid)) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch (cause) {
    if (!(cause instanceof Error && "code" in cause && cause.code === "ESRCH")) throw cause;
  }
}

/** A PATH holding exactly the named shims, so resolution is the same on every host. */
const withPath = async <A>(names: ReadonlyArray<string>, use: () => Promise<A>): Promise<A> => {
  const dir = mkdtempSync(join(tmpdir(), "docks-exec-"));
  const savedPath = process.env["PATH"];
  try {
    for (const name of names) {
      const shim = join(dir, name);
      writeFileSync(shim, "");
      chmodSync(shim, 0o755);
    }
    process.env["PATH"] = dir;
    return await use();
  } finally {
    // Assigning `undefined` would write the string "undefined" into the environment.
    if (savedPath === undefined) delete process.env["PATH"];
    else process.env["PATH"] = savedPath;
    rmSync(dir, { recursive: true, force: true });
  }
};

describe("spawnProcess host resolution", () => {
  const savedComSpec = process.env["ComSpec"];

  beforeEach(() => {
    process.env["ComSpec"] = "C:\\Windows\\System32\\cmd.exe";
  });

  afterEach(() => {
    if (savedComSpec === undefined) delete process.env["ComSpec"];
    else process.env["ComSpec"] = savedComSpec;
  });

  it("refuses a name a suffix host cannot resolve instead of spawning it", async () => {
    // An empty PATH, so a runner that happens to hold this name cannot answer.
    const result = await withPath([], () =>
      spawnProcess("docks-kit-absent-tool", ["--version"], { host: hostOs("windows") }),
    );

    expect(result.exitCode).toBeNull();
    expect(result.stdout).toBe("");
    // A pathless spawn would let the parent's current directory answer.
    expect(result.error?.message).toBe("command not found on PATH: docks-kit-absent-tool");
  });

  it("rejects an unrepresentable argument after resolving a Windows command shim", async () => {
    const result = await withPath(["docks-kit-probe.cmd"], () =>
      spawnProcess("docks-kit-probe", ["bad%arg"], { host: hostOs("windows") }),
    );

    expect(result).toMatchObject({
      exitCode: null,
      stdout: "",
      stderr: "",
      error: expect.objectContaining({
        message: expect.stringContaining('argument "bad%arg" contains a percent sign (%)'),
      }),
    });
  });

  it("hands a POSIX host's command through unchanged", async () => {
    // The running interpreter is absolute and present on every host, so the
    // direct-spawn contract is asserted without a PATH lookup.
    const result = await spawnProcess(process.execPath, ["-e", "process.stdout.write('ok')"], {
      host: hostOs("linux"),
      stdio: ["ignore", "pipe", "pipe"],
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("ok");
    expect(result.error).toBeUndefined();
  });

  it("retains the spawn error when a missing executable closes before its deadline", async () => {
    const result = await spawnProcess(join(tmpdir(), crypto.randomUUID()), [], {
      host: hostOs("linux"),
      timeoutMs: 30_000,
    });
    expect(result.error).toMatchObject({ code: "ENOENT" });
    expect(result).not.toHaveProperty("timedOut");
  });

  it("returns the child's exit status and both captured streams on failure", async () => {
    const result = await spawnProcess(
      process.execPath,
      [
        "-e",
        "process.stdout.write('before'); process.stderr.write('failure'); process.exitCode = 4",
      ],
      { host: hostOs("linux"), stdio: ["ignore", "pipe", "pipe"], timeoutMs: 30_000 },
    );

    expect(result).toStrictEqual({
      exitCode: 4,
      stdout: "before",
      stderr: "failure",
    });
  });
});

describe("spawnProcess time limit", () => {
  // captureWithin below uses the real clock; the tree test advances the deadline after both reads.
  const neverCloses = ["-e", "setInterval(() => {}, 1000)"];

  it("returns both partial streams on timeout and ends the child and its grandchild", async () => {
    // Both fixture processes also exit on their own if a broken implementation fails to reap them.
    const lifetime = TEST_TIMEOUT_MS * 2;
    const startsGrandchild = [
      "-e",
      [
        "const { spawn } = require('node:child_process');",
        `const grandchild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, ${lifetime})'], { stdio: 'ignore' });`,
        "process.stdout.write(String(grandchild.pid) + '\\n'); process.stderr.write('waiting\\n');",
        `setTimeout(() => {}, ${lifetime});`,
      ].join(" "),
    ];
    let grandchild = 0;
    const fixtureBudget = TEST_TIMEOUT_MS - 1000;
    const deadline = performance.now() + fixtureBudget;
    const options = { signal: AbortSignal.timeout(fixtureBudget) };
    vi.mocked(childProcess.spawn).mockClear();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const result = spawnProcess(process.execPath, startsGrandchild, {
        host: hostOs("linux"),
        stdio: ["ignore", "pipe", "pipe"],
        timeoutMs: 1000,
      });
      const call = vi.mocked(childProcess.spawn).mock.results[0];
      if (call?.type !== "return") throw new Error("test child did not start");
      const child = call.value;
      try {
        if (!child.stdout || !child.stderr || !child.pid) {
          throw new Error("missing child pipes or PID");
        }
        await Promise.all([
          once(createInterface({ input: child.stdout }), "line", options).then(([line]) => {
            const pid = Number(line);
            if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("invalid fixture PID");
            grandchild = pid;
          }),
          once(createInterface({ input: child.stderr }), "line", options),
        ]);
        const completion = Promise.all([result, once(child, "close", options)]);
        vi.advanceTimersByTime(1000);
        const [outcome] = await completion;
        expect(outcome).toStrictEqual({
          exitCode: null,
          timedOut: true,
          stdout: `${grandchild}\n`,
          stderr: "waiting\n",
        });
        vi.useRealTimers();
        await vi.waitFor(() => expect(isRunning(grandchild)).toBe(false), {
          timeout: Math.max(0, deadline - performance.now()),
        });
        grandchild = 0;
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }
    } finally {
      vi.useRealTimers();
      stopFixtureProcess(grandchild);
    }
  });

  it("tells a command that does not answer in time from one that answers", async () => {
    await expect(captureWithin(process.execPath, neverCloses, 200)).resolves.toEqual({
      kind: "timed-out",
    });
    await expect(
      captureWithin(process.execPath, ["-e", "process.stdout.write('1.2.3\\n')"], 30_000),
    ).resolves.toEqual({ kind: "output", stdout: "1.2.3" });
  });
});

describe("processFailureSummary", () => {
  it("keeps git's fatal line when the CLI prints more text after it", () => {
    const summary = processFailureSummary({
      exitCode: 1,
      stdout: "",
      stderr:
        "✘ Failed to update marketplace: VcsError: Cloning into '/tmp/clone'...\n" +
        "fatal: unable to access 'https://github.com/DocksDocks/docks.git/': Could not resolve host: github.com\n" +
        "    at VcsError (marketplace.ts:42:11)\n",
    });

    expect(summary).toBe(
      "✘ Failed to update marketplace: VcsError: Cloning into '/tmp/clone'... | " +
        "fatal: unable to access 'https://github.com/DocksDocks/docks.git/': Could not resolve host: github.com",
    );
  });

  it("adds git's fatal line when the first line is itself an Error: line", () => {
    const summary = processFailureSummary({
      exitCode: 1,
      stdout: "",
      stderr:
        "Error: git checkout main failed with status exit status: 128\n" +
        "fatal: unable to read tree abc123\n" +
        "hint: retry later\n",
    });

    expect(summary).toBe(
      "Error: git checkout main failed with status exit status: 128 | fatal: unable to read tree abc123",
    );
  });

  it("falls back to the spawn error when the process printed nothing", () => {
    expect(
      processFailureSummary({
        exitCode: null,
        stdout: "",
        stderr: "",
        error: new Error("spawn omp ENOENT"),
      }),
    ).toBe("spawn omp ENOENT");
    expect(processFailureSummary({ exitCode: 1, stdout: "\n", stderr: "" })).toBe("unknown error");
  });
});
