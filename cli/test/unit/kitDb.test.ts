import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { BunServices } from "@effect/platform-bun";
import { Clock, Deferred, Effect, Exit, Fiber, FileSystem, Layer } from "effect";
import { systemError } from "effect/PlatformError";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  inTransaction,
  kitDbFile,
  MIGRATIONS,
  probeKitDb,
  readCache,
  readCacheEntries,
  withKitDb,
  writeCache,
  writeCacheEntries,
} from "../../src/engine-native/kitDb";
import { KIT_VERSION } from "../../src/kitVersion";
import { createV1Store, storeSchema } from "../lib/kitStore";

/** Run `effect` on the real file system. */
const run = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem>): Promise<A> =>
  Effect.runPromise(effect.pipe(Effect.provide(BunServices.layer)));

const NOW = 1_700_000_000_000;
const DAY_MS = 86_400_000;
const liveClock = Clock.Clock.defaultValue();

const fixedClock = (read: () => number): Clock.Clock => ({
  currentTimeMillis: Effect.sync(read),
  currentTimeMillisUnsafe: read,
  currentTimeNanos: Effect.sync(() => BigInt(read()) * 1_000_000n),
  currentTimeNanosUnsafe: () => BigInt(read()) * 1_000_000n,
  monotonicTimeNanos: liveClock.monotonicTimeNanos,
  monotonicTimeNanosUnsafe: () => liveClock.monotonicTimeNanosUnsafe(),
  sleep: (duration) => liveClock.sleep(duration),
});

let home = "";

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "docks-kit-db-"));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

const READ_HOLDER = [
  'const { DatabaseSync } = require("node:sqlite");',
  "const db = new DatabaseSync(process.argv[1]);",
  'db.exec("BEGIN");',
  'db.prepare("SELECT count(*) AS n FROM held").get();',
  "const release = () => {",
  '  db.exec("COMMIT");',
  "  db.close();",
  '  process.stdout.write("released\\n");',
  "  process.exit(0);",
  "};",
  'process.stdin.once("data", release);',
  "setTimeout(release, 10_000);",
  'process.stdout.write("locked\\n");',
].join("\n");

const BUSY_PROBE = [
  'const { DatabaseSync } = require("node:sqlite");',
  "const db = new DatabaseSync(process.argv[1]);",
  "const pause = new Int32Array(new SharedArrayBuffer(4));",
  "for (;;) {",
  "  try {",
  '    db.prepare("SELECT count(*) AS n FROM held").get();',
  "  } catch (error) {",
  "    if ((error.errcode & 0xff) === 5) break;",
  "    throw error;",
  "  }",
  "  Atomics.wait(pause, 0, 0, 5);",
  "}",
  'process.stdout.write("busy\\n");',
].join("\n");

const readCopyOfStore = (query: string): Array<unknown> => {
  const copy = join(home, "copy-of-kit.db");
  copyFileSync(kitDbFile(home), copy);
  const db = new DatabaseSync(copy);
  try {
    return db.prepare(query).all();
  } finally {
    db.close();
  }
};

const openDescriptorsOf = (file: string): Array<string> =>
  readdirSync("/proc/self/fd").filter((fd) => {
    try {
      return readlinkSync(join("/proc/self/fd", fd)) === file;
    } catch {
      return false;
    }
  });

const failuresOf = <A, E>(exit: Exit.Exit<A, E>) =>
  Exit.isFailure(exit) ? exit.cause.reasons : [];

