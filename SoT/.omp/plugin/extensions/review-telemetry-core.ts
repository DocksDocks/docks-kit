import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const TELEMETRY_SCHEMA = 2;
const SQLITE_BUSY = 5;
const SQLITE_CANTOPEN = 14;
const DARWIN_O_EXLOCK = 0x20;
const SNAPSHOT_TIMEOUT_MS = 1_000;
const READ_BUSY_TIMEOUT_MS = 75;
const LOCK_POLL_MS = 5;
const SIDECARS = ["-wal", "-shm", "-journal"];
const DISPATCH_LINE =
  /^Dispatch: ([^\s/#]+\/[^\s/#]+\/[^\s/#]+)#([1-9]\d*) (plan|code) round ([1-9]\d*) ([a-z-]+); reason ([a-z-]+)$/;

export interface Dispatch {
  readonly repository: string;
  readonly plan: number;
  readonly phase: string;
  readonly round: number;
  readonly lens: string;
  readonly reason: string;
}

export function parseDispatch(text: string): Dispatch | undefined {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("Dispatch:"));
  const match = lines.length === 1 ? DISPATCH_LINE.exec(lines[0] ?? "") : null;
  if (match === null) return undefined;
  const [, repository = "", plan = "", phase = "", round = "", lens = "", reason = ""] = match;
  const dispatch = { repository, plan: Number(plan), phase, round: Number(round), lens, reason };
  return Number.isSafeInteger(dispatch.plan) && Number.isSafeInteger(dispatch.round)
    ? dispatch
    : undefined;
}

interface TelemetrySnapshot {
  readonly db: DatabaseSync;
  readonly version: number;
  readonly close: () => void;
}

function beginRead(file: string, busyTimeoutMs = READ_BUSY_TIMEOUT_MS): DatabaseSync {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
    db.exec("BEGIN");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function pinSnapshot(db: DatabaseSync, lock?: number): TelemetrySnapshot {
  try {
    const version = db.prepare("PRAGMA user_version").get()?.["user_version"];
    return {
      db,
      version: typeof version === "number" ? version : 0,
      close() {
        try {
          db.close();
        } finally {
          if (lock !== undefined) closeSync(lock);
        }
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

function waitForLock(deadline: number, error: unknown): void {
  const remaining = Math.floor(deadline - performance.now());
  if (remaining <= 0) throw error;
  Bun.sleepSync(Math.min(LOCK_POLL_MS, remaining));
  if (performance.now() >= deadline) throw error;
}

async function waitForLockAsync(deadline: number, error: unknown): Promise<void> {
  const remaining = Math.floor(deadline - performance.now());
  if (remaining <= 0) throw error;
  await new Promise<void>((resolve) => setTimeout(resolve, Math.min(LOCK_POLL_MS, remaining)));
  if (performance.now() >= deadline) throw error;
}

function isBusyError(error: unknown): boolean {
  return (
    error instanceof Error &&
    "errcode" in error &&
    typeof error.errcode === "number" &&
    (error.errcode & 0xff) === SQLITE_BUSY
  );
}

function isCantOpenError(error: unknown): boolean {
  return error instanceof Error && "errcode" in error && error.errcode === SQLITE_CANTOPEN;
}

function isWalImage(file: string, fd: number): boolean {
  const held = fstatSync(fd, { bigint: true });
  const named = statSync(file, { bigint: true });
  if (!held.isFile() || held.dev !== named.dev || held.ino !== named.ino) return false;
  const header = Buffer.alloc(20);
  return (
    readSync(fd, header, 0, header.length, 0) === header.length &&
    header.toString("latin1", 0, 16) === "SQLite format 3\0" &&
    header[18] === 2 &&
    header[19] === 2
  );
}

type ClosedWalAttempt =
  | { readonly kind: "snapshot"; readonly snapshot: TelemetrySnapshot }
  | { readonly kind: "retry"; readonly error: unknown };

function tryReadClosedWal(file: string, cause: unknown, busyTimeoutMs: number): ClosedWalAttempt {
  const path = realpathSync(file);
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | DARWIN_O_EXLOCK;
  let fd: number;
  try {
    fd = openSync(path, flags);
  } catch (error) {
    if (
      !(error instanceof Error) ||
      !("code" in error) ||
      (error.code !== "EAGAIN" && error.code !== "EWOULDBLOCK")
    )
      throw error;
    return { kind: "retry", error };
  }

  let locked: TelemetrySnapshot | undefined;
  try {
    if (
      SIDECARS.every((suffix) => lstatSync(path + suffix, { throwIfNoEntry: false }) === undefined)
    ) {
      if (!isWalImage(file, fd)) throw cause;
      locked = pinSnapshot(beginRead(`file:/dev/fd/${fd}?immutable=1`, busyTimeoutMs), fd);
    }
  } finally {
    if (locked === undefined) closeSync(fd);
  }
  return locked === undefined
    ? { kind: "retry", error: cause }
    : { kind: "snapshot", snapshot: locked };
}

function tryOpenSnapshotOnce(file: string, busyTimeoutMs = READ_BUSY_TIMEOUT_MS): ClosedWalAttempt {
  try {
    const db = beginRead(file, busyTimeoutMs);
    try {
      return { kind: "snapshot", snapshot: pinSnapshot(db) };
    } catch (error) {
      if (!isCantOpenError(error)) throw error;
      return tryReadClosedWal(file, error, busyTimeoutMs);
    }
  } catch (error) {
    if (!isBusyError(error)) throw error;
    return { kind: "retry", error };
  }
}

export function openTelemetrySnapshot(file: string): TelemetrySnapshot {
  if (process.platform !== "darwin" || process.versions["bun"] === undefined)
    return pinSnapshot(beginRead(file));

  const deadline = performance.now() + SNAPSHOT_TIMEOUT_MS;
  for (;;) {
    const attempt = tryOpenSnapshotOnce(file);
    if (attempt.kind === "snapshot") return attempt.snapshot;
    waitForLock(deadline, attempt.error);
  }
}

async function openTelemetrySnapshotAsync(file: string): Promise<TelemetrySnapshot> {
  if (process.platform !== "darwin" || process.versions["bun"] === undefined)
    return pinSnapshot(beginRead(file));

  const deadline = performance.now() + SNAPSHOT_TIMEOUT_MS;
  for (;;) {
    const attempt = tryOpenSnapshotOnce(file, 0);
    if (attempt.kind === "snapshot") return attempt.snapshot;
    await waitForLockAsync(deadline, attempt.error);
  }
}

function readEnabledSinceFromSnapshot({
  db,
  version,
  close,
}: TelemetrySnapshot): number | undefined {
  try {
    if (version < TELEMETRY_SCHEMA) return undefined;
    const since = db.prepare("SELECT enabled_since FROM telemetry_setting WHERE id = 1").get()?.[
      "enabled_since"
    ];
    return typeof since === "number" ? since : undefined;
  } finally {
    close();
  }
}

export function telemetryEnabledSince(home: string): number | undefined {
  const file = join(home, ".docks-kit", "kit.db");
  if (!existsSync(file)) return undefined;
  return readEnabledSinceFromSnapshot(openTelemetrySnapshot(file));
}

export async function telemetryEnabledSinceAsync(home: string): Promise<number | undefined> {
  const file = join(home, ".docks-kit", "kit.db");
  if (!existsSync(file)) return undefined;
  return readEnabledSinceFromSnapshot(await openTelemetrySnapshotAsync(file));
}

interface Tokens {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly total: number;
}

export interface RunUsage {
  readonly models: ReadonlyArray<string>;
  readonly tokens: Tokens | null;
  readonly cost: number | null;
}

export interface RunMessage {
  readonly role: string;
  readonly timestamp?: number;
  readonly provider?: string;
  readonly model?: string;
  readonly usage?: {
    readonly input: number;
    readonly output: number;
    readonly cacheRead: number;
    readonly cacheWrite: number;
    readonly totalTokens: number;
    readonly tokensMissing?: boolean;
    readonly cost: { readonly total: number };
  };
}

export function runUsage(messages: ReadonlyArray<RunMessage>, since: number): RunUsage {
  const models = new Set<string>();
  const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  let cost = 0;
  let known = true;
  let assistants = 0;
  for (const message of messages) {
    if (
      message.role !== "assistant" ||
      message.timestamp === undefined ||
      message.timestamp < since
    )
      continue;
    assistants += 1;
    if (message.provider !== undefined && message.model !== undefined)
      models.add(`${message.provider}/${message.model}`);
    const usage = message.usage;
    if (usage === undefined || usage.tokensMissing === true) {
      known = false;
      continue;
    }
    tokens.input += usage.input;
    tokens.output += usage.output;
    tokens.cacheRead += usage.cacheRead;
    tokens.cacheWrite += usage.cacheWrite;
    tokens.total += usage.totalTokens;
    cost += usage.cost.total;
  }
  return known && assistants > 0
    ? { models: [...models], tokens, cost }
    : { models: [...models], tokens: null, cost: null };
}

export interface DispatchRun {
  readonly dispatch: Dispatch;
  readonly sessionId: string;
  readonly agent: string;
  readonly startedAt: number;
  readonly endedAt: number;
  readonly messages: ReadonlyArray<RunMessage>;
  readonly routes: ReadonlyArray<string> | undefined;
  readonly ompVersion: string;
}

export function dispatchRow(run: DispatchRun): Readonly<Record<string, unknown>> {
  const usage = runUsage(run.messages, run.startedAt);
  return {
    dispatchKey: run.sessionId,
    ...run.dispatch,
    agent: run.agent,
    models: usage.models,
    intendedRoute: run.routes?.[0] ?? null,
    fallbackRoutes: run.routes === undefined ? null : run.routes.slice(1),
    startedAt: run.startedAt,
    endedAt: run.endedAt,
    tokens: usage.tokens,
    cost: usage.cost,
    ompVersion: run.ompVersion === "" ? null : run.ompVersion,
  };
}
