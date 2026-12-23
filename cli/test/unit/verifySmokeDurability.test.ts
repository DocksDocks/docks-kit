import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runSmoke } from "../../../.agents/skills/verify/scripts/omp-smoke.ts";
import {
  RUN_MARKER,
  recordStart,
  runBounded,
  scanRun,
  sweepRun,
} from "../../../.agents/skills/verify/scripts/processSweep.ts";
import {
  closeTerminalSubprocess,
  createBoundedStdout,
  createRpcChannel,
  createUtf8Collector,
  SCAN_MAX_BYTES,
} from "../../../.agents/skills/verify/scripts/smokeDurability.ts";
import { makeRegistryFolder } from "../../../.agents/skills/verify/scripts/smokeFolders.ts";
import { REGISTRY_TIMEOUT_MS } from "../../../.agents/skills/verify/scripts/smokeRegistryScan.ts";
import {
  parseJsonText,
  withTimeout,
} from "../../../.agents/skills/verify/scripts/smokeTalkTurns.ts";
import { runQualify } from "../../scripts/omp-qualify.ts";
import { REPO_DIR } from "../lib/goldenResources.ts";

const tempDirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("verify smoke durability", () => {
  it("withTimeout invokes onTimeout and suppresses unhandled rejections from late inner errors", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const inner = Promise.withResolvers<string>();
      let timedOut = false;
      await expect(
        withTimeout(inner.promise, 15, "late op", () => {
          timedOut = true;
        }),
      ).rejects.toThrow("late op took more than 0.015 s");
      expect(timedOut).toBe(true);
      inner.reject(new Error("late rejection after timeout"));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("createRpcChannel clears pending map on timeout, write error, and release without unhandled rejections", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const written: string[] = [];
      const channel = createRpcChannel({
        stdin: {
          write: (chunk) => {
            written.push(chunk);
          },
        },
        timeoutMs: 25,
        errorText: String,
      });

      const timedOutSend = channel.send({ type: "get_state" });
      expect(channel.pendingCount()).toBe(1);
      await expect(timedOutSend).rejects.toThrow("RPC get_state took more than 0.025 s");
      expect(channel.pendingCount()).toBe(0);

      const pendingBeforeClose = channel.send({ type: "get_entries" });
      expect(channel.pendingCount()).toBe(1);
      channel.release(new Error("peer closed"));
      expect(channel.pendingCount()).toBe(0);
      await expect(pendingBeforeClose).rejects.toThrow("peer closed");
      await expect(channel.send({ type: "after_close" })).rejects.toThrow("the peer omp has ended");
      expect(channel.pendingCount()).toBe(0);

      const syncThrowChannel = createRpcChannel({
        stdin: {
          write: () => {
            throw new Error("EPIPE sync");
          },
        },
        timeoutMs: 1_000,
        errorText: String,
      });
      await expect(syncThrowChannel.send({ type: "ping" })).rejects.toThrow("EPIPE sync");
      expect(syncThrowChannel.pendingCount()).toBe(0);
      syncThrowChannel.release(new Error("closed"));

      const asyncErrChannel = createRpcChannel({
        stdin: {
          write: (_chunk, callback) => {
            queueMicrotask(() => callback?.(new Error("EPIPE async")));
          },
        },
        timeoutMs: 1_000,
        errorText: String,
      });
      await expect(asyncErrChannel.send({ type: "ping" })).rejects.toThrow("EPIPE async");
      expect(asyncErrChannel.pendingCount()).toBe(0);
      asyncErrChannel.release(new Error("closed"));

      const destroyedChannel = createRpcChannel({
        stdin: { destroyed: true, write: () => undefined },
        timeoutMs: 1_000,
        errorText: String,
      });
      await expect(destroyedChannel.send({ type: "ping" })).rejects.toThrow(
        "the peer omp has ended",
      );
      expect(destroyedChannel.pendingCount()).toBe(0);
      destroyedChannel.release(new Error("closed"));

      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(unhandled).toEqual([]);
      expect(written.length).toBe(2);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("closeTerminalSubprocess checks signalCode === null and always closes the PTY terminal", async () => {
    let writes = 0;
    let closes = 0;
    const makeTerminal = (closed = false) => ({
      get closed() {
        return closed;
      },
      write: () => {
        writes += 1;
      },
      close: () => {
        closes += 1;
        closed = true;
      },
    });

    const signaledTerm = makeTerminal();
    const signalExit = await closeTerminalSubprocess({
      proc: {
        exitCode: null,
        signalCode: "SIGKILL",
        exited: Promise.resolve(137),
        terminal: signaledTerm,
      },
      ctrlD: "\x04",
      timeoutMs: 100,
      onTimeoutKill: async () => undefined,
    });
    expect(signalExit).toBe(137);
    expect(writes).toBe(0);
    expect(closes).toBe(1);
    expect(signaledTerm.closed).toBe(true);

    const liveTerm = makeTerminal();
    let killed = false;
    const timeoutExit = await closeTerminalSubprocess({
      proc: {
        exitCode: null,
        signalCode: null,
        exited: new Promise<number>(() => undefined),
        terminal: liveTerm,
      },
      ctrlD: "\x04",
      timeoutMs: 15,
      onTimeoutKill: async () => {
        killed = true;
      },
    });
    expect(timeoutExit).toBe("timeout");
    expect(writes).toBe(1);
    expect(killed).toBe(true);
    expect(closes).toBe(2);
    expect(liveTerm.closed).toBe(true);

    let throwClosed = false;
    await expect(
      closeTerminalSubprocess({
        proc: {
          exitCode: null,
          signalCode: null,
          exited: Promise.resolve(0),
          terminal: {
            get closed() {
              return throwClosed;
            },
            write: () => {
              throw new Error("write failed");
            },
            close: () => {
              throwClosed = true;
            },
          },
        },
        ctrlD: "\x04",
        timeoutMs: 100,
        onTimeoutKill: async () => undefined,
      }),
    ).rejects.toThrow("write failed");
    expect(throwClosed).toBe(true);
  });

  it("createUtf8Collector decodes split multibyte UTF-8 chunks without corruption", () => {
    const sample = "café € 😀 done";
    const bytes = Buffer.from(sample, "utf8");
    const collector = createUtf8Collector();
    for (let index = 0; index < bytes.length; index += 1) {
      collector.push(bytes.subarray(index, index + 1));
    }
    expect(collector.flush()).toBe(sample);
  });

  it("createBoundedStdout enforces byte caps and parseJsonText handles valid and invalid JSON", () => {
    const bounded = createBoundedStdout(8);
    expect(bounded.push(Buffer.from("abcd", "utf8"))).toBe(true);
    expect(bounded.push(Buffer.from("efgh", "utf8"))).toBe(true);
    expect(bounded.push(Buffer.from("!", "utf8"))).toBe(false);
    expect(bounded.text()).toBe("abcdefgh");
    expect(bounded.bytes()).toBe(9);
    expect(SCAN_MAX_BYTES).toBe(1024 * 1024);
    expect(REGISTRY_TIMEOUT_MS).toBe(10_000);
    expect(parseJsonText('{"ok":true}')).toEqual({ ok: true });
    expect(parseJsonText("{bad")).toBeUndefined();
  });

  it("runSmoke rejects upgrade mode on macOS with exit code 2", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line?: unknown) => {
      lines.push(typeof line === "string" ? line : "");
    });
    const code = await runSmoke(["upgrade", "--seed", "/tmp/seed"], { platform: "darwin" });
    expect(code).toBe(2);
    expect(lines).toEqual(["FAIL omp-smoke.ts upgrade runs on Linux only (requires bwrap)"]);
  });

  it("runQualify rejects Windows platform with exit code 2", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line?: unknown) => {
      lines.push(typeof line === "string" ? line : "");
    });
    const code = await runQualify(["--omp", "omp", "--omp-version", "9.9.9"], {
      platform: "win32",
    });
    expect(code).toBe(2);
    expect(lines).toEqual(["omp-qualify.ts runs on Linux and macOS only"]);
  });

  it("runQualify restores TMPDIR when originally unset or set to a custom value", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const previousTmpdir = process.env["TMPDIR"];
    try {
      delete process.env["TMPDIR"];
      const unsetCode = await runQualify(["--omp", "omp", "--omp-version", "bad"], {
        platform: "linux",
        repo: REPO_DIR,
      });
      expect(unsetCode).toBe(2);
      expect(process.env["TMPDIR"]).toBeUndefined();

      process.env["TMPDIR"] = "relative/custom-tmp";
      const customCode = await runQualify(["--omp", "omp", "--omp-version", "bad"], {
        platform: "linux",
        repo: REPO_DIR,
      });
      expect(customCode).toBe(2);
      expect(process.env["TMPDIR"]).toBe("relative/custom-tmp");
    } finally {
      if (previousTmpdir === undefined) delete process.env["TMPDIR"];
      else process.env["TMPDIR"] = previousTmpdir;
    }
  });

  it.skipIf(process.platform === "win32")(
    "makeRegistryFolder skips onReadRoots when aborted and invokes it otherwise",
    async () => {
      const dir = makeTempDir("smoke-roots-");
      const aborted = new AbortController();
      aborted.abort();
      let calls = 0;
      const stopped = await makeRegistryFolder({
        home: dir,
        scratch: join(dir, "scratch"),
        tmp: dir,
        platform: process.platform,
        signal: aborted.signal,
        onReadRoots: () => {
          calls += 1;
        },
      });
      expect("failure" in stopped).toBe(true);
      expect(calls).toBe(0);

      const created = await makeRegistryFolder({
        home: dir,
        scratch: join(dir, "scratch"),
        tmp: dir,
        platform: process.platform,
        onReadRoots: () => {
          calls += 1;
        },
      });
      if ("folder" in created) tempDirs.push(created.folder);
      expect("folder" in created).toBe(true);
      expect(calls).toBe(1);
    },
  );

  it.skipIf(process.platform === "win32")(
    "processSweep surfaces ps stderr on identity failure and preserves ps exit failure at scan cutoff",
    async () => {
      const dir = makeTempDir("sweep-ps-");
      const badIdentity = join(dir, "bad-ps");
      writeFileSync(badIdentity, "#!/bin/sh\necho 'permission denied' >&2\nexit 1\n");
      chmodSync(badIdentity, 0o755);

      const start = await recordStart(
        { pid: process.pid, exitCode: null, signalCode: null, kill: () => false },
        { platform: "darwin", identityProgram: badIdentity, deadline: Date.now() + 3_000 },
      );
      expect("failure" in start).toBe(true);
      if ("failure" in start) {
        expect(start.failure).toContain("exited 1");
        expect(start.failure).toContain("permission denied");
      }

      const prevPath = process.env["PATH"];
      writeFileSync(
        join(dir, "ps"),
        "#!/bin/sh\nsleep 0.6 >/dev/null 2>&1 &\necho 'ps boom' >&2\nexit 2\n",
      );
      chmodSync(join(dir, "ps"), 0o755);
      process.env["PATH"] = `${dir}:${prevPath ?? ""}`;
      try {
        const result = await scanRun({ markers: ["m"], folders: [] }, Date.now() + 300, "darwin");
        expect("failure" in result).toBe(true);
        if ("failure" in result) {
          expect(result.failure).toContain("the scan did not end by its cutoff");
          expect(result.failure).toContain("ps failed: exit 2 ps boom");
        }
      } finally {
        if (prevPath === undefined) delete process.env["PATH"];
        else process.env["PATH"] = prevPath;
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "processSweep fails bounded calls, scanRun, and sweepRun on ps stdout stream EIO errors",
    async () => {
      const psLine = process.platform === "linux" ? "1 S\\n" : "1 S init\\n";
      const spawnWithStdoutEio: NonNullable<Parameters<typeof scanRun>[4]> = (
        _command,
        _args,
        options,
      ) => {
        const child = spawn(
          process.execPath,
          ["-e", `process.stdout.write("${psLine}"); setTimeout(() => process.exit(0), 200);`],
          options,
        );
        child.stdout.once("data", () => {
          queueMicrotask(() => {
            child.stdout.emit("error", Object.assign(new Error("read EIO"), { code: "EIO" }));
          });
        });
        return child;
      };

      const bounded = await runBounded({
        program: "ps",
        argv: [],
        deadline: Date.now() + 5_000,
        reserveMs: 2_000,
        maxBytes: 1024 * 1024,
        stop: "leader",
        spawnProcess: spawnWithStdoutEio,
      });
      expect(bounded.ok).toBe(false);
      if (!bounded.ok) {
        expect(bounded.failure).toContain("read EIO");
      }

      const scan = await scanRun(
        { markers: ["m"], folders: [] },
        Date.now() + 5_000,
        process.platform,
        undefined,
        spawnWithStdoutEio,
      );
      expect("failure" in scan).toBe(true);
      if ("failure" in scan) {
        expect(scan.failure).toContain("read EIO");
      }

      const sweep = await sweepRun(
        { markers: ["m"], folders: [] },
        Date.now() + 5_000,
        process.platform,
        undefined,
        spawnWithStdoutEio,
      );
      expect(sweep).toBeDefined();
      expect(sweep).toContain("read EIO");
    },
  );

  it.skipIf(process.platform === "win32")(
    "runSmoke removes signal listeners and restores RUN_MARKER when cleanup lstat throws synchronously",
    async () => {
      const dir = makeTempDir("smoke-lstat-throw-");
      const scratch = join(dir, "scratch");
      const registry = join(dir, "registry");
      mkdirSync(scratch, { mode: 0o700 });
      mkdirSync(registry, { mode: 0o700 });
      const stubOmp = join(dir, "omp");
      writeFileSync(
        stubOmp,
        [
          "#!/bin/sh",
          'if [ "$1 $2" = "ps list" ]; then echo \'{"daemon":null,"reports":[]}\'; exit 0; fi',
          "exit 1",
          "",
        ].join("\n"),
      );
      chmodSync(stubOmp, 0o755);
      const stubLauncher = join(dir, "docks-kit");
      writeFileSync(
        stubLauncher,
        [
          "#!/bin/sh",
          'if [ "$1 $2" = "scratch remove" ]; then rm -rf "$3"; exit 0; fi',
          "exit 0",
          "",
        ].join("\n"),
      );
      chmodSync(stubLauncher, 0o755);

      vi.spyOn(console, "log").mockImplementation(() => undefined);
      const previousMarker = process.env[RUN_MARKER];
      delete process.env[RUN_MARKER];
      const sigintBefore = process.listenerCount("SIGINT");
      const sigtermBefore = process.listenerCount("SIGTERM");
      try {
        await expect(
          runSmoke(
            ["--repo", REPO_DIR, "--omp", stubOmp, "--scratch", scratch, "--registry", registry],
            {
              launcher: stubLauncher,
              registryTimeoutMs: 5_000,
              groupPhaseMs: 2_000,
              daemonPhaseMs: 4_000,
              sweepCutoffMs: 5_000,
              cleanupBudgetMs: 8_000,
              lstat: () => {
                throw new Error("lstat sync boom");
              },
            },
          ),
        ).rejects.toThrow("lstat sync boom");
        expect(process.listenerCount("SIGINT")).toBe(sigintBefore);
        expect(process.listenerCount("SIGTERM")).toBe(sigtermBefore);
        expect(process.env[RUN_MARKER]).toBeUndefined();
      } finally {
        if (previousMarker === undefined) delete process.env[RUN_MARKER];
        else process.env[RUN_MARKER] = previousMarker;
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "scanInChild caps oversized stdout, destroys the stream, and kills the scan child",
    async () => {
      const dir = makeTempDir("smoke-cap-");
      const scratch = join(dir, "scratch");
      const registry = join(dir, "registry");
      mkdirSync(scratch, { mode: 0o700 });
      mkdirSync(registry, { mode: 0o700 });
      const stubOmp = join(dir, "omp");
      writeFileSync(
        stubOmp,
        [
          "#!/bin/sh",
          'if [ "$1 $2" = "ps list" ]; then echo \'{"daemon":null,"reports":[]}\'; exit 0; fi',
          "sleep 0.2",
          "exit 0",
          "",
        ].join("\n"),
      );
      chmodSync(stubOmp, 0o755);
      const noisyScan = join(dir, "noisy-scan.ts");
      writeFileSync(
        noisyScan,
        'process.stdout.write("x".repeat(4096)); setTimeout(() => process.exit(0), 10_000);\n',
      );
      const stubLauncher = join(dir, "docks-kit");
      writeFileSync(
        stubLauncher,
        [
          "#!/bin/sh",
          'if [ "$1 $2" = "scratch remove" ]; then rm -rf "$3"; exit 0; fi',
          "exit 0",
          "",
        ].join("\n"),
      );
      chmodSync(stubLauncher, 0o755);

      const lines: string[] = [];
      vi.spyOn(console, "log").mockImplementation((line?: unknown) => {
        lines.push(typeof line === "string" ? line : "");
      });
      const code = await runSmoke(
        ["--repo", REPO_DIR, "--omp", stubOmp, "--scratch", scratch, "--registry", registry],
        {
          launcher: stubLauncher,
          scanChildScript: noisyScan,
          scanMaxBytes: 64,
          registryTimeoutMs: 5_000,
          groupPhaseMs: 2_000,
          daemonPhaseMs: 4_000,
          sweepCutoffMs: 5_000,
          cleanupBudgetMs: 8_000,
        },
      );
      expect(code).toBe(1);
      expect(lines.join("\n")).toContain("printed more than 64 bytes");
    },
  );
});
