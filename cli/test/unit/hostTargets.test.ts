import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { HOST_TARGETS } from "../../src/engine-native/os/targets";

const REPO_DIR = resolve(import.meta.dirname, "..", "..", "..");

function repoFile(path: string): string {
  return readFileSync(resolve(REPO_DIR, path), "utf8");
}

describe("host target script contracts", () => {
  it("keeps the Bash launcher aligned with every POSIX host target", () => {
    const launcher = repoFile("docks-kit");
    const targets = HOST_TARGETS.filter(({ platform }) => platform !== "windows");

    for (const key of targets.flatMap(({ unameKeys }) => unameKeys)) {
      expect(launcher, key).toContain(key);
    }
  });

  it("keeps the PowerShell launcher aligned with every Windows host target", () => {
    const launcher = repoFile("docks-kit.ps1");
    const targets = HOST_TARGETS.filter(({ platform }) => platform === "windows");

    for (const architecture of targets.flatMap(
      ({ processorArchitectures }) => processorArchitectures,
    )) {
      expect(launcher, architecture).toContain(architecture);
    }
  });

  // Windows PowerShell 5.1 reads a script without a BOM in the ANSI code page,
  // where a UTF-8 em dash decodes to a closing quote and breaks the parse.
  it.each(["docks-kit.ps1", "install.ps1"])("keeps %s pure ASCII", (path) => {
    const bytes = readFileSync(resolve(REPO_DIR, path));
    expect([...bytes].some((byte) => byte > 0x7f)).toBe(false);
  });
});
