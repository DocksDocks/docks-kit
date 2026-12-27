import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import { openTelemetrySnapshot as pluginOpenTelemetrySnapshot } from "../../../SoT/.omp/plugin/extensions/review-telemetry-core.ts";
import { MIGRATIONS } from "../../src/telemetry/kitDb";
import { openTelemetrySnapshot as cliOpenTelemetrySnapshot } from "../../src/telemetry/telemetrySnapshot";
import { BUN_RUNTIME } from "../lib/cliEntry";
import { isolatedHomeEnv, REPO_DIR } from "../lib/goldenResources";
import { SPAWN_TIMEOUT_MS } from "../lib/spawnTimeout";

const tempDirs: Array<string> = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "telemetry-snapshot-parity-"));
  tempDirs.push(dir);
  return dir;
}

function seedWalStore(file: string, version: number, enabledSince: number | null): void {
  const seed = new DatabaseSync(file);
  try {
    chmodSync(file, 0o600);
    seed.exec("PRAGMA journal_mode = WAL");
    for (const sql of MIGRATIONS.slice(0, version)) seed.exec(sql);
    seed.exec(`PRAGMA user_version = ${version}`);
    if (version >= 2) {
      seed.prepare("INSERT INTO telemetry_setting VALUES (1, ?, ?)").run(enabledSince, 100);
    }
    seed.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
  } finally {
    seed.close();
  }
}

function readErrorShape(run: () => void): { readonly code: unknown; readonly errcode: unknown } {
  try {
    run();
  } catch (error) {
    if (typeof error === "object" && error !== null) {
      return {
        code: Reflect.get(error, "code"),
        errcode: Reflect.get(error, "errcode"),
      };
    }
    throw error;
  }
  throw new Error("expected an error");
}

function inspectSnapshot(
  opener: typeof cliOpenTelemetrySnapshot,
  file: string,
): {
  readonly version: number;
  readonly busyTimeout: unknown;
  readonly enabledSince: unknown;
  readonly writeError: { readonly code: unknown; readonly errcode: unknown };
} {
  const snapshot = opener(file);
  let result: {
    readonly version: number;
    readonly busyTimeout: unknown;
    readonly enabledSince: unknown;
    readonly writeError: { readonly code: unknown; readonly errcode: unknown };
  };
  try {
    const busyTimeout = snapshot.db.prepare("PRAGMA busy_timeout").get()?.["timeout"];
    const enabledSince =
      snapshot.version >= 2
        ? snapshot.db.prepare("SELECT enabled_since FROM telemetry_setting WHERE id = 1").get()?.[
            "enabled_since"
          ]
        : undefined;
    const writeError = readErrorShape(() => {
      snapshot.db.exec("PRAGMA user_version = 99");
    });
    result = { version: snapshot.version, busyTimeout, enabledSince, writeError };
  } finally {
    snapshot.close();
  }
  expect(() => snapshot.db.prepare("PRAGMA user_version").get()).toThrow();
  return result;
}

function sliceBetween(source: string, start: string, end?: string): string {
  const from = source.indexOf(start);
  expect(from, `missing start marker: ${start}`).toBeGreaterThanOrEqual(0);
  if (end === undefined) return source.slice(from).trim();
  const to = source.indexOf(end, from + start.length);
  expect(to, `missing end marker: ${end}`).toBeGreaterThan(from);
  return source.slice(from, to).trim();
}

function normalizedCliSnapshotSource(): string {
  const raw = readFileSync(
    join(REPO_DIR, "cli/src/telemetry/telemetrySnapshot.ts"),
    "utf8",
  ).replaceAll("\r\n", "\n");
  return sliceBetween(raw, "const SQLITE_BUSY =").replaceAll("rawPlatform()", "process.platform");
}

