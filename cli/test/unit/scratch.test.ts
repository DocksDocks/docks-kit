import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { join, sep } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Deferred, Effect, Fiber, FileSystem, Option } from "effect";
import { Command } from "effect/cli";
import { afterEach, describe, expect, it, vi } from "vitest";

import { scratchCommand } from "../../src/commands/scratch";
import {
  allowedRemovalRoots,
  createScratchDir,
  removeTemporaryPath,
  removeTemporaryPaths,
  scratchRoot,
  type RemovalOutcome,
} from "../../src/scratch/scratch";
import { BUN_RUNTIME, cliEntry } from "../lib/cliEntry";
import { childEnv } from "../lib/goldenResources";
import { SPAWN_TIMEOUT_MS } from "../lib/spawnTimeout";

/** Run `effect` on the real file system. */
const run = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem>): Promise<A> =>
  Effect.runPromise(effect.pipe(Effect.provide(BunServices.layer)));

const sandboxes: Array<string> = [];

/** A sandbox with a scratch root, a temporary root, an outside directory, and a home. */
async function sandbox() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "scratch-test-")));
  sandboxes.push(base);
  const layout = {
    base,
    scratch: join(base, "scratch"),
    tmp: join(base, "tmp"),
    outside: join(base, "outside"),
    home: join(base, "home"),
  };
  // A root that group or others can write is not trusted, so the mode must not
  // depend on the umask of the test run.
  for (const directory of [layout.scratch, layout.tmp, layout.outside, layout.home]) {
    mkdirSync(directory);
    chmodSync(directory, 0o755);
  }
  const roots = await run(
    allowedRemovalRoots({
      home: layout.home,
      scratch: layout.scratch,
      tmp: layout.tmp,
      platform: "win32",
    }),
  );
  return { ...layout, roots };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const base of sandboxes.splice(0)) rmSync(base, { recursive: true, force: true });
});

describe("createScratchDir", () => {
  it("creates a private labelled directory inside the root", async () => {
    const { scratch } = await sandbox();
    const created = await run(createScratchDir(scratch, "eval"));
    expect(created.startsWith(join(scratch, "eval-"))).toBe(true);
    expect(statSync(created).isDirectory()).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(created).mode & 0o777).toBe(0o700);
      expect(statSync(scratch).mode & 0o777).toBe(0o700);
    }
  });

  it.each(["a", "0", "build.v2_x-y", "a".repeat(64)])("accepts the label %j", async (label) => {
    const { scratch } = await sandbox();
    expect(statSync(await run(createScratchDir(scratch, label))).isDirectory()).toBe(true);
  });

  it.each(["", "../x", "a/b", ".hidden", "-flag", "_x", "a b", "a\n", "é", "a".repeat(65)])(
    "rejects the label %j",
    async (label) => {
      const { scratch } = await sandbox();
      expect(await run(Effect.flip(createScratchDir(scratch, label)))).toMatchObject({
        _tag: "ScratchLabelInvalid",
        message: "label must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$",
      });
    },
  );
});

describe("removeTemporaryPath", () => {
  it("removes a nested tree inside a root", async () => {
    const { scratch, roots, home } = await sandbox();
    const tree = join(scratch, "eval-1");
    mkdirSync(join(tree, "a", "b"), { recursive: true });
    expect(await run(removeTemporaryPath(tree, roots, home))).toEqual({
      kind: "removed",
      path: tree,
    });
    expect(existsSync(tree)).toBe(false);
  });

  it("refuses a root itself, a path outside the roots, and a missing path", async () => {
    const { scratch, tmp, outside, roots, home } = await sandbox();
    const outsideReason =
      "is outside the scratch root, the system temporary directory, and /var/tmp";
    expect(await run(removeTemporaryPath(scratch, roots, home))).toMatchObject({
      reason: outsideReason,
    });
    expect(await run(removeTemporaryPath(tmp, roots, home))).toMatchObject({
      reason: outsideReason,
    });
    expect(await run(removeTemporaryPath(outside, roots, home))).toMatchObject({
      reason: outsideReason,
    });
    expect(await run(removeTemporaryPath(join(scratch, "missing"), roots, home))).toMatchObject({
      kind: "refused",
      reason: "does not exist",
    });
    expect(existsSync(scratch) && existsSync(tmp) && existsSync(outside)).toBe(true);
  });

  it("drops a root that contains the home directory", async () => {
    const { scratch, tmp } = await sandbox();
    const home = join(tmp, "home");
    mkdirSync(join(home, "work"), { recursive: true });
    const roots = await run(allowedRemovalRoots({ home, scratch, tmp, platform: "win32" }));
    expect(roots).toEqual([scratch]);
    expect(await run(removeTemporaryPath(join(home, "work"), roots, home))).toMatchObject({
      kind: "refused",
    });
    expect(existsSync(join(home, "work"))).toBe(true);
  });

  it.skipIf(process.platform === "win32")("refuses a symbolic link and a link escape", async () => {
    const { scratch, outside, roots, home } = await sandbox();
    const link = join(scratch, "escape");
    symlinkSync(outside, link);
    expect(await run(removeTemporaryPath(link, roots, home))).toMatchObject({
      kind: "refused",
      reason: "is a symbolic link",
    });
    expect(await run(removeTemporaryPath(`${link}/`, roots, home))).toMatchObject({
      kind: "refused",
      reason: "is a symbolic link",
    });
    mkdirSync(join(outside, "child"));
    expect(await run(removeTemporaryPath(join(link, "child"), roots, home))).toMatchObject({
      kind: "refused",
    });
    expect(existsSync(join(outside, "child"))).toBe(true);
  });

  it.skipIf(process.platform === "win32")(
    "refuses a trailing-separator link whose target is inside a root",
    async () => {
      const { scratch, roots, home } = await sandbox();
      const real = join(scratch, "real");
      mkdirSync(join(real, "data"), { recursive: true });
      symlinkSync(real, join(scratch, "alias"));
      expect(
        await run(removeTemporaryPath(`${join(scratch, "alias")}//`, roots, home)),
      ).toMatchObject({
        kind: "refused",
        reason: "is a symbolic link",
      });
      expect(existsSync(join(real, "data"))).toBe(true);
    },
  );

  it("refuses a root that lies inside another root", async () => {
    const { scratch, tmp, home } = await sandbox();
    const inner = join(scratch, "inner-tmp");
    mkdirSync(inner);
    chmodSync(inner, 0o755);
    const roots = await run(allowedRemovalRoots({ home, scratch, tmp: inner, platform: "win32" }));
    expect(roots).toEqual([scratch, inner]);
    expect(await run(removeTemporaryPath(inner, roots, home))).toMatchObject({ kind: "refused" });
    expect(existsSync(inner)).toBe(true);
    expect(existsSync(tmp)).toBe(true);
  });

  it.skipIf(process.platform === "win32")(
    "refuses a target below a directory that others can write without the sticky bit",
    async () => {
      const { scratch, roots, home } = await sandbox();
      const shared = join(scratch, "shared");
      mkdirSync(join(shared, "mine"), { recursive: true });
      chmodSync(shared, 0o777);
      expect(await run(removeTemporaryPath(join(shared, "mine"), roots, home))).toEqual({
        kind: "refused",
        path: join(shared, "mine"),
        reason: `has a parent directory that another user can change: ${shared}`,
      });
      expect(existsSync(join(shared, "mine"))).toBe(true);

      // A sticky directory protects an entry that the user owns.
      chmodSync(shared, 0o1777);
      expect(await run(removeTemporaryPath(join(shared, "mine"), roots, home))).toMatchObject({
        kind: "removed",
      });
    },
  );

  it.skipIf(process.platform === "win32")(
    "drops a root that others can write without the sticky bit",
    async () => {
      const { scratch, tmp, home } = await sandbox();
      chmodSync(tmp, 0o777);
      expect(await run(allowedRemovalRoots({ home, scratch, tmp, platform: "win32" }))).toEqual([
        scratch,
      ]);
      chmodSync(tmp, 0o1777);
      expect(await run(allowedRemovalRoots({ home, scratch, tmp, platform: "win32" }))).toEqual([
        scratch,
        tmp,
      ]);
    },
  );
});

