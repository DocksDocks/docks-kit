import { describe, expect, it } from "vitest";

import {
  strayRowProblem,
  TELEMETRY_DISPATCH,
  telemetryRowProblem,
  telemetryRows,
  type TelemetryRow,
} from "../../../.agents/skills/verify/scripts/smokeTelemetry.ts";
import { tempDir } from "../lib/extensions/harness";

const MODEL = "omp-smoke/smoke-model";
const EXPECTED = { model: MODEL, requests: 3, promptTokens: 1, completionTokens: 2 };
const ROW: TelemetryRow = {
  ...TELEMETRY_DISPATCH,
  agent: "code-reviewer",
  models: JSON.stringify([MODEL]),
  intended_route: MODEL,
  fallback_routes: "[]",
  input_tokens: 3,
  output_tokens: 6,
  cache_read_tokens: 0,
  cache_write_tokens: 0,
  total_tokens: 9,
  cost: 0,
  duration_ms: 12,
  omp_version: "19.5.1",
};

describe("telemetryRowProblem", () => {
  it("accepts the one reviewer row whose fields match the dispatch and the scripted usage", () => {
    expect(telemetryRowProblem([ROW], EXPECTED)).toBe("");
  });

  it.each([
    ["no row", [], /expected 1 code-reviewer row in kit\.db, found 0/],
    ["two rows of the reviewer", [ROW, ROW], /found 2/],
    [
      "a token sum counted as one request",
      [{ ...ROW, total_tokens: 3 }],
      /total_tokens is 3, expected 9/,
    ],
    [
      "another reason",
      [{ ...ROW, reason: "new-head" }],
      /reason is "new-head", expected "repair-check"/,
    ],
    ["an unknown route", [{ ...ROW, intended_route: null }], /intended_route is null/],
    [
      "a zero duration",
      [{ ...ROW, duration_ms: 0 }],
      /duration_ms is 0, expected a positive number/,
    ],
    ["no omp version", [{ ...ROW, omp_version: null }], /omp_version is null/],
  ])("reports %s", (_label, rows, problem) => {
    expect(telemetryRowProblem(rows, EXPECTED)).toMatch(problem);
  });

  it("reports a run in which the reviewer sent no request", () => {
    expect(telemetryRowProblem([ROW], { ...EXPECTED, requests: 0 })).toMatch(
      /no request of the code-reviewer subagent/,
    );
  });
});

describe("strayRowProblem", () => {
  it("reports a row of a dispatch without the line", () => {
    expect(strayRowProblem([ROW])).toBe("");
    expect(strayRowProblem([ROW, { ...ROW, agent: "plan-reviewer" }])).toMatch(
      /stored 1 row\(s\): plan-reviewer/,
    );
  });
});

describe("telemetryRows", () => {
  it("reads no row from a home without kit.db", () => {
    expect(telemetryRows(tempDir("smoke-telemetry-"))).toStrictEqual([]);
  });
});
