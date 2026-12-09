/**
 * Per-machine kit store at ~/.docks-kit/kit.db. This module is the only code
 * that opens the database: it applies the schema migrations and serves the
 * network lookup cache. Each open handle is a scoped resource of `withKitDb`;
 * each `node:sqlite` call runs in `Effect.try` with a typed failure.
 */
import { DatabaseSync } from "node:sqlite";
import { Effect, Exit, FileSystem, Schema } from "effect";

import { GENERATED_PACKAGE_VERSION } from "../generated/sotPayload";
import { errorMessage } from "./errorText";
import { p } from "./exec";
import { pathExists } from "./fileText";

/**
 * Append-only: a release that changes the schema appends one SQL string.
 * `kitDb.test.ts` pins each shipped entry. cache_entry may be dropped and
 * recreated because every row can be refetched.
 */
export const MIGRATIONS: ReadonlyArray<string> = [
  // harness_selection has had no use since 0.24.0, and omp_session has had
  // no use since 0.32.0, which removed the free-model launcher. They stay only
  // to keep schema 1, which older kits still open; nothing reads or writes them.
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
];

export const KIT_DB_SCHEMA_VERSION: number = MIGRATIONS.length;

/** The store uses a schema that is newer than this kit knows; `message` tells the user to upgrade. */
export class KitDbTooNew extends Schema.TaggedError<
  KitDbTooNew,
  { readonly brand: unique symbol }
>()("KitDbTooNew", { message: Schema.String }) {}

/** A `node:sqlite` call failed; `message` is the message of its error, which `cause` keeps. */
export class KitDbFailed extends Schema.TaggedError<
  KitDbFailed,
  { readonly brand: unique symbol }
>()("KitDbFailed", {
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

/** Run the `node:sqlite` call `run`; a throw fails with `KitDbFailed`. */
const sqlite = <A>(run: () => A) =>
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

/**
 * Run `use` inside `BEGIN IMMEDIATE`: commit after a success; roll back after
 * a failure of `use` or of the commit, or an interrupt, and keep the original
 * failure. The begin, the commit, and the rollback are not interrupted.
 */
export const inTransaction = <A, E, R>(db: DatabaseSync, use: Effect.Effect<A, E, R>) =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      yield* sqlite(() => db.exec("BEGIN IMMEDIATE"));
      // A failed COMMIT, such as a deferred foreign key, can leave the transaction open.
      const exit = yield* Effect.exit(
        Effect.flatMap(restore(use), (value) =>
          Effect.as(
            sqlite(() => db.exec("COMMIT")),
            value,
          ),
        ),
      );
      if (Exit.isSuccess(exit)) return exit.value;
      // SQLite can roll back by itself (for example on SQLITE_FULL); keep the original failure.
      yield* sqlite(() => db.exec("ROLLBACK")).pipe(Effect.ignore);
      return yield* exit;
    }),
  );

const tooNew = (version: number): KitDbTooNew =>
  new KitDbTooNew({
    message: `~/.docks-kit/kit.db uses schema ${version}; this docks-kit knows schema ${KIT_DB_SCHEMA_VERSION}. Upgrade docks-kit (docks-kit update).`,
  });

/** Succeeds with true when this call applied migrations. */
const migrate = Effect.fnUntraced(function* (db: DatabaseSync) {
  const current = yield* userVersion(db);
  if (current > KIT_DB_SCHEMA_VERSION) return yield* tooNew(current);
  if (current === KIT_DB_SCHEMA_VERSION) return false;
  return yield* inTransaction(
    db,
    Effect.gen(function* () {
      // Another process, possibly a newer kit, can migrate between the first
      // read and the lock; never lower its version.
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

/**
 * Open kit.db, migrate it, and run `use`. A read without kit.db creates
 * nothing and gives undefined. The handle is a scoped resource: its release
 * checkpoints after a successful write or migration and then closes the
 * handle, and a failed checkpoint or close fails with `KitDbFailed`.
 */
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
  // A read of an existing kit.db changes no permissions. SQLite still opens
  // it read-write in WAL mode, so a read can need write access; the cache
  // readers treat a failed read as a miss.
  const secure = access === "write" || !exists;
  if (secure) {
    // `mode` applies only when mkdir creates the path, so an existing permissive
    // ~/.docks-kit would keep its mode.
    yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
    yield* fs.chmod(directory, 0o700);
  }

  let migrated = false;
  // The open and the chmod of a new kit.db are one acquire, which an interrupt
  // does not split; a failed chmod closes the handle before it fails.
  const open = sqlite(() => new DatabaseSync(file)).pipe(
    Effect.tap((db) =>
      secure && process.platform !== "win32"
        ? // SQLite gives the -wal and -shm files the mode of the main file.
          fs
            .chmod(file, 0o600)
            .pipe(Effect.onError(() => sqlite(() => db.close()).pipe(Effect.ignore)))
        : Effect.void,
    ),
  );
  return yield* Effect.acquireUseRelease(
    open,
    (db) =>
      Effect.gen(function* () {
        // busy_timeout first: the switch to WAL needs a lock.
        yield* sqlite(() =>
          db.exec(
            "PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;",
          ),
        );
        migrated = yield* migrate(db);
        return yield* use(db);
      }),
    (db, exit) => {
      // Fold the WAL into kit.db so a copy of kit.db alone holds every row.
      // A read can migrate too, so it checkpoints after a migration.
      const checkpoint =
        Exit.isSuccess(exit) && (access === "write" || migrated)
          ? sqlite(() => db.exec("PRAGMA wal_checkpoint(TRUNCATE)"))
          : Effect.void;
      // The handle closes also after a failed checkpoint; a failed close wins, as `finally` did.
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

// A new kit release refetches every cached row.
const CACHE_FINGERPRINT = GENERATED_PACKAGE_VERSION;

/** A fresh cached payload; every failure is a miss. */
export const readCache = (home: string, key: string, maxAgeMs: number, now: number) =>
  withKitDb(home, "read", (db) =>
    sqlite(() => {
      const row = db
        .prepare("SELECT fingerprint, fetched_at, payload FROM cache_entry WHERE key = ?")
        .get(key);
      const fetchedAt = row?.["fetched_at"];
      const payload = row?.["payload"];
      if (row?.["fingerprint"] !== CACHE_FINGERPRINT) return undefined;
      if (typeof fetchedAt !== "number" || typeof payload !== "string") return undefined;
      const age = now - fetchedAt;
      return age >= 0 && age <= maxAgeMs ? payload : undefined;
    }),
  ).pipe(Effect.orElseSucceed(() => undefined));

/** Store a successful lookup; a failed write does nothing. */
export const writeCache = (home: string, key: string, payload: string, now: number) =>
  withKitDb(
    home,
    "write",
    (db) =>
      inTransaction(
        db,
        sqlite(() => {
          db.prepare("DELETE FROM cache_entry WHERE fingerprint <> ?").run(CACHE_FINGERPRINT);
          db.prepare(
            `INSERT INTO cache_entry (key, fingerprint, fetched_at, payload) VALUES (?, ?, ?, ?)
ON CONFLICT(key) DO UPDATE SET fingerprint = excluded.fingerprint, fetched_at = excluded.fetched_at, payload = excluded.payload`,
          ).run(key, CACHE_FINGERPRINT, now, payload);
        }),
      ),
    // The cache is an optimization; the next run fetches again.
  ).pipe(Effect.ignore);