describe("kit store", () => {
  it("creates no store when a read finds no kit.db", async () => {
    expect(await run(readCache(home, "toolchain:bun", DAY_MS, NOW))).toBeUndefined();
    expect(existsSync(kitDbFile(home))).toBe(false);
  });

  it("leaves a legacy state.json alone: a read creates no store, and a write keeps the file", async () => {
    const legacy = join(home, ".docks-kit", "state.json");
    const content = JSON.stringify({ version: 1, ompSession: { selector: "a/b" } });
    mkdirSync(join(home, ".docks-kit"));
    writeFileSync(legacy, content);

    expect(await run(readCache(home, "toolchain:bun", DAY_MS, NOW))).toBeUndefined();
    expect(existsSync(kitDbFile(home))).toBe(false);

    await run(writeCache(home, "toolchain:bun", "1.4.5", NOW));
    expect(readFileSync(legacy, "utf8")).toBe(content);
    expect(existsSync(`${legacy}.migrated`)).toBe(false);
    const db = new DatabaseSync(kitDbFile(home), { readOnly: true });
    const rows = db.prepare("SELECT count(*) AS n FROM omp_session").get()?.["n"];
    db.close();
    expect(rows).toBe(0);
  });

  it("treats a corrupt SQLite store as a cache miss", async () => {
    mkdirSync(join(home, ".docks-kit"));
    writeFileSync(kitDbFile(home), "not a SQLite database");

    expect(await run(readCache(home, "toolchain:bun", DAY_MS, NOW))).toBeUndefined();
  });

  it("refuses a store from a newer schema and keeps its rows", async () => {
    await run(writeCache(home, "toolchain:bun", "1.4.5", NOW));
    const db = new DatabaseSync(kitDbFile(home));
    db.exec("PRAGMA user_version = 99");
    db.close();

    expect(await run(readCache(home, "toolchain:bun", DAY_MS, NOW))).toBeUndefined();
    expect(await run(Effect.flip(withKitDb(home, "write", () => Effect.void)))).toMatchObject({
      _tag: "KitDbTooNew",
      message:
        "~/.docks-kit/kit.db uses schema 99; this docks-kit knows schema 2. Upgrade docks-kit (docks-kit update).",
    });
    const after = new DatabaseSync(kitDbFile(home), { readOnly: true });
    const version = after.prepare("PRAGMA user_version").get()?.["user_version"];
    const rows = after.prepare("SELECT payload FROM cache_entry").all();
    after.close();
    expect(version).toBe(99);
    expect(rows).toEqual([{ payload: "1.4.5" }]);
  });

  it("probes an older store without a migration and a missing store without a file", async () => {
    const probe = () => probeKitDb(home, MIGRATIONS.length, () => "read");
    const read = () => run(probe());
    expect(await read()).toBeUndefined();
    expect(existsSync(kitDbFile(home))).toBe(false);

    createV1Store(home);
    const v1 = storeSchema(home);
    expect(await read()).toBeUndefined();
    expect(storeSchema(home)).toStrictEqual(v1);

    await run(writeCache(home, "toolchain:bun", "1.4.5", NOW));
    expect(await read()).toBe("read");

    const db = new DatabaseSync(kitDbFile(home));
    db.exec("PRAGMA user_version = 99");
    db.close();
    expect(await run(Effect.flip(probe()))).toMatchObject({ _tag: "KitDbTooNew" });
  });

  it("keeps the tables of every migration, so an older kit still opens the store", async () => {
    await run(writeCache(home, "toolchain:bun", "1.4.5", NOW));

    const db = new DatabaseSync(kitDbFile(home), { readOnly: true });
    const version = db.prepare("PRAGMA user_version").get()?.["user_version"];
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all();
    db.close();
    expect(version).toBe(MIGRATIONS.length);
    expect(tables).toEqual([
      { name: "cache_entry" },
      { name: "harness_selection" },
      { name: "omp_session" },
      { name: "review_dispatch" },
      { name: "telemetry_setting" },
    ]);
    expect(await run(readCache(home, "toolchain:bun", DAY_MS, NOW))).toBe("1.4.5");
  });

  it("creates a private store and directory under the selected home", async () => {
    await run(writeCache(home, "toolchain:bun", "1.4.5", NOW));

    const stateFile = kitDbFile(home);
    expect(existsSync(stateFile)).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(stateFile).mode & 0o777).toBe(0o600);
      expect(statSync(join(home, ".docks-kit")).mode & 0o777).toBe(0o700);
    }
  });

  it("tightens an existing permissive state directory to 0700", async () => {
    if (process.platform === "win32") return;
    mkdirSync(join(home, ".docks-kit"), { recursive: true, mode: 0o755 });
    chmodSync(join(home, ".docks-kit"), 0o755);

    await run(writeCache(home, "toolchain:bun", "1.4.5", NOW));

    expect(statSync(join(home, ".docks-kit")).mode & 0o777).toBe(0o700);
  });

  it("reads an existing store without changing its permissions", async () => {
    if (process.platform === "win32") return;
    await run(writeCache(home, "toolchain:bun", "1.4.5", NOW));
    chmodSync(join(home, ".docks-kit"), 0o755);
    chmodSync(kitDbFile(home), 0o644);

    expect(await run(readCache(home, "toolchain:bun", DAY_MS, NOW))).toBe("1.4.5");
    expect(statSync(join(home, ".docks-kit")).mode & 0o777).toBe(0o755);
    expect(statSync(kitDbFile(home)).mode & 0o777).toBe(0o644);
  });

  it("keeps the stores of separate homes independent", async () => {
    const otherHome = mkdtempSync(join(tmpdir(), "docks-kit-db-other-"));
    try {
      await run(writeCache(home, "toolchain:bun", "first", NOW));
      await run(writeCache(otherHome, "toolchain:bun", "second", NOW));

      expect(await run(readCache(home, "toolchain:bun", DAY_MS, NOW))).toBe("first");
      expect(await run(readCache(otherHome, "toolchain:bun", DAY_MS, NOW))).toBe("second");
    } finally {
      rmSync(otherHome, { recursive: true, force: true });
    }
  });

  it("reads a kit.db that cannot be opened as a miss and writes nothing to it", async () => {
    // A folder at the store path: SQLite cannot open it.
    mkdirSync(kitDbFile(home), { recursive: true });

    expect(await run(readCache(home, "toolchain:bun", DAY_MS, NOW))).toBeUndefined();
    expect(await run(writeCache(home, "toolchain:bun", "1.4.5", NOW))).toBeUndefined();
    expect(statSync(kitDbFile(home)).isDirectory()).toBe(true);
  });

  it.for([
    {
      label: "that another kit release wrote",
      hitAt: NOW,
      fingerprint: "0.0.0-older-release",
      missAt: NOW,
    },
    {
      label: "older than the maximum age",
      hitAt: NOW + DAY_MS,
      fingerprint: KIT_VERSION,
      missAt: NOW + DAY_MS + 1,
    },
    {
      label: "fetched after now",
      hitAt: NOW,
      fingerprint: KIT_VERSION,
      missAt: NOW - 1,
    },
  ])("misses a cached row $label", async ({ hitAt, fingerprint, missAt }) => {
    await run(writeCache(home, "toolchain:bun", "1.4.5", NOW));
    expect(await run(readCache(home, "toolchain:bun", DAY_MS, hitAt))).toBe("1.4.5");

    const db = new DatabaseSync(kitDbFile(home));
    try {
      db.prepare("UPDATE cache_entry SET fingerprint = ?").run(fingerprint);
    } finally {
      db.close();
    }

    expect(await run(readCache(home, "toolchain:bun", DAY_MS, missAt))).toBeUndefined();
  });

  it("refuses a store that another kit migrated to a newer schema between its first read and its lock", async () => {
    const file = kitDbFile(home);
    const prepare: (this: DatabaseSync, sql: string) => StatementSync = Reflect.get(
      DatabaseSync.prototype,
      "prepare",
    );
    let migratedByOther = false;
    const spy = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (
      this: DatabaseSync,
      sql: string,
    ): StatementSync {
      const statement = prepare.call(this, sql);
      if (migratedByOther || sql !== "PRAGMA user_version") return statement;
      migratedByOther = true;
      const get = statement.get.bind(statement);
      statement.get = () => {
        const row = get();
        const other = new DatabaseSync(file);
        try {
          other.exec("PRAGMA user_version = 99");
        } finally {
          other.close();
        }
        return row;
      };
      return statement;
    });
    try {
      const exit = await run(Effect.exit(withKitDb(home, "write", () => Effect.void)));

      expect(failuresOf(exit)).toMatchObject([{ error: { _tag: "KitDbTooNew" } }]);
    } finally {
      spy.mockRestore();
    }
    const after = new DatabaseSync(file, { readOnly: true });
    try {
      expect(after.prepare("PRAGMA user_version").get()).toEqual({ user_version: 99 });
    } finally {
      after.close();
    }
  });

  it("waits under its busy timeout for a reader of another process when it switches the store to WAL", async () => {
    const file = kitDbFile(home);
    mkdirSync(join(home, ".docks-kit"));
    const created = new DatabaseSync(file);
    created.exec("CREATE TABLE held (x INTEGER)");
    created.close();
    const holder = spawn(process.execPath, ["-e", READ_HOLDER, file], {
      stdio: ["pipe", "pipe", "ignore"],
    });
    let probe: ChildProcess | undefined;
    try {
      const exited = once(holder, "exit");
      const [locked] = await once(holder.stdout, "data");
      expect(String(locked)).toBe("locked\n");
      let printed = "";
      holder.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        printed += chunk;
      });
      probe = spawn(process.execPath, ["-e", BUSY_PROBE, file], {
        stdio: ["ignore", holder.stdin, "ignore"],
      });

      await run(writeCache(home, "toolchain:bun", "1.4.5", NOW));

      expect(await run(readCache(home, "toolchain:bun", DAY_MS, NOW))).toBe("1.4.5");
      expect(await exited).toEqual([0, null]);
      expect(printed).toBe("released\n");
    } finally {
      holder.kill();
      probe?.kill();
    }
  });

  it.for([
    {
      label: "a write",
      prepareStore: () => run(writeCache(home, "toolchain:bun", "1.4.5", NOW)),
      holderSetup: "SELECT count(*) AS n FROM cache_entry",
      act: () => run(writeCache(home, "toolchain:node", "24.0.0", NOW)),
      storeQuery: "SELECT key FROM cache_entry ORDER BY key",
      stored: [{ key: "toolchain:bun" }, { key: "toolchain:node" }],
    },
    {
      label: "the migration of a read",
      prepareStore: async () => {
        mkdirSync(join(home, ".docks-kit"));
      },
      holderSetup:
        "PRAGMA journal_mode = WAL; PRAGMA user_version = 0; SELECT count(*) AS n FROM sqlite_master",
      act: () => run(readCache(home, "toolchain:bun", DAY_MS, NOW)),
      storeQuery: "PRAGMA user_version",
      stored: [{ user_version: MIGRATIONS.length }],
    },
  ])(
    "folds the WAL into kit.db after $label while another handle keeps the store open",
    async ({ prepareStore, holderSetup, act, storeQuery, stored }) => {
      await prepareStore();
      const holder = new DatabaseSync(kitDbFile(home));
      try {
        holder.exec(holderSetup);
        await act();

        expect(readCopyOfStore(storeQuery)).toEqual(stored);
      } finally {
        holder.close();
      }
    },
  );

  it("does not block a write checkpoint when another handle holds an active read transaction", async () => {
    await run(writeCache(home, "toolchain:bun", "1.4.5", NOW));
    const reader = new DatabaseSync(kitDbFile(home), { readOnly: true });
    try {
      reader.exec("BEGIN; SELECT count(*) AS n FROM cache_entry;");
      const started = performance.now();
      await run(writeCache(home, "toolchain:node", "24.0.0", NOW));
      expect(performance.now() - started).toBeLessThan(1_000);
      expect(reader.prepare("SELECT key FROM cache_entry ORDER BY key").all()).toEqual([
        { key: "toolchain:bun" },
      ]);
      reader.exec("COMMIT");
      expect(reader.prepare("SELECT key FROM cache_entry ORDER BY key").all()).toEqual([
        { key: "toolchain:bun" },
        { key: "toolchain:node" },
      ]);
    } finally {
      reader.close();
    }
  });

  it("batches cache reads and writes in one connection while preserving per-key freshness and v0 migration", async () => {
    await run(writeCacheEntries(home, [], NOW));
    expect(existsSync(kitDbFile(home))).toBe(false);

    const origExec: (this: DatabaseSync, sql: string) => void = Reflect.get(
      DatabaseSync.prototype,
      "exec",
    );
    let walOpens = 0;
    const spy = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (
      this: DatabaseSync,
      sql: string,
    ) {
      if (sql.includes("PRAGMA journal_mode = WAL")) walOpens += 1;
      return origExec.call(this, sql);
    });
    try {
      await run(
        writeCacheEntries(
          home,
          [
            ["fresh", "1.0.0"],
            ["stale", "2.0.0"],
            ["wrong-fp", "3.0.0"],
            ["future", "4.0.0"],
          ],
          NOW,
        ),
      );
      expect(walOpens).toBe(1);

      const db = new DatabaseSync(kitDbFile(home));
      try {
        db.prepare("UPDATE cache_entry SET fetched_at = ? WHERE key = 'stale'").run(
          NOW - DAY_MS - 1,
        );
        db.prepare("UPDATE cache_entry SET fingerprint = 'old' WHERE key = 'wrong-fp'").run();
        db.prepare("UPDATE cache_entry SET fetched_at = ? WHERE key = 'future'").run(NOW + 1);
      } finally {
        db.close();
      }

      walOpens = 0;
      const hits = await run(
        readCacheEntries(home, ["fresh", "stale", "wrong-fp", "future", "missing"], DAY_MS, NOW),
      );
      expect(walOpens).toBe(1);
      expect([...hits.entries()]).toEqual([["fresh", "1.0.0"]]);

      await run(writeCacheEntries(home, [["guarded", "2.0.0"]], NOW + 10, NOW + 20));
      await run(writeCacheEntries(home, [["guarded", "1.0.0"]], NOW, NOW + 20));
      expect(await run(readCache(home, "guarded", DAY_MS, NOW + 20))).toBe("2.0.0");

      await run(writeCacheEntries(home, [["guarded", "3.0.0"]], NOW + 20, NOW + 20));
      expect(await run(readCache(home, "guarded", DAY_MS, NOW + 20))).toBe("3.0.0");

      await run(writeCacheEntries(home, [["future-recovery", "clock-skew"]], NOW + 50, NOW + 50));
      await run(writeCacheEntries(home, [["future-recovery", "recovered"]], NOW, NOW + 20));
      expect(await run(readCache(home, "future-recovery", DAY_MS, NOW + 20))).toBe("recovered");

      await run(writeCacheEntries(home, [["equal-tie", "2.0.0"]], 100, 100));
      await run(writeCacheEntries(home, [["equal-tie", "1.0.0"]], 100, 100));
      expect(await run(readCache(home, "equal-tie", DAY_MS, 100))).toBe("2.0.0");
    } finally {
      spy.mockRestore();
    }

    const v0Home = mkdtempSync(join(tmpdir(), "docks-kit-db-v0-"));
    try {
      mkdirSync(join(v0Home, ".docks-kit"));
      const v0 = new DatabaseSync(kitDbFile(v0Home));
      v0.exec("PRAGMA journal_mode = WAL; PRAGMA user_version = 0;");
      v0.close();
      expect((await run(readCacheEntries(v0Home, ["k"], DAY_MS, NOW))).size).toBe(0);
      const check = new DatabaseSync(kitDbFile(v0Home), { readOnly: true });
      try {
        expect(check.prepare("PRAGMA user_version").get()).toEqual({
          user_version: MIGRATIONS.length,
        });
      } finally {
        check.close();
      }
    } finally {
      rmSync(v0Home, { recursive: true, force: true });
    }
  });

  it("evaluates txNow inside the write transaction for paused writes and future-row recovery", async () => {
    let clockMs = 100;
    const clock = fixedClock(() => clockMs);
    const reached = Deferred.makeUnsafe<void>();
    const gate = Deferred.makeUnsafe<void>();
    let gatedOnce = false;
    const gatedFiles = Layer.unwrap(
      Effect.map(FileSystem.FileSystem, (real) =>
        FileSystem.layerNoop({
          ...real,
          makeDirectory: (path, options) => {
            if (!gatedOnce && path.endsWith(".docks-kit")) {
              gatedOnce = true;
              return Deferred.succeed(reached, undefined).pipe(
                Effect.andThen(Deferred.await(gate)),
                Effect.andThen(real.makeDirectory(path, options)),
              );
            }
            return real.makeDirectory(path, options);
          },
        }),
      ),
    ).pipe(Layer.provide(BunServices.layer));

    const olderFiber = Effect.runFork(
      writeCacheEntries(home, [["paused-key", "1.0.0"]], 100).pipe(
        Effect.provide(gatedFiles),
        Effect.provideService(Clock.Clock, clock),
      ),
    );
    await Effect.runPromise(Deferred.await(reached));

    clockMs = 110;
    await Effect.runPromise(
      writeCacheEntries(home, [["paused-key", "2.0.0"]], 110).pipe(
        Effect.provide(BunServices.layer),
        Effect.provideService(Clock.Clock, clock),
      ),
    );

    clockMs = 120;
    await Effect.runPromise(Deferred.succeed(gate, undefined));
    await Effect.runPromise(Fiber.join(olderFiber));
    expect(await run(readCache(home, "paused-key", DAY_MS, 120))).toBe("2.0.0");

    await run(writeCacheEntries(home, [["future-tx", "9.9.9"]], 200, 200));
    await Effect.runPromise(
      writeCacheEntries(home, [["future-tx", "recovered"]], 100).pipe(
        Effect.provide(BunServices.layer),
        Effect.provideService(Clock.Clock, clock),
      ),
    );
    expect(await run(readCache(home, "future-tx", DAY_MS, 120))).toBe("recovered");
  });

  it("fails with the checkpoint error and still closes the handle when the use leaves a transaction open", async () => {
    await run(writeCache(home, "toolchain:bun", "1.4.5", NOW));

    const exit = await run(
      Effect.exit(withKitDb(home, "write", (db) => Effect.sync(() => db.exec("BEGIN IMMEDIATE")))),
    );

    expect(failuresOf(exit)).toMatchObject([
      { error: { _tag: "KitDbFailed", message: expect.stringContaining("locked") } },
    ]);
    const other = new DatabaseSync(kitDbFile(home));
    try {
      expect(() => other.exec("BEGIN IMMEDIATE; COMMIT;")).not.toThrow();
    } finally {
      other.close();
    }
  });

  it("fails with the close error when the use closed the handle", async () => {
    await run(writeCache(home, "toolchain:bun", "1.4.5", NOW));

    const exit = await run(
      Effect.exit(withKitDb(home, "read", (db) => Effect.sync(() => db.close()))),
    );

    expect(failuresOf(exit)).toMatchObject([{ error: { _tag: "KitDbFailed" } }]);
  });

  it.skipIf(process.platform === "win32")(
    "gives the WAL files of a new kit.db mode 0600 under a permissive umask",
    async () => {
      const file = kitDbFile(home);
      const previous = process.umask(0o022);
      try {
        const modes = await run(
          withKitDb(home, "write", () =>
            Effect.sync(() =>
              [`${file}-wal`, `${file}-shm`].map((path) => statSync(path).mode & 0o777),
            ),
          ),
        );

        expect(modes).toEqual([0o600, 0o600]);
      } finally {
        process.umask(previous);
      }
    },
  );

  it.skipIf(process.platform !== "linux")("closes a new kit.db when its chmod fails", async () => {
    const file = kitDbFile(home);
    const failingChmod = Layer.unwrap(
      Effect.map(FileSystem.FileSystem, (real) =>
        FileSystem.layerNoop({
          ...real,
          chmod: (path, mode) =>
            path === file
              ? Effect.fail(
                  systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "chmod",
                    pathOrDescriptor: path,
                  }),
                )
              : real.chmod(path, mode),
        }),
      ),
    ).pipe(Layer.provide(BunServices.layer));

    const exit = await Effect.runPromise(
      Effect.exit(withKitDb(home, "write", () => Effect.void)).pipe(Effect.provide(failingChmod)),
    );

    expect(failuresOf(exit)).toMatchObject([{ error: { _tag: "PlatformError" } }]);
    expect(openDescriptorsOf(realpathSync(file))).toEqual([]);
  });
});

