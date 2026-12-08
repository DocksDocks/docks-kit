import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BunServices } from "@effect/platform-bun";
import { Deferred, Effect, Exit, Fiber, FileSystem, Layer } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  inTransaction,
  kitDbFile,
  MIGRATIONS,
  readCache,
  withKitDb,
  writeCache,
} from "../../src/engine-native/kitDb";

/** Run `effect` on the real file system. */
const run = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem>): Promise<A> =>
  Effect.runPromise(effect.pipe(Effect.provide(BunServices.layer)));

const NOW = 1_700_000_000_000;
const DAY_MS = 86_400_000;

let home = "";

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "docks-kit-db-"));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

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
        "~/.docks-kit/kit.db uses schema 99; this docks-kit knows schema 1. Upgrade docks-kit (docks-kit update).",
    });
    const after = new DatabaseSync(kitDbFile(home), { readOnly: true });
    const version = after.prepare("PRAGMA user_version").get()?.["user_version"];
    const rows = after.prepare("SELECT payload FROM cache_entry").all();
    after.close();
    expect(version).toBe(99);
    expect(rows).toEqual([{ payload: "1.4.5" }]);
  });

  it("keeps schema 1 with its unused tables, so an older kit still opens the store", async () => {
    await run(writeCache(home, "toolchain:bun", "1.4.5", NOW));

    const db = new DatabaseSync(kitDbFile(home), { readOnly: true });
    const version = db.prepare("PRAGMA user_version").get()?.["user_version"];
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all();
    db.close();
    expect(version).toBe(1);
    expect(tables).toEqual([
      { name: "cache_entry" },
      { name: "harness_selection" },
      { name: "omp_session" },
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
  const SHIPPED = ["8fde4b72400936330b475e47e275ed247e1fb4b019f4d5cc81e5fc70e2a05086"];
  expect(
    MIGRATIONS.slice(0, SHIPPED.length).map((sql) =>
      createHash("sha256").update(sql).digest("hex"),
    ),
    "a shipped kit.db migration changed: restore it and append a new migration to MIGRATIONS",
  ).toEqual(SHIPPED);
});
