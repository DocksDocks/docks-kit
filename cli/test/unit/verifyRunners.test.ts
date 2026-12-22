import { type ChildProcess, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { BUN_RUNTIME } from "../lib/cliEntry";
import {
  compareCase,
  runAsync as runParityAsync,
  runParityMain,
  runPool,
  UnconfirmedTerminationError as ParityUnconfirmedTerminationError,
  VerifierController as ParityController,
  VerifierStopped as ParityStopped,
} from "../../../.agents/skills/verify/scripts/bun-parity.ts";
import {
  fetchAttestationJson,
  loadBaseSdkFiles,
  runAsync as runSdkLockAsync,
  runSdkLockMain,
  UnconfirmedTerminationError as SdkLockUnconfirmedTerminationError,
  VerifierController as SdkLockController,
  VerifierStopped as SdkLockStopped,
} from "../../../.agents/skills/verify/scripts/sdk-lock-verify.ts";

const REPO = resolve(import.meta.dirname, "../../..");
const BUN_PARITY_SCRIPT = join(REPO, ".agents/skills/verify/scripts/bun-parity.ts");
const SDK_LOCK_SCRIPT = join(REPO, ".agents/skills/verify/scripts/sdk-lock-verify.ts");

const folders: Array<string> = [];

afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function tempFolder(): string {
  const dir = mkdtempSync(join(tmpdir(), "verify-runners-"));
  folders.push(dir);
  return dir;
}

function pidExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
}

async function waitForFiles(
  dir: string,
  count: number,
  getDetail?: () => string,
  timeoutMs = 5_000,
): Promise<Array<string>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const entries = existsSync(dir) ? readdirSync(dir) : [];
    if (entries.length >= count) return entries;
    await new Promise((done) => setTimeout(done, 20));
  }
  const detail = getDetail?.() ?? "";
  throw new Error(`timed out waiting for ${count} file(s) in ${dir}${detail ? `\n${detail}` : ""}`);
}

function waitForExit(
  child: ReturnType<typeof spawn>,
): Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }> {
  return new Promise((done, reject) => {
    child.on("error", reject);
    child.on("close", (code, signal) => done({ code, signal }));
  });
}

async function reapChild(child: ChildProcess | undefined): Promise<void> {
  if (child === undefined) return;
  if (child.exitCode !== null || child.signalCode !== null) return;
  const closed = new Promise<void>((done) => {
    child.once("close", () => done());
    child.once("error", () => done());
  });
  if (process.platform !== "win32" && child.pid !== undefined) {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {}
  }
  try {
    child.kill("SIGKILL");
  } catch {}
  await closed;
}

