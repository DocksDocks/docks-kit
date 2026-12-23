import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { BUN_RUNTIME } from "../lib/cliEntry";
import {
  createTempFolderTracker,
  isLinuxZombie,
  pidExists,
  waitForExit,
  waitForFiles,
} from "../lib/verifyRunnerHarness";
import {
  fetchAttestationJson,
  loadBaseSdkFiles,
  runAsync as runSdkLockAsync,
  runSdkLockMain,
} from "../../../.agents/skills/verify/scripts/sdk-lock-verify.ts";
import {
  VerifierController,
  VerifierStopped,
} from "../../../.agents/skills/verify/scripts/verifyRunner.ts";

const REPO = resolve(import.meta.dirname, "../../..");
const SDK_LOCK_SCRIPT = join(REPO, ".agents/skills/verify/scripts/sdk-lock-verify.ts");

function sdkLockArgs(out: string): ReadonlyArray<string> {
  return [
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
  ];
}

const { tempFolder, cleanup } = createTempFolderTracker();
afterEach(cleanup);

describe("sdk-lock-verify async runner and base file loading", () => {
  it("returns stdout on success and formats timeout, maxBuffer overflow, non-zero exit, and signal death in runSdkLockAsync", async () => {
    const cwd = tempFolder();
    const env = { PATH: process.env["PATH"] ?? "" };

    const ok = await runSdkLockAsync(
      process.execPath,
      ["-e", 'process.stdout.write("sdk-out\\n"); process.stderr.write("sdk-err\\n")'],
      cwd,
      env,
      5_000,
    );
    expect(ok).toBe("sdk-out\n");
    expect(ok).not.toBe("sdk-err\n");

    const timeoutErr = await runSdkLockAsync(
      process.execPath,
      ["-e", "setInterval(() => {}, 1000)"],
      cwd,
      env,
      50,
    ).catch((caught: unknown) => caught);
    expect(timeoutErr).toBeInstanceOf(Error);
    if (timeoutErr instanceof Error) {
      expect(timeoutErr.message).toContain("did not end within 0.05 s");
    }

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

    const exitErr = await runSdkLockAsync(
      process.execPath,
      ["-e", 'process.stderr.write("lock error\\n"); process.exit(3)'],
      cwd,
      env,
      5_000,
    ).catch((caught: unknown) => caught);
    expect(exitErr).toBeInstanceOf(Error);
    if (exitErr instanceof Error) {
      expect(exitErr.message).toContain("exited 3: lock error");
    }

    if (process.platform !== "win32") {
      const sigErr = await runSdkLockAsync(
        process.execPath,
        [
          "-e",
          'require("node:fs").writeSync(2, "killed by signal\\n"); process.kill(process.pid, "SIGKILL")',
        ],
        cwd,
        env,
        5_000,
      ).catch((caught: unknown) => caught);
      expect(sigErr).toBeInstanceOf(Error);
      if (sigErr instanceof Error) {
        expect(sigErr.message).toContain("signal SIGKILL: killed by signal");
        expect(sigErr.message).not.toContain("exited null");
      }
    }
  });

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

  it("removes signal listeners on completion in runSdkLockMain", async () => {
    const dir = tempFolder();
    const out = join(dir, "out");

    const beforeInt = process.listenerCount("SIGINT");
    const beforeTerm = process.listenerCount("SIGTERM");
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const completedController = new VerifierController();
    let code: number;
    try {
      code = await runSdkLockMain(sdkLockArgs(out), {
        cwd: dir,
        controller: completedController,
        run: async (command, args) => {
          throw new Error(`${command} ${args.join(" ")} exited 1`);
        },
      });
    } finally {
      logSpy.mockRestore();
    }
    expect(code).toBe(1);
    expect(process.listenerCount("SIGINT")).toBe(beforeInt);
    expect(process.listenerCount("SIGTERM")).toBe(beforeTerm);
    const completedShutdown = await completedController.shutdown();
    expect(completedShutdown).toEqual({
      outcome: "completed",
      confirmed: true,
      terminated: false,
      stoppedCount: 0,
      unconfirmed: [],
    });
  });

  it("cancels non-success and aborted HTTP response bodies in fetchAttestationJson", async () => {
    for (const status of [404, 500]) {
      const controller = new VerifierController();
      let cancelled = false;
      const body = new ReadableStream<Uint8Array>({
        start(streamController) {
          streamController.enqueue(new TextEncoder().encode("error body"));
        },
        cancel() {
          cancelled = true;
        },
      });
      const result = await fetchAttestationJson(
        "https://registry.npmjs.org/-/npm/v1/attestations/@test/pkg@1.0.0",
        5_000,
        controller,
        async () => new Response(body, { status }),
      );
      expect(result).toEqual({ ok: false, status, body: undefined });
      expect(cancelled).toBe(true);
    }

    const abortController = new VerifierController();
    let abortedBodyCancelled = false;
    const abortedBody = new ReadableStream<Uint8Array>({
      start(streamController) {
        streamController.enqueue(new TextEncoder().encode("{}"));
      },
      cancel() {
        abortedBodyCancelled = true;
      },
    });
    await expect(
      fetchAttestationJson(
        "https://registry.npmjs.org/-/npm/v1/attestations/@test/pkg@1.0.0",
        5_000,
        abortController,
        async () => {
          void abortController.cancel("SIGINT");
          return new Response(abortedBody, { status: 200 });
        },
      ),
    ).rejects.toBeInstanceOf(VerifierStopped);
    expect(abortedBodyCancelled).toBe(true);

    const hungStatusController = new VerifierController();
    const activeAbortListeners = new Set<EventListenerOrEventListenerObject>();
    const origAdd = hungStatusController.signal.addEventListener.bind(hungStatusController.signal);
    const origRemove = hungStatusController.signal.removeEventListener.bind(
      hungStatusController.signal,
    );
    const addSpy = vi
      .spyOn(hungStatusController.signal, "addEventListener")
      .mockImplementation((type, listener, options) => {
        if (type === "abort" && listener !== null) activeAbortListeners.add(listener);
        origAdd(type, listener, options);
      });
    const removeSpy = vi
      .spyOn(hungStatusController.signal, "removeEventListener")
      .mockImplementation((type, listener, options) => {
        if (type === "abort" && listener !== null) activeAbortListeners.delete(listener);
        origRemove(type, listener, options);
      });
    try {
      const hungStatusBody = new ReadableStream<Uint8Array>({
        start(streamController) {
          streamController.enqueue(new TextEncoder().encode("hung"));
        },
        cancel() {
          return new Promise<void>(() => {});
        },
      });
      const statusStarted = performance.now();
      const hungStatusResult = await fetchAttestationJson(
        "https://registry.npmjs.org/-/npm/v1/attestations/@test/pkg@1.0.0",
        80,
        hungStatusController,
        async () => new Response(hungStatusBody, { status: 404 }),
      );
      expect(performance.now() - statusStarted).toBeLessThan(5_000);
      expect(hungStatusResult).toEqual({ ok: false, status: 404, body: undefined });
      expect(addSpy.mock.calls.some(([type]) => type === "abort")).toBe(true);
      expect(activeAbortListeners.size).toBe(0);

      const resolvingBody = new ReadableStream<Uint8Array>({
        start(streamController) {
          streamController.enqueue(new TextEncoder().encode("done"));
        },
        cancel() {
          return Promise.resolve();
        },
      });
      const resolvedResult = await fetchAttestationJson(
        "https://registry.npmjs.org/-/npm/v1/attestations/@test/pkg@1.0.0",
        5_000,
        hungStatusController,
        async () => new Response(resolvingBody, { status: 500 }),
      );
      expect(resolvedResult).toEqual({ ok: false, status: 500, body: undefined });
      expect(activeAbortListeners.size).toBe(0);

      const abortMidCancelBody = new ReadableStream<Uint8Array>({
        start(streamController) {
          streamController.enqueue(new TextEncoder().encode("hung"));
        },
        cancel() {
          void hungStatusController.cancel("SIGINT");
          return new Promise<void>(() => {});
        },
      });
      const midAbortResult = await fetchAttestationJson(
        "https://registry.npmjs.org/-/npm/v1/attestations/@test/pkg@1.0.0",
        5_000,
        hungStatusController,
        async () => new Response(abortMidCancelBody, { status: 404 }),
      );
      expect(midAbortResult).toEqual({ ok: false, status: 404, body: undefined });
      expect(activeAbortListeners.size).toBe(0);
    } finally {
      addSpy.mockRestore();
      removeSpy.mockRestore();
    }

    const hungAbortController = new VerifierController({ closeConfirmMs: 40 });
    const hungAbortBody = new ReadableStream<Uint8Array>({
      start(streamController) {
        streamController.enqueue(new TextEncoder().encode("{}"));
      },
      cancel() {
        return new Promise<void>(() => {});
      },
    });
    const abortStarted = performance.now();
    await expect(
      fetchAttestationJson(
        "https://registry.npmjs.org/-/npm/v1/attestations/@test/pkg@1.0.0",
        10_000,
        hungAbortController,
        async () => {
          void hungAbortController.cancel("SIGINT");
          return new Response(hungAbortBody, { status: 200 });
        },
      ),
    ).rejects.toBeInstanceOf(VerifierStopped);
    expect(performance.now() - abortStarted).toBeLessThan(5_000);
  });

  it("preserves entry A genuine pack failure when entry B times out and marks collaterally stopped entries incomplete", async () => {
    const dir = tempFolder();
    const out = join(dir, "out");
    const controller = new VerifierController({ termGraceMs: 30, killConfirmMs: 40 });
    const baseManifest = JSON.stringify({
      name: "sdk-check",
      dependencies: {
        "@test/a": "0.9.0",
        "@test/b": "0.9.0",
        "@test/c": "0.9.0",
        "@test/d": "0.9.0",
        "@test/e": "0.9.0",
        "@test/f": "0.9.0",
        "@test/g": "0.9.0",
      },
    });
    const baseLock = JSON.stringify({
      lockfileVersion: 1,
      packages: {
        "@test/a": ["@test/a@0.9.0", "", {}, "sha512-old"],
        "@test/b": ["@test/b@0.9.0", "", {}, "sha512-old"],
        "@test/c": ["@test/c@0.9.0", "", {}, "sha512-old"],
        "@test/d": ["@test/d@0.9.0", "", {}, "sha512-old"],
        "@test/e": ["@test/e@0.9.0", "", {}, "sha512-old"],
        "@test/f": ["@test/f@0.9.0", "", {}, "sha512-old"],
        "@test/g": ["@test/g@0.9.0", "", {}, "sha512-old"],
      },
    });
    const updatedLock = JSON.stringify({
      lockfileVersion: 1,
      packages: {
        "@test/a": ["@test/a@1.0.0", "", {}, "sha512-new"],
        "@test/b": ["@test/b@1.0.0", "", {}, "sha512-new"],
        "@test/c": ["@test/c@1.0.0", "", {}, "sha512-new"],
        "@test/d": ["@test/d@1.0.0", "", {}, "sha512-new"],
        "@test/e": ["@test/e@1.0.0", "", {}, "sha512-new"],
        "@test/f": ["@test/f@1.0.0", "", {}, "sha512-new"],
        "@test/g": ["@test/g@1.0.0", "", {}, "sha512-new"],
      },
    });

    const aPackFailed = Promise.withResolvers<void>();
    const logs: Array<string> = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((...args: Array<unknown>) => {
      logs.push(args.map((arg) => String(arg)).join(" "));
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
        const spec = args[1] ?? "";
        if (spec === "@test/a@1.0.0") {
          aPackFailed.resolve();
          throw new Error("npm pack @test/a@1.0.0 exited 1: npm error code E404");
        }
        if (spec === "@test/b@1.0.0") {
          await aPackFailed.promise;
          return runSdkLockAsync(
            process.execPath,
            ["-e", "setInterval(() => {}, 1000)"],
            cwd,
            process.env,
            80,
            undefined,
            controller,
          );
        }
        return runSdkLockAsync(
          process.execPath,
          ["-e", "setInterval(() => {}, 1000)"],
          cwd,
          process.env,
          5_000,
          undefined,
          controller,
        );
      }
      throw new Error(`unexpected command: ${command} ${args.join(" ")}`);
    };

    const mockFetch = (_input: string | URL | Request, init?: RequestInit): Promise<Response> =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (signal === undefined || signal === null) return;
        if (signal.aborted) {
          reject(signal.reason);
          return;
        }
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });

    let code: number;
    try {
      code = await runSdkLockMain(sdkLockArgs(out), {
        cwd: dir,
        controller,
        run: mockRun,
        fetch: mockFetch,
      });
    } finally {
      logSpy.mockRestore();
    }

    expect(code).toBe(1);
    expect(controller.confirmed).toBe(true);
    expect(controller.activeCount).toBe(0);
    const lineA = logs.find((line) => line.includes("@test/a@1.0.0"));
    const lineB = logs.find((line) => line.includes("@test/b@1.0.0"));
    const lineC = logs.find((line) => line.includes("@test/c@1.0.0"));
    const lineG = logs.find((line) => line.includes("@test/g@1.0.0"));
    const summary = logs.find((line) => line.startsWith("sdk lock: aborted ("));
    expect(lineA).toBe(
      "FAIL entry @test/a@1.0.0: npm pack @test/a@1.0.0 exited 1: npm error code E404",
    );
    expect(lineB).toContain("FAIL entry @test/b@1.0.0:");
    expect(lineB).toContain("did not end within");
    expect(lineC).toBe("incomplete entry @test/c@1.0.0: stopped before completion");
    expect(lineG).toBeUndefined();
    expect(summary).toContain("2 failed");
    expect(summary).toContain("4 incomplete");
    expect(summary).toContain("1 unattempted");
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
      for (const folder of [bin, readyDir, pidsDir, markersDir]) {
        mkdirSync(folder, { recursive: true });
      }

      writeFileSync(
        join(bin, "git"),
        `#!/bin/sh
set -eu
case "$*" in
  *package.json)
    trap 'exit 0' TERM
    echo $$ > "$PIDS_DIR/manifest"
    echo ready > "$READY_DIR/manifest"
    sleep 10
    echo done > "$MARKERS_DIR/manifest"
    ;;
  *bun.lock)
    trap '' TERM
    (sleep 10; echo done > "$MARKERS_DIR/grandchild") &
    echo $! > "$PIDS_DIR/grandchild"
    echo $$ > "$PIDS_DIR/lock"
    echo ready > "$READY_DIR/lock"
    sleep 10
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
            READY_DIR: readyDir,
            PIDS_DIR: pidsDir,
            MARKERS_DIR: markersDir,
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
      const started = performance.now();
      process.kill(-verifier.pid!, "SIGINT");
      const exited = await exitPromise;

      expect(performance.now() - started).toBeLessThan(8_000);
      expect(exited).toEqual({ code: 130, signal: null });

      const pidFiles = readdirSync(pidsDir);
      expect(pidFiles.length).toBe(3);
      const grandchildPid = Number(readFileSync(join(pidsDir, "grandchild"), "utf8").trim());
      for (const file of pidFiles) {
        if (file === "grandchild") continue;
        const pid = Number(readFileSync(join(pidsDir, file), "utf8").trim());
        expect(pidExists(pid)).toBe(false);
      }
      if (isLinuxZombie(grandchildPid)) {
        expect(stderr).toContain("child termination could not be confirmed");
      } else {
        expect(pidExists(grandchildPid)).toBe(false);
      }

      await new Promise((done) => setTimeout(done, 250));
      expect(readdirSync(markersDir)).toEqual([]);
    },
  );

  it("aborts the underlying fetch AbortSignal when sdk-lock-verify is cancelled", async () => {
    const dir = tempFolder();
    const out = join(dir, "out");
    const controller = new VerifierController();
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
            () => reject(controller.reason ?? new VerifierStopped("SIGINT", 130)),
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

    const running = runSdkLockMain(sdkLockArgs(out), {
      cwd: dir,
      controller,
      run: mockRun,
      fetch: mockFetch,
    });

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

    const timeoutController = new VerifierController();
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

    await expect(runSdkLockMain(sdkLockArgs(blockedOut), { cwd: dir })).rejects.toThrow();

    expect(process.listenerCount("SIGINT")).toBe(beforeInt);
    expect(process.listenerCount("SIGTERM")).toBe(beforeTerm);
  });

  it("surfaces unconfirmed termination and bounds hung handle stops in runSdkLockMain", async () => {
    const cwd = tempFolder();
    const out = join(cwd, "unconfirmed-main-out");
    const mainController = new VerifierController();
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
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const code = await runSdkLockMain(sdkLockArgs(out), {
        cwd,
        controller: mainController,
        run: async () => {
          throw new Error("simulated lock failure");
        },
      });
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
      logSpy.mockRestore();
    }

    const hungOut = join(cwd, "hung-main-out");
    const hungController = new VerifierController({ stopTimeoutMs: 60, settleTimeoutMs: 60 });
    hungController.register({
      pid: 999_998,
      label: "throwing-sdk-handle",
      settled: new Promise<void>(() => {}),
      stop: () => {
        throw new Error("sdk stop threw");
      },
    });
    hungController.register({
      pid: 999_997,
      label: "hanging-sdk-handle",
      settled: new Promise<void>(() => {}),
      stop: () => new Promise<boolean>(() => {}),
    });
    const hungErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const hungLogSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const hungStarted = performance.now();
    try {
      const hungCode = await runSdkLockMain(sdkLockArgs(hungOut), {
        cwd,
        controller: hungController,
        run: async () => {
          throw new Error("simulated lock failure");
        },
      });
      expect(performance.now() - hungStarted).toBeLessThan(5_000);
      expect(hungCode).toBe(1);
      expect(hungController.activeCount).toBe(2);
      expect(hungController.confirmed).toBe(false);
      expect(
        hungErrorSpy.mock.calls.some(
          ([line]) =>
            typeof line === "string" &&
            line.includes("sdk stop threw") &&
            line.includes("stop timed out"),
        ),
      ).toBe(true);
      expect(process.listenerCount("SIGINT")).toBe(beforeInt);
      expect(process.listenerCount("SIGTERM")).toBe(beforeTerm);
    } finally {
      hungErrorSpy.mockRestore();
      hungLogSpy.mockRestore();
    }
  });

  it("flushes completed SDK ok, FAIL, incomplete, and unattempted diagnostics on external SIGINT and SIGTERM while exiting 130 and 143", async () => {
    for (const [signal, expectedCode] of [
      ["SIGINT", 130],
      ["SIGTERM", 143],
    ] as const) {
      const dir = tempFolder();
      const out = join(dir, "out");
      const controller = new VerifierController({ termGraceMs: 30, killConfirmMs: 100 });
      const okBytes = Buffer.from("verified-tarball-bytes");
      const okIntegrity = `sha512-${createHash("sha512").update(okBytes).digest("base64")}`;
      const okHex = createHash("sha512").update(okBytes).digest("hex");

      const baseManifest = JSON.stringify({
        name: "sdk-check",
        dependencies: {
          "@test/ok": "0.9.0",
          "@test/a": "0.9.0",
          "@test/b": "0.9.0",
          "@test/c": "0.9.0",
          "@test/d": "0.9.0",
          "@test/e": "0.9.0",
          "@test/f": "0.9.0",
          "@test/g": "0.9.0",
          "@test/h": "0.9.0",
        },
      });
      const baseLock = JSON.stringify({
        lockfileVersion: 1,
        packages: {
          "@test/ok": ["@test/ok@0.9.0", "", {}, "sha512-old"],
          "@test/a": ["@test/a@0.9.0", "", {}, "sha512-old"],
          "@test/b": ["@test/b@0.9.0", "", {}, "sha512-old"],
          "@test/c": ["@test/c@0.9.0", "", {}, "sha512-old"],
          "@test/d": ["@test/d@0.9.0", "", {}, "sha512-old"],
          "@test/e": ["@test/e@0.9.0", "", {}, "sha512-old"],
          "@test/f": ["@test/f@0.9.0", "", {}, "sha512-old"],
          "@test/g": ["@test/g@0.9.0", "", {}, "sha512-old"],
          "@test/h": ["@test/h@0.9.0", "", {}, "sha512-old"],
        },
      });
      const updatedLock = JSON.stringify({
        lockfileVersion: 1,
        packages: {
          "@test/ok": ["@test/ok@1.0.0", "", {}, okIntegrity],
          "@test/a": ["@test/a@1.0.0", "", {}, "sha512-new"],
          "@test/b": ["@test/b@1.0.0", "", {}, "sha512-new"],
          "@test/c": ["@test/c@1.0.0", "", {}, "sha512-new"],
          "@test/d": ["@test/d@1.0.0", "", {}, "sha512-new"],
          "@test/e": ["@test/e@1.0.0", "", {}, "sha512-new"],
          "@test/f": ["@test/f@1.0.0", "", {}, "sha512-new"],
          "@test/g": ["@test/g@1.0.0", "", {}, "sha512-new"],
          "@test/h": ["@test/h@1.0.0", "", {}, "sha512-new"],
        },
      });

      const okFinished = Promise.withResolvers<void>();
      const aFailed = Promise.withResolvers<void>();
      const inflightStarted = Promise.withResolvers<void>();
      let startedInflight = 0;

      const logs: Array<string> = [];
      const logSpy = vi.spyOn(console, "log").mockImplementation((...args: Array<unknown>) => {
        logs.push(args.map((arg) => String(arg)).join(" "));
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
          const spec = args[1] ?? "";
          if (spec === "@test/ok@1.0.0") {
            const tgzDir = args[args.indexOf("--pack-destination") + 1] ?? cwd;
            writeFileSync(join(tgzDir, "ok.tgz"), okBytes);
            return JSON.stringify([{ filename: "ok.tgz" }]);
          }
          if (spec === "@test/a@1.0.0") {
            aFailed.resolve();
            throw new Error("npm pack @test/a@1.0.0 exited 1: npm error code E404");
          }
          startedInflight += 1;
          if (startedInflight >= 6) inflightStarted.resolve();
          return runSdkLockAsync(
            process.execPath,
            ["-e", "setInterval(() => {}, 1000)"],
            cwd,
            process.env,
            5_000,
            undefined,
            controller,
          );
        }
        if (command === "gh" && args[0] === "attestation") {
          okFinished.resolve();
          return JSON.stringify([
            {
              verificationResult: {
                statement: {
                  subject: [{ name: "pkg:npm/%40test/ok@1.0.0", digest: { sha512: okHex } }],
                },
              },
            },
          ]);
        }
        throw new Error(`unexpected command: ${command} ${args.join(" ")}`);
      };

      const mockFetch = async (
        input: string | URL | Request,
        init?: RequestInit,
      ): Promise<Response> => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith("/@test/ok@1.0.0")) {
          return new Response(
            JSON.stringify({
              attestations: [
                { predicateType: "https://slsa.dev/provenance/v1", bundle: { mock: true } },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.endsWith("/@test/a@1.0.0")) {
          return new Response("not found", { status: 404 });
        }
        return new Promise<Response>((_resolve, reject) => {
          const abortSignal = init?.signal;
          if (abortSignal === undefined || abortSignal === null) return;
          if (abortSignal.aborted) {
            reject(abortSignal.reason);
            return;
          }
          abortSignal.addEventListener("abort", () => reject(abortSignal.reason), { once: true });
        });
      };

      let code: number;
      try {
        const running = runSdkLockMain(sdkLockArgs(out), {
          cwd: dir,
          controller,
          run: mockRun,
          fetch: mockFetch,
        });
        await Promise.all([okFinished.promise, aFailed.promise, inflightStarted.promise]);
        await new Promise((done) => setTimeout(done, 25));
        void controller.cancel(signal);
        code = await running;
      } finally {
        logSpy.mockRestore();
      }

      expect(code).toBe(expectedCode);
      expect(controller.confirmed).toBe(true);
      expect(controller.activeCount).toBe(0);
      expect(logs).toContain("ok entry @test/ok@1.0.0");
      expect(logs).toContain(
        "FAIL entry @test/a@1.0.0: npm pack @test/a@1.0.0 exited 1: npm error code E404",
      );
      expect(
        logs.some((line) => line.startsWith("incomplete entry @test/") && line.includes("stopped")),
      ).toBe(true);
      expect(logs.find((line) => line.includes("@test/h@1.0.0"))).toBeUndefined();
      const summary = logs.find((line) =>
        line.startsWith(`sdk lock: aborted (stopped by ${signal}`),
      );
      expect(summary).toBeDefined();
      expect(summary).toContain("1 ok");
      expect(summary).toContain("1 failed");
      expect(summary).toContain("6 incomplete");
      expect(summary).toContain("1 unattempted");
    }
  });

  it("classifies an SDK entry as failed when HTTP fetch fails genuinely and its paired pack is collaterally stopped", async () => {
    const dir = tempFolder();
    const out = join(dir, "out");
    const controller = new VerifierController({ termGraceMs: 30, killConfirmMs: 100 });
    const baseManifest = JSON.stringify({
      name: "sdk-check",
      dependencies: {
        "@test/a": "0.9.0",
        "@test/b": "0.9.0",
        "@test/c": "0.9.0",
      },
    });
    const baseLock = JSON.stringify({
      lockfileVersion: 1,
      packages: {
        "@test/a": ["@test/a@0.9.0", "", {}, "sha512-old"],
        "@test/b": ["@test/b@0.9.0", "", {}, "sha512-old"],
        "@test/c": ["@test/c@0.9.0", "", {}, "sha512-old"],
      },
    });
    const updatedLock = JSON.stringify({
      lockfileVersion: 1,
      packages: {
        "@test/a": ["@test/a@1.0.0", "", {}, "sha512-new"],
        "@test/b": ["@test/b@1.0.0", "", {}, "sha512-new"],
        "@test/c": ["@test/c@1.0.0", "", {}, "sha512-new"],
      },
    });

    const packAStarted = Promise.withResolvers<void>();
    const packBStarted = Promise.withResolvers<void>();
    const fetchADone = Promise.withResolvers<void>();
    const fetchBDone = Promise.withResolvers<void>();
    const logs: Array<string> = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((...args: Array<unknown>) => {
      logs.push(args.map((arg) => String(arg)).join(" "));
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
        const spec = args[1] ?? "";
        if (spec === "@test/a@1.0.0") {
          const running = runSdkLockAsync(
            process.execPath,
            ["-e", "setInterval(() => {}, 1000)"],
            cwd,
            process.env,
            5_000,
            undefined,
            controller,
          );
          packAStarted.resolve();
          return running;
        }
        if (spec === "@test/b@1.0.0") {
          const running = runSdkLockAsync(
            process.execPath,
            ["-e", "setInterval(() => {}, 1000)"],
            cwd,
            process.env,
            5_000,
            undefined,
            controller,
          );
          packBStarted.resolve();
          return running;
        }
        if (spec === "@test/c@1.0.0") {
          await Promise.all([
            packAStarted.promise,
            packBStarted.promise,
            fetchADone.promise,
            fetchBDone.promise,
          ]);
          return runSdkLockAsync(
            process.execPath,
            ["-e", "setInterval(() => {}, 1000)"],
            cwd,
            process.env,
            60,
            undefined,
            controller,
          );
        }
      }
      throw new Error(`unexpected command: ${command} ${args.join(" ")}`);
    };

    const mockFetch = async (
      input: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/@test/a@1.0.0")) {
        fetchADone.resolve();
        throw Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:443"), {
          code: "ECONNREFUSED",
        });
      }
      if (url.endsWith("/@test/b@1.0.0")) {
        fetchBDone.resolve();
        return new Response("not found", { status: 404 });
      }
      return new Promise<Response>((_resolve, reject) => {
        const abortSignal = init?.signal;
        if (abortSignal === undefined || abortSignal === null) return;
        if (abortSignal.aborted) {
          reject(abortSignal.reason);
          return;
        }
        abortSignal.addEventListener("abort", () => reject(abortSignal.reason), { once: true });
      });
    };

    let code: number;
    try {
      code = await runSdkLockMain(sdkLockArgs(out), {
        cwd: dir,
        controller,
        run: mockRun,
        fetch: mockFetch,
      });
    } finally {
      logSpy.mockRestore();
    }

    expect(code).toBe(1);
    expect(controller.confirmed).toBe(true);
    expect(controller.activeCount).toBe(0);
    expect(logs).toContain("FAIL entry @test/a@1.0.0: connect ECONNREFUSED 127.0.0.1:443");
    expect(logs).toContain("FAIL entry @test/b@1.0.0: attestations HTTP 404");
    const lineC = logs.find((line) => line.includes("@test/c@1.0.0"));
    expect(lineC).toContain("FAIL entry @test/c@1.0.0:");
    expect(lineC).toContain("did not end within");
    const summary = logs.find((line) => line.startsWith("sdk lock: aborted ("));
    expect(summary).toBeDefined();
    expect(summary).toContain("3 failed");
    expect(summary).not.toContain("incomplete");
  });

  it("attributes generic abort exceptions to the first combined-signal reason in fetchAttestationJson", async () => {
    const url = "https://registry.npmjs.org/-/npm/v1/attestations/@test/pkg@1.0.0";
    const genericAborts = [
      () => new DOMException("The operation was aborted", "AbortError"),
      () => Object.assign(new Error("aborted"), { code: "ABORT_ERR" }),
    ] as const;

    for (const makeAbortError of genericAborts) {
      const timeoutFirstAbortController = new VerifierController();
      const timeoutFirstAbortErr = await fetchAttestationJson(
        url,
        25,
        timeoutFirstAbortController,
        (_input, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => {
                timeoutFirstAbortController.abort(new Error("later sibling failure"));
                reject(makeAbortError());
              },
              { once: true },
            );
          }),
      ).catch((caught: unknown) => caught);
      expect(timeoutFirstAbortErr).toBeInstanceOf(Error);
      expect(timeoutFirstAbortErr).not.toBeInstanceOf(VerifierStopped);
      if (timeoutFirstAbortErr instanceof Error) {
        expect(timeoutFirstAbortErr.message).toBe(`${url} did not answer within 0.025 s`);
        expect(timeoutFirstAbortErr.cause).toBeInstanceOf(Error);
      }

      const timeoutFirstInterruptController = new VerifierController();
      const timeoutFirstInterruptErr = await fetchAttestationJson(
        url,
        25,
        timeoutFirstInterruptController,
        (_input, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => {
                void timeoutFirstInterruptController.cancel("SIGINT");
                reject(makeAbortError());
              },
              { once: true },
            );
          }),
      ).catch((caught: unknown) => caught);
      expect(timeoutFirstInterruptErr).toBeInstanceOf(Error);
      expect(timeoutFirstInterruptErr).not.toBeInstanceOf(VerifierStopped);
      if (timeoutFirstInterruptErr instanceof Error) {
        expect(timeoutFirstInterruptErr.message).toBe(`${url} did not answer within 0.025 s`);
      }
      expect(timeoutFirstInterruptController.interrupted).toBe(true);
      expect(timeoutFirstInterruptController.exitCode).toBe(130);
      expect(await timeoutFirstInterruptController.shutdown()).toEqual({
        outcome: "terminated",
        confirmed: true,
        terminated: true,
        stoppedCount: 0,
        unconfirmed: [],
      });

      const controllerFirstAbortController = new VerifierController();
      const controllerFirstAbortErr = await fetchAttestationJson(
        url,
        25,
        controllerFirstAbortController,
        (_input, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => {
                setTimeout(() => reject(makeAbortError()), 45);
              },
              { once: true },
            );
            controllerFirstAbortController.abort(new Error("earlier sibling failure"));
          }),
      ).catch((caught: unknown) => caught);
      expect(controllerFirstAbortErr).toBeInstanceOf(Error);
      expect(controllerFirstAbortErr).not.toBeInstanceOf(VerifierStopped);
      if (controllerFirstAbortErr instanceof Error) {
        expect(controllerFirstAbortErr.message).toBe("earlier sibling failure");
        expect(controllerFirstAbortErr.message).not.toContain("did not answer within");
      }

      const controllerFirstInterruptController = new VerifierController();
      const controllerFirstInterruptErr = await fetchAttestationJson(
        url,
        25,
        controllerFirstInterruptController,
        (_input, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => {
                setTimeout(() => reject(makeAbortError()), 45);
              },
              { once: true },
            );
            void controllerFirstInterruptController.cancel("SIGTERM");
          }),
      ).catch((caught: unknown) => caught);
      expect(controllerFirstInterruptErr).toBeInstanceOf(VerifierStopped);
      if (controllerFirstInterruptErr instanceof VerifierStopped) {
        expect(controllerFirstInterruptErr.signal).toBe("SIGTERM");
        expect(controllerFirstInterruptErr.exitCode).toBe(143);
      }
    }

    const networkErrController = new VerifierController();
    const networkErr = Object.assign(new Error("connect ECONNREFUSED"), {
      code: "ECONNREFUSED",
    });
    const caughtNetworkErr = await fetchAttestationJson(
      url,
      25,
      networkErrController,
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => {
              void networkErrController.cancel("SIGINT");
              reject(networkErr);
            },
            { once: true },
          );
        }),
    ).catch((caught: unknown) => caught);
    expect(caughtNetworkErr).toBe(networkErr);
  });

  it("rejects missing, non-string, empty, and unsafe npm pack filenames without reading or writing outside tgz", async () => {
    const decoyBytes = Buffer.from("decoy-tarball-payload");
    const decoyIntegrity = `sha512-${createHash("sha512").update(decoyBytes).digest("base64")}`;

    const cases: ReadonlyArray<{
      readonly label: string;
      readonly packJson: string;
      readonly expectedMessage: string;
      readonly plantDecoy?: boolean;
    }> = [
      {
        label: "undefined filename",
        packJson: JSON.stringify([{}]),
        expectedMessage: "npm pack returned no filename",
      },
      {
        label: "null filename",
        packJson: JSON.stringify([{ filename: null }]),
        expectedMessage: "npm pack returned no filename",
      },
      {
        label: "non-string filename",
        packJson: JSON.stringify([{ filename: 42 }]),
        expectedMessage: "npm pack returned a non-string filename",
      },
      {
        label: "empty filename",
        packJson: JSON.stringify([{ filename: "" }]),
        expectedMessage: "npm pack returned an empty filename",
      },
      {
        label: "dot filename",
        packJson: JSON.stringify([{ filename: "." }]),
        expectedMessage: 'npm pack returned an unsafe filename: "."',
      },
      {
        label: "dotdot filename",
        packJson: JSON.stringify([{ filename: ".." }]),
        expectedMessage: 'npm pack returned an unsafe filename: ".."',
      },
      {
        label: "posix parent escape",
        packJson: JSON.stringify([{ filename: "../escape.tgz" }]),
        expectedMessage: 'npm pack returned an unsafe filename: "../escape.tgz"',
        plantDecoy: true,
      },
      {
        label: "windows parent escape",
        packJson: JSON.stringify([{ filename: "..\\escape.tgz" }]),
        expectedMessage: 'npm pack returned an unsafe filename: "..\\\\escape.tgz"',
      },
      {
        label: "nested subpath",
        packJson: JSON.stringify([{ filename: "sub/nested.tgz" }]),
        expectedMessage: 'npm pack returned an unsafe filename: "sub/nested.tgz"',
      },
      {
        label: "absolute path",
        packJson: JSON.stringify([{ filename: "/abs/evil.tgz" }]),
        expectedMessage: 'npm pack returned an unsafe filename: "/abs/evil.tgz"',
      },
      {
        label: "windows drive relative",
        packJson: JSON.stringify([{ filename: "C:drive.tgz" }]),
        expectedMessage: 'npm pack returned an unsafe filename: "C:drive.tgz"',
      },
    ];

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
        "@test/pkg": ["@test/pkg@1.0.0", "", {}, decoyIntegrity],
      },
    });

    for (const [index, testCase] of cases.entries()) {
      const dir = tempFolder();
      const out = join(dir, `out-${index}`);
      if (testCase.plantDecoy) {
        mkdirSync(out, { recursive: true });
        writeFileSync(join(out, "escape.tgz"), decoyBytes);
      }

      const logs: Array<string> = [];
      const logSpy = vi.spyOn(console, "log").mockImplementation((...args: Array<unknown>) => {
        logs.push(args.map((arg) => String(arg)).join(" "));
      });

      let ghCalled = false;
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
          return testCase.packJson;
        }
        if (command === "gh") {
          ghCalled = true;
          throw new Error("gh must not be called for invalid pack filename");
        }
        throw new Error(`unexpected command: ${command} ${args.join(" ")}`);
      };

      const mockFetch = async (): Promise<Response> =>
        new Response(
          JSON.stringify({
            attestations: [
              { predicateType: "https://slsa.dev/provenance/v1", bundle: { mock: true } },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );

      let code: number;
      try {
        code = await runSdkLockMain(sdkLockArgs(out), {
          cwd: dir,
          run: mockRun,
          fetch: mockFetch,
        });
      } finally {
        logSpy.mockRestore();
      }

      expect(code, testCase.label).toBe(1);
      expect(ghCalled, testCase.label).toBe(false);
      expect(logs, testCase.label).toContain(
        `FAIL entry @test/pkg@1.0.0: ${testCase.expectedMessage}`,
      );
      if (testCase.plantDecoy) {
        expect(existsSync(join(out, "escape.tgz.sigstore.json")), testCase.label).toBe(false);
      }
    }
  });
});
