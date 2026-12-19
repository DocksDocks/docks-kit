import { existsSync } from "node:fs";
import { join } from "node:path";

import { openTelemetrySnapshot } from "../../../../SoT/.omp/plugin/extensions/review-telemetry-core.ts";

export const TELEMETRY_AGENT = "code-reviewer";

export const TELEMETRY_DISPATCH = {
  repository: "github.com/DocksDocks/fixture",
  plan: 7,
  phase: "code",
  round: 2,
  lens: "correctness",
  reason: "repair-check",
} as const;

export const TELEMETRY_LINE = `Dispatch: ${TELEMETRY_DISPATCH.repository}#${TELEMETRY_DISPATCH.plan} ${TELEMETRY_DISPATCH.phase} round ${TELEMETRY_DISPATCH.round} ${TELEMETRY_DISPATCH.lens}; reason ${TELEMETRY_DISPATCH.reason}`;

export type TelemetryRow = Readonly<Record<string, unknown>>;

export interface TelemetryExpectation {
  readonly model: string;
  readonly requests: number;
  readonly promptTokens: number;
  readonly completionTokens: number;
}

export function telemetryRows(home: string): ReadonlyArray<TelemetryRow> {
  const file = join(home, ".docks-kit", "kit.db");
  if (!existsSync(file)) return [];
  const snapshot = openTelemetrySnapshot(file);
  try {
    return snapshot.db.prepare("SELECT * FROM review_dispatch ORDER BY started_at").all();
  } finally {
    snapshot.close();
  }
}

export function telemetryRowProblem(
  rows: ReadonlyArray<TelemetryRow>,
  expected: TelemetryExpectation,
): string {
  if (expected.requests === 0)
    return `no request of the ${TELEMETRY_AGENT} subagent reached the fake model`;
  const matching = rows.filter((row) => row["agent"] === TELEMETRY_AGENT);
  if (matching.length !== 1)
    return `expected 1 ${TELEMETRY_AGENT} row in kit.db, found ${matching.length}`;
  const row = matching[0] ?? {};
  const want: Record<string, unknown> = {
    ...TELEMETRY_DISPATCH,
    models: JSON.stringify([expected.model]),
    intended_route: expected.model,
    fallback_routes: "[]",
    input_tokens: expected.requests * expected.promptTokens,
    output_tokens: expected.requests * expected.completionTokens,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    total_tokens: expected.requests * (expected.promptTokens + expected.completionTokens),
    cost: 0,
  };
  const wrong = Object.entries(want)
    .filter(([column, value]) => row[column] !== value)
    .map(
      ([column, value]) =>
        `${column} is ${JSON.stringify(row[column])}, expected ${JSON.stringify(value)}`,
    );
  const duration = row["duration_ms"];
  if (typeof duration !== "number" || duration <= 0)
    wrong.push(`duration_ms is ${JSON.stringify(duration)}, expected a positive number`);
  if (typeof row["omp_version"] !== "string" || row["omp_version"] === "")
    wrong.push(`omp_version is ${JSON.stringify(row["omp_version"])}, expected the omp version`);
  return wrong.join("; ");
}

export function strayRowProblem(rows: ReadonlyArray<TelemetryRow>): string {
  const stray = rows.filter((row) => row["agent"] !== TELEMETRY_AGENT);
  return stray.length === 0
    ? ""
    : `a dispatch without a Dispatch: line stored ${stray.length} row(s): ${stray.map((row) => String(row["agent"])).join(", ")}`;
}
