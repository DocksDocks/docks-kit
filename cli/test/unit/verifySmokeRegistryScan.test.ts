import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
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
});
