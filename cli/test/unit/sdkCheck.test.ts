import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { companionPinMismatches, sdkCheck } from "../../scripts/sdk-check";
import { tempDir } from "../lib/extensions/harness";

const SDK_MANIFEST = {
  name: "@oh-my-pi/pi-coding-agent",
  version: "19.2.1",
  dependencies: { "@oh-my-pi/omptype": "19.2.1", "@oh-my-pi/pi-ai": "19.2.1", zod: "4.6.6" },
};
const CHECK_MANIFEST = {
  devDependencies: {
    "@oh-my-pi/omptype": "19.2.1",
    "@oh-my-pi/pi-ai": "19.2.1",
    "@oh-my-pi/pi-coding-agent": "19.2.1",
  },
};

describe("check:sdk", () => {
  it("refuses to install the check package without its lockfile", () => {
    const checkout = tempDir("sdk-check-");
    mkdirSync(join(checkout, "cli", "sdk-check"), { recursive: true });
    writeFileSync(
      join(checkout, "cli", "sdk-check", "package.json"),
      JSON.stringify(CHECK_MANIFEST),
    );
    const lines: Array<string> = [];
    const log = vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    try {
      expect(sdkCheck(checkout)).toBe(false);
    } finally {
      log.mockRestore();
    }
    expect(lines).toEqual([
      "[check:sdk] FAIL cli/sdk-check/bun.lock exists, so the install is locked",
    ]);
    expect(existsSync(join(checkout, "cli", "sdk-check", "node_modules"))).toBe(false);
  });

  it("accepts companion pins that equal the pins of the installed SDK", () => {
    expect(companionPinMismatches(CHECK_MANIFEST, SDK_MANIFEST)).toEqual([]);
  });

  it("names a companion that the check package pins at another version or not at all", () => {
    const checkManifest = {
      devDependencies: { "@oh-my-pi/pi-ai": "19.2.0", "@oh-my-pi/pi-coding-agent": "19.2.1" },
    };
    expect(companionPinMismatches(checkManifest, SDK_MANIFEST)).toEqual([
      "@oh-my-pi/omptype undefined, @oh-my-pi/pi-coding-agent requires 19.2.1",
      "@oh-my-pi/pi-ai 19.2.0, @oh-my-pi/pi-coding-agent requires 19.2.1",
    ]);
  });

  it("names a companion that the installed SDK no longer requires", () => {
    const sdkManifest = { ...SDK_MANIFEST, dependencies: { "@oh-my-pi/pi-ai": "19.2.1" } };
    expect(companionPinMismatches(CHECK_MANIFEST, sdkManifest)).toEqual([
      "@oh-my-pi/omptype 19.2.1, @oh-my-pi/pi-coding-agent requires undefined",
    ]);
  });
});
