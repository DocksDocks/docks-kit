import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { errnoCode, errorMessage } from "../engine-native/errorText";

export const readLockSnapshot = (
  path: string,
):
  | { readonly ok: true; readonly bytes: Buffer }
  | { readonly ok: false; readonly missing: boolean; readonly message: string } => {
  try {
    return { ok: true, bytes: readFileSync(path) };
  } catch (error) {
    return {
      ok: false,
      missing: errnoCode(error) === "ENOENT",
      message: `could not read ${path}: ${errorMessage(error)}`,
    };
  }
};

export const removeInstallStamp = (path: string): string | undefined => {
  try {
    unlinkSync(path);
    return undefined;
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return undefined;
    return `could not remove ${path}: ${errorMessage(error)}`;
  }
};

const tryUnlink = (path: string): void => {
  try {
    unlinkSync(path);
  } catch {
    return;
  }
};

export const writeInstallStamp = (home: string, snapshot: Buffer): string | undefined => {
  const nodeModules = join(home, "node_modules");
  if (!existsSync(nodeModules)) return undefined;
  const stamp = join(nodeModules, ".docks-kit-bun.lock");
  let temp: string | undefined;
  try {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const candidate = join(
        nodeModules,
        `.docks-kit-bun.lock.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
      );
      let fd: number;
      try {
        fd = openSync(candidate, "wx", 0o600);
      } catch (error) {
        if (errnoCode(error) === "EEXIST") continue;
        throw error;
      }
      temp = candidate;
      try {
        writeFileSync(fd, snapshot);
      } finally {
        closeSync(fd);
      }
      break;
    }
    if (temp === undefined) {
      return `could not create a temporary install stamp in ${nodeModules}`;
    }
    renameSync(temp, stamp);
    temp = undefined;
    return undefined;
  } catch (error) {
    return `could not write ${stamp}: ${errorMessage(error)}`;
  } finally {
    if (temp !== undefined) tryUnlink(temp);
  }
};
