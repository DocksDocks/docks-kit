import { chmodSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PROTOCOL_VERSION } from "../../../cli/talk/transport/handshake.ts";
import { encodeEntry, entryFileName } from "../../../cli/talk/transport/registry.ts";
import {
  describeRegistration,
  registrationJson,
  REGISTRY_TIMEOUT_MS,
  runScanChild,
} from "../../../.agents/skills/verify/scripts/smokeRegistryScan.ts";

const folders: Array<string> = [];

afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function privateDir(): string {
  const folder = mkdtempSync(join(tmpdir(), "smoke-reg-scan-"));
  chmodSync(folder, 0o700);
  folders.push(folder);
  return folder;
}

async function captureScan(source: string): Promise<{ code: number; stdout: string }> {
  let stdout = "";
  const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    stdout += String(chunk);
    return true;
  });
  try {
    const code = await runScanChild(source);
    return { code, stdout };
  } finally {
    write.mockRestore();
  }
}

describe("smokeRegistryScan", () => {
  it("formats registration descriptions and JSON payloads", () => {
    expect(describeRegistration({ processId: 42, cwd: "/tmp/work" })).toBe(
      "process 42 with the folder /tmp/work",
    );
    expect(describeRegistration({ processId: 42, cwd: "/tmp/work", sessionId: "abc" })).toBe(
      "process 42 with the folder /tmp/work and the session abc",
    );
    expect(registrationJson({ processId: 42, cwd: "/tmp/work" })).toEqual({
      processId: 42,
      cwd: "/tmp/work",
    });
    expect(registrationJson({ processId: 42, cwd: "/tmp/work", sessionId: "abc" })).toEqual({
      processId: 42,
      cwd: "/tmp/work",
      sessionId: "abc",
    });
  });

  it("exits 2 on malformed or out-of-range scan requests", async () => {
    expect((await captureScan("not json")).code).toBe(2);
    expect((await captureScan("{}")).code).toBe(2);
    expect(
      (
        await captureScan(
          JSON.stringify({
            kind: "final",
            defaultFolder: "/tmp/none",
            stopAt: Date.now() + REGISTRY_TIMEOUT_MS + 60_000,
            attributed: [{ label: "a", registration: { processId: 1, cwd: "/tmp" } }],
          }),
        )
      ).code,
    ).toBe(2);
  });

  it.skipIf(process.platform === "win32")(
    "reports a clean final scan for an empty folder and detects a leaked entry",
    async () => {
      const folder = privateDir();
      const cwd = privateDir();
      const request = {
        kind: "final",
        defaultFolder: folder,
        stopAt: Date.now() + 5_000,
        attributed: [{ label: "load", registration: { processId: process.pid, cwd } }],
      };
      const clean = await captureScan(JSON.stringify(request));
      expect(clean.code).toBe(0);
      expect(JSON.parse(clean.stdout)).toEqual({ kind: "final", status: "done", problem: "" });

      const entryName = "0123456789abcdef-fedcba9876543210.entry";
      const entryFile = join(folder, entryName);
      writeFileSync(entryFile, JSON.stringify({ processId: process.pid, cwd }));
      chmodSync(entryFile, 0o600);
      const leaked = await captureScan(JSON.stringify(request));
      expect(leaked.code).toBe(0);
      expect(JSON.parse(leaked.stdout)).toEqual({
        kind: "final",
        status: "done",
        problem: expect.stringContaining(entryName),
      });
      expect(JSON.parse(leaked.stdout)).toEqual({
        kind: "final",
        status: "done",
        problem: expect.stringContaining(folder),
      });
    },
  );

  it.skipIf(process.platform === "win32")(
    "resolves registration cwd once before polling so symlink retargeting cannot match the new target",
    async () => {
      const privateFolder = privateDir();
      const defaultFolder = privateDir();
      const targetA = privateDir();
      const targetB = privateDir();
      const linkParent = privateDir();
      const linkedCwd = join(linkParent, "work");
      symlinkSync(targetA, linkedCwd);

      const writeValidEntry = (instanceId: string, sessionId: string, cwd: string) => {
        const fileName = entryFileName(instanceId, sessionId);
        const filePath = join(privateFolder, fileName);
        writeFileSync(
          filePath,
          encodeEntry({
            version: PROTOCOL_VERSION,
            instanceId,
            sessionId,
            name: "peer",
            cwd,
            processId: process.pid,
            endpoint: {
              kind: "unix",
              path: join(privateFolder, `${String(process.pid)}-${instanceId}.sock`),
            },
            startTime: Date.now(),
            secret: "a".repeat(64),
          }),
        );
        chmodSync(filePath, 0o600);
      };

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
      let retargeted: { code: number; stdout: string };
      try {
        const scanPromise = captureScan(
          JSON.stringify({
            kind: "attribution",
            privateFolder,
            defaultFolder,
            registration: { processId: process.pid, cwd: linkedCwd },
            stopAt: Date.now() + 350,
          }),
        );
        await vi.advanceTimersByTimeAsync(0);
        expect(vi.getTimerCount()).toBeGreaterThan(0);

        unlinkSync(linkedCwd);
        symlinkSync(targetB, linkedCwd);
        writeValidEntry("1111111111111111", "session-b", targetB);

        await vi.advanceTimersByTimeAsync(100);
        expect(vi.getTimerCount()).toBeGreaterThan(0);

        await vi.advanceTimersByTimeAsync(300);
        retargeted = await scanPromise;
      } finally {
        vi.useRealTimers();
      }
      expect(retargeted.code).toBe(0);
      expect(JSON.parse(retargeted.stdout)).toEqual({ kind: "attribution", status: "none" });

      unlinkSync(linkedCwd);
      symlinkSync(targetA, linkedCwd);
      writeValidEntry("2222222222222222", "session-a", targetA);
      const matched = await captureScan(
        JSON.stringify({
          kind: "attribution",
          privateFolder,
          defaultFolder,
          registration: { processId: process.pid, cwd: linkedCwd },
          stopAt: Date.now() + 5_000,
        }),
      );
      expect(matched.code).toBe(0);
      expect(JSON.parse(matched.stdout)).toEqual({
        kind: "attribution",
        status: "done",
        problem: "",
        instanceId: "2222222222222222",
      });
    },
  );
});
