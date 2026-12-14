import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Effect, FileSystem } from "effect";
import { afterEach, describe, expect, it } from "vitest";

import {
  allowedRemovalRoots,
  createScratchDir,
  removeTemporaryPath,
  scratchRoot,
} from "../../src/engine-native/scratch";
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
