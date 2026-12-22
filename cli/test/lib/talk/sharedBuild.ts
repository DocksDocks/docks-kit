import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { TALK_ENTRY } from "../../../scripts/build-talk";
import { temporaryDir } from "../goldenResources";
import { runTalkBuildFunction } from "../talkBuild";

export const TALK_BUILD_DIR_ENV = "DOCKS_KIT_TEST_TALK_BUILD_DIR";

interface SharedTalkBuildResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export interface SharedTalkBuild {
  readonly outDir: string;
  readonly bundlePath: string;
  readonly result: SharedTalkBuildResult;
}

const META_FILE = "build-result.json";
const LOCK_DIR = ".lock";
const WAIT_TIMEOUT_MS = 60_000;
const WAIT_STEP_MS = 20;
const SLEEP_VIEW = new Int32Array(new SharedArrayBuffer(4));

let cached: SharedTalkBuild | undefined;

function readResult(metaPath: string): SharedTalkBuildResult {
  const parsed: unknown = JSON.parse(readFileSync(metaPath, "utf8"));
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("status" in parsed) ||
    !("stdout" in parsed) ||
    !("stderr" in parsed) ||
    (parsed.status !== null && typeof parsed.status !== "number") ||
    typeof parsed.stdout !== "string" ||
    typeof parsed.stderr !== "string"
  ) {
    throw new Error(`invalid shared talk build metadata in ${metaPath}`);
  }
  return { status: parsed.status, stdout: parsed.stdout, stderr: parsed.stderr };
}

function isExistError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "EEXIST";
}

export function sharedTalkBuild(): SharedTalkBuild {
  const envDir = process.env[TALK_BUILD_DIR_ENV];
  if (cached !== undefined && (envDir === undefined || envDir === "" || cached.outDir === envDir)) {
    return cached;
  }
  const outDir =
    envDir !== undefined && envDir !== "" ? envDir : temporaryDir("docks-kit-talk-build-");
  mkdirSync(outDir, { recursive: true });
  const metaPath = join(outDir, META_FILE);
  const lockPath = join(outDir, LOCK_DIR);
  const deadline = Date.now() + WAIT_TIMEOUT_MS;

  for (;;) {
    if (existsSync(metaPath)) {
      cached = {
        outDir,
        bundlePath: join(outDir, "talk.js"),
        result: readResult(metaPath),
      };
      return cached;
    }
    let locked = false;
    try {
      mkdirSync(lockPath);
      locked = true;
    } catch (error) {
      if (!isExistError(error)) throw error;
    }
    if (locked) {
      try {
        if (!existsSync(metaPath)) {
          const built = runTalkBuildFunction("buildTalk", [{ entry: TALK_ENTRY, outDir }]);
          const payload: SharedTalkBuildResult = {
            status: built.status,
            stdout: built.stdout,
            stderr: built.stderr,
          };
          const tmpMeta = join(outDir, `.${META_FILE}.${process.pid}.tmp`);
          writeFileSync(tmpMeta, JSON.stringify(payload));
          renameSync(tmpMeta, metaPath);
        }
      } finally {
        rmSync(lockPath, { recursive: true, force: true });
      }
      continue;
    }
    if (Date.now() >= deadline) {
      throw new Error(`timed out waiting for shared talk build in ${outDir}`);
    }
    Atomics.wait(SLEEP_VIEW, 0, 0, WAIT_STEP_MS);
  }
}
