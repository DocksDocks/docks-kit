import { DatabaseSync } from "node:sqlite";
import { Clock, Effect, Exit, FileSystem, Result, Schema } from "effect";

import { openTelemetrySnapshot } from "./telemetrySnapshot";
import { KIT_VERSION } from "../kitVersion";
import { errorMessage } from "../runtime/errorText";
import { p } from "../runtime/pathJoin";
import { pathExists } from "../runtime/fileText";
import { rawPlatform } from "../runtime/os";

export const MIGRATIONS: ReadonlyArray<string> = [
  `CREATE TABLE harness_selection (
  harness TEXT PRIMARY KEY CHECK (harness IN ('claude','codex','agents','omp'))
) STRICT, WITHOUT ROWID;
CREATE TABLE omp_session (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  selector TEXT NOT NULL CHECK (trim(selector) <> ''),
  thinking TEXT CHECK (thinking IS NULL OR trim(thinking) <> ''),
  advisor_thinking TEXT CHECK (advisor_thinking IS NULL OR trim(advisor_thinking) <> '')
) STRICT;
CREATE TABLE cache_entry (
  key TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL,
  fetched_at INTEGER NOT NULL,
  payload TEXT NOT NULL
) STRICT, WITHOUT ROWID;`,
  `CREATE TABLE telemetry_setting (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  enabled_since INTEGER,
  changed_at INTEGER NOT NULL
) STRICT;
CREATE TABLE review_dispatch (
  dispatch_key TEXT PRIMARY KEY CHECK (trim(dispatch_key) <> ''),
  recorded_at INTEGER NOT NULL,
  repository TEXT NOT NULL,
  plan INTEGER NOT NULL CHECK (plan > 0),
  phase TEXT NOT NULL CHECK (phase IN ('plan','code')),
  round INTEGER NOT NULL CHECK (round > 0),
  lens TEXT NOT NULL,
  reason TEXT NOT NULL,
  agent TEXT NOT NULL,
  models TEXT NOT NULL,
  intended_route TEXT,
  fallback_routes TEXT,
  started_at INTEGER NOT NULL,
  ended_at INTEGER NOT NULL CHECK (ended_at >= started_at),
  duration_ms INTEGER NOT NULL CHECK (duration_ms = ended_at - started_at),
  input_tokens INTEGER,
  output_tokens INTEGER,
  cache_read_tokens INTEGER,
  cache_write_tokens INTEGER,
  total_tokens INTEGER,
  cost REAL,
  omp_version TEXT,
  kit_version TEXT NOT NULL
) STRICT, WITHOUT ROWID;
CREATE INDEX review_dispatch_round ON review_dispatch (repository, plan, phase, round);`,
];

const KIT_DB_SCHEMA_VERSION: number = MIGRATIONS.length;

class KitDbTooNew extends Schema.TaggedError<KitDbTooNew, { readonly brand: unique symbol }>()(
  "KitDbTooNew",
  { message: Schema.String },
) {}

class KitDbFailed extends Schema.TaggedError<KitDbFailed, { readonly brand: unique symbol }>()(
  "KitDbFailed",
  {
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

export const sqlite = <A>(run: () => A) =>
  Effect.try({
    try: run,
    catch: (cause) => new KitDbFailed({ message: errorMessage(cause), cause }),
  });

export function kitDbFile(home: string): string {
  return p(home, ".docks-kit", "kit.db");
}

const userVersion = (db: DatabaseSync) =>
  sqlite(() => {
    const version = db.prepare("PRAGMA user_version").get()?.["user_version"];
    return typeof version === "number" ? version : 0;
  });

export const inTransaction = <A, E, R>(db: DatabaseSync, use: Effect.Effect<A, E, R>) =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      yield* sqlite(() => db.exec("BEGIN IMMEDIATE"));

      const exit = yield* Effect.exit(
        Effect.flatMap(restore(use), (value) =>
          Effect.as(
            sqlite(() => db.exec("COMMIT")),
            value,
          ),
        ),
      );
      if (Exit.isSuccess(exit)) return exit.value;

      yield* sqlite(() => db.exec("ROLLBACK")).pipe(Effect.ignore);
      return yield* exit;
    }),
  );

const tooNew = (version: number): KitDbTooNew =>
  new KitDbTooNew({
    message: `~/.docks-kit/kit.db uses schema ${version}; this docks-kit knows schema ${KIT_DB_SCHEMA_VERSION}. Upgrade docks-kit (docks-kit update).`,
  });

const migrate = Effect.fnUntraced(function* (db: DatabaseSync) {
  const current = yield* userVersion(db);
  if (current > KIT_DB_SCHEMA_VERSION) return yield* tooNew(current);
  if (current === KIT_DB_SCHEMA_VERSION) return false;
  return yield* inTransaction(
    db,
    Effect.gen(function* () {
      const locked = yield* userVersion(db);
      if (locked > KIT_DB_SCHEMA_VERSION) return yield* tooNew(locked);
      if (locked === KIT_DB_SCHEMA_VERSION) return false;
      yield* sqlite(() => {
        for (const sql of MIGRATIONS.slice(locked)) db.exec(sql);
        db.exec(`PRAGMA user_version = ${KIT_DB_SCHEMA_VERSION}`);
      });
      return true;
    }),
  );
});

