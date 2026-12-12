import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import { kitDbFile } from "../../src/engine-native/kitDb";
import { GENERATED_PACKAGE_VERSION } from "../../src/generated/sotPayload";
import { BUN_RUNTIME, cliEntry } from "../lib/cliEntry";
import { childEnv } from "../lib/goldenResources";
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
  startedAt: 1_000,
  endedAt: 61_000,
  tokens: { input: 10, output: 20, cacheRead: 30, cacheWrite: 40, total: 100 },
  cost: 0.25,
  ompVersion: "19.4.11",
};

type Row = Record<string, unknown>;

const rowText = (changes: Row = {}): string => JSON.stringify({ ...ROW, ...changes });

function storedRows(home: string): Array<Row> {
  const db = new DatabaseSync(kitDbFile(home), { readOnly: true });
  try {
    return db.prepare("SELECT * FROM review_dispatch ORDER BY dispatch_key").all();
  } finally {
    db.close();
  }
}

function statusLines(home: string, enabled: "on" | "off", rows: number): string {
  return `telemetry: ${enabled}\ndatabase: ${kitDbFile(home)}\nreview dispatch rows: ${rows}\n`;
}

describe("docks-kit telemetry", () => {
  it(
    "is off by default without creating kit.db, and on and off switch it",
    () => {
      const home = newHome();
      const status = telemetry(home, ["status"]);
      expect(status.status, status.stderr).toBe(0);
      expect(status.stdout).toBe(statusLines(home, "off", 0));
      expect(existsSync(kitDbFile(home))).toBe(false);

      const on = telemetry(home, ["on"]);
      expect(on.status, on.stderr).toBe(0);
      expect(on.stdout).toBe(statusLines(home, "on", 0));
      expect(telemetry(home, ["status"]).stdout).toBe(statusLines(home, "on", 0));

      const off = telemetry(home, ["off"]);
      expect(off.status, off.stderr).toBe(0);
      expect(off.stdout).toBe(statusLines(home, "off", 0));

      const unknown = telemetry(home, ["enable"]);
      expect(unknown.status).toBe(2);
      expect(unknown.stderr).toContain("Unknown telemetry action 'enable'");
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "stores a record only while telemetry is on",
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
          started_at: 1_000,
          ended_at: 61_000,
          duration_ms: 60_000,
          input_tokens: 10,
          output_tokens: 20,
          cache_read_tokens: 30,
          cache_write_tokens: 40,
          total_tokens: 100,
          cost: 0.25,
          omp_version: "19.4.11",
          kit_version: GENERATED_PACKAGE_VERSION,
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
    "keeps one row per dispatch: a later record of the same run updates it, another run of the session does not",
    () => {
      const home = newHome();
      telemetry(home, ["on"]);
      telemetry(home, ["record"], rowText());
      const later = {
        endedAt: 90_000,
        tokens: { input: 11, output: 22, cacheRead: 33, cacheWrite: 44, total: 110 },
        cost: 0.5,
      };
      expect(telemetry(home, ["record"], rowText(later)).status).toBe(0);
      expect(
        telemetry(home, ["record"], rowText({ startedAt: 200_000, endedAt: 201_000 })).status,
      ).toBe(0);
      expect(telemetry(home, ["record"], rowText({ endedAt: 70_000 })).status).toBe(0);

      expect(storedRows(home)).toStrictEqual([
        expect.objectContaining({
          dispatch_key: "session-1",
          started_at: 1_000,
          ended_at: 90_000,
          duration_ms: 89_000,
          total_tokens: 110,
          cost: 0.5,
        }),
      ]);
      expect(telemetry(home, ["status"]).stdout).toBe(statusLines(home, "on", 1));
    },
    SPAWN_TIMEOUT_MS,
  );

  it.each([
    ["a reason outside the closed list", rowText({ reason: "extra-pass" })],
    ["a panel lens on a plan round", rowText({ phase: "plan", lens: "correctness" })],
    ["an end before the start", rowText({ endedAt: 500 })],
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
});
