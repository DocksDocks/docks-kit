import { Effect, Schema } from "effect";

import { KIT_VERSION } from "../kitVersion";
import { errorMessage } from "../runtime/errorText";
import { inTransaction, probeKitDb, sqlite, withKitDb } from "./kitDb";

const TELEMETRY_SCHEMA = 2;
const SELECT_SETTING = "SELECT enabled_since FROM telemetry_setting WHERE id = 1";

export const REASONS = [
  "first-round",
  "repair-check",
  "new-head",
  "base-moved",
  "re-entry",
  "redispatch",
] as const;
export const PLAN_LENSES: ReadonlyArray<string> = ["full", "delta"];
export const CODE_LENSES = [
  "full",
  "delta",
  "correctness",
  "spec-and-tests",
  "text-and-safety",
] as const;

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Positive = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
const Names = Schema.Array(Schema.NonEmptyString);

const DispatchRow = Schema.Struct({
  dispatchKey: Schema.NonEmptyString,
  repository: Schema.String.check(Schema.isPattern(/^[^\s/#]+\/[^\s/#]+\/[^\s/#]+$/)),
  plan: Positive,
  phase: Schema.Literals(["plan", "code"]),
  round: Positive,
  lens: Schema.Literals(CODE_LENSES),
  reason: Schema.Literals(REASONS),
  agent: Schema.NonEmptyString,
  models: Names,
  intendedRoute: Schema.NullOr(Schema.NonEmptyString),
  fallbackRoutes: Schema.NullOr(Names),
  startedAt: Count,
  endedAt: Count,
  tokens: Schema.NullOr(
    Schema.Struct({
      input: Count,
      output: Count,
      cacheRead: Count,
      cacheWrite: Count,
      total: Count,
    }),
  ),
  cost: Schema.NullOr(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
  ompVersion: Schema.NullOr(Schema.NonEmptyString),
});

type DispatchRow = typeof DispatchRow.Type;

const decodeRow = Schema.decodeUnknownSync(DispatchRow, { onExcessProperty: "error" });

export function parseDispatchRow(text: string): DispatchRow | string {
  let row: DispatchRow;
  try {
    row = decodeRow(JSON.parse(text));
  } catch (error) {
    return errorMessage(error);
  }
  if (row.endedAt < row.startedAt) return "endedAt is before startedAt";
  if (row.phase === "plan" && !PLAN_LENSES.includes(row.lens))
    return `lens ${row.lens} is not a plan lens (full or delta)`;
  if ((row.tokens === null) !== (row.cost === null))
    return "tokens and cost must both be null or both be set";
  return row;
}

const SettingRow = Schema.Struct({ enabled_since: Schema.NullOr(Count) });
const CountRow = Schema.Struct({ rows: Count });
const RoundRow = Schema.Struct({
  plan: Positive,
  phase: Schema.Literals(["plan", "code"]),
  round: Positive,
  reason: Schema.String,
  started_at: Count,
  ended_at: Count,
  total_tokens: Schema.NullOr(Count),
  cost: Schema.NullOr(Schema.Finite),
});

export type DispatchCost = typeof RoundRow.Type;

const decodeSetting = Schema.decodeUnknownSync(Schema.UndefinedOr(SettingRow));
const decodeCount = Schema.decodeUnknownSync(CountRow);
const decodeRounds = Schema.decodeUnknownSync(Schema.Array(RoundRow));

export interface TelemetryState {
  readonly enabledSince: number | null;
  readonly rows: number;
}

type KitDb = Parameters<Parameters<typeof withKitDb>[2]>[0];

const OFF: TelemetryState = { enabledSince: null, rows: 0 };

const readEnabledSince = (db: KitDb): number | null =>
  decodeSetting(db.prepare(SELECT_SETTING).get())?.enabled_since ?? null;

const readRowCount = (db: KitDb): number =>
  decodeCount(db.prepare("SELECT count(*) AS rows FROM review_dispatch").get()).rows;

const telemetryEnabledSince = (home: string) =>
  probeKitDb(home, TELEMETRY_SCHEMA, readEnabledSince).pipe(Effect.map((since) => since ?? null));

export const telemetryState = (home: string) =>
  probeKitDb(home, TELEMETRY_SCHEMA, (db): TelemetryState => ({
    enabledSince: readEnabledSince(db),
    rows: readRowCount(db),
  })).pipe(Effect.map((state) => state ?? OFF));

export const setTelemetry = Effect.fnUntraced(function* (
  home: string,
  enabled: boolean,
  now: number,
) {
  if (!enabled) {
    const existing = yield* probeKitDb(home, TELEMETRY_SCHEMA, (db): TelemetryState | "enabled" => {
      const enabledSince = readEnabledSince(db);
      return enabledSince === null ? { enabledSince: null, rows: readRowCount(db) } : "enabled";
    });
    if (existing === undefined) return OFF;
    if (existing !== "enabled") return existing;
  }
  const state = yield* withKitDb(home, "write", (db) =>
    inTransaction(
      db,
      sqlite((): TelemetryState => {
        db.prepare(
          `INSERT INTO telemetry_setting (id, enabled_since, changed_at) VALUES (1, ?, ?)
ON CONFLICT(id) DO UPDATE SET
  enabled_since = CASE WHEN excluded.enabled_since IS NULL THEN NULL
    ELSE coalesce(telemetry_setting.enabled_since, excluded.enabled_since) END,
  changed_at = excluded.changed_at`,
        ).run(enabled ? now : null, now);
        return {
          enabledSince: readEnabledSince(db),
          rows: readRowCount(db),
        };
      }),
    ),
  );
  return state ?? OFF;
});

const consented = (enabledSince: number | null, row: DispatchRow): boolean =>
  enabledSince !== null && row.startedAt >= enabledSince;

const INSERT_DISPATCH = `INSERT INTO review_dispatch (
  dispatch_key, recorded_at, repository, plan, phase, round, lens, reason, agent, models,
  intended_route, fallback_routes, started_at, ended_at, duration_ms, input_tokens, output_tokens,
  cache_read_tokens, cache_write_tokens, total_tokens, cost, omp_version, kit_version
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(dispatch_key) DO UPDATE SET
  recorded_at = excluded.recorded_at, models = excluded.models, ended_at = excluded.ended_at,
  duration_ms = excluded.duration_ms, input_tokens = excluded.input_tokens,
  output_tokens = excluded.output_tokens, cache_read_tokens = excluded.cache_read_tokens,
  cache_write_tokens = excluded.cache_write_tokens, total_tokens = excluded.total_tokens,
  cost = excluded.cost
WHERE review_dispatch.started_at = excluded.started_at AND excluded.ended_at >= review_dispatch.ended_at`;

export const recordDispatch = Effect.fnUntraced(function* (
  home: string,
  row: DispatchRow,
  now: number,
) {
  if (!consented(yield* telemetryEnabledSince(home), row)) return false;
  return yield* withKitDb(home, "write", (db) =>
    inTransaction(
      db,
      sqlite(() => {
        if (!consented(readEnabledSince(db), row)) return false;
        const tokens = row.tokens;
        db.prepare(INSERT_DISPATCH).run(
          row.dispatchKey,
          now,
          row.repository,
          row.plan,
          row.phase,
          row.round,
          row.lens,
          row.reason,
          row.agent,
          JSON.stringify(row.models),
          row.intendedRoute,
          row.fallbackRoutes === null ? null : JSON.stringify(row.fallbackRoutes),
          row.startedAt,
          row.endedAt,
          row.endedAt - row.startedAt,
          tokens?.input ?? null,
          tokens?.output ?? null,
          tokens?.cacheRead ?? null,
          tokens?.cacheWrite ?? null,
          tokens?.total ?? null,
          row.cost,
          row.ompVersion,
          KIT_VERSION,
        );
        return true;
      }),
    ),
  );
});

export const dispatchCosts = (home: string, repository: string) =>
  probeKitDb(home, TELEMETRY_SCHEMA, (db) =>
    decodeRounds(
      db
        .prepare(
          `SELECT plan, phase, round, reason, started_at, ended_at, total_tokens, cost
FROM review_dispatch WHERE repository = ? COLLATE NOCASE ORDER BY started_at, dispatch_key`,
        )
        .all(repository),
    ),
  ).pipe(Effect.map((rows): ReadonlyArray<DispatchCost> => rows ?? []));