function normalizedPluginSnapshotSource(): string {
  const raw = readFileSync(
    join(REPO_DIR, "SoT/.omp/plugin/extensions/review-telemetry-core.ts"),
    "utf8",
  ).replaceAll("\r\n", "\n");
  const constants = sliceBetween(raw, "const SQLITE_BUSY =", "\nconst DISPATCH_LINE =");
  const beforeAsyncWait = sliceBetween(
    raw,
    "interface TelemetrySnapshot {",
    "\nasync function waitForLockAsync(",
  );
  const afterAsyncWait = sliceBetween(
    raw,
    "function isBusyError(",
    "\nasync function openTelemetrySnapshotAsync(",
  );
  return `${constants}\n\n${beforeAsyncWait}\n\n${afterAsyncWait}`;
}

describe("telemetrySnapshot parity with review-telemetry-core", () => {
  it.each([
    { label: "v0 empty store", version: 0, enabledSince: null },
    { label: "v1 store without telemetry tables", version: 1, enabledSince: null },
    { label: "v2 store with enabled_since set", version: 2, enabledSince: 1_700_000_000_000 },
    { label: "v2 store with enabled_since null", version: 2, enabledSince: null },
  ])("matches on closed WAL $label without altering bytes", ({ version, enabledSince }) => {
    const file = join(tempDir(), "kit.db");
    seedWalStore(file, version, enabledSince);
    expect(existsSync(`${file}-wal`)).toBe(false);
    expect(existsSync(`${file}-shm`)).toBe(false);
    const bytes = readFileSync(file);

    const cliResult = inspectSnapshot(cliOpenTelemetrySnapshot, file);
    const pluginResult = inspectSnapshot(pluginOpenTelemetrySnapshot, file);

    expect(cliResult).toStrictEqual(pluginResult);
    expect(cliResult).toMatchObject({
      version,
      busyTimeout: 75,
      enabledSince: version >= 2 ? enabledSince : undefined,
      writeError: { code: "ERR_SQLITE_ERROR", errcode: 8 },
    });
    expect(readFileSync(file).equals(bytes)).toBe(true);
  });

  it("pins the same snapshot across a concurrent WAL commit and schema bump", () => {
    const file = join(tempDir(), "kit.db");
    const writer = new DatabaseSync(file);
    try {
      writer.exec("PRAGMA journal_mode = WAL");
      for (const sql of MIGRATIONS.slice(0, 2)) writer.exec(sql);
      writer.exec("PRAGMA user_version = 2; INSERT INTO telemetry_setting VALUES (1, 250, 250)");

      const cliPinned = cliOpenTelemetrySnapshot(file);
      const pluginPinned = pluginOpenTelemetrySnapshot(file);
      try {
        writer.exec(`BEGIN;
          UPDATE telemetry_setting SET enabled_since = NULL, changed_at = 251;
          PRAGMA user_version = 3;
          COMMIT;`);
        const query = "SELECT enabled_since FROM telemetry_setting WHERE id = 1";
        expect(cliPinned.version).toBe(pluginPinned.version);
        expect(cliPinned.version).toBe(2);
        expect(cliPinned.db.prepare(query).get()).toStrictEqual(
          pluginPinned.db.prepare(query).get(),
        );
        expect(cliPinned.db.prepare(query).get()).toEqual({ enabled_since: 250 });
      } finally {
        cliPinned.close();
        pluginPinned.close();
      }
      expect(() => cliPinned.db.prepare("PRAGMA user_version").get()).toThrow();
      expect(() => pluginPinned.db.prepare("PRAGMA user_version").get()).toThrow();

      const cliFresh = inspectSnapshot(cliOpenTelemetrySnapshot, file);
      const pluginFresh = inspectSnapshot(pluginOpenTelemetrySnapshot, file);
      expect(cliFresh).toStrictEqual(pluginFresh);
      expect(cliFresh).toMatchObject({ version: 3, enabledSince: null });
    } finally {
      writer.close();
    }
  });

  it("closes the underlying database handle on close()", () => {
    const file = join(tempDir(), "kit.db");
    seedWalStore(file, 2, 12345);
    for (const opener of [cliOpenTelemetrySnapshot, pluginOpenTelemetrySnapshot]) {
      const snap = opener(file);
      expect(snap.db.prepare("PRAGMA user_version").get()).toEqual({ user_version: 2 });
      snap.close();
      expect(() => snap.db.prepare("PRAGMA user_version").get()).toThrow();
    }
  });

  it("keeps synchronous snapshot source identical to review-telemetry-core", () => {
    const cliSource = normalizedCliSnapshotSource();
    const pluginSource = normalizedPluginSnapshotSource();

    expect(cliSource).toContain("/dev/fd/");
    expect(cliSource).toContain("DARWIN_O_EXLOCK");
    expect(cliSource).toContain("-journal");
    expect(cliSource).toContain("SQLITE_CANTOPEN");
    expect(cliSource).toContain("tryReadClosedWal");
    expect(cliSource).toContain("waitForLock");
    expect(cliSource).toBe(pluginSource);
  });

  it("matches error shapes on missing and corrupt files", () => {
    const dir = tempDir();
    const missing = join(dir, "missing.db");
    const corrupt = join(dir, "corrupt.db");
    writeFileSync(corrupt, "not a sqlite file");

    expect(readErrorShape(() => cliOpenTelemetrySnapshot(missing))).toStrictEqual(
      readErrorShape(() => pluginOpenTelemetrySnapshot(missing)),
    );
    expect(readErrorShape(() => cliOpenTelemetrySnapshot(corrupt))).toStrictEqual(
      readErrorShape(() => pluginOpenTelemetrySnapshot(corrupt)),
    );
  });

  it(
    "matches under Bun on closed and live WAL snapshots",
    () => {
      const dir = tempDir();
      const file = join(dir, "kit.db");
      seedWalStore(file, 2, 12345);
      const source = `
        import { openTelemetrySnapshot as cliOpen } from "./cli/src/telemetry/telemetrySnapshot.ts";
        import { openTelemetrySnapshot as pluginOpen } from "./SoT/.omp/plugin/extensions/review-telemetry-core.ts";
        const read = (open) => {
          const snap = open(${JSON.stringify(file)});
          try {
            const since = snap.db.prepare("SELECT enabled_since FROM telemetry_setting WHERE id = 1").get()?.enabled_since;
            const timeout = snap.db.prepare("PRAGMA busy_timeout").get()?.timeout;
            let writeCode = null;
            try {
              snap.db.exec("UPDATE telemetry_setting SET enabled_since = NULL WHERE id = 1");
            } catch (error) {
              writeCode = error.code + ":" + error.errcode;
            }
            return { version: snap.version, since, timeout, writeCode };
          } finally {
            snap.close();
          }
        };
        console.log(JSON.stringify({ cli: read(cliOpen), plugin: read(pluginOpen) }));
      `;
      const runUnderBun = () => {
        const result = spawnSync(BUN_RUNTIME, ["-e", source], {
          cwd: REPO_DIR,
          env: isolatedHomeEnv(dir),
          encoding: "utf8",
          timeout: 30_000,
          killSignal: "SIGKILL",
        });
        expect(
          result.status,
          `signal=${String(result.signal)} error=${String(result.error)} stderr=${result.stderr}`,
        ).toBe(0);
        const parsed: { cli: unknown; plugin: unknown } = JSON.parse(result.stdout.trim());
        expect(parsed.cli).toStrictEqual(parsed.plugin);
        return parsed.cli;
      };
      expect(runUnderBun()).toStrictEqual({
        version: 2,
        since: 12345,
        timeout: 75,
        writeCode: "ERR_SQLITE_ERROR:8",
      });

      const writer = new DatabaseSync(file);
      try {
        writer.exec("PRAGMA wal_autocheckpoint = 0");
        writer.exec("UPDATE telemetry_setting SET enabled_since = 99999, changed_at = 200");
        expect(runUnderBun()).toStrictEqual({
          version: 2,
          since: 99999,
          timeout: 75,
          writeCode: "ERR_SQLITE_ERROR:8",
        });
      } finally {
        writer.close();
      }
    },
    SPAWN_TIMEOUT_MS,
  );
});
