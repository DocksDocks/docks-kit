/**
 * Folder creation under the folder locks (plan #164, D2). A folder lock
 * creates its missing folder after the locks of its ancestors. Each folder
 * that it creates gets mode 0700, as the omp pipeline gives the parents of its
 * folders. An existing folder keeps its mode. Also the lifetime of the scoped
 * locks of `homeAndFolderLocks`: a held, failed, or interrupted run releases
 * each lock that it took.
 */
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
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
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "folder-lock-create-")));
  roots.push(root);
  return root;
}

/** Take the lock at `path` as another run does, or throw when it is held. */
async function takeLock(path: string, privateDirectory: boolean): Promise<KitLock> {
  const held = await acquireKitLock(path, { waitMs: 0, privateDirectory });
  if (held.kind !== "acquired") throw new Error(`expected a free lock at ${path}`);
  return held.lock;
}

describe("folders under the folder locks", () => {
  it("creates a missing folder and its parents with mode 0700 and keeps the mode of an existing parent", async () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "folder-lock-create-")));
    roots.push(root);
    const parent = join(root, "shared");
    mkdirSync(parent);
    chmodSync(parent, 0o755);
    const folder = join(parent, "omp", "agent");

    await Effect.runPromise(Effect.scoped(homeAndFolderLocks(root, [folder])));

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
      const error = await Effect.runPromise(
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
      // The timeout interrupts the run while it holds the home lock and
      // sleeps between two tries of the folder lock. The lock poll runs on the
      // real clock against SQLite, so a test clock cannot drive it.
      const result = await Effect.runPromise(
        Effect.scoped(homeAndFolderLocks(root, [folder])).pipe(Effect.timeoutOption(500)),
      );

      expect(result._tag).toBe("None");
      releaseKitLock(await takeLock(syncLockPath(root), true));
    } finally {
      releaseKitLock(held);
    }
  });

  it("fails with the wait-bound diagnostic for an invalid DOCKS_KIT_SYNC_LOCK_WAIT_MS and takes no lock", async () => {
    vi.stubEnv("DOCKS_KIT_SYNC_LOCK_WAIT_MS", "-1");
    const root = tempRoot();

    const error = await Effect.runPromise(
      Effect.flip(Effect.scoped(homeAndFolderLocks(root, [join(root, "agent")]))),
    );

    expect(error).toMatchObject({
      _tag: "LockWaitInvalid",
      message: "DOCKS_KIT_SYNC_LOCK_WAIT_MS must be a non-negative safe integer",
    });
    releaseKitLock(await takeLock(syncLockPath(root), true));
  });
});