export const withKitDb = Effect.fnUntraced(function* <A, E, R>(
  home: string,
  access: "read" | "write",
  use: (db: DatabaseSync) => Effect.Effect<A, E, R>,
) {
  const fs = yield* FileSystem.FileSystem;
  const file = kitDbFile(home);
  const exists = yield* pathExists(file);
  if (access === "read" && !exists) return undefined;

  const directory = p(home, ".docks-kit");

  const secure = access === "write" || !exists;
  if (secure) {
    yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
    yield* fs.chmod(directory, 0o700);
  }

  let migrated = false;

  const open = sqlite(() => new DatabaseSync(file)).pipe(
    Effect.tap((db) =>
      secure && rawPlatform() !== "win32"
        ? fs
            .chmod(file, 0o600)
            .pipe(Effect.onError(() => sqlite(() => db.close()).pipe(Effect.ignore)))
        : Effect.void,
    ),
  );
  return yield* Effect.acquireUseRelease(
    open,
    (db) =>
      Effect.gen(function* () {
        yield* sqlite(() =>
          db.exec(
            "PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;",
          ),
        );
        migrated = yield* migrate(db);
        return yield* use(db);
      }),
    (db, exit) => {
      const checkpoint =
        Exit.isSuccess(exit) && (access === "write" || migrated)
          ? sqlite(() => db.exec("PRAGMA wal_checkpoint(PASSIVE)"))
          : Effect.void;

      return Effect.exit(checkpoint).pipe(
        Effect.flatMap((checked) =>
          Effect.andThen(
            sqlite(() => db.close()),
            checked,
          ),
        ),
      );
    },
  );
});

const SQLITE_BUSY = 5;
const PROBE_BUSY_TIMEOUT_MS = 5_000;
const PROBE_RETRY_DELAY_MS = 25;

function isSqliteBusy(cause: unknown): boolean {
  return (
    cause instanceof Error &&
    "errcode" in cause &&
    typeof cause.errcode === "number" &&
    (cause.errcode & 0xff) === SQLITE_BUSY
  );
}

const openProbeSnapshot = Effect.fnUntraced(function* (file: string) {
  const deadline = performance.now() + PROBE_BUSY_TIMEOUT_MS;
  for (;;) {
    const attempt = yield* Effect.result(sqlite(() => openTelemetrySnapshot(file)));
    if (Result.isSuccess(attempt)) return attempt.success;
    if (!isSqliteBusy(attempt.failure.cause)) return yield* Effect.fail(attempt.failure);
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) return yield* Effect.fail(attempt.failure);
    yield* Effect.interruptible(Effect.sleep(Math.min(PROBE_RETRY_DELAY_MS, remaining)));
  }
});

export const probeKitDb = Effect.fnUntraced(function* <A>(
  home: string,
  minimumVersion: number,
  read: (db: DatabaseSync) => A,
) {
  const file = kitDbFile(home);
  if (!(yield* pathExists(file))) return undefined;
  return yield* Effect.acquireUseRelease(
    openProbeSnapshot(file),
    ({ db, version }) =>
      Effect.gen(function* () {
        if (version > KIT_DB_SCHEMA_VERSION) return yield* tooNew(version);
        return version < minimumVersion ? undefined : yield* sqlite(() => read(db));
      }),
    (snapshot) => sqlite(() => snapshot.close()).pipe(Effect.ignore),
  );
});

const CACHE_FINGERPRINT = KIT_VERSION;

export const readCacheEntries = (
  home: string,
  keys: ReadonlyArray<string>,
  maxAgeMs: number,
  now: number,
) =>
  keys.length === 0
    ? Effect.succeed<ReadonlyMap<string, string>>(new Map())
    : withKitDb(home, "read", (db) =>
        sqlite(() => {
          const hits = new Map<string, string>();
          const select = db.prepare(
            "SELECT fingerprint, fetched_at, payload FROM cache_entry WHERE key = ?",
          );
          for (const key of keys) {
            const row = select.get(key);
            const fetchedAt = row?.["fetched_at"];
            const payload = row?.["payload"];
            if (row?.["fingerprint"] !== CACHE_FINGERPRINT) continue;
            if (typeof fetchedAt !== "number" || typeof payload !== "string") continue;
            const age = now - fetchedAt;
            if (age >= 0 && age <= maxAgeMs) hits.set(key, payload);
          }
          return hits;
        }),
      ).pipe(
        Effect.map((hits): ReadonlyMap<string, string> => hits ?? new Map()),
        Effect.orElseSucceed((): ReadonlyMap<string, string> => new Map()),
      );

export const readCache = (home: string, key: string, maxAgeMs: number, now: number) =>
  readCacheEntries(home, [key], maxAgeMs, now).pipe(Effect.map((hits) => hits.get(key)));

export const writeCacheEntries = (
  home: string,
  entries: ReadonlyArray<readonly [key: string, payload: string]>,
  fetchedAt: number,
  now?: number,
) =>
  entries.length === 0
    ? Effect.void
    : withKitDb(home, "write", (db) =>
        inTransaction(
          db,
          Effect.flatMap(
            now === undefined ? Clock.currentTimeMillis : Effect.succeed(now),
            (currentNow) =>
              sqlite(() => {
                db.prepare("DELETE FROM cache_entry WHERE fingerprint <> ?").run(CACHE_FINGERPRINT);
                const upsert = db.prepare(
                  `INSERT INTO cache_entry (key, fingerprint, fetched_at, payload) VALUES (?, ?, ?, ?)
ON CONFLICT(key) DO UPDATE SET fingerprint = excluded.fingerprint, fetched_at = excluded.fetched_at, payload = excluded.payload
WHERE cache_entry.fetched_at < excluded.fetched_at OR cache_entry.fetched_at > ?`,
                );
                for (const [key, payload] of entries) {
                  upsert.run(key, CACHE_FINGERPRINT, fetchedAt, payload, currentNow);
                }
              }),
          ),
        ),
      ).pipe(Effect.ignore);

export const writeCache = (
  home: string,
  key: string,
  payload: string,
  fetchedAt: number,
  now?: number,
) => writeCacheEntries(home, [[key, payload]], fetchedAt, now);
