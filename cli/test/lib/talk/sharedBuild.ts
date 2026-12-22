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

const RETRYABLE_LOCK_CODES = new Set(["EEXIST", "EPERM", "EACCES"]);

function isRetryableLockError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string" &&
    RETRYABLE_LOCK_CODES.has(error.code)
  );
}

export interface SharedBuildLockDeps {
  readonly hasMeta: () => boolean;
  readonly mkdirLock: () => void;
  readonly removeLock: () => void;
  readonly build: () => void;
  readonly now: () => number;
  readonly waitMs: (ms: number) => void;
  readonly timeoutMs: number;
  readonly stepMs: number;
}

export function ensureSharedBuildMeta(outDir: string, deps: SharedBuildLockDeps): void {
  const deadline = deps.now() + deps.timeoutMs;
  for (;;) {
    if (deps.hasMeta()) return;
    let locked = false;
    let lockError: unknown;
    try {
      deps.mkdirLock();
      locked = true;
    } catch (error) {
      if (!isRetryableLockError(error)) throw error;
      lockError = error;
    }
    if (locked) {
      try {
        if (!deps.hasMeta()) deps.build();
      } finally {
        deps.removeLock();
      }
      continue;
    }
    if (deps.now() >= deadline) {
      throw new Error(`timed out waiting for shared talk build in ${outDir}`, {
        cause: lockError,
      });
    }
    deps.waitMs(deps.stepMs);
  }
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

  ensureSharedBuildMeta(outDir, {
    hasMeta: () => existsSync(metaPath),
    mkdirLock: () => mkdirSync(lockPath),
    removeLock: () => rmSync(lockPath, { recursive: true, force: true }),
    build: () => {
      const built = runTalkBuildFunction("buildTalk", [{ entry: TALK_ENTRY, outDir }]);
      const payload: SharedTalkBuildResult = {
        status: built.status,
        stdout: built.stdout,
        stderr: built.stderr,
      };
      const tmpMeta = join(outDir, `.${META_FILE}.${process.pid}.tmp`);
      writeFileSync(tmpMeta, JSON.stringify(payload));
      renameSync(tmpMeta, metaPath);
    },
    now: () => Date.now(),
    waitMs: (ms) => {
      Atomics.wait(SLEEP_VIEW, 0, 0, ms);
    },
    timeoutMs: WAIT_TIMEOUT_MS,
    stepMs: WAIT_STEP_MS,
  });
  cached = {
    outDir,
    bundlePath: join(outDir, "talk.js"),
    result: readResult(metaPath),
  };
  return cached;
}
