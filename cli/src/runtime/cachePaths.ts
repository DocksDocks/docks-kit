import { join } from "node:path";

import { p } from "./pathJoin";

export function kitCacheDir(home: string): string {
  return p(home, ".cache", "docks-kit");
}

export function tidyApplyLockPath(home: string): string {
  return join(kitCacheDir(home), "tidy-lock.db");
}

export function syncLockPath(home: string): string {
  return join(kitCacheDir(home), "sync-lock.db");
}

export function folderSyncLockPath(folder: string): string {
  return join(folder, ".docks-kit-sync-lock.db");
}
