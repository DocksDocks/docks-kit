import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  runAsync as runParityAsync,
  runPool,
  settleOrdered,
} from "../../../.agents/skills/verify/scripts/bun-parity.ts";
import {
  loadBaseSdkFiles,
  runAsync as runSdkLockAsync,
} from "../../../.agents/skills/verify/scripts/sdk-lock-verify.ts";

const folders: Array<string> = [];

afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function tempFolder(): string {
  const dir = mkdtempSync(join(tmpdir(), "verify-runners-"));
  folders.push(dir);
  return dir;
}

describe("bun-parity async runner and settlement", () => {
  it("waits for all sibling candidates to settle before cleanup and reports errors in candidate order", async () => {
    const source = Promise.withResolvers<string>();
    const bundle = Promise.withResolvers<string>();
    const native = Promise.withResolvers<string>();
    let nativeFinished = false;
    let cleanedUp = false;
    const settledBeforeCleanup: Array<boolean> = [];

    const run = (async () => {
      try {
        await runPool(["case-1"], async () => {
          await settleOrdered([
            source.promise,
            bundle.promise,
            native.promise.finally(() => {
              nativeFinished = true;
            }),
          ]);
        });
      } finally {
        settledBeforeCleanup.push(nativeFinished);
        cleanedUp = true;
      }
    })();

    bundle.reject(new Error("bundle failed first"));
    await new Promise((done) => setTimeout(done, 25));
    expect(cleanedUp).toBe(false);

    source.reject(new Error("source failed second"));
    await new Promise((done) => setTimeout(done, 25));
    expect(cleanedUp).toBe(false);

    native.resolve("native ok");
    await expect(run).rejects.toThrow("source failed second");
    expect(settledBeforeCleanup).toEqual([true]);
    expect(cleanedUp).toBe(true);
  });

  it.skipIf(process.platform === "win32")(
    "settles near the timeout deadline even when a grandchild retains stdout/stderr",
    async () => {
      const cwd = tempFolder();
      const started = Date.now();
      await expect(
        runParityAsync(
          "sh",
          ["-c", "sleep 8 & sleep 30"],
          0,
          { cwd, env: { PATH: process.env["PATH"] ?? "" } },
          500,
        ),
      ).rejects.toThrow("timed out after 500 ms");
      expect(Date.now() - started).toBeLessThan(4_000);
    },
  );

  it.skipIf(process.platform === "win32")(
    "enforces maxBuffer on stdout and stderr with ENOBUFS",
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
    },
  );
});

describe("sdk-lock-verify async runner and base file loading", () => {
  it.skipIf(process.platform === "win32")(
    "settles near the timeout deadline even when a grandchild retains stdout/stderr",
    async () => {
      const cwd = tempFolder();
      const started = Date.now();
      await expect(
        runSdkLockAsync(
          "sh",
          ["-c", "sleep 8 & sleep 30"],
          cwd,
          { PATH: process.env["PATH"] ?? "" },
          500,
        ),
      ).rejects.toThrow("did not end within 0.5 s");
      expect(Date.now() - started).toBeLessThan(4_000);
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
});
