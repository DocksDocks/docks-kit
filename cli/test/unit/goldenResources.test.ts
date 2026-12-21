import { spawn } from "node:child_process";
import { once } from "node:events";
import type * as FsModule from "node:fs";
import type * as OsModule from "node:os";
import { delimiter, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const ownerUid = process.getuid?.() ?? -1;
  const entries: Array<{ name: string; isDirectory: () => boolean }> = [];
  const stats = new Map<
    string,
    { uid: number; mtimeMs: number; mode?: number; isDirectory?: () => boolean }
  >();
  const ownerFiles = new Map<string, string>();
  const lstatSync = vi.fn((path: string) => {
    const stat = stats.get(path);
    if (stat === undefined) throw Object.assign(new Error("missing stat"), { code: "ENOENT" });
    return stat;
  });
  const mkdtempSync = vi.fn((prefix: string) => `${prefix}created`);
  const readFileSync = vi.fn((path: string) => {
    const content = ownerFiles.get(path);
    if (content === undefined) throw Object.assign(new Error("missing owner"), { code: "ENOENT" });
    return content;
  });
  const readdirSync = vi.fn(() => entries);
  const rmSync = vi.fn();
  const writeFileSync = vi.fn();
  const chmodSync = vi.fn();
  return {
    chmodSync,
    entries,
    lstatSync,
    mkdtempSync,
    ownerFiles,
    ownerUid,
    readFileSync,
    readdirSync,
    rmSync,
    stats,
    writeFileSync,
  };
});

vi.mock("node:fs", async () => {
  const actual = await vi.importActual<typeof FsModule>("node:fs");
  return {
    ...actual,
    chmodSync: mocks.chmodSync,
    lstatSync: mocks.lstatSync,
    mkdtempSync: mocks.mkdtempSync,
    readFileSync: mocks.readFileSync,
    readdirSync: mocks.readdirSync,
    rmSync: mocks.rmSync,
    writeFileSync: mocks.writeFileSync,
  };
});
vi.mock("node:os", async () => {
  const actual = await vi.importActual<typeof OsModule>("node:os");
  return { ...actual, tmpdir: () => "/golden-test-tmp" };
});

import {
  childEnv,
  endFixture,
  fixtureLifeline,
  cleanupTemporaryDirs,
  removeTemporaryDirs,
  removeTree,
  makeStubDir,
  stubFolderProblem,
  sweepStaleTemporaryDirs,
  temporaryDir,
  untilTrue,
  watchFixtureChild,
  type FixtureChild,
  type FixtureLifeline,
} from "../lib/goldenResources";

const NOW_MS = 10 * 60 * 60 * 1000;
const nativeGetuid = process.getuid;

function addDirectory(
  name: string,
  options: { mtimeMs: number; ownerPid?: number; uid?: number },
): string {
  const path = join("/golden-test-tmp", name);
  const uid = options.uid ?? mocks.ownerUid;
  mocks.entries.push({ name, isDirectory: () => true });
  mocks.stats.set(path, { uid, mtimeMs: options.mtimeMs });
  if (options.ownerPid !== undefined) {
    const ownerPath = `${path}.owner-pid`;
    mocks.ownerFiles.set(ownerPath, `${options.ownerPid}\n`);
    mocks.stats.set(ownerPath, { uid, mtimeMs: options.mtimeMs });
  }
  return path;
}

function addOrphanOwnerMarker(directoryName: string, ownerPid: number, mtimeMs: number): string {
  const name = `${directoryName}.owner-pid`;
  const path = join("/golden-test-tmp", name);
  mocks.entries.push({ name, isDirectory: () => false });
  mocks.ownerFiles.set(path, `${ownerPid}\n`);
  mocks.stats.set(path, { uid: mocks.ownerUid, mtimeMs });
  return path;
}

beforeEach(() => {
  Object.defineProperty(process, "getuid", {
    configurable: true,
    value: () => mocks.ownerUid,
  });
  vi.clearAllMocks();
  mocks.entries.length = 0;
  mocks.ownerFiles.clear();
  mocks.stats.clear();
  mocks.rmSync.mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  if (nativeGetuid === undefined) {
    Reflect.deleteProperty(process, "getuid");
  } else {
    Object.defineProperty(process, "getuid", {
      configurable: true,
      value: nativeGetuid,
    });
  }
});

