import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { BunServices } from "@effect/platform-bun";
import { Effect, type FileSystem, Result } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";

import { openTelemetrySnapshot } from "../../../SoT/.omp/plugin/extensions/review-telemetry-core.ts";
import { kitDbFile, MIGRATIONS } from "../../src/telemetry/kitDb";
import {
  parseDispatchRow,
  recordDispatch,
  setTelemetry,
  telemetryState,
} from "../../src/telemetry/reviewTelemetry";
import { KIT_VERSION } from "../../src/kitVersion";
import config from "../../scripts/pluginContent/config.json" with { type: "json" };
import { BUN_RUNTIME, cliEntry } from "../lib/cliEntry";
import { childEnv, isolatedHomeEnv, REPO_DIR } from "../lib/goldenResources";
import { createV1Store, storeSchema } from "../lib/kitStore";
import { SPAWN_TIMEOUT_MS } from "../lib/spawnTimeout";

const homes: Array<string> = [];

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function newHome(): string {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "telemetry-test-")));
  homes.push(home);
  return home;
}

function telemetry(home: string, args: ReadonlyArray<string>, input = "") {
  return spawnSync(BUN_RUNTIME, [cliEntry(), "telemetry", ...args], {
    cwd: home,
    encoding: "utf8",
    env: childEnv({ HOME: home, USERPROFILE: home }),
    input,
  });
}

const LATER = Date.now() + 3_600_000;

const ROW = {
  dispatchKey: "session-1",
  repository: "github.com/DocksDocks/fixture",
  plan: 7,
  phase: "code",
  round: 3,
  lens: "correctness",
  reason: "repair-check",
  agent: "code-reviewer",
  models: ["openai-codex/gpt-6.2-sol"],
  intendedRoute: "openai-codex/gpt-6.2-sol:high",
  fallbackRoutes: ["anthropic/claude-sonnet-5-5:high"],
  startedAt: LATER,
  endedAt: LATER + 60_000,
  tokens: { input: 10, output: 20, cacheRead: 30, cacheWrite: 40, total: 100 },
  cost: 0.25,
  ompVersion: "19.4.11",
};

type Row = Record<string, unknown>;

const rowText = (changes: Row = {}): string => JSON.stringify({ ...ROW, ...changes });

const startedNow = (): Row => {
  const startedAt = Date.now();
  return { startedAt, endedAt: startedAt + 1_000 };
};

function storedRows(home: string): Array<Row> {
  const db = new DatabaseSync(kitDbFile(home), { readOnly: true });
  try {
    return db.prepare("SELECT * FROM review_dispatch ORDER BY dispatch_key").all();
  } finally {
    db.close();
  }
}

function enabledSince(stdout: string, home: string, rows: number): string | undefined {
  const [state = "", ...rest] = stdout.split("\n");
  expect(rest).toStrictEqual([`database: ${kitDbFile(home)}`, `review dispatch rows: ${rows}`, ""]);
  if (state === "telemetry: off") return undefined;
  const since = /^telemetry: on since (\S+)$/.exec(state)?.[1];
  expect(since, state).toBeDefined();
  return since;
}

