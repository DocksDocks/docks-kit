/**
 * Folder creation under the folder locks (plan #164, D2). A folder lock
 * creates its missing folder after the locks of its ancestors. Each folder
 * that it creates gets mode 0700, as the omp pipeline gives the parents of its
 * folders. An existing folder keeps its mode. Also the lifetime of the scoped
 * locks of `homeAndFolderLocks`: a held, failed, or interrupted run releases
 * each lock that it took.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Effect, Fiber, type FileSystem } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";

import { acquireKitLock, releaseKitLock, type KitLock } from "../../src/engine-native/kitLock";
import { folderSyncLockPath, syncLockPath } from "../../src/engine-native/scratch";
import { homeAndFolderLocks } from "../../src/engine-native/syncDispatch";

const POSIX = process.platform !== "win32";
const roots: Array<string> = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(): string {
  const created = mkdtempSync(join(tmpdir(), "folder-lock-create-"));
  roots.push(created);
  return realpathSync.native(created);
}

/** Run `effect` with the Bun platform services, whose `FileSystem` makes the lock folders. */
const runWithPlatform = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem>): Promise<A> =>
  Effect.runPromise(effect.pipe(Effect.provide(BunServices.layer)));

/** Take the lock at `path` as another run does, or throw when it is held. */
async function takeLock(path: string, privateDirectory: boolean): Promise<KitLock> {
  const held = await acquireKitLock(path, { waitMs: 0, privateDirectory });
  if (held.kind !== "acquired") throw new Error(`expected a free lock at ${path}`);
  return held.lock;
}

describe("folders under the folder locks", () => {
  it("creates a missing folder and its parents with mode 0700 and keeps the mode of an existing parent", async () => {
    const root = tempRoot();
    const parent = join(root, "shared");
    mkdirSync(parent);
    chmodSync(parent, 0o755);
    const folder = join(parent, "omp", "agent");

    await runWithPlatform(Effect.scoped(homeAndFolderLocks(root, [folder])));

    expect(statSync(folder).isDirectory()).toBe(true);
    if (POSIX) {
      expect(statSync(join(parent, "omp")).mode & 0o777).toBe(0o700);
      expect(statSync(folder).mode & 0o777).toBe(0o700);
      expect(statSync(parent).mode & 0o777).toBe(0o755);
    }
  });
});

describe("homeAndFolderLocks lock lifetime", () => {
  it("fails with the held line when another run keeps the folder lock, and releases the home lock", async () => {
    vi.stubEnv("DOCKS_KIT_SYNC_LOCK_WAIT_MS", "100");
    const root = tempRoot();
    const folder = join(root, "agent");
    mkdirSync(folder);
    const folderLock = folderSyncLockPath(folder);
    const held = await takeLock(folderLock, false);

    try {
      const error = await runWithPlatform(
        Effect.flip(Effect.scoped(homeAndFolderLocks(root, [folder]))),
      );

      expect(error).toMatchObject({
        _tag: "KitLockHeld",
        message: `another docks-kit sync holds ${folderLock}; run sync again after it ends`,
      });
      releaseKitLock(await takeLock(syncLockPath(root), true));
    } finally {
      releaseKitLock(held);
    }
  });

  it("releases the home lock when an interrupt ends the wait for the folder lock", async () => {
    vi.stubEnv("DOCKS_KIT_SYNC_LOCK_WAIT_MS", "10000");
    const root = tempRoot();
    const folder = join(root, "agent");
    mkdirSync(folder);
    const held = await takeLock(folderSyncLockPath(folder), false);

    try {
      await runWithPlatform(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(Effect.scoped(homeAndFolderLocks(root, [folder])));
          // Wait until the run holds the home lock and polls the folder lock. A
          // probe that gets the home lock first gives it back at once. The
          // probe stops long before the 10-second lock wait could end.
          let running = false;
          for (let probe = 0; probe < 200 && !running; probe += 1) {
            const result = yield* Effect.promise(() =>
              acquireKitLock(syncLockPath(root), { waitMs: 0, privateDirectory: true }),
            );
            if (result.kind === "held") running = true;
            else {
              releaseKitLock(result.lock);
              yield* Effect.sleep(10);
            }
          }
          expect(running).toBe(true);
          // An interrupt that waited for the lock deadline would take 10 seconds.
          const interrupted = yield* Effect.timeoutOption(Fiber.interrupt(fiber), 2000);
          expect(interrupted._tag).toBe("Some");
        }),
      );

      releaseKitLock(await takeLock(syncLockPath(root), true));
    } finally {
      releaseKitLock(held);
    }
  });

  it("fails with the wait-bound diagnostic for an invalid DOCKS_KIT_SYNC_LOCK_WAIT_MS and takes no lock", async () => {
    vi.stubEnv("DOCKS_KIT_SYNC_LOCK_WAIT_MS", "-1");
    const root = tempRoot();
    const folder = join(root, "agent");

    const error = await runWithPlatform(
      Effect.flip(Effect.scoped(homeAndFolderLocks(root, [folder]))),
    );

    expect(error).toMatchObject({
      _tag: "LockWaitInvalid",
      message: "DOCKS_KIT_SYNC_LOCK_WAIT_MS must be a non-negative safe integer",
    });
    expect(existsSync(syncLockPath(root))).toBe(false);
    expect(existsSync(folder)).toBe(false);
  });
});