describe("bun-parity async runner and settlement", () => {
  it("reports source output validation errors before later candidate rejections while waiting for all siblings", async () => {
    const source = Promise.withResolvers<{ readonly stdout: Buffer; readonly stderr: Buffer }>();
    const bundle = Promise.withResolvers<{ readonly stdout: Buffer; readonly stderr: Buffer }>();
    const native = Promise.withResolvers<{ readonly stdout: Buffer; readonly stderr: Buffer }>();
    let nativeFinished = false;
    let cleanedUp = false;
    const settledBeforeCleanup: Array<boolean> = [];

    const candidates = [
      ["source", "bun", ["src"]],
      ["bundle", "bun", ["dist"]],
      ["native", "native", []],
    ] as const;

    const run = (async () => {
      try {
        await runPool([0], async () => {
          await compareCase(
            [["--version"], 0, "1.2.3"],
            candidates,
            ([name]) => {
              if (name === "source") return source.promise;
              if (name === "bundle") return bundle.promise;
              return native.promise.finally(() => {
                nativeFinished = true;
              });
            },
            "1.2.3",
          );
        });
      } finally {
        settledBeforeCleanup.push(nativeFinished);
        cleanedUp = true;
      }
    })();

    bundle.reject(new Error("bundle --version: exit 22, expected exit 0"));
    await new Promise((done) => setTimeout(done, 25));
    expect(cleanedUp).toBe(false);

    source.resolve({ stdout: Buffer.from("9.9.9\n"), stderr: Buffer.alloc(0) });
    await new Promise((done) => setTimeout(done, 25));
    expect(cleanedUp).toBe(false);

    native.resolve({ stdout: Buffer.from("1.2.3\n"), stderr: Buffer.alloc(0) });
    const error = await run.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    if (error instanceof Error) {
      expect(error.message).toContain("source --version");
      expect(error.message).not.toContain("exit 22");
    }
    expect(settledBeforeCleanup).toEqual([true]);
    expect(cleanedUp).toBe(true);
  });

  it("reports bundle stdout diff errors before later native execution rejections while waiting for all siblings", async () => {
    const source = Promise.withResolvers<{ readonly stdout: Buffer; readonly stderr: Buffer }>();
    const bundle = Promise.withResolvers<{ readonly stdout: Buffer; readonly stderr: Buffer }>();
    const native = Promise.withResolvers<{ readonly stdout: Buffer; readonly stderr: Buffer }>();
    const installed = Promise.withResolvers<{ readonly stdout: Buffer; readonly stderr: Buffer }>();
    let installedFinished = false;
    let cleanedUp = false;
    const settledBeforeCleanup: Array<boolean> = [];

    const candidates = [
      ["source", "bun", ["src"]],
      ["bundle", "bun", ["dist"]],
      ["native", "native", []],
      ["installed", "bun", ["installed"]],
    ] as const;

    const run = (async () => {
      try {
        await compareCase(
          [["--help"], 0, "docks-kit <subcommand> [flags]"],
          candidates,
          ([name]) => {
            if (name === "source") return source.promise;
            if (name === "bundle") return bundle.promise;
            if (name === "native") return native.promise;
            return installed.promise.finally(() => {
              installedFinished = true;
            });
          },
          "1.2.3",
        );
      } finally {
        settledBeforeCleanup.push(installedFinished);
        cleanedUp = true;
      }
    })();

    native.reject(new Error("native --help: exit 22, expected exit 0"));
    source.resolve({
      stdout: Buffer.from("docks-kit <subcommand> [flags]\n"),
      stderr: Buffer.alloc(0),
    });
    bundle.resolve({
      stdout: Buffer.from("docks-kit <subcommand> [flags] extra\n"),
      stderr: Buffer.alloc(0),
    });
    await new Promise((done) => setTimeout(done, 25));
    expect(cleanedUp).toBe(false);

    installed.resolve({
      stdout: Buffer.from("docks-kit <subcommand> [flags]\n"),
      stderr: Buffer.alloc(0),
    });
    await expect(run).rejects.toThrow("bundle --help: stdout differs from source");
    expect(settledBeforeCleanup).toEqual([true]);
    expect(cleanedUp).toBe(true);
  });

  it("reports source execution rejection in candidate order after all siblings settle", async () => {
    const source = Promise.withResolvers<{ readonly stdout: Buffer; readonly stderr: Buffer }>();
    const bundle = Promise.withResolvers<{ readonly stdout: Buffer; readonly stderr: Buffer }>();
    const native = Promise.withResolvers<{ readonly stdout: Buffer; readonly stderr: Buffer }>();
    let nativeFinished = false;
    let cleanedUp = false;

    const candidates = [
      ["source", "bun", ["src"]],
      ["bundle", "bun", ["dist"]],
      ["native", "native", []],
    ] as const;

    const run = (async () => {
      try {
        await compareCase(
          [["--version"], 0, "1.2.3"],
          candidates,
          ([name]) => {
            if (name === "source") return source.promise;
            if (name === "bundle") return bundle.promise;
            return native.promise.finally(() => {
              nativeFinished = true;
            });
          },
          "1.2.3",
        );
      } finally {
        cleanedUp = true;
      }
    })();

    bundle.reject(new Error("bundle failed first"));
    source.reject(new Error("source failed second"));
    await new Promise((done) => setTimeout(done, 25));
    expect(cleanedUp).toBe(false);

    native.resolve({ stdout: Buffer.from("1.2.3\n"), stderr: Buffer.alloc(0) });
    await expect(run).rejects.toThrow("source failed second");
    expect(nativeFinished).toBe(true);
    expect(cleanedUp).toBe(true);
  });

  it.skipIf(process.platform === "win32")(
    "settles near the timeout deadline and confirms process-group termination even when a grandchild retains stdout/stderr",
    async () => {
      const cwd = tempFolder();
      const pidFile = join(cwd, "pids");
      const markerFile = join(cwd, "marker");
      const started = Date.now();
      await expect(
        runParityAsync(
          "sh",
          [
            "-c",
            `trap '' TERM; (sleep 2; echo done > "${markerFile}") & echo $! >> "${pidFile}"; echo $$ >> "${pidFile}"; sleep 30`,
          ],
          0,
          { cwd, env: { PATH: process.env["PATH"] ?? "" } },
          500,
        ),
      ).rejects.toThrow("timed out after 500 ms");
      expect(Date.now() - started).toBeLessThan(4_000);
      const pids = readFileSync(pidFile, "utf8")
        .trim()
        .split("\n")
        .map((line) => Number(line));
      expect(pids.length).toBe(2);
      for (const pid of pids) expect(pidExists(pid)).toBe(false);
      await new Promise((done) => setTimeout(done, 250));
      expect(existsSync(markerFile)).toBe(false);
    },
  );

  it.skipIf(process.platform === "win32")(
    "enforces maxBuffer on stdout and stderr with ENOBUFS and confirms termination",
    async () => {
      const cwd = tempFolder();
      const env = { PATH: process.env["PATH"] ?? "" };
      const stdoutErr = await runParityAsync(
        process.execPath,
        ["-e", 'process.stdout.write("x".repeat(256))'],
        0,
        { cwd, env },
        5_000,
        64,
      ).catch((error: unknown) => error);
      expect(stdoutErr).toBeInstanceOf(Error);
      if (stdoutErr instanceof Error) {
        expect(stdoutErr.message).toContain("ENOBUFS");
        expect(stdoutErr.cause).toMatchObject({ code: "ENOBUFS" });
      }

      const stderrErr = await runParityAsync(
        process.execPath,
        ["-e", 'process.stderr.write("y".repeat(256))'],
        0,
        { cwd, env },
        5_000,
        64,
      ).catch((error: unknown) => error);
      expect(stderrErr).toBeInstanceOf(Error);
      if (stderrErr instanceof Error) {
        expect(stderrErr.message).toContain("ENOBUFS");
        expect(stderrErr.cause).toMatchObject({ code: "ENOBUFS" });
      }

      const pidFile = join(cwd, "overflow-pids");
      const markerFile = join(cwd, "overflow-marker");
      const stubbornErr = await runParityAsync(
        "sh",
        [
          "-c",
          `trap '' TERM; (sleep 2; echo done > "${markerFile}") & echo $! >> "${pidFile}"; echo $$ >> "${pidFile}"; printf '%0256d' 0; sleep 30`,
        ],
        0,
        { cwd, env },
        5_000,
        64,
      ).catch((error: unknown) => error);
      expect(stubbornErr).toBeInstanceOf(Error);
      if (stubbornErr instanceof Error) {
        expect(stubbornErr.message).toContain("ENOBUFS");
        expect(stubbornErr.cause).toMatchObject({ code: "ENOBUFS" });
      }
      const pids = readFileSync(pidFile, "utf8")
        .trim()
        .split("\n")
        .map((line) => Number(line));
      expect(pids.length).toBe(2);
      for (const pid of pids) expect(pidExists(pid)).toBe(false);
      await new Promise((done) => setTimeout(done, 250));
      expect(existsSync(markerFile)).toBe(false);
    },
  );

  it("maps SIGTERM to 143 and blocks subsequent spawns via ParityController", async () => {
    const tmpRoot = tempFolder();
    const controller = new ParityController();
    const shutdown = await controller.cancel("SIGTERM");
    expect(shutdown).toEqual({ confirmed: true, unconfirmed: [] });
    expect(controller.exitCode).toBe(143);
    expect(controller.reason).toBeInstanceOf(ParityStopped);
    expect(controller.activeCount).toBe(0);
    expect(controller.confirmed).toBe(true);
    await expect(
      runParityAsync(
        process.execPath,
        ["-e", "process.exit(0)"],
        0,
        { cwd: tmpRoot, env: { PATH: process.env["PATH"] ?? "" } },
        5_000,
        undefined,
        controller,
      ),
    ).rejects.toBeInstanceOf(ParityStopped);
  });

  it.skipIf(process.platform === "win32")(
    "removes signal listeners on completion and setup failure in runParityMain",
    async () => {
      const tmpRoot = tempFolder();
      const beforeInt = process.listenerCount("SIGINT");
      const beforeTerm = process.listenerCount("SIGTERM");
      const code = await runParityMain(async () => {}, { tmpRoot });
      expect(code).toBe(0);
      expect(process.listenerCount("SIGINT")).toBe(beforeInt);
      expect(process.listenerCount("SIGTERM")).toBe(beforeTerm);

      const colonRoot = join(tmpRoot, "bad:path");
      mkdirSync(colonRoot, { recursive: true });
      await expect(runParityMain(async () => {}, { tmpRoot: colonRoot })).rejects.toThrow(
        'Set TMPDIR to a folder without the PATH delimiter ":"',
      );
      expect(process.listenerCount("SIGINT")).toBe(beforeInt);
      expect(process.listenerCount("SIGTERM")).toBe(beforeTerm);
    },
  );

  it("surfaces unconfirmed termination on SIGKILL failure and blocks subsequent spawns on timeout and maxBuffer overflow", async () => {
    const cwd = tempFolder();
    const env = process.env;
    let capturedChild: ChildProcess | undefined;
    const signals: Array<NodeJS.Signals> = [];
    const failingController = new ParityController({
      termGraceMs: 30,
      killConfirmMs: 40,
      signalOps: {
        killProcessGroup: () => {
          throw Object.assign(new Error("EPERM"), { code: "EPERM" });
        },
        killChild: (child, signal) => {
          capturedChild = child;
          signals.push(signal);
          return false;
        },
      },
    });
    try {
      const err = await runParityAsync(
        process.execPath,
        ["-e", "setInterval(() => {}, 1000)"],
        0,
        { cwd, env },
        60,
        undefined,
        failingController,
      ).catch((caught: unknown) => caught);
      expect(err).toBeInstanceOf(ParityUnconfirmedTerminationError);
      if (err instanceof Error) {
        expect(err.message).toContain("timed out after 60 ms");
        expect(err.message).toContain("child termination unconfirmed");
      }
      expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
      expect(failingController.aborted).toBe(true);
      expect(failingController.activeCount).toBe(1);
      expect(failingController.confirmed).toBe(false);
      expect(failingController.unconfirmed).toHaveLength(1);

      const shutdown = await failingController.shutdown();
      expect(shutdown.confirmed).toBe(false);
      expect(shutdown.unconfirmed).toHaveLength(1);
      expect(failingController.activeCount).toBe(1);

      const marker = join(cwd, "blocked-after-timeout");
      await expect(
        runParityAsync(
          process.execPath,
          ["-e", `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran")`],
          0,
          { cwd, env },
          5_000,
          undefined,
          failingController,
        ),
      ).rejects.toThrow("timed out after 60 ms");
      expect(existsSync(marker)).toBe(false);
    } finally {
      await reapChild(capturedChild);
    }

    const overflowController = new ParityController();
    const overflowErr = await runParityAsync(
      process.execPath,
      ["-e", 'process.stdout.write("x".repeat(256))'],
      0,
      { cwd, env },
      5_000,
      64,
      overflowController,
    ).catch((caught: unknown) => caught);
    expect(overflowErr).toBeInstanceOf(Error);
    if (overflowErr instanceof Error) {
      expect(overflowErr.message).toContain("ENOBUFS");
    }
    expect(overflowController.aborted).toBe(true);
    expect(overflowController.activeCount).toBe(0);
    expect(overflowController.confirmed).toBe(true);
    const overflowMarker = join(cwd, "blocked-after-overflow");
    await expect(
      runParityAsync(
        process.execPath,
        ["-e", `require("node:fs").writeFileSync(${JSON.stringify(overflowMarker)}, "ran")`],
        0,
        { cwd, env },
        5_000,
        undefined,
        overflowController,
      ),
    ).rejects.toThrow("ENOBUFS");
    expect(existsSync(overflowMarker)).toBe(false);
  });

  it.skipIf(process.platform === "win32")(
    "retains the parity fixture directory and surfaces an error when child termination cannot be confirmed",
    async () => {
      const tmpRoot = tempFolder();
      const env = { PATH: process.env["PATH"] ?? "" };
      let capturedChild: ChildProcess | undefined;
      let capturedRoot: string | undefined;
      const beforeInt = process.listenerCount("SIGINT");
      const beforeTerm = process.listenerCount("SIGTERM");
      const controller = new ParityController({
        termGraceMs: 30,
        killConfirmMs: 40,
        signalOps: {
          killProcessGroup: () => {
            throw Object.assign(new Error("EPERM"), { code: "EPERM" });
          },
          killChild: (child) => {
            capturedChild = child;
            return false;
          },
        },
      });
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const caught = await runParityMain(
          async (root, ctrl) => {
            capturedRoot = root;
            await runParityAsync(
              process.execPath,
              ["-e", "setInterval(() => {}, 1000)"],
              0,
              { cwd: root, env },
              60,
              undefined,
              ctrl,
            );
          },
          { tmpRoot, controller },
        ).catch((error: unknown) => error);

        expect(caught).toBeInstanceOf(ParityUnconfirmedTerminationError);
        expect(capturedRoot).toBeDefined();
        expect(existsSync(capturedRoot!)).toBe(true);
        if (caught instanceof Error) {
          expect(caught.message).toContain("child termination unconfirmed");
          expect(caught.message).toContain(capturedRoot!);
        }
        expect(controller.activeCount).toBe(1);
        expect(controller.confirmed).toBe(false);
        expect(controller.unconfirmed).toHaveLength(1);
        expect(
          errorSpy.mock.calls.some(
            ([line]) =>
              typeof line === "string" &&
              line.includes("retaining temporary fixture directory") &&
              line.includes(capturedRoot!),
          ),
        ).toBe(true);
        expect(process.listenerCount("SIGINT")).toBe(beforeInt);
        expect(process.listenerCount("SIGTERM")).toBe(beforeTerm);
      } finally {
        errorSpy.mockRestore();
        await reapChild(capturedChild);
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "drains child output during graceful SIGTERM stop without blocking on full pipes",
    async () => {
      const cwd = tempFolder();
      const doneFile = join(cwd, "graceful-done");
      const env = { PATH: process.env["PATH"] ?? "" };
      const controller = new ParityController({ termGraceMs: 1_500, killConfirmMs: 500 });
      const started = Date.now();
      await expect(
        runParityAsync(
          process.execPath,
          [
            "-e",
            `const fs = require("node:fs");
process.on("SIGTERM", () => {
  const chunk = "a".repeat(256 * 1024);
  process.stdout.write(chunk, () => {
    process.stderr.write(chunk, () => {
      fs.writeFileSync(${JSON.stringify(doneFile)}, "drained");
      process.exit(0);
    });
  });
});
setInterval(() => {}, 1000);`,
          ],
          0,
          { cwd, env },
          100,
          undefined,
          controller,
        ),
      ).rejects.toThrow("timed out after 100 ms");
      expect(Date.now() - started).toBeLessThan(1_200);
      expect(existsSync(doneFile)).toBe(true);
      expect(readFileSync(doneFile, "utf8")).toBe("drained");
      expect(controller.activeCount).toBe(0);
      expect(controller.confirmed).toBe(true);
    },
  );

  it.skipIf(process.platform === "win32")(
    "handles SIGINT on bun-parity process group with exit 130, zero surviving children, and cleanup strictly after termination",
    async () => {
      const dir = tempFolder();
      const tmpRoot = join(dir, "tmp");
      const readyDir = join(dir, "ready");
      const pidsDir = join(dir, "pids");
      const markersDir = join(dir, "markers");
      const obsFile = join(dir, "obs.txt");
      const rootFile = join(dir, "root.txt");
      for (const folder of [tmpRoot, readyDir, pidsDir, markersDir]) {
        mkdirSync(folder, { recursive: true });
      }

      const driver = join(dir, "parity-driver.ts");
      writeFileSync(
        driver,
        `import { writeFileSync } from "node:fs";
import { runAsync, runParityMain, runPool } from ${JSON.stringify(BUN_PARITY_SCRIPT)};

const readyDir = process.env["READY_DIR"]!;
const pidsDir = process.env["PIDS_DIR"]!;
const markersDir = process.env["MARKERS_DIR"]!;
const obsFile = process.env["OBS_FILE"]!;
const rootFile = process.env["ROOT_FILE"]!;
const tmpRoot = process.env["TEST_TMP_ROOT"]!;

const code = await runParityMain(
  async (root, controller) => {
    writeFileSync(rootFile, root);
    const graceful = \`
      trap '
        if [ -d "$PARITY_ROOT" ]; then echo before:exists >> "$OBS_FILE"; else echo before:missing >> "$OBS_FILE"; fi
        sleep 0.12
        if [ -d "$PARITY_ROOT" ]; then echo after:exists >> "$OBS_FILE"; else echo after:missing >> "$OBS_FILE"; fi
        exit 0
      ' TERM
      echo $$ > "$PIDS_DIR/graceful"
      echo ready > "$READY_DIR/graceful"
      sleep 2
      echo done > "$MARKERS_DIR/graceful"
    \`;
    const stubborn = \`
      trap '' TERM
      (sleep 2; echo done > "$MARKERS_DIR/grandchild") &
      echo $! > "$PIDS_DIR/grandchild"
      echo $$ > "$PIDS_DIR/stubborn"
      echo ready > "$READY_DIR/stubborn"
      sleep 2
      echo done > "$MARKERS_DIR/stubborn"
    \`;
    await runPool(
      [graceful, stubborn],
      async (script) => {
        await runAsync(
          "sh",
          ["-c", script],
          0,
          {
            cwd: root,
            env: {
              PATH: process.env["PATH"] ?? "",
              PARITY_ROOT: root,
              READY_DIR: readyDir,
              PIDS_DIR: pidsDir,
              MARKERS_DIR: markersDir,
              OBS_FILE: obsFile,
            },
          },
          10_000,
          undefined,
          controller,
        );
      },
      controller,
    );
  },
  { tmpRoot },
);
process.exit(code);
`,
      );

      const verifier = spawn(BUN_RUNTIME, ["--no-env-file", "--no-install", driver], {
        cwd: dir,
        env: {
          ...process.env,
          READY_DIR: readyDir,
          PIDS_DIR: pidsDir,
          MARKERS_DIR: markersDir,
          OBS_FILE: obsFile,
          ROOT_FILE: rootFile,
          TEST_TMP_ROOT: tmpRoot,
        },
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      });
      let stderr = "";
      verifier.stdout.resume();
      verifier.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      onTestFinished(() => {
        if (
          verifier.exitCode === null &&
          verifier.signalCode === null &&
          verifier.pid !== undefined
        ) {
          try {
            process.kill(-verifier.pid, "SIGKILL");
          } catch {}
        }
      });
      const exitPromise = waitForExit(verifier);
      expect(verifier.pid).toBeDefined();

      await waitForFiles(readyDir, 2, () => stderr);
      const started = Date.now();
      process.kill(-verifier.pid!, "SIGINT");
      const exited = await exitPromise;

      expect(Date.now() - started).toBeLessThan(4_000);
      expect(exited).toEqual({ code: 130, signal: null });

      const parityRoot = readFileSync(rootFile, "utf8").trim();
      expect(parityRoot.startsWith(tmpRoot)).toBe(true);
      expect(existsSync(parityRoot)).toBe(false);
      expect(readFileSync(obsFile, "utf8")).toBe("before:exists\nafter:exists\n");

      const pidFiles = readdirSync(pidsDir);
      expect(pidFiles.length).toBe(3);
      for (const file of pidFiles) {
        const pid = Number(readFileSync(join(pidsDir, file), "utf8").trim());
        expect(pidExists(pid)).toBe(false);
      }

      await new Promise((done) => setTimeout(done, 250));
      expect(readdirSync(markersDir)).toEqual([]);
    },
  );
});

describe("sdk-lock-verify async runner and base file loading", () => {
  it.skipIf(process.platform === "win32")(
    "settles near the timeout deadline and confirms process-group termination even when a grandchild retains stdout/stderr",
    async () => {
      const cwd = tempFolder();
      const pidFile = join(cwd, "pids");
      const markerFile = join(cwd, "marker");
      const started = Date.now();
      await expect(
        runSdkLockAsync(
          "sh",
          [
            "-c",
            `trap '' TERM; (sleep 2; echo done > "${markerFile}") & echo $! >> "${pidFile}"; echo $$ >> "${pidFile}"; sleep 30`,
          ],
          cwd,
          { PATH: process.env["PATH"] ?? "" },
          500,
        ),
      ).rejects.toThrow("did not end within 0.5 s");
      expect(Date.now() - started).toBeLessThan(4_000);
      const pids = readFileSync(pidFile, "utf8")
        .trim()
        .split("\n")
        .map((line) => Number(line));
      expect(pids.length).toBe(2);
      for (const pid of pids) expect(pidExists(pid)).toBe(false);
      await new Promise((done) => setTimeout(done, 250));
      expect(existsSync(markerFile)).toBe(false);
    },
  );

  it.skipIf(process.platform === "win32")(
    "enforces maxBuffer on stdout and stderr with ENOBUFS",
    async () => {
      const cwd = tempFolder();
      const env = { PATH: process.env["PATH"] ?? "" };
      await expect(
        runSdkLockAsync(
          process.execPath,
          ["-e", 'process.stdout.write("x".repeat(256))'],
          cwd,
          env,
          5_000,
          64,
        ),
      ).rejects.toMatchObject({ code: "ENOBUFS" });

      await expect(
        runSdkLockAsync(
          process.execPath,
          ["-e", 'process.stderr.write("y".repeat(256))'],
          cwd,
          env,
          5_000,
          64,
        ),
      ).rejects.toMatchObject({ code: "ENOBUFS" });

      const pidFile = join(cwd, "overflow-pids");
      const markerFile = join(cwd, "overflow-marker");
      await expect(
        runSdkLockAsync(
          "sh",
          [
            "-c",
            `trap '' TERM; (sleep 2; echo done > "${markerFile}") & echo $! >> "${pidFile}"; echo $$ >> "${pidFile}"; printf '%0256d' 0; sleep 30`,
          ],
          cwd,
          env,
          5_000,
          64,
        ),
      ).rejects.toMatchObject({ code: "ENOBUFS" });
      const pids = readFileSync(pidFile, "utf8")
        .trim()
        .split("\n")
        .map((line) => Number(line));
      expect(pids.length).toBe(2);
      for (const pid of pids) expect(pidExists(pid)).toBe(false);
      await new Promise((done) => setTimeout(done, 250));
      expect(existsSync(markerFile)).toBe(false);
    },
  );

  it("reports manifest read and validation failures before lock read failures", async () => {
    const manifestRead = Promise.withResolvers<string>();
    const lockRead = Promise.withResolvers<string>();
    const reading = loadBaseSdkFiles(
      () => manifestRead.promise,
      () => lockRead.promise,
      "@oh-my-pi/",
      "20.0.0",
    );
    lockRead.reject(new Error("lock missing"));
    manifestRead.reject(new Error("manifest missing"));
    await expect(reading).rejects.toThrow("manifest missing");

    await expect(
      loadBaseSdkFiles(
        () => Promise.resolve("not-json"),
        () => Promise.reject(new Error("lock missing")),
        "@oh-my-pi/",
        "20.0.0",
      ),
    ).rejects.toBeInstanceOf(SyntaxError);

    await expect(
      loadBaseSdkFiles(
        () => Promise.resolve("null"),
        () => Promise.reject(new Error("lock missing")),
        "@oh-my-pi/",
        "20.0.0",
      ),
    ).rejects.toThrow("the base cli/sdk-check/package.json is null");

    await expect(
      loadBaseSdkFiles(
        () => Promise.resolve('{"devDependencies":{"@oh-my-pi/pi-ai":"19.0.0"}}'),
        () => Promise.reject(new Error("lock missing")),
        "@oh-my-pi/",
        "20.0.0",
      ),
    ).rejects.toThrow("lock missing");

    const ok = await loadBaseSdkFiles(
      () => Promise.resolve('{"devDependencies":{"@oh-my-pi/pi-ai":"19.0.0","zod":"4.0.0"}}'),
      () => Promise.resolve("{}"),
      "@oh-my-pi/",
      "20.0.0",
    );
    expect(ok).toEqual({
      manifest: { devDependencies: { "@oh-my-pi/pi-ai": "20.0.0", zod: "4.0.0" } },
      lock: "{}",
    });
  });

  it("removes signal listeners on completion and maps SIGTERM to 143", async () => {
    const dir = tempFolder();
    const out = join(dir, "out");
    const bin = join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "git"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });

    const beforeInt = process.listenerCount("SIGINT");
    const beforeTerm = process.listenerCount("SIGTERM");
    const code = await runSdkLockMain(
      [
        "--base",
        "HEAD",
        "--version",
        "1.0.0",
        "--scope",
        "@test/",
        "--repo",
        "o/r",
        "--workflow",
        "w.yml",
        "--source-ref",
        "refs/heads/main",
        "--commit",
        "deadbeef",
        "--out",
        out,
      ],
      { cwd: dir, env: { ...process.env, PATH: `${bin}:${process.env["PATH"] ?? ""}` } },
    );
    expect(code).toBe(1);
    expect(process.listenerCount("SIGINT")).toBe(beforeInt);
    expect(process.listenerCount("SIGTERM")).toBe(beforeTerm);

    const controller = new SdkLockController();
    await controller.cancel("SIGTERM");
    expect(controller.exitCode).toBe(143);
    expect(controller.reason).toBeInstanceOf(SdkLockStopped);
    expect(controller.activeCount).toBe(0);
    await expect(
      runSdkLockAsync(
        process.execPath,
        ["-e", "process.exit(0)"],
        dir,
        { PATH: process.env["PATH"] ?? "" },
        5_000,
        undefined,
        controller,
      ),
    ).rejects.toBeInstanceOf(SdkLockStopped);
  });

  it.skipIf(process.platform === "win32")(
    "handles SIGINT on sdk-lock-verify process group with exit 130 and zero surviving children",
    async () => {
      const dir = tempFolder();
      const bin = join(dir, "bin");
      const out = join(dir, "out");
      const readyDir = join(dir, "ready");
      const pidsDir = join(dir, "pids");
      const markersDir = join(dir, "markers");
      const obsFile = join(dir, "obs.txt");
      for (const folder of [bin, readyDir, pidsDir, markersDir]) {
        mkdirSync(folder, { recursive: true });
      }

      writeFileSync(
        join(bin, "git"),
        `#!/bin/sh
set -eu
case "$*" in
  *package.json)
    trap '
      if [ -d "$OUT_DIR" ]; then echo before:exists >> "$OBS_FILE"; else echo before:missing >> "$OBS_FILE"; fi
      sleep 0.12
      if [ -d "$OUT_DIR" ]; then echo after:exists >> "$OBS_FILE"; else echo after:missing >> "$OBS_FILE"; fi
      exit 0
    ' TERM
    echo $$ > "$PIDS_DIR/manifest"
    echo ready > "$READY_DIR/manifest"
    sleep 2
    echo done > "$MARKERS_DIR/manifest"
    ;;
  *bun.lock)
    trap '' TERM
    (sleep 2; echo done > "$MARKERS_DIR/grandchild") &
    echo $! > "$PIDS_DIR/grandchild"
    echo $$ > "$PIDS_DIR/lock"
    echo ready > "$READY_DIR/lock"
    sleep 2
    echo done > "$MARKERS_DIR/lock"
    ;;
  *)
    exit 1
    ;;
esac
`,
        { mode: 0o755 },
      );

      const verifier = spawn(
        BUN_RUNTIME,
        [
          "--no-env-file",
          "--no-install",
          SDK_LOCK_SCRIPT,
          "--base",
          "HEAD",
          "--version",
          "1.0.0",
          "--scope",
          "@test/",
          "--repo",
          "o/r",
          "--workflow",
          "w.yml",
          "--source-ref",
          "refs/heads/main",
          "--commit",
          "deadbeef",
          "--out",
          out,
        ],
        {
          cwd: dir,
          env: {
            ...process.env,
            PATH: `${bin}:${process.env["PATH"] ?? ""}`,
            OUT_DIR: out,
            READY_DIR: readyDir,
            PIDS_DIR: pidsDir,
            MARKERS_DIR: markersDir,
            OBS_FILE: obsFile,
          },
          stdio: ["ignore", "pipe", "pipe"],
          detached: true,
        },
      );
      let stderr = "";
      verifier.stdout.resume();
      verifier.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      onTestFinished(() => {
        if (
          verifier.exitCode === null &&
          verifier.signalCode === null &&
          verifier.pid !== undefined
        ) {
          try {
            process.kill(-verifier.pid, "SIGKILL");
          } catch {}
        }
      });
      const exitPromise = waitForExit(verifier);
      expect(verifier.pid).toBeDefined();

      await waitForFiles(readyDir, 2, () => stderr);
      const started = Date.now();
      process.kill(-verifier.pid!, "SIGINT");
      const exited = await exitPromise;

      expect(Date.now() - started).toBeLessThan(4_000);
      expect(exited).toEqual({ code: 130, signal: null });
      expect(readFileSync(obsFile, "utf8")).toBe("before:exists\nafter:exists\n");

      const pidFiles = readdirSync(pidsDir);
      expect(pidFiles.length).toBe(3);
      for (const file of pidFiles) {
        const pid = Number(readFileSync(join(pidsDir, file), "utf8").trim());
        expect(pidExists(pid)).toBe(false);
      }

      await new Promise((done) => setTimeout(done, 250));
      expect(readdirSync(markersDir)).toEqual([]);
    },
  );

  it("aborts the underlying fetch AbortSignal when sdk-lock-verify is cancelled", async () => {
    const dir = tempFolder();
    const out = join(dir, "out");
    const controller = new SdkLockController();
    const beforeInt = process.listenerCount("SIGINT");
    const beforeTerm = process.listenerCount("SIGTERM");

    const fetchStarted = Promise.withResolvers<void>();
    let capturedSignal: AbortSignal | undefined;
    let capturedUrl: string | undefined;

    const baseManifest = JSON.stringify({
      name: "sdk-check",
      dependencies: { "@test/pkg": "0.9.0" },
    });
    const baseLock = JSON.stringify({
      lockfileVersion: 1,
      packages: {
        "@test/pkg": ["@test/pkg@0.9.0", "", {}, "sha512-old"],
      },
    });
    const updatedLock = JSON.stringify({
      lockfileVersion: 1,
      packages: {
        "@test/pkg": ["@test/pkg@1.0.0", "", {}, "sha512-new"],
      },
    });

    const mockRun = async (
      command: string,
      args: ReadonlyArray<string>,
      cwd: string,
    ): Promise<string> => {
      if (command === "git" && args[1]?.endsWith("package.json")) return baseManifest;
      if (command === "git" && args[1]?.endsWith("bun.lock")) return baseLock;
      if (args[0] === "install") {
        writeFileSync(join(cwd, "bun.lock"), updatedLock);
        return "";
      }
      if (command === "npm" && args[0] === "pack") {
        await new Promise<void>((_, reject) => {
          controller.signal.addEventListener(
            "abort",
            () => reject(controller.reason ?? new SdkLockStopped("SIGINT", 130)),
            { once: true },
          );
        });
      }
      throw new Error(`unexpected command: ${command} ${args.join(" ")}`);
    };

    const mockFetch = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      capturedUrl =
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      capturedSignal = init?.signal ?? undefined;
      fetchStarted.resolve();
      return new Promise<Response>((_, reject) => {
        const signal = init?.signal;
        if (signal === undefined || signal === null) return;
        if (signal.aborted) {
          reject(signal.reason);
          return;
        }
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    };

    const running = runSdkLockMain(
      [
        "--base",
        "HEAD",
        "--version",
        "1.0.0",
        "--scope",
        "@test/",
        "--repo",
        "o/r",
        "--workflow",
        "w.yml",
        "--source-ref",
        "refs/heads/main",
        "--commit",
        "deadbeef",
        "--out",
        out,
      ],
      { cwd: dir, controller, run: mockRun, fetch: mockFetch },
    );

    await fetchStarted.promise;
    expect(capturedUrl).toBe("https://registry.npmjs.org/-/npm/v1/attestations/@test/pkg@1.0.0");
    expect(capturedSignal).toBeDefined();
    expect(capturedSignal!.aborted).toBe(false);

    void controller.cancel("SIGINT");
    expect(capturedSignal!.aborted).toBe(true);

    const code = await running;
    expect(code).toBe(130);
    expect(process.listenerCount("SIGINT")).toBe(beforeInt);
    expect(process.listenerCount("SIGTERM")).toBe(beforeTerm);

    const timeoutController = new SdkLockController();
    await expect(
      fetchAttestationJson(
        "https://example.invalid/attest",
        50,
        timeoutController,
        (_input, init) => {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
              once: true,
            });
          });
        },
      ),
    ).rejects.toThrow("https://example.invalid/attest did not answer within 0.05 s");
  });

  it("restores SIGINT and SIGTERM listeners when sdk-lock-verify output setup fails", async () => {
    const dir = tempFolder();
    const blockedOut = join(dir, "blocked-out");
    writeFileSync(blockedOut, "file-not-directory");
    const beforeInt = process.listenerCount("SIGINT");
    const beforeTerm = process.listenerCount("SIGTERM");

    await expect(
      runSdkLockMain(
        [
          "--base",
          "HEAD",
          "--version",
          "1.0.0",
          "--scope",
          "@test/",
          "--repo",
          "o/r",
          "--workflow",
          "w.yml",
          "--source-ref",
          "refs/heads/main",
          "--commit",
          "deadbeef",
          "--out",
          blockedOut,
        ],
        { cwd: dir },
      ),
    ).rejects.toThrow();

    expect(process.listenerCount("SIGINT")).toBe(beforeInt);
    expect(process.listenerCount("SIGTERM")).toBe(beforeTerm);
  });

  it("surfaces unconfirmed termination on SIGKILL failure and blocks subsequent spawns on timeout and maxBuffer overflow", async () => {
    const cwd = tempFolder();
    const env = process.env;
    let capturedChild: ChildProcess | undefined;
    const signals: Array<NodeJS.Signals> = [];
    const failingController = new SdkLockController({
      termGraceMs: 30,
      killConfirmMs: 40,
      signalOps: {
        killProcessGroup: () => {
          throw Object.assign(new Error("EPERM"), { code: "EPERM" });
        },
        killChild: (child, signal) => {
          capturedChild = child;
          signals.push(signal);
          return false;
        },
      },
    });
    try {
      const err = await runSdkLockAsync(
        process.execPath,
        ["-e", "setInterval(() => {}, 1000)"],
        cwd,
        env,
        60,
        undefined,
        failingController,
      ).catch((caught: unknown) => caught);
      expect(err).toBeInstanceOf(SdkLockUnconfirmedTerminationError);
      if (err instanceof Error) {
        expect(err.message).toContain("did not end within 0.06 s");
        expect(err.message).toContain("child termination unconfirmed");
      }
      expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
      expect(failingController.aborted).toBe(true);
      expect(failingController.activeCount).toBe(1);
      expect(failingController.confirmed).toBe(false);
      expect(failingController.unconfirmed).toHaveLength(1);

      const shutdown = await failingController.shutdown();
      expect(shutdown.confirmed).toBe(false);
      expect(shutdown.unconfirmed).toHaveLength(1);
      expect(failingController.activeCount).toBe(1);

      const marker = join(cwd, "sdk-blocked-after-timeout");
      await expect(
        runSdkLockAsync(
          process.execPath,
          ["-e", `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran")`],
          cwd,
          env,
          5_000,
          undefined,
          failingController,
        ),
      ).rejects.toThrow("did not end within 0.06 s");
      expect(existsSync(marker)).toBe(false);
    } finally {
      await reapChild(capturedChild);
    }

    const overflowController = new SdkLockController();
    await expect(
      runSdkLockAsync(
        process.execPath,
        ["-e", 'process.stdout.write("x".repeat(256))'],
        cwd,
        env,
        5_000,
        64,
        overflowController,
      ),
    ).rejects.toMatchObject({ code: "ENOBUFS" });
    expect(overflowController.aborted).toBe(true);
    expect(overflowController.activeCount).toBe(0);
    expect(overflowController.confirmed).toBe(true);
    const overflowMarker = join(cwd, "sdk-blocked-after-overflow");
    await expect(
      runSdkLockAsync(
        process.execPath,
        ["-e", `require("node:fs").writeFileSync(${JSON.stringify(overflowMarker)}, "ran")`],
        cwd,
        env,
        5_000,
        undefined,
        overflowController,
      ),
    ).rejects.toMatchObject({ code: "ENOBUFS" });
    expect(existsSync(overflowMarker)).toBe(false);

    const out = join(cwd, "unconfirmed-main-out");
    const mainController = new SdkLockController();
    const settledGate = Promise.withResolvers<void>();
    mainController.register({
      pid: 999_999,
      label: "stubborn-handle",
      settled: settledGate.promise,
      stop: async () => {
        settledGate.resolve();
        return false;
      },
    });
    const beforeInt = process.listenerCount("SIGINT");
    const beforeTerm = process.listenerCount("SIGTERM");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const code = await runSdkLockMain(
        [
          "--base",
          "HEAD",
          "--version",
          "1.0.0",
          "--scope",
          "@test/",
          "--repo",
          "o/r",
          "--workflow",
          "w.yml",
          "--source-ref",
          "refs/heads/main",
          "--commit",
          "deadbeef",
          "--out",
          out,
        ],
        {
          cwd,
          controller: mainController,
          run: async () => {
            throw new Error("simulated lock failure");
          },
        },
      );
      expect(code).toBe(1);
      expect(mainController.activeCount).toBe(1);
      expect(mainController.confirmed).toBe(false);
      expect(
        errorSpy.mock.calls.some(
          ([line]) =>
            typeof line === "string" &&
            line.includes("child termination could not be confirmed") &&
            line.includes("stubborn-handle"),
        ),
      ).toBe(true);
      expect(process.listenerCount("SIGINT")).toBe(beforeInt);
      expect(process.listenerCount("SIGTERM")).toBe(beforeTerm);
    } finally {
      errorSpy.mockRestore();
    }
  });
});