describe("docks-kit telemetry", () => {
  it(
    "prints the status lines that the self-improvement skill names as its opt-in",
    () => {
      const skill = readFileSync(
        resolve(
          import.meta.dirname,
          "..",
          "..",
          "..",
          config.pluginDir,
          "skills",
          "self-improvement",
          "SKILL.md",
        ),
        "utf8",
      );
      const home = newHome();
      const [off = ""] = telemetry(home, ["status"]).stdout.split("\n");
      const [on = ""] = telemetry(home, ["on"]).stdout.split("\n");
      expect(off).not.toBe("");
      expect(on).toMatch(/ \S+$/);
      expect(skill).toContain(`\`${on.replace(/\S+$/, "")}\``);
      expect(skill).toContain(`\`${off}\``);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "is off by default without creating kit.db, and on keeps its start until off",
    () => {
      const home = newHome();
      const status = telemetry(home, ["status"]);
      expect(status.status, status.stderr).toBe(0);
      expect(enabledSince(status.stdout, home, 0)).toBeUndefined();
      expect(existsSync(kitDbFile(home))).toBe(false);

      const before = Date.now();
      const on = telemetry(home, ["on"]);
      expect(on.status, on.stderr).toBe(0);
      const since = Date.parse(enabledSince(on.stdout, home, 0) ?? "");
      expect(since).toBeGreaterThanOrEqual(before);
      expect(since).toBeLessThanOrEqual(Date.now());

      const again = telemetry(home, ["on"]);
      expect(enabledSince(again.stdout, home, 0)).toBe(new Date(since).toISOString());

      const off = telemetry(home, ["off"]);
      expect(off.status, off.stderr).toBe(0);
      expect(enabledSince(off.stdout, home, 0)).toBeUndefined();

      const unknown = telemetry(home, ["enable"]);
      expect(unknown.status).toBe(2);
      expect(unknown.stderr).toContain("Unknown telemetry action 'enable'");
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "reads closed and live WAL state without changing the store",
    () => {
      const home = join(newHome(), "WAL #1");
      const file = kitDbFile(home);
      const since = 1_700_000_000_000;
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      const seed = new DatabaseSync(file);
      try {
        chmodSync(file, 0o600);
        seed.exec("PRAGMA journal_mode = WAL");
        for (const sql of MIGRATIONS.slice(0, 2)) seed.exec(sql);
        seed.exec("PRAGMA user_version = 2");
        seed.prepare("INSERT INTO telemetry_setting VALUES (1, ?, ?)").run(since, since);
        expect(seed.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get()).toEqual({
          busy: 0,
          log: 0,
          checkpointed: 0,
        });
      } finally {
        seed.close();
      }
      expect(existsSync(`${file}-wal`)).toBe(false);
      expect(existsSync(`${file}-shm`)).toBe(false);

      const bytes = readFileSync(file);
      const { ino, mode, mtimeNs } = statSync(file, { bigint: true });
      const status = () => {
        const result = telemetry(home, ["status"]);
        expect(result.status, result.stderr).toBe(0);
        expect(statSync(file, { bigint: true })).toMatchObject({ ino, mode, mtimeNs });
        expect(readFileSync(file).equals(bytes)).toBe(true);
        return enabledSince(result.stdout, home, 0);
      };
      expect(status()).toBe(new Date(since).toISOString());

      const writer = new DatabaseSync(file);
      try {
        writer.exec("PRAGMA wal_autocheckpoint = 0");
        writer.exec(
          "UPDATE telemetry_setting SET enabled_since = NULL, changed_at = changed_at + 1",
        );
        expect(statSync(`${file}-wal`).size).toBeGreaterThan(0);
        expect(status()).toBeUndefined();
      } finally {
        writer.close();
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "rejects writes through closed and live WAL snapshots",
    () => {
      const home = newHome();
      const file = join(home, "kit.db");
      const seed = new DatabaseSync(file);
      try {
        chmodSync(file, 0o600);
        seed.exec("PRAGMA journal_mode = WAL");
        for (const sql of MIGRATIONS.slice(0, 2)) seed.exec(sql);
        seed.exec("PRAGMA user_version = 2; INSERT INTO telemetry_setting VALUES (1, 100, 100)");
      } finally {
        seed.close();
      }
      expect(existsSync(`${file}-wal`)).toBe(false);
      expect(existsSync(`${file}-shm`)).toBe(false);

      const source = `
        import { openTelemetrySnapshot } from "./SoT/.omp/plugin/extensions/review-telemetry-core.ts";
        const { db, close } = openTelemetrySnapshot(${JSON.stringify(file)});
        try {
          db.exec("UPDATE telemetry_setting SET enabled_since = NULL WHERE id = 1");
        } catch (error) {
          console.log(error.code + ":" + error.errcode);
        } finally {
          close();
        }
      `;
      const expectReadOnly = () => {
        const result = spawnSync(BUN_RUNTIME, ["-e", source], {
          cwd: REPO_DIR,
          env: isolatedHomeEnv(home),
          encoding: "utf8",
          timeout: 30_000,
          killSignal: "SIGKILL",
        });
        expect(
          result.status,
          `signal=${String(result.signal)} error=${String(result.error)} stderr=${result.stderr}`,
        ).toBe(0);
        expect(result.stdout).toBe("ERR_SQLITE_ERROR:8\n");
      };
      expectReadOnly();
      const writer = new DatabaseSync(file);
      try {
        writer.exec("INSERT INTO harness_selection VALUES ('omp')");
        expect(statSync(`${file}-wal`).size).toBeGreaterThan(0);
        expectReadOnly();
        expect(writer.prepare("SELECT * FROM telemetry_setting").get()).toEqual({
          id: 1,
          enabled_since: 100,
          changed_at: 100,
        });
      } finally {
        writer.close();
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it("keeps consent and schema in the same snapshot across a WAL opt-out", () => {
    const file = join(newHome(), "kit.db");
    const consent = "SELECT enabled_since FROM telemetry_setting WHERE id = 1";
    const writer = new DatabaseSync(file);
    try {
      writer.exec("PRAGMA journal_mode = WAL");
      for (const sql of MIGRATIONS.slice(0, 2)) writer.exec(sql);
      writer.exec("PRAGMA user_version = 2; INSERT INTO telemetry_setting VALUES (1, 100, 100)");

      const pinned = openTelemetrySnapshot(file);
      try {
        writer.exec(`BEGIN;
          UPDATE telemetry_setting SET enabled_since = NULL, changed_at = 101;
          PRAGMA user_version = 3;
          COMMIT;`);
        expect(pinned.version).toBe(2);
        expect(pinned.db.prepare(consent).get()).toEqual({ enabled_since: 100 });
      } finally {
        pinned.close();
      }

      const fresh = openTelemetrySnapshot(file);
      try {
        expect(fresh.version).toBe(3);
        expect(fresh.db.prepare(consent).get()).toEqual({ enabled_since: null });
      } finally {
        fresh.close();
      }
    } finally {
      writer.close();
    }
  });

  it(
    "stores a dispatch that starts while telemetry is on, and nothing while it is off",
    () => {
      const home = newHome();
      const before = telemetry(home, ["record"], rowText());
      expect(before.status, before.stderr).toBe(0);
      expect(existsSync(kitDbFile(home))).toBe(false);

      telemetry(home, ["on"]);
      const stored = telemetry(home, ["record"], rowText());
      expect(stored.status, stored.stderr).toBe(0);
      expect(storedRows(home)).toStrictEqual([
        expect.objectContaining({
          dispatch_key: "session-1",
          repository: "github.com/DocksDocks/fixture",
          plan: 7,
          phase: "code",
          round: 3,
          lens: "correctness",
          reason: "repair-check",
          agent: "code-reviewer",
          models: '["openai-codex/gpt-6.2-sol"]',
          intended_route: "openai-codex/gpt-6.2-sol:high",
          fallback_routes: '["anthropic/claude-sonnet-5-5:high"]',
          started_at: LATER,
          ended_at: LATER + 60_000,
          duration_ms: 60_000,
          input_tokens: 10,
          output_tokens: 20,
          cache_read_tokens: 30,
          cache_write_tokens: 40,
          total_tokens: 100,
          cost: 0.25,
          omp_version: "19.4.11",
          kit_version: KIT_VERSION,
        }),
      ]);

      telemetry(home, ["off"]);
      const after = telemetry(home, ["record"], rowText({ dispatchKey: "session-2" }));
      expect(after.status, after.stderr).toBe(0);
      expect(storedRows(home).map((row) => row["dispatch_key"])).toStrictEqual(["session-1"]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "stores nothing from a dispatch that started before telemetry was turned on",
    () => {
      const home = newHome();
      const started = startedNow();
      telemetry(home, ["on"]);
      const record = telemetry(home, ["record"], rowText(started));
      expect(record.status, record.stderr).toBe(0);
      expect(storedRows(home)).toStrictEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "stores nothing from a dispatch that started in an earlier enabled interval",
    () => {
      const home = newHome();
      telemetry(home, ["on"]);
      const started = startedNow();
      telemetry(home, ["off"]);
      telemetry(home, ["on"]);
      const stale = telemetry(home, ["record"], rowText(started));
      expect(stale.status, stale.stderr).toBe(0);
      expect(storedRows(home)).toStrictEqual([]);

      const current = telemetry(home, ["record"], rowText({ dispatchKey: "session-2" }));
      expect(current.status, current.stderr).toBe(0);
      expect(storedRows(home).map((row) => row["dispatch_key"])).toStrictEqual(["session-2"]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "leaves a v1 kit.db unmigrated on status, off, and a record while off, and migrates it on",
    () => {
      const home = newHome();
      createV1Store(home);
      const v1 = storeSchema(home);
      expect(v1.version).toBe(1);

      const status = telemetry(home, ["status"]);
      expect(status.status, status.stderr).toBe(0);
      expect(enabledSince(status.stdout, home, 0)).toBeUndefined();
      expect(telemetry(home, ["record"], rowText()).status).toBe(0);
      expect(telemetry(home, ["off"]).status).toBe(0);
      expect(storeSchema(home)).toStrictEqual(v1);

      expect(telemetry(home, ["on"]).status).toBe(0);
      expect(storeSchema(home)).toStrictEqual({
        version: MIGRATIONS.length,
        tables: [...v1.tables, "review_dispatch", "telemetry_setting"],
      });
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "keeps one row per dispatch: a later record of the same run updates it, another run of the session does not",
    () => {
      const home = newHome();
      telemetry(home, ["on"]);
      telemetry(home, ["record"], rowText());
      const later = {
        endedAt: LATER + 90_000,
        tokens: { input: 11, output: 22, cacheRead: 33, cacheWrite: 44, total: 110 },
        cost: 0.5,
      };
      expect(telemetry(home, ["record"], rowText(later)).status).toBe(0);
      expect(
        telemetry(
          home,
          ["record"],
          rowText({ startedAt: LATER + 200_000, endedAt: LATER + 201_000 }),
        ).status,
      ).toBe(0);
      expect(telemetry(home, ["record"], rowText({ endedAt: LATER + 70_000 })).status).toBe(0);

      expect(storedRows(home)).toStrictEqual([
        expect.objectContaining({
          dispatch_key: "session-1",
          started_at: LATER,
          ended_at: LATER + 90_000,
          duration_ms: 90_000,
          total_tokens: 110,
          cost: 0.5,
        }),
      ]);
      expect(enabledSince(telemetry(home, ["status"]).stdout, home, 1)).toBeDefined();
    },
    SPAWN_TIMEOUT_MS,
  );

  it.each([
    ["a reason outside the closed list", rowText({ reason: "extra-pass" })],
    ["a lens outside the closed list", rowText({ lens: "style" })],
    ["a panel lens on a plan round", rowText({ phase: "plan", lens: "correctness" })],
    ["an end before the start", rowText({ endedAt: LATER - 1 })],
    ["a cost without tokens", rowText({ tokens: null })],
    ["a negative token count", rowText({ tokens: { ...ROW.tokens, output: -1 } })],
    ["a repository without a host", rowText({ repository: "DocksDocks/fixture" })],
    ["a field that the row does not define", rowText({ prompt: "secret" })],
    ["text that is not JSON", "Dispatch: github.com/DocksDocks/fixture#7"],
  ])(
    "refuses %s and stores nothing",
    (_label, input) => {
      const home = newHome();
      telemetry(home, ["on"]);
      const refused = telemetry(home, ["record"], input);
      expect(refused.status).toBe(2);
      expect(refused.stderr).toContain("telemetry record refused the row: ");
      expect(storedRows(home)).toStrictEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it("returns TelemetryState from setTelemetry and avoids count(*) in recordDispatch", async () => {
    const home = newHome();
    const run = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem>) =>
      Effect.runPromise(effect.pipe(Effect.provide(BunServices.layer)));
    const parsed = parseDispatchRow(rowText());
    if (typeof parsed === "string") throw new Error(parsed);

    expect(await run(setTelemetry(home, false, 1_000))).toEqual({ enabledSince: null, rows: 0 });
    expect(existsSync(kitDbFile(home))).toBe(false);

    const onState = await run(setTelemetry(home, true, 1_000));
    expect(onState).toEqual({ enabledSince: 1_000, rows: 0 });

    const origPrepare: (this: DatabaseSync, sql: string) => StatementSync = Reflect.get(
      DatabaseSync.prototype,
      "prepare",
    );
    let countQueries = 0;
    const spy = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (
      this: DatabaseSync,
      sql: string,
    ) {
      if (sql.includes("count(*)")) countQueries += 1;
      return origPrepare.call(this, sql);
    });
    try {
      expect(await run(recordDispatch(home, parsed, 2_000))).toBe(true);
      expect(countQueries).toBe(0);

      expect(await run(setTelemetry(home, false, 3_000))).toEqual({
        enabledSince: null,
        rows: 1,
      });
      expect(countQueries).toBe(1);

      countQueries = 0;
      expect(await run(setTelemetry(home, false, 4_000))).toEqual({
        enabledSince: null,
        rows: 1,
      });
      expect(countQueries).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("retries SQLITE_BUSY in probeKitDb across an exclusive lock and fails immediately on non-busy errors", async () => {
    const run = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem>) =>
      Effect.runPromise(effect.pipe(Effect.provide(BunServices.layer)));
    const home = newHome();
    await run(setTelemetry(home, true, 1_000));
    const parsed = parseDispatchRow(rowText());
    if (typeof parsed === "string") throw new Error(parsed);

    const runUnderExclusiveLock = async <T>(file: string, action: () => Promise<T>): Promise<T> => {
      const locker = new DatabaseSync(file);
      let inTransaction = false;
      let released = false;
      const releaseLocker = () => {
        if (released) return;
        released = true;
        try {
          if (inTransaction) {
            inTransaction = false;
            locker.exec("COMMIT");
          }
        } finally {
          locker.close();
        }
      };
      let busyHits = 0;
      const origPrepare: (this: DatabaseSync, sql: string) => StatementSync = Reflect.get(
        DatabaseSync.prototype,
        "prepare",
      );
      const spy = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (
        this: DatabaseSync,
        sql: string,
      ) {
        const statement = origPrepare.call(this, sql);
        if (sql !== "PRAGMA user_version") return statement;
        const origGet = statement.get.bind(statement);
        Reflect.set(statement, "get", (...args: Parameters<typeof origGet>) => {
          try {
            return origGet(...args);
          } catch (error) {
            const errcode =
              typeof error === "object" && error !== null
                ? Reflect.get(error, "errcode")
                : undefined;
            if (typeof errcode === "number" && (errcode & 0xff) === 5) {
              busyHits += 1;
              releaseLocker();
            }
            throw error;
          }
        });
        return statement;
      });
      try {
        locker.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN IMMEDIATE;");
        inTransaction = true;
        const result = await action();
        expect(busyHits).toBeGreaterThanOrEqual(1);
        return result;
      } finally {
        spy.mockRestore();
        releaseLocker();
      }
    };

    expect(
      await runUnderExclusiveLock(kitDbFile(home), () => run(recordDispatch(home, parsed, 2_000))),
    ).toBe(true);
    expect(storedRows(home).map((row) => row["dispatch_key"])).toStrictEqual(["session-1"]);

    expect(
      await runUnderExclusiveLock(kitDbFile(home), () => run(telemetryState(home))),
    ).toStrictEqual({ enabledSince: 1_000, rows: 1 });

    const corruptHome = newHome();
    const corruptFile = kitDbFile(corruptHome);
    mkdirSync(dirname(corruptFile), { recursive: true, mode: 0o700 });
    writeFileSync(corruptFile, "not a sqlite file");

    let openAttempts = 0;
    const origExec: (this: DatabaseSync, sql: string) => void = Reflect.get(
      DatabaseSync.prototype,
      "exec",
    );
    const execSpy = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (
      this: DatabaseSync,
      sql: string,
    ) {
      if (sql === "PRAGMA busy_timeout = 75") openAttempts += 1;
      origExec.call(this, sql);
    });
    try {
      const outcome = await run(Effect.result(telemetryState(corruptHome)));
      expect(Result.isFailure(outcome)).toBe(true);
      if (Result.isFailure(outcome)) {
        expect(outcome.failure.message).toMatch(/not a database/i);
      }
      expect(openAttempts).toBe(1);
    } finally {
      execSpy.mockRestore();
    }
  });
});
