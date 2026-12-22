import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Cause, Deferred, Effect, Exit, Fiber, FileSystem, Layer, Option } from "effect";
import { PlatformError, systemError } from "effect/PlatformError";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  replaceFile,
  sweepStaleTemporariesForFiles,
  type ReplaceFileOptions,
} from "../../src/engine-native/atomicWrite";
import { errnoCode, errorMessage } from "../../src/engine-native/errorText";
import { nodeError } from "../../src/engine-native/fileText";

const faults = {
  /**
   * While set, each write on a path that starts with this prefix writes half
   * of the data and then fails with `EIO`, as an interrupted write does. The
   * prefix covers the file and its temporary siblings.
   */
  interruptWritesUnder: undefined as string | undefined,
  /** While set, the rename fails with an error with this code and renames nothing. */
  renameErrorCode: undefined as string | undefined,
  /** While set, the removal fails with an error with this code and removes nothing. */
  unlinkErrorCode: undefined as string | undefined,
  /**
   * While set, the first rename, after the write of the temporary file,
   * completes `started`, then waits until `open` is done, and then renames.
   */
  writeGate: undefined as
    | { readonly started: Deferred.Deferred<void>; readonly open: Deferred.Deferred<void> }
    | undefined,
  occupyEachWriteWith: undefined as string | undefined,
  ownedByAnotherUser: undefined as string | undefined,
  chownDenied: false,
  chowns: [] as Array<readonly [string, number, number]>,
};

const ANOTHER_USER = { uid: 4242, gid: 4243 } as const;

/** A `PlatformError` of `method` whose cause is the injected Node error. */
const injected = (method: string, path: string, message: string, fields: object) =>
  systemError({
    _tag: "Unknown",
    module: "FileSystem",
    method,
    pathOrDescriptor: path,
    cause: Object.assign(new Error(message), fields),
  });

/** The real file system of the run, with the faults above. */
const faultyFiles = Layer.unwrap(
  Effect.map(FileSystem.FileSystem, (real) =>
    FileSystem.layerNoop({
      ...real,
      writeFile: (path, data, options) => {
        const occupant = faults.occupyEachWriteWith;
        if (occupant !== undefined) {
          return Effect.sync(() => writeFileSync(path, occupant)).pipe(
            Effect.andThen(real.writeFile(path, data, options)),
          );
        }
        const prefix = faults.interruptWritesUnder;
        if (prefix === undefined || !resolve(path).startsWith(resolve(prefix))) {
          return real.writeFile(path, data, options);
        }
        return real.writeFile(path, data.subarray(0, data.length >> 1), options).pipe(
          Effect.andThen(
            Effect.fail(
              injected("writeFile", path, `EIO: injected fault, writeFileSync '${path}'`, {
                code: "EIO",
              }),
            ),
          ),
        );
      },
      rename: (from, to) => {
        const gate = faults.writeGate;
        if (gate !== undefined) {
          faults.writeGate = undefined;
          return Deferred.succeed(gate.started, undefined).pipe(
            Effect.andThen(Deferred.await(gate.open)),
            Effect.andThen(real.rename(from, to)),
          );
        }
        const code = faults.renameErrorCode;
        if (code === undefined) return real.rename(from, to);
        return Effect.fail(
          injected("rename", from, `${code}: injected fault, rename '${from}'`, {
            code,
            syscall: "rename",
          }),
        );
      },
      stat: (path) =>
        real.stat(path).pipe(
          Effect.map((info) =>
            path === faults.ownedByAnotherUser
              ? {
                  ...info,
                  uid: Option.some(ANOTHER_USER.uid),
                  gid: Option.some(ANOTHER_USER.gid),
                }
              : info,
          ),
        ),
      chown: (path, uid, gid) =>
        faults.chownDenied
          ? Effect.fail(
              systemError({
                _tag: "PermissionDenied",
                module: "FileSystem",
                method: "chown",
                pathOrDescriptor: path,
                cause: Object.assign(new Error(`EPERM: injected fault, chown '${path}'`), {
                  code: "EPERM",
                }),
              }),
            )
          : Effect.sync(() => void faults.chowns.push([path, uid, gid])),
      remove: (path, options) => {
        const code = faults.unlinkErrorCode;
        if (code === undefined) return real.remove(path, options);
        return Effect.fail(
          injected("remove", path, `${code}: injected fault, unlink '${path}'`, {
            code,
            syscall: "unlink",
          }),
        );
      },
    }),
  ),
).pipe(Layer.provide(BunServices.layer));