describe("golden temporary resources", () => {
  it("spares live and protected owners and removes a dead owner", () => {
    const alivePid = 41_001;
    const deadPid = 41_002;
    const protectedPid = 41_003;
    const alivePath = addDirectory("golden-home-alive", {
      mtimeMs: NOW_MS - 2 * 60 * 60 * 1000,
      ownerPid: alivePid,
    });
    const deadPath = addDirectory("golden-home-dead", {
      mtimeMs: NOW_MS - 30 * 60 * 1000,
      ownerPid: deadPid,
    });
    const protectedPath = addDirectory("golden-home-protected", {
      mtimeMs: NOW_MS - 2 * 60 * 60 * 1000,
      ownerPid: protectedPid,
    });
    const kill = vi.spyOn(process, "kill").mockImplementation((pid) => {
      if (pid === deadPid) throw Object.assign(new Error("process missing"), { code: "ESRCH" });
      if (pid === protectedPid)
        throw Object.assign(new Error("process protected"), { code: "EPERM" });
      return true;
    });

    sweepStaleTemporaryDirs(NOW_MS);

    expect(kill).toHaveBeenCalledWith(alivePid, 0);
    expect(kill).toHaveBeenCalledWith(deadPid, 0);
    expect(kill).toHaveBeenCalledWith(protectedPid, 0);
    expect(mocks.rmSync).not.toHaveBeenCalledWith(alivePath, expect.anything());
    expect(mocks.rmSync).not.toHaveBeenCalledWith(protectedPath, expect.anything());
    expect(mocks.rmSync).toHaveBeenCalledWith(deadPath, { recursive: true, force: true });
    expect(mocks.rmSync).toHaveBeenCalledWith(`${deadPath}.owner-pid`, { force: true });
  });

  it("sweeps dead owners when the host has no numeric user id", () => {
    const deadPid = 41_006;
    const deadPath = addDirectory("golden-home-windows-dead", {
      mtimeMs: NOW_MS - 30 * 60 * 1000,
      ownerPid: deadPid,
    });
    Object.defineProperty(process, "getuid", {
      configurable: true,
      value: vi.fn(() => undefined),
    });
    vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("process missing"), { code: "ESRCH" });
    });

    sweepStaleTemporaryDirs(NOW_MS);

    expect(mocks.rmSync).toHaveBeenCalledWith(deadPath, { recursive: true, force: true });
    expect(mocks.rmSync).toHaveBeenCalledWith(`${deadPath}.owner-pid`, { force: true });
  });

  it("uses age only when no readable owner marker exists", () => {
    const youngPath = addDirectory("golden-home-young-orphan", {
      mtimeMs: NOW_MS - 30 * 60 * 1000,
    });
    const oldPath = addDirectory("golden-home-old-orphan", {
      mtimeMs: NOW_MS - 2 * 60 * 60 * 1000,
    });

    sweepStaleTemporaryDirs(NOW_MS);

    expect(mocks.rmSync).not.toHaveBeenCalledWith(youngPath, expect.anything());
    expect(mocks.rmSync).toHaveBeenCalledWith(oldPath, { recursive: true, force: true });
  });

  it("removes dead orphan markers and spares live orphan markers", () => {
    const alivePid = 41_004;
    const deadPid = 41_005;
    const aliveMarker = addOrphanOwnerMarker(
      "golden-fixture-alive",
      alivePid,
      NOW_MS - 2 * 60 * 60 * 1000,
    );
    const deadMarker = addOrphanOwnerMarker(
      "golden-fixture-dead",
      deadPid,
      NOW_MS - 2 * 60 * 60 * 1000,
    );
    vi.spyOn(process, "kill").mockImplementation((pid) => {
      if (pid === deadPid) throw Object.assign(new Error("process missing"), { code: "ESRCH" });
      return true;
    });

    sweepStaleTemporaryDirs(NOW_MS);

    expect(mocks.rmSync).not.toHaveBeenCalledWith(aliveMarker, expect.anything());
    expect(mocks.rmSync).toHaveBeenCalledWith(deadMarker, { force: true });
  });

  it("records its owner, protects its directory, and cleans both resources", () => {
    const path = temporaryDir("golden-mask-");
    addDirectory("golden-mask-created", {
      mtimeMs: NOW_MS - 2 * 60 * 60 * 1000,
    });

    sweepStaleTemporaryDirs(NOW_MS);

    expect(mocks.writeFileSync).toHaveBeenCalledWith(`${path}.owner-pid`, `${process.pid}\n`);
    expect(mocks.rmSync).not.toHaveBeenCalledWith(path, expect.anything());

    cleanupTemporaryDirs();

    expect(mocks.rmSync).toHaveBeenCalledWith(path, { recursive: true, force: true });
    expect(mocks.rmSync).toHaveBeenCalledWith(`${path}.owner-pid`, { force: true });
  });

  it("reports each temporary folder that it cannot remove and goes on with the next", () => {
    const stuck = temporaryDir("golden-home-stuck-");
    const next = temporaryDir("golden-stubs-next-");
    mocks.rmSync.mockImplementation((path) => {
      if (path === stuck) throw Object.assign(new Error("removal denied"), { code: "EPERM" });
    });

    const problems = removeTemporaryDirs();

    expect(problems).toEqual([
      `golden: temporary folder ${stuck} cannot be removed: removal denied`,
    ]);
    // The marker of a folder that stays lets a later stale sweep find its owner.
    expect(mocks.rmSync).not.toHaveBeenCalledWith(`${stuck}.owner-pid`, expect.anything());
    expect(mocks.rmSync).toHaveBeenCalledWith(next, { recursive: true, force: true });
    expect(mocks.rmSync).toHaveBeenCalledWith(`${next}.owner-pid`, { force: true });
  });

  // Windows takes no permission repair, so only POSIX reaches the `lstat` guard.
  it.skipIf(process.platform === "win32")(
    "changes no permission and does not descend when lstat shows no folder",
    () => {
      const link = "/golden-test-tmp/golden-home-link";
      mocks.stats.set(link, {
        uid: mocks.ownerUid,
        mtimeMs: NOW_MS,
        mode: 0,
        isDirectory: () => false,
      });
      mocks.rmSync.mockImplementation(() => {
        throw Object.assign(new Error("removal denied"), { code: "EACCES" });
      });

      expect(removeTree(link)).toBe("removal denied");
      expect(mocks.lstatSync).toHaveBeenCalledWith(link);
      expect(mocks.chmodSync).not.toHaveBeenCalled();
      expect(mocks.readdirSync).not.toHaveBeenCalled();
    },
  );

  // macOS reports ENOTEMPTY when a folder below holds entries that it cannot list.
  it.skipIf(process.platform === "win32")(
    "repairs folder permissions and tries once more after ENOTEMPTY",
    () => {
      const home = "/golden-test-tmp/golden-home-locked";
      mocks.stats.set(home, {
        uid: mocks.ownerUid,
        mtimeMs: NOW_MS,
        mode: 0o040000,
        isDirectory: () => true,
      });
      let removals = 0;
      mocks.rmSync.mockImplementation(() => {
        removals += 1;
        if (removals === 1) {
          throw Object.assign(new Error("Directory not empty"), { code: "ENOTEMPTY" });
        }
      });

      expect(removeTree(home)).toBeUndefined();
      expect(mocks.chmodSync).toHaveBeenCalledWith(home, 0o040700);
      expect(removals).toBe(2);
    },
  );

  it("skips foreign directories and continues after a removal failure", () => {
    const deadPid = 41_003;
    const ownedPath = addDirectory("golden-home-owned", {
      mtimeMs: NOW_MS,
      ownerPid: deadPid,
    });
    const foreignPath = addDirectory("golden-home-foreign", {
      mtimeMs: NOW_MS - 2 * 60 * 60 * 1000,
      uid: mocks.ownerUid + 1,
    });
    const nextPath = addDirectory("golden-home-next", {
      mtimeMs: NOW_MS,
      ownerPid: deadPid,
    });
    vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("process missing"), { code: "ESRCH" });
    });
    mocks.rmSync.mockImplementation((path) => {
      if (path === ownedPath) throw Object.assign(new Error("removal denied"), { code: "EACCES" });
    });

    sweepStaleTemporaryDirs(NOW_MS);

    expect(mocks.rmSync).toHaveBeenCalledWith(ownedPath, { recursive: true, force: true });
    expect(mocks.rmSync).not.toHaveBeenCalledWith(foreignPath, expect.anything());
    expect(mocks.rmSync).toHaveBeenCalledWith(nextPath, { recursive: true, force: true });
  });

  it("rejects unknown stub override names", () => {
    expect(() => makeStubDir({ claud: "exit 0" })).toThrow(
      "Unknown golden stub override(s): claud",
    );
  });

  it("refuses a stub folder whose path holds the PATH delimiter", () => {
    // The advice of this host, from an oracle apart from `stubFolderProblem`: the variable that moves `os.tmpdir()`.
    const variable = process.platform === "win32" ? "TEMP" : "TMPDIR";
    expect(() => makeStubDir({}, { dir: join("/golden-test-tmp", `stubs${delimiter}x`) })).toThrow(
      `holds the PATH delimiter "${delimiter}"; set ${variable} to a folder without it`,
    );
  });

  it.each([
    {
      label: "on windows names TEMP",
      dir: "C:\\fixture;x",
      host: "windows",
      problem:
        'golden stub folder C:\\fixture;x holds the PATH delimiter ";"; set TEMP to a folder without it',
    },
    {
      label: "on linux names TMPDIR",
      dir: "/fixture:x",
      host: "linux",
      problem:
        'golden stub folder /fixture:x holds the PATH delimiter ":"; set TMPDIR to a folder without it',
    },
    { label: "without a delimiter passes", dir: "/fixture-x", host: "linux", problem: undefined },
  ] as const)("delimiter refusal $label", ({ dir, host, problem }) => {
    expect(stubFolderProblem(dir, host)).toBe(problem);
  });

  it("drops an inherited key that differs only in case from an override", () => {
    const original = process.env["UserProfile"];
    process.env["UserProfile"] = "C:\\inherited";
    try {
      const env = childEnv({ USERPROFILE: "C:\\fixture" });
      expect(Object.keys(env).filter((name) => name.toUpperCase() === "USERPROFILE")).toEqual([
        "USERPROFILE",
      ]);
      expect(env["USERPROFILE"]).toBe("C:\\fixture");
    } finally {
      if (original === undefined) delete process.env["UserProfile"];
      else process.env["UserProfile"] = original;
    }
  });

  it("keeps every inherited key that no override shadows", () => {
    const original = process.env["GOLDEN_UNRELATED"];
    process.env["GOLDEN_UNRELATED"] = "kept";
    try {
      expect(childEnv({ HOME: "/fixture" })["GOLDEN_UNRELATED"]).toBe("kept");
    } finally {
      if (original === undefined) delete process.env["GOLDEN_UNRELATED"];
      else process.env["GOLDEN_UNRELATED"] = original;
    }
  });

  it("ends a fixture process that nobody recorded once its lifeline goes", async () => {
    const realFs = await vi.importActual<typeof FsModule>("node:fs");
    const realOs = await vi.importActual<typeof OsModule>("node:os");
    // This case writes and removes a real lifeline file.
    mocks.writeFileSync.mockImplementation(realFs.writeFileSync);
    mocks.rmSync.mockImplementation(realFs.rmSync);
    const folder = realFs.mkdtempSync(join(realOs.tmpdir(), "golden-lifeline-"));
    const deadline = performance.now() + 8_000;
    const remaining = (bound: number): number =>
      Math.max(0, Math.min(bound, deadline - performance.now()));
    let lifeline: FixtureLifeline | undefined;
    let watched: FixtureChild | undefined;
    let caseError: unknown;
    try {
      lifeline = fixtureLifeline(folder);
      const ready = join(folder, "ready");
      // The guard ends the child; the ready file comes after the guard has started its poll,
      // and the long timer stands for work that would outlive the case.
      const code = [
        lifeline.guard,
        `require("node:fs").writeFileSync(${JSON.stringify(ready)}, "")`,
        "setTimeout(() => {}, 30_000)",
      ].join("\n");
      const child = spawn(process.execPath, ["-e", code], { stdio: "ignore" });
      const started = watchFixtureChild(child);
      watched = started;
      let exited = false;
      const ended = Promise.withResolvers<{ code: number | null; signal: NodeJS.Signals | null }>();
      child.once("exit", (exitCode, signal) => {
        exited = true;
        ended.resolve({ code: exitCode, signal });
      });

      await untilTrue(
        () => exited || started.ended() || realFs.existsSync(ready),
        deadline,
        "the readiness of the fixture",
      );
      // A start that failed ends the case with its own error.
      const startError = started.startError();
      if (startError !== undefined) throw startError;
      expect(exited, "fixture runs").toBe(false);
      lifeline.release();
      const result = await Promise.race([ended.promise, sleep(remaining(2_000), "late" as const)]);
      expect(result, "lifeline exit").toEqual({ code: 0, signal: null });
    } catch (error) {
      caseError = error;
    }
    try {
      await endFixture(
        { folder, lifeline, children: watched === undefined ? [] : [watched], boundMs: 2_000 },
        caseError,
      );
    } finally {
      mocks.writeFileSync.mockReset();
    }
    if (caseError !== undefined) throw caseError;
  });

  it("stops and awaits each child and keeps the folder when the lifeline release fails", async () => {
    const realFs = await vi.importActual<typeof FsModule>("node:fs");
    const realOs = await vi.importActual<typeof OsModule>("node:os");
    mocks.rmSync.mockImplementation(realFs.rmSync);
    // The pid record is read for real: a folder in its place cannot be read as a file.
    mocks.readFileSync.mockImplementation((file) => realFs.readFileSync(file, "utf8"));
    const folder = realFs.mkdtempSync(join(realOs.tmpdir(), "golden-release-"));
    const path = join(folder, "lifeline");
    const record = join(folder, "pids");
    const lifeline: FixtureLifeline = {
      path,
      guard: "",
      release: () => {
        throw Object.assign(new Error(`EACCES: permission denied, unlink '${path}'`), {
          code: "EACCES",
        });
      },
    };
    // The child runs past the case; only the stop of the teardown ends it in time.
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30_000)"], {
      stdio: "ignore",
    });
    const watched = watchFixtureChild(child);
    // A spawn error rejects this at once; the handler keeps it observed until the teardown awaits it.
    const closed = once(child, "close");
    closed.catch(() => undefined);
    try {
      realFs.mkdirSync(record);
      await expect(
        endFixture({ folder, lifeline, children: [watched], records: [record] }),
      ).rejects.toThrow(
        `unconfirmed: the release of the lifeline ${path} (EACCES); the record ${record} (EISDIR); ${folder} stays`,
      );
      expect(watched.ended(), "child closed").toBe(true);
      expect(realFs.existsSync(folder), "folder stays").toBe(true);
    } finally {
      try {
        if (!watched.ended()) watched.stop();
        await closed;
      } finally {
        mocks.readFileSync.mockReset();
        realFs.rmSync(folder, { recursive: true, force: true });
      }
    }
  });

  // Windows can hold a fixture folder for an instant after its processes end, and the removal of Node 22 throws the
  // first EBUSY of a folder at once, so the teardown retries a busy removal itself, within its bound (#460).
  const busy = (): Error =>
    Object.assign(new Error("EBUSY: resource busy or locked, rmdir"), { code: "EBUSY" });

  it("endFixture retries a busy folder removal until it passes", async () => {
    const folder = "/golden-test-tmp/busy-fixture";
    let removals = 0;
    mocks.rmSync.mockImplementation((path) => {
      if (path !== folder) return;
      removals += 1;
      if (removals < 3) throw busy();
    });

    await endFixture({ folder, boundMs: 2_000 });
    expect(removals).toBe(3);
  });

  it("endFixture names a busy folder removal that outlasts its bound", async () => {
    const folder = "/golden-test-tmp/held-fixture";
    mocks.rmSync.mockImplementation(() => {
      throw busy();
    });

    await expect(endFixture({ folder, boundMs: 300 })).rejects.toThrow(
      `unconfirmed: the removal of ${folder} (EBUSY); ${folder} stays`,
    );
  });
});