describe("kit store regions", () => {
  it("rolls back a transaction whose COMMIT fails and keeps the commit error", async () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(
        "PRAGMA foreign_keys = ON; CREATE TABLE parent (id INTEGER PRIMARY KEY); CREATE TABLE child (parent INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED);",
      );
      // A deferred foreign key fails at COMMIT, and SQLite keeps the transaction open.
      const exit = await Effect.runPromiseExit(
        inTransaction(
          db,
          Effect.sync(() => db.exec("INSERT INTO child (parent) VALUES (7)")),
        ),
      );

      expect(Exit.isFailure(exit) && exit.cause.reasons[0]).toMatchObject({
        error: { _tag: "KitDbFailed", message: expect.stringContaining("FOREIGN KEY") },
      });
      expect(db.prepare("SELECT count(*) AS n FROM child").get()?.["n"]).toBe(0);
      // No transaction stays open on the handle.
      expect(() => db.exec("BEGIN; ROLLBACK;")).not.toThrow();
    } finally {
      db.close();
    }
  });

  it("keeps the failure of the use when its ROLLBACK also fails", async () => {
    const db = new DatabaseSync(":memory:");
    try {
      const exit = await Effect.runPromiseExit(
        inTransaction(
          db,
          Effect.sync(() => db.exec("ROLLBACK")).pipe(
            Effect.andThen(Effect.fail({ _tag: "UseFailed" } as const)),
          ),
        ),
      );

      expect(failuresOf(exit)).toMatchObject([{ error: { _tag: "UseFailed" } }]);
    } finally {
      db.close();
    }
  });

  it("rolls back the transaction when an interrupt stops the use", async () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec("CREATE TABLE t (x INTEGER)");
      const started = Deferred.makeUnsafe<void>();
      const fiber = Effect.runFork(
        inTransaction(
          db,
          Effect.sync(() => db.exec("INSERT INTO t VALUES (1)")).pipe(
            Effect.andThen(Deferred.succeed(started, undefined)),
            Effect.andThen(Effect.never),
          ),
        ),
      );
      await Effect.runPromise(Deferred.await(started));
      await Effect.runPromise(Fiber.interrupt(fiber));

      expect(db.prepare("SELECT count(*) AS n FROM t").get()).toEqual({ n: 0 });
      expect(() => db.exec("BEGIN; ROLLBACK;")).not.toThrow();
    } finally {
      db.close();
    }
  });

  it.skipIf(process.platform === "win32")(
    "sets mode 0600 on a new kit.db also when an interrupt comes during its chmod",
    async () => {
      const reached = Deferred.makeUnsafe<void>();
      const gate = Deferred.makeUnsafe<void>();
      const file = kitDbFile(home);
      // The chmod of the new kit.db waits at a gate, so the interrupt comes inside it.
      const gatedFiles = Layer.unwrap(
        Effect.map(FileSystem.FileSystem, (real) =>
          FileSystem.layerNoop({
            ...real,
            chmod: (path, mode) =>
              path === file
                ? Deferred.succeed(reached, undefined).pipe(
                    Effect.andThen(Deferred.await(gate)),
                    Effect.andThen(real.chmod(path, mode)),
                  )
                : real.chmod(path, mode),
          }),
        ),
      ).pipe(Layer.provide(BunServices.layer));

      const fiber = Effect.runFork(
        writeCache(home, "toolchain:bun", "1.4.5", NOW).pipe(Effect.provide(gatedFiles)),
      );
      await Effect.runPromise(Deferred.await(reached));
      const interrupted = Effect.runPromise(Fiber.interrupt(fiber));
      await Effect.runPromise(Deferred.succeed(gate, undefined));
      await interrupted;

      expect(statSync(file).mode & 0o777).toBe(0o600);
    },
  );
});

// An installed store has run every shipped migration, so a changed entry would never run there.
it("keeps every shipped migration unchanged", () => {
  const SHIPPED = [
    "8fde4b72400936330b475e47e275ed247e1fb4b019f4d5cc81e5fc70e2a05086",
    "b54d47c18495532f5ebe9ea0e0cd12fbadc882a4c5aeb8a63fdf229c2ce9c585",
  ];
  expect(
    MIGRATIONS.slice(0, SHIPPED.length).map((sql) =>
      createHash("sha256").update(sql).digest("hex"),
    ),
    "a shipped kit.db migration changed: restore it and append a new migration to MIGRATIONS",
  ).toEqual(SHIPPED);
});