/** Run `effect` on the file system with the faults. */
const run = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem>): Promise<A> =>
  Effect.runPromise(effect.pipe(Effect.provide(faultyFiles)));

const replace = (target: string, content: string, options?: ReplaceFileOptions) =>
  run(replaceFile(target, content, options));

/** The message of the Node error that a failed `replaceFile` gives. */
const replaceError = async (target: string, content: string): Promise<string> =>
  errorMessage(nodeError(await run(Effect.flip(replaceFile(target, content)))));

const windows = process.platform === "win32";
let sandbox = "";

const withUmask = async <A>(mask: number, body: () => Promise<A>): Promise<A> => {
  const previous = process.umask(mask);
  try {
    return await body();
  } finally {
    process.umask(previous);
  }
};

describe("replaceFile", () => {
  beforeEach(() => {
    sandbox = mkdtempSync(join(tmpdir(), "docks-replace-file-"));
  });

  afterEach(() => {
    faults.interruptWritesUnder = undefined;
    faults.renameErrorCode = undefined;
    faults.unlinkErrorCode = undefined;
    faults.occupyEachWriteWith = undefined;
    faults.writeGate = undefined;
    faults.ownedByAnotherUser = undefined;
    faults.chownDenied = false;
    faults.chowns.length = 0;
    rmSync(sandbox, { recursive: true, force: true });
  });

  it.skipIf(windows)("gives the new file the owner of the replaced file", async () => {
    const file = join(sandbox, "AGENTS.md");
    writeFileSync(file, "old\n");
    faults.ownedByAnotherUser = file;

    await replace(file, "new\n", { mode: 0o600 });

    expect(faults.chowns).toEqual([
      [
        expect.stringMatching(/AGENTS\.md\.[0-9]+\.[0-9a-f]{16}\.tmp$/),
        ANOTHER_USER.uid,
        ANOTHER_USER.gid,
      ],
    ]);
    expect(readFileSync(file, "utf8")).toBe("new\n");
  });

  it.skipIf(windows)(
    "replaces the file when the writer may not set the owner of the replaced file",
    async () => {
      const file = join(sandbox, "AGENTS.md");
      writeFileSync(file, "old\n");
      faults.ownedByAnotherUser = file;
      faults.chownDenied = true;

      await replace(file, "new\n", { mode: 0o600 });

      expect(readFileSync(file, "utf8")).toBe("new\n");
      expect(readdirSync(sandbox)).toEqual(["AGENTS.md"]);
    },
  );

  it.skipIf(windows)("replaces the file a symlink names and keeps the link", async () => {
    const real = join(sandbox, "dotfiles-config.yml");
    const link = join(sandbox, "config.yml");
    writeFileSync(real, "old\n");
    symlinkSync(real, link);

    await replace(link, "new\n");

    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readFileSync(real, "utf8")).toBe("new\n");
    // No temporary sibling is left.
    expect(readdirSync(sandbox).sort()).toEqual(["config.yml", "dotfiles-config.yml"]);
  });

  it.skipIf(windows)("creates the file a dangling symlink names", async () => {
    const real = join(sandbox, "dotfiles-models.yml");
    const link = join(sandbox, "models.yml");
    symlinkSync(real, link);

    await replace(link, "a: 1\n");

    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readFileSync(real, "utf8")).toBe("a: 1\n");
  });

  it.skipIf(windows)("keeps the permission bits of the replaced file", async () => {
    const file = join(sandbox, "settings.json");
    writeFileSync(file, "{}");
    chmodSync(file, 0o600);

    await replace(file, '{"a":1}');

    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, "utf8")).toBe('{"a":1}');
  });

  it.skipIf(windows)("applies the caller's mode over the existing bits", async () => {
    const file = join(sandbox, "models.yml");
    writeFileSync(file, "a: 1\n");
    chmodSync(file, 0o644);

    await replace(file, "a: 2\n", { mode: 0o600 });

    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("creates a missing file", async () => {
    const file = join(sandbox, "new.json");

    await replace(file, "{}");

    expect(readFileSync(file, "utf8")).toBe("{}");
    // No temporary sibling is left.
    expect(readdirSync(sandbox)).toEqual(["new.json"]);
  });

  it("replaces a file when a stale temporary sibling exists", async () => {
    const file = join(sandbox, "settings.json");
    writeFileSync(file, "{}");
    // A directory left at the old fixed temporary name.
    mkdirSync(`${file}.tmp`);

    await replace(file, '{"a":1}');

    expect(readFileSync(file, "utf8")).toBe('{"a":1}');
  });

  it("leaves no temporary sibling when the write fails", async () => {
    const file = join(sandbox, "settings.json");
    writeFileSync(file, '{"a":1}');

    faults.interruptWritesUnder = file;
    expect(await replaceError(file, '{"a":2,"b":3}')).toMatch(/^EIO/);

    expect(readdirSync(sandbox)).toEqual(["settings.json"]);
    expect(readFileSync(file, "utf8")).toBe('{"a":1}');
  });

  it.skipIf(windows)("replaces a symlinked file whose target has a long name", async () => {
    // 250 characters: the name plus `.<pid>.<16 hex>.tmp` exceeds the 255-byte limit.
    const real = join(sandbox, `${"a".repeat(245)}.json`);
    const link = join(sandbox, "settings.json");
    writeFileSync(real, "{}");
    symlinkSync(real, link);

    await replace(link, '{"a":1}');

    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readFileSync(real, "utf8")).toBe('{"a":1}');
    // No temporary sibling is left.
    expect(readdirSync(sandbox).sort()).toEqual([basename(real), "settings.json"].sort());
  });

  it("throws the rename error when the cleanup also fails", async () => {
    const file = join(sandbox, "settings.json");
    writeFileSync(file, '{"a":1}');

    faults.renameErrorCode = "EPERM";
    faults.unlinkErrorCode = "EBUSY";
    expect(await replaceError(file, '{"a":2}')).toMatch(/^EPERM: injected fault, rename /);

    expect(readFileSync(file, "utf8")).toBe('{"a":1}');
  });

  it("leaves no temporary sibling when the rename fails", async () => {
    // A directory at the target path makes the rename fail.
    const file = join(sandbox, "settings.json");
    mkdirSync(file);

    expect(await replaceError(file, '{"a":1}')).not.toBe("");

    expect(readdirSync(sandbox)).toEqual(["settings.json"]);
    expect(statSync(file).isDirectory()).toBe(true);
  });

  it.skipIf(windows)(
    "applies the mode of the caller past the umask and gives a new file without a mode the umask default",
    async () => {
      const shared = join(sandbox, "shared.yml");
      const created = join(sandbox, "new.json");

      await withUmask(0o022, async () => {
        await replace(shared, "a: 1\n", { mode: 0o666 });
        await replace(created, "{}");
      });

      expect(statSync(shared).mode & 0o777).toBe(0o666);
      expect(statSync(created).mode & 0o777).toBe(0o644);
    },
  );

  it("fails with the PlatformError of the exclusive create and keeps the file of another writer at its temporary name", async () => {
    const file = join(sandbox, "settings.json");
    writeFileSync(file, '{"a":1}');
    faults.occupyEachWriteWith = "another writer";

    const exit = await run(Effect.exit(replaceFile(file, '{"a":2}')));

    const reason = Exit.isFailure(exit) ? exit.cause.reasons.find(Cause.isFailReason) : undefined;
    expect(reason?.error).toBeInstanceOf(PlatformError);
    expect(reason === undefined ? undefined : nodeError(reason.error)).toMatchObject({
      code: "EEXIST",
    });
    const temporaries = readdirSync(sandbox).filter((entry) => entry !== "settings.json");
    expect(temporaries).toHaveLength(1);
    expect(readFileSync(join(sandbox, ...temporaries), "utf8")).toBe("another writer");
    expect(readFileSync(file, "utf8")).toBe('{"a":1}');
  });

  it("gives each of two overlapping writes of a target its own temporary file", async () => {
    const file = join(sandbox, "settings.json");
    writeFileSync(file, '{"a":1}');
    const gate = { started: Deferred.makeUnsafe<void>(), open: Deferred.makeUnsafe<void>() };
    faults.writeGate = gate;

    const first = run(replaceFile(file, '{"a":2}'));
    await Effect.runPromise(Deferred.await(gate.started));
    try {
      const second = await run(Effect.exit(replaceFile(file, '{"a":3}')));

      expect(Exit.isSuccess(second)).toBe(true);
      expect(readFileSync(file, "utf8")).toBe('{"a":3}');
    } finally {
      await Effect.runPromise(Deferred.succeed(gate.open, undefined));
      await first;
    }

    expect(readFileSync(file, "utf8")).toBe('{"a":2}');
    expect(readdirSync(sandbox)).toEqual(["settings.json"]);
  });

  it.skipIf(windows)(
    "fails at lstat or realPath on createOnly ENOTDIR instead of reaching temporary file open",
    async () => {
      const blocker = join(sandbox, "blocker");
      writeFileSync(blocker, "x\n");
      const underFile = join(blocker, "config.yml");
      const link = join(sandbox, "config.yml");
      symlinkSync(underFile, link);

      const writeFileCalls: Array<string> = [];
      const spyFiles = Layer.unwrap(
        Effect.map(FileSystem.FileSystem, (real) =>
          FileSystem.layerNoop({
            ...real,
            writeFile: (path, data, options) => {
              writeFileCalls.push(path);
              return real.writeFile(path, data, options);
            },
          }),
        ),
      ).pipe(Layer.provide(BunServices.layer));

      const directError = await Effect.runPromise(
        Effect.flip(replaceFile(underFile, "a: 1\n", { createOnly: true })).pipe(
          Effect.provide(spyFiles),
        ),
      );
      expect(directError).toBeInstanceOf(PlatformError);
      expect(directError.reason).toMatchObject({
        _tag: "BadResource",
        method: "lstat",
        pathOrDescriptor: underFile,
      });
      expect(errnoCode(nodeError(directError))).toBe("ENOTDIR");

      const linkError = await Effect.runPromise(
        Effect.flip(replaceFile(link, "a: 1\n", { createOnly: true })).pipe(
          Effect.provide(spyFiles),
        ),
      );
      expect(linkError).toBeInstanceOf(PlatformError);
      expect(linkError.reason).toMatchObject({
        _tag: "BadResource",
        method: "realPath",
        pathOrDescriptor: link,
      });
      expect(errnoCode(nodeError(linkError))).toBe("ENOTDIR");

      expect(writeFileCalls).toEqual([]);
    },
  );
});

