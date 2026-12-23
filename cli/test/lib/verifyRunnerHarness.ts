import { type ChildProcess, type spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { removeTree } from "./goldenResources";

const REPO = resolve(import.meta.dirname, "../../..");

export const VERIFY_RUNNER_SCRIPT = join(REPO, ".agents/skills/verify/scripts/verifyRunner.ts");

export function createTempFolderTracker(): {
  readonly tempFolder: () => string;
  readonly cleanup: () => void;
} {
  const folders: Array<string> = [];
  return {
    tempFolder: () => {
      const dir = mkdtempSync(join(tmpdir(), "verify-runners-"));
      folders.push(dir);
      return dir;
    },
    cleanup: () => {
      for (const folder of folders.splice(0)) {
        const problem = removeTree(folder);
        if (problem !== undefined) {
          throw new Error(`failed to remove temporary path ${folder}: ${problem}`);
        }
      }
    },
  };
}

export function pidExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !(error instanceof Error && "code" in error && error.code === "ESRCH");
  }
}

export function isLinuxZombie(pid: number): boolean {
  if (process.platform !== "linux") return false;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const closeParen = stat.lastIndexOf(")");
    return closeParen !== -1 && stat.slice(closeParen + 2, closeParen + 3) === "Z";
  } catch {
    return false;
  }
}

export async function waitForFiles(
  dir: string,
  count: number,
  getDetail?: () => string,
  timeoutMs = 5_000,
): Promise<Array<string>> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    const entries = existsSync(dir) ? readdirSync(dir) : [];
    if (entries.length >= count) return entries;
    await new Promise((done) => setTimeout(done, 20));
  }
  const detail = getDetail?.() ?? "";
  throw new Error(`timed out waiting for ${count} file(s) in ${dir}${detail ? `\n${detail}` : ""}`);
}

export function waitForExit(
  child: ReturnType<typeof spawn>,
): Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }> {
  return new Promise((done, reject) => {
    child.on("error", reject);
    child.on("close", (code, signal) => done({ code, signal }));
  });
}

export async function reapChild(child: ChildProcess | undefined): Promise<void> {
  if (child === undefined) return;
  if (child.exitCode !== null || child.signalCode !== null) return;
  const closed = new Promise<void>((done) => {
    child.once("close", () => done());
    child.once("error", () => done());
  });
  if (process.platform !== "win32" && child.pid !== undefined) {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {}
  }
  try {
    child.kill("SIGKILL");
  } catch {}
  await closed;
}