describe("docks-kit scratch", () => {
  it(
    "makes a folder under the scratch root with scratch new and deletes it with scratch remove",
    async () => {
      const { home } = await sandbox();
      const env = childEnv({ HOME: home, USERPROFILE: home });
      const cli = (args: ReadonlyArray<string>) =>
        spawnSync(BUN_RUNTIME, [cliEntry(), "scratch", ...args], {
          cwd: home,
          encoding: "utf8",
          env,
        });

      const created = cli(["new", "spawned"]);
      expect(created.status, created.stderr).toBe(0);
      const folder = created.stdout.trim();
      expect(folder.startsWith(join(realpathSync(scratchRoot(home)), "spawned-"))).toBe(true);
      expect(statSync(folder).isDirectory()).toBe(true);

      const removed = cli(["remove", folder]);
      expect(removed.status, removed.stderr).toBe(0);
      expect(removed.stdout).toBe(`removed ${folder}\n`);
      expect(existsSync(folder)).toBe(false);
    },
    SPAWN_TIMEOUT_MS,
  );
});

describe("removeTemporaryPaths", () => {
  it("removes multiple disjoint entries and preserves deterministic operand order with mixed refusals", async () => {
    const { scratch, outside, roots, home } = await sandbox();
    const first = join(scratch, "batch-1");
    const second = join(scratch, "batch-2");
    const missing = join(scratch, "batch-missing");
    mkdirSync(join(first, "nested"), { recursive: true });
    writeFileSync(join(first, "nested", "a.txt"), "a\n");
    mkdirSync(second, { recursive: true });

    const outcomes = await run(
      removeTemporaryPaths([first, outside, second, missing], roots, home),
    );

    expect(outcomes).toEqual([
      { kind: "removed", path: first },
      {
        kind: "refused",
        path: outside,
        reason: "is outside the scratch root, the system temporary directory, and /var/tmp",
      },
      { kind: "removed", path: second },
      { kind: "refused", path: missing, reason: "does not exist" },
    ]);
    expect(existsSync(first)).toBe(false);
    expect(existsSync(second)).toBe(false);
    expect(existsSync(outside)).toBe(true);
  });

  it("serializes overlapping operands even when sibling names sort between parent and child", async () => {
    const { scratch, roots, home } = await sandbox();
    const parent = join(scratch, "item");
    const child = join(parent, "child");
    const sibling = join(scratch, "item-sibling");
    mkdirSync(child, { recursive: true });
    mkdirSync(sibling, { recursive: true });

    const outcomes = await run(removeTemporaryPaths([parent, sibling, child], roots, home));

    expect(outcomes).toEqual([
      { kind: "removed", path: parent },
      { kind: "removed", path: sibling },
      { kind: "refused", path: child, reason: "does not exist" },
    ]);
    expect(existsSync(parent)).toBe(false);
    expect(existsSync(sibling)).toBe(false);
  });

  it("refuses cross-device targets, other-user targets, and late symlink swaps via pre-removal lstat", async () => {
    const { scratch, roots, home } = await sandbox();
    const crossDev = join(scratch, "cross-dev");
    const otherUser = join(scratch, "other-user");
    const swapped = join(scratch, "swapped");
    mkdirSync(crossDev);
    mkdirSync(otherUser);
    mkdirSync(swapped);
    let swappedCalls = 0;

    const outcomes = await run(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        return yield* removeTemporaryPaths([crossDev, otherUser, swapped], roots, home).pipe(
          Effect.provideService(
            FileSystem.FileSystem,
            FileSystem.FileSystem.of({
              ...fs,
              lstat: (path) =>
                fs.lstat(path).pipe(
                  Effect.map((info) => {
                    if (path === crossDev) return { ...info, dev: info.dev + 1n };
                    if (path === otherUser) {
                      const uid = Option.getOrElse(info.uid, () => 0);
                      return { ...info, uid: Option.some(uid + 1) };
                    }
                    if (path === swapped) {
                      swappedCalls += 1;
                      if (swappedCalls >= 2) return { ...info, type: "SymbolicLink" as const };
                    }
                    return info;
                  }),
                ),
            }),
          ),
        );
      }),
    );

    expect(outcomes[0]).toEqual({
      kind: "refused",
      path: crossDev,
      reason: "is on another filesystem",
    });
    if (process.getuid !== undefined) {
      expect(outcomes[1]).toEqual({
        kind: "refused",
        path: otherUser,
        reason: "is owned by another user",
      });
    }
    expect(outcomes[2]).toEqual({
      kind: "refused",
      path: swapped,
      reason: "is a symbolic link",
    });
    expect(existsSync(crossDev)).toBe(true);
    expect(existsSync(swapped)).toBe(true);
  });

  it.skipIf(process.platform === "win32")(
    "revalidates root trust metadata per removal while avoiding double-lstat on sticky parents",
    async () => {
      const { scratch, roots, home } = await sandbox();
      const sticky = join(scratch, "sticky");
      const first = join(sticky, "one");
      const second = join(sticky, "two");
      mkdirSync(first, { recursive: true });
      mkdirSync(second, { recursive: true });
      chmodSync(sticky, 0o1777);
      const counts = new Map<string, number>();

      const outcomes = await run(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          return yield* removeTemporaryPaths([first, second], roots, home).pipe(
            Effect.provideService(
              FileSystem.FileSystem,
              FileSystem.FileSystem.of({
                ...fs,
                lstat: (path) => {
                  counts.set(path, (counts.get(path) ?? 0) + 1);
                  return fs.lstat(path);
                },
              }),
            ),
          );
        }),
      );

      expect(outcomes).toEqual([
        { kind: "removed", path: first },
        { kind: "removed", path: second },
      ]);
      expect(counts.get(scratch)).toBe(2);
      expect(counts.get(sticky)).toBe(2);
    },
  );

  it.skipIf(process.platform === "win32")(
    "refuses subsequent removals in a batch when a root flips to non-sticky 0777 mid-batch",
    async () => {
      const { scratch, roots, home } = await sandbox();
      const first = join(scratch, "first");
      const second = join(scratch, "second");
      mkdirSync(first);
      mkdirSync(second);
      const rootFlipped = Deferred.makeUnsafe<void>();

      const outcomes = await run(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          return yield* removeTemporaryPaths([first, second], roots, home).pipe(
            Effect.provideService(
              FileSystem.FileSystem,
              FileSystem.FileSystem.of({
                ...fs,
                lstat: (path) =>
                  path === second
                    ? Deferred.await(rootFlipped).pipe(Effect.andThen(fs.lstat(path)))
                    : fs.lstat(path),
                remove: (path, options) =>
                  fs
                    .remove(path, options)
                    .pipe(
                      Effect.tap(() =>
                        path === first
                          ? Effect.sync(() => chmodSync(scratch, 0o777)).pipe(
                              Effect.andThen(Deferred.succeed(rootFlipped, undefined)),
                            )
                          : Effect.void,
                      ),
                    ),
              }),
            ),
          );
        }),
      );

      expect(outcomes).toEqual([
        { kind: "removed", path: first },
        {
          kind: "refused",
          path: second,
          reason: `has a parent directory that another user can change: ${scratch}`,
        },
      ]);
      expect(existsSync(first)).toBe(false);
      expect(existsSync(second)).toBe(true);
    },
  );

  it.skipIf(process.platform === "win32")(
    "refuses an operand swapped into a symlink pointing to an in-root destination mid-resolution",
    async () => {
      const { scratch, roots, home } = await sandbox();
      const operand = join(scratch, "operand");
      const victim = join(scratch, "victim");
      mkdirSync(operand);
      mkdirSync(victim);
      let swapped = false;

      const outcome = await run(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          return yield* removeTemporaryPath(operand, roots, home).pipe(
            Effect.provideService(
              FileSystem.FileSystem,
              FileSystem.FileSystem.of({
                ...fs,
                realPath: (path) => {
                  if (path === operand && !swapped) {
                    swapped = true;
                    rmSync(operand, { recursive: true, force: true });
                    symlinkSync(victim, operand);
                  }
                  return fs.realPath(path);
                },
              }),
            ),
          );
        }),
      );

      expect(outcome).toEqual({
        kind: "refused",
        path: operand,
        reason: "is a symbolic link",
      });
      expect(existsSync(victim)).toBe(true);
    },
  );

  it.skipIf(process.platform === "win32")(
    "serializes canonical symlink overlaps and ..child descendants while removing ..child directly",
    async () => {
      const { base, scratch, roots, home } = await sandbox();
      const rootAlias = join(base, "scratch-alias");
      symlinkSync(scratch, rootAlias);

      const measureMaxInFlight = async (operands: ReadonlyArray<string>) => {
        let inFlight = 0;
        let maxInFlight = 0;
        const outcomes = await run(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            return yield* removeTemporaryPaths(operands, roots, home).pipe(
              Effect.provideService(
                FileSystem.FileSystem,
                FileSystem.FileSystem.of({
                  ...fs,
                  remove: (path, options) =>
                    Effect.acquireUseRelease(
                      Effect.sync(() => {
                        inFlight += 1;
                        if (inFlight > maxInFlight) maxInFlight = inFlight;
                      }),
                      () => Effect.yieldNow.pipe(Effect.andThen(fs.remove(path, options))),
                      () =>
                        Effect.sync(() => {
                          inFlight -= 1;
                        }),
                    ),
                }),
              ),
            );
          }),
        );
        return { outcomes, maxInFlight };
      };

      const realDir = join(scratch, "real");
      mkdirSync(realDir);
      const aliasedPair = await measureMaxInFlight([join(rootAlias, "real"), realDir]);
      expect(aliasedPair.maxInFlight).toBe(1);
      expect(aliasedPair.outcomes).toEqual([
        { kind: "removed", path: realDir },
        { kind: "refused", path: realDir, reason: "does not exist" },
      ]);

      const parent = join(scratch, "item");
      const child = join(parent, "child");
      mkdirSync(child, { recursive: true });
      const symlinkedNest = await measureMaxInFlight([parent, join(rootAlias, "item", "child")]);
      expect(symlinkedNest.maxInFlight).toBe(1);
      expect(symlinkedNest.outcomes).toEqual([
        { kind: "removed", path: parent },
        { kind: "refused", path: join(rootAlias, "item", "child"), reason: "does not exist" },
      ]);

      const dotParent = join(scratch, "dot-parent");
      const dotChild = join(dotParent, "..child");
      mkdirSync(dotChild, { recursive: true });
      const dotNest = await measureMaxInFlight([dotParent, dotChild]);
      expect(dotNest.maxInFlight).toBe(1);
      expect(dotNest.outcomes).toEqual([
        { kind: "removed", path: dotParent },
        { kind: "refused", path: dotChild, reason: "does not exist" },
      ]);

      const directDot = join(scratch, "..child");
      mkdirSync(directDot);
      expect(await run(removeTemporaryPath(directDot, roots, home))).toEqual({
        kind: "removed",
        path: directDot,
      });
      expect(existsSync(directDot)).toBe(false);

      const existing = join(scratch, "existing");
      const missing = join(scratch, "missing-entry");
      mkdirSync(existing);
      const withMissing = await measureMaxInFlight([existing, missing]);
      expect(withMissing.maxInFlight).toBe(1);
      expect(withMissing.outcomes).toEqual([
        { kind: "removed", path: existing },
        { kind: "refused", path: missing, reason: "does not exist" },
      ]);

      const dirA = join(scratch, "dir-a");
      const dirB = join(scratch, "dir-b");
      mkdirSync(dirA);
      mkdirSync(dirB);
      const targetBFile = join(dirB, "file.txt");
      writeFileSync(targetBFile, "keep\n");
      symlinkSync(dirB, join(dirA, "link"));
      const linkedPath = join(dirA, "link", "file.txt");
      const lexicalSymlinkAlias = await measureMaxInFlight([dirA, linkedPath]);
      expect(lexicalSymlinkAlias.maxInFlight).toBe(1);
      expect(lexicalSymlinkAlias.outcomes).toEqual([
        { kind: "removed", path: dirA },
        { kind: "refused", path: linkedPath, reason: "does not exist" },
      ]);
      expect(existsSync(dirA)).toBe(false);
      expect(existsSync(targetBFile)).toBe(true);

      const dirA2 = join(scratch, "dir-a2");
      const dirB2 = join(scratch, "dir-b2");
      mkdirSync(dirA2);
      mkdirSync(dirB2);
      const targetB2File = join(dirB2, "file.txt");
      writeFileSync(targetB2File, "keep\n");
      symlinkSync(dirB2, join(dirA2, "link"));
      const realLinkedPath = join(dirA2, "link", "file.txt");
      const rootAliasedSymlink = await measureMaxInFlight([
        join(rootAlias, "dir-a2"),
        realLinkedPath,
      ]);
      expect(rootAliasedSymlink.maxInFlight).toBe(1);
      expect(rootAliasedSymlink.outcomes).toEqual([
        { kind: "removed", path: dirA2 },
        { kind: "refused", path: realLinkedPath, reason: "does not exist" },
      ]);
      expect(existsSync(dirA2)).toBe(false);
      expect(existsSync(targetB2File)).toBe(true);

      const measureConcurrentBatch = async (operands: ReadonlyArray<string>) => {
        let inFlight = 0;
        let maxInFlight = 0;
        const twoInFlight = Deferred.makeUnsafe<void>();
        const outcomes = await run(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            return yield* removeTemporaryPaths(operands, roots, home).pipe(
              Effect.provideService(
                FileSystem.FileSystem,
                FileSystem.FileSystem.of({
                  ...fs,
                  remove: (path, options) =>
                    Effect.acquireUseRelease(
                      Effect.sync(() => {
                        inFlight += 1;
                        if (inFlight > maxInFlight) maxInFlight = inFlight;
                        if (inFlight >= 2) Deferred.doneUnsafe(twoInFlight, Effect.void);
                      }),
                      () =>
                        Effect.race(Deferred.await(twoInFlight), Effect.sleep("500 millis")).pipe(
                          Effect.andThen(fs.remove(path, options)),
                        ),
                      () =>
                        Effect.sync(() => {
                          inFlight -= 1;
                        }),
                    ),
                }),
              ),
            );
          }),
        );
        return { outcomes, maxInFlight };
      };

      const disjointOne = join(scratch, "disjoint-1");
      const disjointTwo = join(scratch, "disjoint-2");
      mkdirSync(disjointOne);
      mkdirSync(disjointTwo);
      const disjointDirect = await measureConcurrentBatch([disjointOne, disjointTwo]);
      expect(disjointDirect.maxInFlight).toBeGreaterThan(1);
      expect(disjointDirect.outcomes).toEqual([
        { kind: "removed", path: disjointOne },
        { kind: "removed", path: disjointTwo },
      ]);

      const aliasedOne = join(scratch, "aliased-1");
      const aliasedTwo = join(scratch, "aliased-2");
      mkdirSync(aliasedOne);
      mkdirSync(aliasedTwo);
      const disjointViaRootAlias = await measureConcurrentBatch([
        join(rootAlias, "aliased-1"),
        join(rootAlias, "aliased-2"),
      ]);
      expect(disjointViaRootAlias.maxInFlight).toBeGreaterThan(1);
      expect(disjointViaRootAlias.outcomes).toEqual([
        { kind: "removed", path: aliasedOne },
        { kind: "removed", path: aliasedTwo },
      ]);
    },
  );

  it.skipIf(process.platform === "win32")(
    "serializes parent-segment traversals and multi-hop or cross-root symlink ancestor chains",
    async () => {
      const { base, scratch, tmp, outside, roots, home } = await sandbox();
      const rootAlias = join(base, "scratch-alias");
      symlinkSync(scratch, rootAlias);

      const measureMaxInFlight = async (operands: ReadonlyArray<string>) => {
        let inFlight = 0;
        let maxInFlight = 0;
        const outcomes = await run(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            return yield* removeTemporaryPaths(operands, roots, home).pipe(
              Effect.provideService(
                FileSystem.FileSystem,
                FileSystem.FileSystem.of({
                  ...fs,
                  remove: (path, options) =>
                    Effect.acquireUseRelease(
                      Effect.sync(() => {
                        inFlight += 1;
                        if (inFlight > maxInFlight) maxInFlight = inFlight;
                      }),
                      () => Effect.yieldNow.pipe(Effect.andThen(fs.remove(path, options))),
                      () =>
                        Effect.sync(() => {
                          inFlight -= 1;
                        }),
                    ),
                }),
              ),
            );
          }),
        );
        return { outcomes, maxInFlight };
      };

      const dotDotA = join(scratch, "dotdot-a");
      const dotDotB = join(scratch, "dotdot-b");
      const dotDotFile = join(dotDotB, "file");
      mkdirSync(dotDotA);
      mkdirSync(dotDotB);
      writeFileSync(dotDotFile, "keep\n");
      const dotDotOperand = `${dotDotA}/../dotdot-b/file`;
      const dotDotResult = await measureMaxInFlight([dotDotA, dotDotOperand]);
      expect(dotDotResult.maxInFlight).toBe(1);
      expect(dotDotResult.outcomes).toEqual([
        { kind: "removed", path: dotDotA },
        { kind: "refused", path: dotDotOperand, reason: "does not exist" },
      ]);
      expect(existsSync(dotDotA)).toBe(false);
      expect(existsSync(dotDotFile)).toBe(true);

      const upA = join(scratch, "up-a");
      const upB = join(scratch, "up-b");
      mkdirSync(upA);
      mkdirSync(upB);
      symlinkSync(scratch, join(upA, "up"));
      const upOperand = join(upA, "up", "up-b");
      const upResult = await measureMaxInFlight([join(rootAlias, "up-a"), upOperand]);
      expect(upResult.maxInFlight).toBe(1);
      expect(upResult.outcomes).toEqual([
        { kind: "removed", path: upA },
        { kind: "refused", path: upOperand, reason: "does not exist" },
      ]);
      expect(existsSync(upA)).toBe(false);
      expect(existsSync(upB)).toBe(true);

      const indirectA = join(scratch, "indirect-a");
      const indirectB = join(scratch, "indirect-b");
      const indirectD = join(scratch, "indirect-d");
      mkdirSync(indirectA);
      mkdirSync(indirectB);
      mkdirSync(indirectD);
      symlinkSync(indirectA, join(indirectD, "toA"));
      symlinkSync(scratch, join(indirectA, "up"));
      const indirectOperand = join(indirectD, "toA", "up", "indirect-b");
      const indirectResult = await measureMaxInFlight([indirectA, indirectOperand]);
      expect(indirectResult.maxInFlight).toBe(1);
      expect(indirectResult.outcomes).toEqual([
        { kind: "removed", path: indirectA },
        { kind: "refused", path: indirectOperand, reason: "does not exist" },
      ]);
      expect(existsSync(indirectA)).toBe(false);
      expect(existsSync(indirectB)).toBe(true);

      const crossRootA = join(scratch, "cross-root-a");
      const crossRootB = join(tmp, "cross-root-b");
      mkdirSync(crossRootA);
      mkdirSync(crossRootB);
      symlinkSync(tmp, join(crossRootA, "x"));
      const crossRootOperand = join(crossRootA, "x", "cross-root-b");
      const crossRootResult = await measureMaxInFlight([
        join(rootAlias, "cross-root-a"),
        crossRootOperand,
      ]);
      expect(crossRootResult.maxInFlight).toBe(1);
      expect(crossRootResult.outcomes).toEqual([
        { kind: "removed", path: crossRootA },
        { kind: "refused", path: crossRootOperand, reason: "does not exist" },
      ]);
      expect(existsSync(crossRootA)).toBe(false);
      expect(existsSync(crossRootB)).toBe(true);

      const rootHopA = join(scratch, "root-hop-a");
      const rootHopB = join(scratch, "root-hop-b");
      const rootHopFile = join(rootHopB, "file");
      mkdirSync(rootHopA);
      mkdirSync(rootHopB);
      writeFileSync(rootHopFile, "keep\n");
      const rootHopInner = join(rootHopA, "link");
      symlinkSync(scratch, rootHopInner);
      const rootHopX = join(scratch, "root-hop-x");
      symlinkSync(rootHopInner, rootHopX);
      const rootHopOperand = join(rootHopX, "root-hop-b", "file");
      const rootHopResult = await measureMaxInFlight([rootHopA, rootHopOperand]);
      expect(rootHopResult.maxInFlight).toBe(1);
      expect(rootHopResult.outcomes).toEqual([
        { kind: "removed", path: rootHopA },
        { kind: "refused", path: rootHopOperand, reason: "does not exist" },
      ]);
      expect(existsSync(rootHopA)).toBe(false);
      expect(existsSync(rootHopFile)).toBe(true);

      const outsideHopA = join(scratch, "outside-hop-a");
      const outsideHopB = join(scratch, "outside-hop-b");
      const outsideHopFile = join(outsideHopB, "file");
      mkdirSync(outsideHopA);
      mkdirSync(outsideHopB);
      writeFileSync(outsideHopFile, "keep\n");
      const outsideHopInner = join(outsideHopA, "link");
      symlinkSync(scratch, outsideHopInner);
      const outsideHopLink = join(outside, "outside-hop-link");
      symlinkSync(outsideHopInner, outsideHopLink);
      const outsideHopOperand = join(outsideHopLink, "outside-hop-b", "file");
      const outsideHopResult = await measureMaxInFlight([outsideHopA, outsideHopOperand]);
      expect(outsideHopResult.maxInFlight).toBe(1);
      expect(outsideHopResult.outcomes).toEqual([
        { kind: "removed", path: outsideHopA },
        { kind: "refused", path: outsideHopOperand, reason: "does not exist" },
      ]);
      expect(existsSync(outsideHopA)).toBe(false);
      expect(existsSync(outsideHopFile)).toBe(true);

      const n1A = join(scratch, "n1-a");
      const n1B = join(scratch, "n1-b");
      mkdirSync(n1A);
      mkdirSync(n1B);
      const n1In = join(n1A, "in");
      symlinkSync(n1B, n1In);
      const n1X = join(scratch, "n1-x");
      symlinkSync(n1In, n1X);
      const n1Operand = `${n1X}/.`;
      const n1Result = await measureMaxInFlight([n1A, n1Operand]);
      expect(n1Result.maxInFlight).toBe(1);
      expect(n1Result.outcomes).toEqual([
        { kind: "removed", path: n1A },
        { kind: "refused", path: n1Operand, reason: "does not exist" },
      ]);
      expect(existsSync(n1A)).toBe(false);
      expect(existsSync(n1B)).toBe(true);

      const n2A = join(scratch, "n2-a");
      const n2B = join(scratch, "n2-b");
      mkdirSync(n2A);
      mkdirSync(n2B);
      const n2In = join(n2A, "in");
      symlinkSync(n2B, n2In);
      const n2Operand = `${n2In}/.`;
      const n2Result = await measureMaxInFlight([join(rootAlias, "n2-a"), n2Operand]);
      expect(n2Result.maxInFlight).toBe(1);
      expect(n2Result.outcomes).toEqual([
        { kind: "removed", path: n2A },
        { kind: "refused", path: n2Operand, reason: "does not exist" },
      ]);
      expect(existsSync(n2A)).toBe(false);
      expect(existsSync(n2B)).toBe(true);

      const n3A = join(scratch, "n3-a");
      const n3B = join(scratch, "n3-b");
      mkdirSync(n3A);
      mkdirSync(n3B);
      symlinkSync(base, join(n3A, "up"));
      const n3Outside = join(outside, "n3-l");
      symlinkSync(join(n3A, "up", "scratch"), n3Outside);
      const n3Operand = join(n3Outside, "n3-b");
      const n3Result = await measureMaxInFlight([n3A, n3Operand]);
      expect(n3Result.maxInFlight).toBe(1);
      expect(n3Result.outcomes).toEqual([
        { kind: "removed", path: n3A },
        { kind: "refused", path: n3Operand, reason: "does not exist" },
      ]);
      expect(existsSync(n3A)).toBe(false);
      expect(existsSync(n3B)).toBe(true);

      const n4A = join(scratch, "n4-a");
      const n4B = join(scratch, "n4-b");
      mkdirSync(n4A);
      mkdirSync(n4B);
      const n4Link = join(n4A, "link");
      symlinkSync(n4B, n4Link);
      const n4Result = await measureMaxInFlight([join(rootAlias, "n4-a"), n4Link]);
      expect(n4Result.maxInFlight).toBe(1);
      expect(n4Result.outcomes).toEqual([
        { kind: "removed", path: n4A },
        { kind: "refused", path: n4Link, reason: "does not exist" },
      ]);
      expect(existsSync(n4A)).toBe(false);
      expect(existsSync(n4B)).toBe(true);

      const astraA = join(scratch, "astra-a");
      const astraB = join(scratch, "astra-b");
      const astraFile = join(astraB, "file");
      mkdirSync(astraA);
      mkdirSync(astraB);
      writeFileSync(astraFile, "keep\n");
      symlinkSync(base, join(astraA, "link"));
      const astraOutsideLink = join(outside, "astra-outside-link");
      symlinkSync(join(astraA, "link", "scratch"), astraOutsideLink);
      const astraOperand = join(astraOutsideLink, "astra-b", "file");
      const astraResult = await measureMaxInFlight([astraA, astraOperand]);
      expect(astraResult.maxInFlight).toBe(1);
      expect(astraResult.outcomes).toEqual([
        { kind: "removed", path: astraA },
        { kind: "refused", path: astraOperand, reason: "does not exist" },
      ]);
      expect(existsSync(astraA)).toBe(false);
      expect(existsSync(astraFile)).toBe(true);

      const bsA = join(scratch, "bs-a");
      const bsBackslash = join(scratch, "bs-a\\a");
      const bsZ = join(bsA, "z");
      mkdirSync(bsZ, { recursive: true });
      mkdirSync(bsBackslash);
      const bsResult = await measureMaxInFlight([bsA, bsBackslash, bsZ]);
      expect(bsResult.maxInFlight).toBe(1);
      expect(bsResult.outcomes).toEqual([
        { kind: "removed", path: bsA },
        { kind: "removed", path: bsBackslash },
        { kind: "refused", path: bsZ, reason: "does not exist" },
      ]);
      expect(existsSync(bsA)).toBe(false);
      expect(existsSync(bsBackslash)).toBe(false);
    },
  );

  it.skipIf(process.platform === "win32")(
    "treats literal backslash entries starting with ..\\ as inside their parent on POSIX",
    async () => {
      const { scratch, roots, home } = await sandbox();

      const measureMaxInFlight = async (operands: ReadonlyArray<string>) => {
        let inFlight = 0;
        let maxInFlight = 0;
        const outcomes = await run(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            return yield* removeTemporaryPaths(operands, roots, home).pipe(
              Effect.provideService(
                FileSystem.FileSystem,
                FileSystem.FileSystem.of({
                  ...fs,
                  remove: (path, options) =>
                    Effect.acquireUseRelease(
                      Effect.sync(() => {
                        inFlight += 1;
                        if (inFlight > maxInFlight) maxInFlight = inFlight;
                      }),
                      () => Effect.yieldNow.pipe(Effect.andThen(fs.remove(path, options))),
                      () =>
                        Effect.sync(() => {
                          inFlight -= 1;
                        }),
                    ),
                }),
              ),
            );
          }),
        );
        return { outcomes, maxInFlight };
      };

      const parentFirst = join(scratch, "bs-parent-first");
      const escapedChild = join(parentFirst, "..\\a");
      mkdirSync(escapedChild, { recursive: true });
      chmodSync(parentFirst, 0o755);
      const parentFirstResult = await measureMaxInFlight([parentFirst, escapedChild]);
      expect(parentFirstResult.maxInFlight).toBe(1);
      expect(parentFirstResult.outcomes).toEqual([
        { kind: "removed", path: parentFirst },
        { kind: "refused", path: escapedChild, reason: "does not exist" },
      ]);
      expect(existsSync(parentFirst)).toBe(false);

      const childrenFirstParent = join(scratch, "bs-children-first");
      const childZ = join(childrenFirstParent, "z");
      const childBackslashX = join(childrenFirstParent, "..\\x");
      mkdirSync(childZ, { recursive: true });
      mkdirSync(childBackslashX, { recursive: true });
      chmodSync(childrenFirstParent, 0o755);
      const childrenFirstResult = await measureMaxInFlight([
        childZ,
        childBackslashX,
        childrenFirstParent,
      ]);
      expect(childrenFirstResult.maxInFlight).toBe(1);
      expect(childrenFirstResult.outcomes).toEqual([
        { kind: "removed", path: childZ },
        { kind: "removed", path: childBackslashX },
        { kind: "removed", path: childrenFirstParent },
      ]);
      expect(existsSync(childrenFirstParent)).toBe(false);

      const directBackslash = join(scratch, "..\\foo");
      mkdirSync(directBackslash);
      expect(await run(removeTemporaryPath(directBackslash, roots, home))).toEqual({
        kind: "removed",
        path: directBackslash,
      });
      expect(existsSync(directBackslash)).toBe(false);
    },
  );

  it("finishes an active deletion inside mutationRegion on interrupt without starting queued removals", async () => {
    const { scratch, roots, home } = await sandbox();
    const dirs = Array.from({ length: 9 }, (_, index) => {
      const dir = join(scratch, `interrupt-${index}`);
      mkdirSync(dir);
      return dir;
    });
    const active = dirs[0];
    const blocked = new Set(dirs.slice(1, 8));
    const queued = dirs[8];
    const activeEnteredRemove = Deferred.makeUnsafe<void>();
    const releaseActiveRemove = Deferred.makeUnsafe<void>();
    const allBlockedEntered = Deferred.makeUnsafe<void>();
    const interruptObserved = Deferred.makeUnsafe<void>();
    const never = Deferred.makeUnsafe<never>();
    let blockedCount = 0;
    let queuedLstatCalls = 0;
    const recorded = new Map<number, RemovalOutcome>();

    const fiber = Effect.runFork(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        return yield* removeTemporaryPaths(dirs, roots, home, {
          onOutcome: (index, outcome) => {
            recorded.set(index, outcome);
          },
        }).pipe(
          Effect.provideService(
            FileSystem.FileSystem,
            FileSystem.FileSystem.of({
              ...fs,
              lstat: (path) => {
                if (path === queued) {
                  queuedLstatCalls += 1;
                  return fs.lstat(path);
                }
                if (blocked.has(path)) {
                  return Effect.uninterruptibleMask((restore) =>
                    Effect.sync(() => {
                      blockedCount += 1;
                      if (blockedCount === blocked.size) {
                        Deferred.doneUnsafe(allBlockedEntered, Effect.void);
                      }
                    }).pipe(Effect.andThen(restore(Deferred.await(never)))),
                  ).pipe(Effect.onInterrupt(() => Deferred.succeed(interruptObserved, undefined)));
                }
                return fs.lstat(path);
              },
              remove: (path, options) =>
                path === active
                  ? Deferred.succeed(activeEnteredRemove, undefined).pipe(
                      Effect.andThen(Deferred.await(releaseActiveRemove)),
                      Effect.andThen(fs.remove(path, options)),
                    )
                  : fs.remove(path, options),
            }),
          ),
        );
      }).pipe(Effect.provide(BunServices.layer)),
    );

    try {
      await Effect.runPromise(
        Effect.all([Deferred.await(activeEnteredRemove), Deferred.await(allBlockedEntered)], {
          concurrency: "unbounded",
        }),
      );
      const interrupting = Effect.runPromise(Fiber.interrupt(fiber));
      await Effect.runPromise(Deferred.await(interruptObserved));
      expect(existsSync(active)).toBe(true);
      Deferred.doneUnsafe(releaseActiveRemove, Effect.void);
      await interrupting;
    } finally {
      Deferred.doneUnsafe(releaseActiveRemove, Effect.void);
      await Effect.runPromise(Fiber.interrupt(fiber));
    }

    expect(existsSync(active)).toBe(false);
    expect(recorded.get(0)).toEqual({ kind: "removed", path: active });
    expect(recorded.size).toBe(1);
    expect(queuedLstatCalls).toBe(0);
    for (const remaining of dirs.slice(1)) {
      expect(existsSync(remaining)).toBe(true);
    }
  });

  it("prints completed outcomes once in operand order when scratch remove is interrupted mid-batch", async () => {
    const { outside, home } = await sandbox();
    const realScratch = scratchRoot(home);
    mkdirSync(realScratch, { recursive: true });
    for (const dir of [join(home, ".cache"), join(home, ".cache", "docks-kit"), realScratch]) {
      chmodSync(dir, 0o755);
    }
    const first = join(realScratch, "order-first");
    const second = join(realScratch, "order-second");
    const third = join(realScratch, "order-third");
    mkdirSync(first);
    mkdirSync(second);
    mkdirSync(third);

    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    const printed: Array<string> = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      printed.push(String(line));
    });

    const previousExitCode = process.exitCode;
    process.exitCode = undefined;

    const firstEnteredRemove = Deferred.makeUnsafe<void>();
    const releaseFirstRemove = Deferred.makeUnsafe<void>();
    const outsideChecked = Deferred.makeUnsafe<void>();
    const secondBlocked = Deferred.makeUnsafe<void>();
    const thirdRemoved = Deferred.makeUnsafe<void>();
    const interruptObserved = Deferred.makeUnsafe<void>();
    const never = Deferred.makeUnsafe<never>();
    let outsideLstats = 0;

    const runRemove = Command.runWith(scratchCommand, { version: "0.0.0" });
    const fiber = Effect.runFork(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        return yield* runRemove(["remove", first, outside, second, third]).pipe(
          Effect.provideService(
            FileSystem.FileSystem,
            FileSystem.FileSystem.of({
              ...fs,
              lstat: (path) => {
                if (path === second) {
                  return Effect.uninterruptibleMask((restore) =>
                    Deferred.succeed(secondBlocked, undefined).pipe(
                      Effect.andThen(restore(Deferred.await(never))),
                    ),
                  ).pipe(Effect.onInterrupt(() => Deferred.succeed(interruptObserved, undefined)));
                }
                if (path === outside) {
                  outsideLstats += 1;
                  return fs
                    .lstat(path)
                    .pipe(
                      Effect.tap(() =>
                        outsideLstats >= 2
                          ? Deferred.succeed(outsideChecked, undefined)
                          : Effect.void,
                      ),
                    );
                }
                return fs.lstat(path);
              },
              remove: (path, options) => {
                if (path === first) {
                  return Deferred.await(thirdRemoved).pipe(
                    Effect.andThen(Deferred.succeed(firstEnteredRemove, undefined)),
                    Effect.andThen(Deferred.await(releaseFirstRemove)),
                    Effect.andThen(fs.remove(path, options)),
                  );
                }
                if (path === third) {
                  return Deferred.await(outsideChecked).pipe(
                    Effect.andThen(Effect.yieldNow),
                    Effect.andThen(fs.remove(path, options)),
                    Effect.tap(() => Deferred.succeed(thirdRemoved, undefined)),
                  );
                }
                return fs.remove(path, options);
              },
            }),
          ),
        );
      }).pipe(Effect.provide(BunServices.layer)),
    );

    try {
      const readiness = await Effect.runPromise(
        Effect.race(
          Effect.all(
            [
              Deferred.await(firstEnteredRemove),
              Deferred.await(secondBlocked),
              Deferred.await(thirdRemoved),
            ],
            { concurrency: "unbounded" },
          ).pipe(Effect.as("ready" as const)),
          Fiber.await(fiber).pipe(Effect.map((exit) => ({ kind: "exited" as const, exit }))),
        ),
      );
      expect(readiness).toBe("ready");
      const interrupting = Effect.runPromise(Fiber.interrupt(fiber));
      await Effect.runPromise(Deferred.await(interruptObserved));
      Deferred.doneUnsafe(releaseFirstRemove, Effect.void);
      await interrupting;
      expect(process.exitCode).toBeUndefined();
    } finally {
      Deferred.doneUnsafe(outsideChecked, Effect.void);
      Deferred.doneUnsafe(thirdRemoved, Effect.void);
      Deferred.doneUnsafe(releaseFirstRemove, Effect.void);
      await Effect.runPromise(Fiber.interrupt(fiber));
      process.exitCode = previousExitCode;
    }

    expect(printed).toEqual([
      `removed ${first}`,
      `refused ${outside}: is outside the scratch root, the system temporary directory, and /var/tmp`,
      `removed ${third}`,
    ]);
    expect(existsSync(first)).toBe(false);
    expect(existsSync(second)).toBe(true);
    expect(existsSync(third)).toBe(false);
    expect(existsSync(outside)).toBe(true);
  });

  it("preserves short-name paths on win32 when FileSystem.realPath expands them to long names", async () => {
    const { base } = await sandbox();
    const shortBase = join(base, "RUNNER~1");
    const expandedBase = join(base, "runneradmin");
    const shortScratch = join(shortBase, "scratch");
    const shortTmp = join(shortBase, "tmp");
    const shortHome = join(shortBase, "home");
    for (const dir of [shortBase, shortScratch, shortTmp, shortHome]) {
      mkdirSync(dir);
      chmodSync(dir, 0o755);
    }

    const crossDev = join(shortScratch, "cross-dev");
    const first = join(shortScratch, "batch-1");
    const second = join(shortScratch, "batch-2");
    mkdirSync(crossDev);
    mkdirSync(first);
    mkdirSync(second);

    vi.spyOn(process, "platform", "get").mockReturnValue("win32");

    const toShort = (path: string) =>
      path === expandedBase || path.startsWith(`${expandedBase}${sep}`)
        ? `${shortBase}${path.slice(expandedBase.length)}`
        : path;
    const toExpanded = (path: string) =>
      path === shortBase || path.startsWith(`${shortBase}${sep}`)
        ? `${expandedBase}${path.slice(shortBase.length)}`
        : path;

    const removedPaths: Array<string> = [];
    const withExpandingRealPath = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem>) =>
      run(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          return yield* effect.pipe(
            Effect.provideService(
              FileSystem.FileSystem,
              FileSystem.FileSystem.of({
                ...fs,
                realPath: (path) => fs.realPath(toShort(path)).pipe(Effect.map(toExpanded)),
                lstat: (path) =>
                  fs
                    .lstat(toShort(path))
                    .pipe(
                      Effect.map((info) =>
                        path === crossDev ? { ...info, dev: info.dev + 1n } : info,
                      ),
                    ),
                stat: (path) => fs.stat(toShort(path)),
                remove: (path, options) => {
                  removedPaths.push(path);
                  return fs.remove(toShort(path), options);
                },
              }),
            ),
          );
        }),
      );

    const created = await withExpandingRealPath(createScratchDir(shortScratch, "eval"));
    expect(created.startsWith(join(shortScratch, "eval-"))).toBe(true);
    expect(existsSync(created)).toBe(true);

    const roots = await withExpandingRealPath(
      allowedRemovalRoots({
        home: shortHome,
        scratch: shortScratch,
        tmp: shortTmp,
        platform: "win32",
      }),
    );
    expect(roots).toEqual([shortScratch, shortTmp]);

    const crossDevOutcome = await withExpandingRealPath(
      removeTemporaryPath(crossDev, roots, shortHome),
    );
    expect(crossDevOutcome).toEqual({
      kind: "refused",
      path: crossDev,
      reason: "is on another filesystem",
    });

    const batchOutcomes = await withExpandingRealPath(
      removeTemporaryPaths([first, second], roots, shortHome),
    );
    expect(batchOutcomes).toEqual([
      { kind: "removed", path: first },
      { kind: "removed", path: second },
    ]);
    expect([...removedPaths].sort()).toEqual([first, second].sort());
    expect(existsSync(first)).toBe(false);
    expect(existsSync(second)).toBe(false);
    expect(existsSync(crossDev)).toBe(true);
  });
});