/**
 * D-F: a write that a killed process left keeps its temporary sibling. The
 * next write of the same target removes that sibling when its writer exited.
 * Long name: `<target>.<pid>.<16 hex>.tmp`. Short name, when the long name
 * passes 255 bytes: `.<tag>.<pid>.<16 hex>.tmp`, where `tag` is the first 16
 * hex of sha256(basename(target)). `replaceFile` removes them after a
 * successful rename.
 */
describe("replaceFile temporary files of a killed write", () => {
  const liveProcesses: Array<ChildProcess> = [];

  beforeEach(() => {
    sandbox = mkdtempSync(join(tmpdir(), "docks-replace-file-stale-"));
  });

  afterEach(() => {
    faults.renameErrorCode = undefined;
    faults.unlinkErrorCode = undefined;
    for (const child of liveProcesses.splice(0)) child.kill();
    rmSync(sandbox, { recursive: true, force: true });
  });

  /** The PID of a process that ran and exited, so `process.kill(pid, 0)` throws ESRCH. */
  function exitedPid(): number {
    const { pid } = spawnSync(process.execPath, ["-e", ""]);
    if (pid === undefined || pid < 1) throw new Error("the exited child gave no PID");
    return pid;
  }

  /** The PID of another process that waits on its open stdin until the test ends. */
  function livePid(): number {
    const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], {
      stdio: ["pipe", "ignore", "ignore"],
    });
    liveProcesses.push(child);
    if (child.pid === undefined) throw new Error("the live child gave no PID");
    return child.pid;
  }

  const unique = (): string => randomBytes(8).toString("hex");
  /** The first 16 hex of sha256 of the target's base name. */
  const nameTag = (name: string): string =>
    createHash("sha256").update(name).digest("hex").slice(0, 16);
  /** Writes a regular file at `name` in the sandbox and returns `name`. */
  function leftover(name: string): string {
    writeFileSync(join(sandbox, name), "partial");
    return name;
  }

  it("removes the temporary file of a dead writer after a changed write", async () => {
    const file = join(sandbox, "settings.json");
    writeFileSync(file, "{}");
    leftover(`settings.json.${exitedPid()}.${unique()}.tmp`);

    await replace(file, '{"a":1}');

    expect(readFileSync(file, "utf8")).toBe('{"a":1}');
    expect(readdirSync(sandbox)).toEqual(["settings.json"]);
  });

  it("replaces the file when the temporary file of a dead writer cannot be removed", async () => {
    const file = join(sandbox, "settings.json");
    writeFileSync(file, "{}");
    const stale = leftover(`settings.json.${exitedPid()}.${unique()}.tmp`);
    faults.unlinkErrorCode = "EBUSY";

    const exit = await run(Effect.exit(replaceFile(file, '{"a":1}')));

    expect(Exit.isSuccess(exit)).toBe(true);
    expect(readFileSync(file, "utf8")).toBe('{"a":1}');
    expect(readdirSync(sandbox).sort()).toEqual(["settings.json", stale].sort());
  });

  // A 250-byte name in the temporary folder can pass the Windows MAX_PATH limit.
  it.skipIf(windows)("removes the short-named temporary file of a dead writer", async () => {
    const name = `${"a".repeat(245)}.json`;
    const file = join(sandbox, name);
    writeFileSync(file, "{}");
    leftover(`.${nameTag(name)}.${exitedPid()}.${unique()}.tmp`);

    await replace(file, '{"a":1}');

    expect(readFileSync(file, "utf8")).toBe('{"a":1}');
    expect(readdirSync(sandbox)).toEqual([name]);
  });

  it.skipIf(windows)("puts the PID in the short temporary name", async () => {
    const name = `${"a".repeat(245)}.json`;
    const file = join(sandbox, name);
    writeFileSync(file, "{}");
    // A failed rename and a failed cleanup keep the temporary file, as a killed write does.
    faults.renameErrorCode = "EPERM";
    faults.unlinkErrorCode = "EBUSY";

    expect(await replaceError(file, '{"a":1}')).toMatch(/^EPERM: injected fault, rename /);

    const temporaries = readdirSync(sandbox).filter((entry) => entry !== name);
    expect(temporaries).toHaveLength(1);
    expect(temporaries[0]).toMatch(
      new RegExp(`^\\.${nameTag(name)}\\.${process.pid}\\.[0-9a-f]{16}\\.tmp$`),
    );
  });

  it("keeps the temporary file of a live writer", async () => {
    const file = join(sandbox, "settings.json");
    writeFileSync(file, "{}");
    const kept = [
      leftover(`settings.json.${process.pid}.${unique()}.tmp`),
      leftover(`settings.json.${livePid()}.${unique()}.tmp`),
    ];
    leftover(`settings.json.${exitedPid()}.${unique()}.tmp`);

    await replace(file, '{"a":1}');

    expect(readdirSync(sandbox).sort()).toEqual(["settings.json", ...kept].sort());
  });

  it("keeps the temporary file of another target", async () => {
    const file = join(sandbox, "settings.json");
    writeFileSync(file, "{}");
    const dead = exitedPid();
    const kept = [
      leftover(`config.json.${dead}.${unique()}.tmp`),
      // The name parses from the right, so its target is `settings.json.bak`.
      leftover(`settings.json.bak.${dead}.${unique()}.tmp`),
      leftover(`.${nameTag("config.json")}.${dead}.${unique()}.tmp`),
    ];
    leftover(`settings.json.${dead}.${unique()}.tmp`);

    await replace(file, '{"a":1}');

    expect(readdirSync(sandbox).sort()).toEqual(["settings.json", ...kept].sort());
  });

  it("keeps a directory or a symlink at the temporary name of a dead writer", async () => {
    const file = join(sandbox, "settings.json");
    writeFileSync(file, "{}");
    const dead = exitedPid();
    const directory = `settings.json.${dead}.${unique()}.tmp`;
    mkdirSync(join(sandbox, directory));
    writeFileSync(join(sandbox, directory, "inside"), "keep");
    const kept = [directory];
    if (!windows) {
      const link = `settings.json.${dead}.${unique()}.tmp`;
      writeFileSync(join(sandbox, "link-target"), "keep");
      symlinkSync(join(sandbox, "link-target"), join(sandbox, link));
      kept.push(link, "link-target");
    }
    leftover(`settings.json.${dead}.${unique()}.tmp`);

    await replace(file, '{"a":1}');

    expect(readdirSync(sandbox).sort()).toEqual(["settings.json", ...kept].sort());
    expect(readFileSync(join(sandbox, directory, "inside"), "utf8")).toBe("keep");
  });

  it("keeps a file whose name only looks like a temporary name", async () => {
    const file = join(sandbox, "settings.json");
    writeFileSync(file, "{}");
    const dead = exitedPid();
    const hex = unique();
    const kept = [
      leftover(`settings.json.${dead}.${hex}.tmp.bak`),
      leftover(`settings.json.${dead}.${hex.slice(1)}.tmp`),
      leftover(`settings.json.${dead}.${"g".repeat(16)}.tmp`),
      leftover(`settings.json.0.${hex}.tmp`),
      leftover(`settings.json.0${dead}.${hex}.tmp`),
      leftover(`settings.json.x${dead}.${hex}.tmp`),
      leftover(`settings.json.${hex}.tmp`),
      leftover(`settings.json${dead}.${hex}.tmp`),
      // The short name of the previous kit: no tag and no PID.
      leftover(`.${hex}.tmp`),
    ];
    leftover(`settings.json.${dead}.${unique()}.tmp`);

    await replace(file, '{"a":1}');

    expect(readdirSync(sandbox).sort()).toEqual(["settings.json", ...kept].sort());
  });

  it("defers stale temporary cleanup when sweepStaleTemporaries is false and sweeps once per folder", async () => {
    const first = join(sandbox, "a.json");
    const second = join(sandbox, "b.json");
    writeFileSync(first, "{}");
    writeFileSync(second, "{}");
    const dead = exitedPid();
    const alive = livePid();
    const staleA = leftover(`a.json.${dead}.${unique()}.tmp`);
    const staleB = leftover(`b.json.${dead}.${unique()}.tmp`);
    const staleShortA = leftover(`.${nameTag("a.json")}.${dead}.${unique()}.tmp`);
    const keptOther = leftover(`other.json.${dead}.${unique()}.tmp`);
    const keptLive = leftover(`a.json.${alive}.${unique()}.tmp`);
    const keptSelf = leftover(`a.json.${process.pid}.${unique()}.tmp`);
    const keptDir = `a.json.${dead}.${unique()}.tmp`;
    mkdirSync(join(sandbox, keptDir));

    await replace(first, '{"a":1}', { sweepStaleTemporaries: false });
    await replace(second, '{"b":2}', { sweepStaleTemporaries: false });

    expect(readdirSync(sandbox)).toContain(staleA);
    expect(readdirSync(sandbox)).toContain(staleB);
    expect(readdirSync(sandbox)).toContain(staleShortA);

    let readDirCalls = 0;
    const counting = Layer.unwrap(
      Effect.map(FileSystem.FileSystem, (real) =>
        FileSystem.layerNoop({
          ...real,
          readDirectory: (path, options) => {
            if (path === sandbox) readDirCalls += 1;
            return real.readDirectory(path, options);
          },
        }),
      ),
    ).pipe(Layer.provide(BunServices.layer));

    await Effect.runPromise(
      sweepStaleTemporariesForFiles([first, second]).pipe(Effect.provide(counting)),
    );

    expect(readDirCalls).toBe(1);
    expect(readdirSync(sandbox).sort()).toEqual(
      ["a.json", "b.json", keptDir, keptLive, keptOther, keptSelf].sort(),
    );
  });
});

describe("replaceFile under an interrupt", () => {
  beforeEach(() => {
    sandbox = mkdtempSync(join(tmpdir(), "docks-replace-file-interrupt-"));
  });

  afterEach(() => {
    faults.writeGate = undefined;
    rmSync(sandbox, { recursive: true, force: true });
  });

  it("leaves the old or the new content and no temporary file after an interrupt during the replace", async () => {
    const file = join(sandbox, "settings.json");
    writeFileSync(file, '{"a":1}');
    const gate = { started: Deferred.makeUnsafe<void>(), open: Deferred.makeUnsafe<void>() };
    faults.writeGate = gate;

    const fiber = Effect.runFork(replaceFile(file, '{"a":2}').pipe(Effect.provide(faultyFiles)));
    await Effect.runPromise(Deferred.await(gate.started));
    const interrupted = Effect.runPromise(Fiber.interrupt(fiber));
    await Effect.runPromise(Deferred.succeed(gate.open, undefined));
    await interrupted;

    expect(['{"a":1}', '{"a":2}']).toContain(readFileSync(file, "utf8"));
    expect(readdirSync(sandbox)).toEqual(["settings.json"]);
  });
});
