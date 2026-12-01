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
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { kitDbFile, readCache, withKitDb, writeCache } from "../../src/engine-native/kitDb";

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
  it("creates no store when a read finds no kit.db", () => {
    expect(readCache(home, "toolchain:bun", DAY_MS, NOW)).toBeUndefined();
    expect(existsSync(kitDbFile(home))).toBe(false);
  });

  it("leaves a legacy state.json alone: a read creates no store, and a write keeps the file", () => {
    const legacy = join(home, ".docks-kit", "state.json");
    const content = JSON.stringify({ version: 1, ompSession: { selector: "a/b" } });
    mkdirSync(join(home, ".docks-kit"));
    writeFileSync(legacy, content);

    expect(readCache(home, "toolchain:bun", DAY_MS, NOW)).toBeUndefined();
    expect(existsSync(kitDbFile(home))).toBe(false);

    writeCache(home, "toolchain:bun", "1.4.5", NOW);
    expect(readFileSync(legacy, "utf8")).toBe(content);
    expect(existsSync(`${legacy}.migrated`)).toBe(false);
    const db = new DatabaseSync(kitDbFile(home), { readOnly: true });
    const rows = db.prepare("SELECT count(*) AS n FROM omp_session").get()?.["n"];
    db.close();
    expect(rows).toBe(0);
  });

  it("treats a corrupt SQLite store as a cache miss", () => {
    mkdirSync(join(home, ".docks-kit"));
    writeFileSync(kitDbFile(home), "not a SQLite database");

    expect(readCache(home, "toolchain:bun", DAY_MS, NOW)).toBeUndefined();
  });

  it("refuses a store from a newer schema and keeps its rows", () => {
    writeCache(home, "toolchain:bun", "1.4.5", NOW);
    const db = new DatabaseSync(kitDbFile(home));
    db.exec("PRAGMA user_version = 99");
    db.close();

    expect(readCache(home, "toolchain:bun", DAY_MS, NOW)).toBeUndefined();
    expect(() => withKitDb(home, "write", () => undefined)).toThrow(
      /schema 99.*Upgrade docks-kit/s,
    );
    const after = new DatabaseSync(kitDbFile(home), { readOnly: true });
    const version = after.prepare("PRAGMA user_version").get()?.["user_version"];
    const rows = after.prepare("SELECT payload FROM cache_entry").all();
    after.close();
    expect(version).toBe(99);
    expect(rows).toEqual([{ payload: "1.4.5" }]);
  });

  it("keeps schema 1 with its unused tables, so an older kit still opens the store", () => {
    writeCache(home, "toolchain:bun", "1.4.5", NOW);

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
    expect(readCache(home, "toolchain:bun", DAY_MS, NOW)).toBe("1.4.5");
  });

  it("creates a private store and directory under the selected home", () => {
    writeCache(home, "toolchain:bun", "1.4.5", NOW);

    const stateFile = kitDbFile(home);
    expect(existsSync(stateFile)).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(stateFile).mode & 0o777).toBe(0o600);
      expect(statSync(join(home, ".docks-kit")).mode & 0o777).toBe(0o700);
    }
  });

  it("tightens an existing permissive state directory to 0700", () => {
    if (process.platform === "win32") return;
    mkdirSync(join(home, ".docks-kit"), { recursive: true, mode: 0o755 });
    chmodSync(join(home, ".docks-kit"), 0o755);

    writeCache(home, "toolchain:bun", "1.4.5", NOW);

    expect(statSync(join(home, ".docks-kit")).mode & 0o777).toBe(0o700);
  });

  it("reads an existing store without changing its permissions", () => {
    if (process.platform === "win32") return;
    writeCache(home, "toolchain:bun", "1.4.5", NOW);
    chmodSync(join(home, ".docks-kit"), 0o755);
    chmodSync(kitDbFile(home), 0o644);

    expect(readCache(home, "toolchain:bun", DAY_MS, NOW)).toBe("1.4.5");
    expect(statSync(join(home, ".docks-kit")).mode & 0o777).toBe(0o755);
    expect(statSync(kitDbFile(home)).mode & 0o777).toBe(0o644);
  });

  it("keeps the stores of separate homes independent", () => {
    const otherHome = mkdtempSync(join(tmpdir(), "docks-kit-db-other-"));
    try {
      writeCache(home, "toolchain:bun", "first", NOW);
      writeCache(otherHome, "toolchain:bun", "second", NOW);

      expect(readCache(home, "toolchain:bun", DAY_MS, NOW)).toBe("first");
      expect(readCache(otherHome, "toolchain:bun", DAY_MS, NOW)).toBe("second");
    } finally {
      rmSync(otherHome, { recursive: true, force: true });
    }
  });
});
