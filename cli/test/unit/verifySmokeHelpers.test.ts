/**
 * The folder rules of the omp qualification gate (`.agents/skills/verify/scripts/smokeFolders.ts`): the order and
 * the filesystem rule of the roots of a private talk registry folder, and the comparison of two folders by device
 * and inode. The POSIX cases make real folders in a temporary folder of the test and remove them after the test.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import {
  LATE_LOOKUP,
  makeRegistryFolder,
  pathState,
  type RegistryFolder,
  registryCandidates,
  sameFolder,
} from "../../../.agents/skills/verify/scripts/smokeFolders.ts";

const POSIX = process.platform !== "win32";

/**
 * A private folder of the test in the system temporary root, removed after the test with each registry folder that
 * the test made. Its real path is short, so the talk socket paths of a registry folder below it fit in `sun_path`.
 */
function fixture(made: () => readonly string[] = () => []): string {
  const base = realpathSync(mkdtempSync(join(POSIX ? "/tmp" : tmpdir(), "vsh-")));
  onTestFinished(() => {
    for (const folder of made()) rmSync(folder, { recursive: true, force: true });
    rmSync(base, { recursive: true, force: true });
  });
  return base;
}

/** The folder that a `makeRegistryFolder` result made, or none. */
function madeFolder(result: RegistryFolder): string[] {
  return "folder" in result ? [result.folder] : [];
}

describe("registry roots of the omp qualification gate", () => {
  it("registryCandidates puts the kit scratch root last", () => {
    const roots = ["/s", "/t", "/tmp", "/var/tmp"];
    const devs = new Map(roots.map((root) => [root, 1n] as const));
    const { candidates, refused } = registryCandidates({
      roots,
      scratch: "/s",
      devs,
      platform: "linux",
    });
    expect(candidates).toEqual(["/t", "/tmp", "/var/tmp", "/s"]);
    expect(refused).toEqual([]);
  });

  it("registryCandidates refuses a root on another filesystem than its launcher root", () => {
    const roots = ["/s", "/s/t", "/tmp"];
    const devs = new Map<string, bigint | string>([
      ["/s", 1n],
      ["/s/t", 2n],
      ["/tmp", 1n],
    ]);
    const { candidates, refused } = registryCandidates({
      roots,
      scratch: "/s",
      devs,
      platform: "linux",
    });
    expect(candidates).toEqual(["/tmp", "/s"]);
    expect(refused).toEqual([
      "/s/t is on another filesystem than /s, the root from which ./docks-kit scratch remove removes a folder in it",
    ]);
  });

  it.skipIf(!POSIX)("makeRegistryFolder skips a nested root on another filesystem", async () => {
    let made: string[] = [];
    const base = fixture(() => made);
    const scratch = join(base, "s");
    const tmp = join(scratch, "tmp");
    const home = join(base, "home");
    mkdirSync(tmp, { recursive: true, mode: 0o700 });
    mkdirSync(home, { mode: 0o700 });
    const result = await makeRegistryFolder(
      { home, scratch, tmp, platform: process.platform },
      (path) => (path === tmp ? 999_999n : 1n),
    );
    made = madeFolder(result);
    expect("folder" in result).toBe(true);
    if (!("folder" in result)) return;
    expect(result.root).not.toBe(tmp);
    expect(dirname(result.folder)).toBe(result.root);
    expect(existsSync(result.folder)).toBe(true);
    expect(result.refused).toContainEqual(
      expect.stringContaining(`another filesystem than ${scratch},`),
    );
  });

  it.skipIf(!POSIX)("makeRegistryFolder skips a root that is a regular file", async () => {
    let made: string[] = [];
    const base = fixture(() => made);
    const scratch = join(base, "s");
    const home = join(base, "home");
    const tmp = join(base, "file");
    mkdirSync(scratch, { mode: 0o700 });
    mkdirSync(home, { mode: 0o700 });
    writeFileSync(tmp, "");
    chmodSync(tmp, 0o600);
    const result = await makeRegistryFolder({ home, scratch, tmp, platform: process.platform });
    made = madeFolder(result);
    expect(result.refused).toContainEqual(
      expect.stringContaining("the folder cannot be made (ENOTDIR)"),
    );
    expect("folder" in result).toBe(true);
    if (!("folder" in result)) return;
    expect(result.root).not.toBe(tmp);
    expect(dirname(result.folder)).toBe(result.root);
    expect(existsSync(result.folder)).toBe(true);
  });

  it.skipIf(!POSIX)("makeRegistryFolder puts a scratch root under a linked HOME last", async () => {
    let made: string[] = [];
    const base = fixture(() => made);
    const realHome = join(base, "real-home");
    const home = join(base, "home");
    const tmp = join(base, "t");
    mkdirSync(join(realHome, ".cache", "docks-kit", "scratch"), { recursive: true, mode: 0o700 });
    mkdirSync(tmp, { mode: 0o700 });
    symlinkSync(realHome, home);
    const scratch = join(home, ".cache", "docks-kit", "scratch");
    const result = await makeRegistryFolder({ home, scratch, tmp, platform: process.platform });
    made = madeFolder(result);
    expect("folder" in result).toBe(true);
    if (!("folder" in result)) return;
    expect(result.root).toBe(tmp);
    expect(dirname(result.folder)).toBe(tmp);
  });

  it("sameFolder compares inodes above 2^53", () => {
    const first = 2n ** 53n;
    const second = 2n ** 53n + 1n;
    // A lossy number makes both inodes 2^53; only the bigint values differ.
    expect(Number(first)).toBe(Number(second));
    const stat = (path: string, options?: { bigint?: boolean }) =>
      options?.bigint === true
        ? { dev: 7n, ino: path === "/a" ? first : second }
        : { dev: 7, ino: Number(first) };
    expect(sameFolder("/a", "/b", stat)).toBe(false);
    expect(sameFolder("/a", "/a", stat)).toBe(true);
  });

  it("pathState reports a late lookup without a negative timer", async () => {
    const dir = fixture();
    const cutoff = 1_000;
    try {
      const timers = vi.spyOn(globalThis, "setTimeout");
      vi.spyOn(Date, "now")
        .mockReturnValueOnce(cutoff - 1)
        .mockReturnValue(cutoff + 2);
      const state = await pathState(dir, cutoff);
      expect(state).toEqual({ kind: "unconfirmed", code: LATE_LOOKUP, late: true });
      expect(timers.mock.calls.find(([, delay = 0]) => delay < 0)).toBeUndefined();
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("pathState keeps a folder whose lookup does not settle by its cutoff", async () => {
    const base = fixture();
    const kept = join(base, "kept");
    mkdirSync(kept);
    // The lookup below never settles, so only the timer of `pathState` can end it; the fake clock moves it.
    const stalled = Promise.withResolvers<never>();
    vi.useFakeTimers();
    try {
      let settled = false;
      const state = pathState(kept, Date.now() + 300, () => stalled.promise).finally(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(299);
      expect(settled, "the lookup ended before its cutoff").toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(settled, "the lookup did not end at its cutoff").toBe(true);
      expect(await state).toEqual({ kind: "unconfirmed", code: LATE_LOOKUP, late: true });
    } finally {
      vi.useRealTimers();
    }
    expect(existsSync(kept)).toBe(true);
    // A lookup that settles in time decides: present, or absent only on ENOENT.
    expect(await pathState(kept, Date.now() + 10_000)).toEqual({
      kind: "present",
      directory: true,
    });
    expect(await pathState(join(base, "gone"), Date.now() + 10_000)).toEqual({ kind: "absent" });
  });
});
