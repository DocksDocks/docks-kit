import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";

import {
  type Dispatch,
  dispatchRow,
  parseDispatch,
  type RunMessage,
  runUsage,
  telemetryEnabledSince,
} from "../../../../SoT/.omp/plugin/extensions/review-telemetry-core.ts";
import { kitDbFile } from "../../../src/engine-native/kitDb";
import {
  CODE_LENSES,
  PLAN_LENSES,
  parseDispatchRow,
  REASONS,
} from "../../../src/engine-native/reviewTelemetry";
import { BUN_RUNTIME, cliEntry } from "../../lib/cliEntry";
import {
  EXTENSIONS_DIR,
  extensionRegistrations,
  FAKE_OMP_VERSION,
  type Registrations,
  tempDir,
  withEnv,
} from "../../lib/extensions/harness";
import { childEnv } from "../../lib/goldenResources";
import { createV1Store, storeSchema } from "../../lib/kitStore";
import { shellQuote } from "../../lib/plan/harness";
import { SPAWN_TIMEOUT_MS } from "../../lib/spawnTimeout";

const EXTENSION = path.join(EXTENSIONS_DIR, "review-telemetry.ts");
const LINE = "Dispatch: github.com/DocksDocks/fixture#7 code round 3 correctness; reason new-head";
const DISPATCH: Dispatch = {
  repository: "github.com/DocksDocks/fixture",
  plan: 7,
  phase: "code",
  round: 3,
  lens: "correctness",
  reason: "new-head",
};

function assistant(timestamp: number, model: string, total: number): RunMessage {
  return {
    role: "assistant",
    timestamp,
    provider: "openai-codex",
    model,
    usage: {
      input: total - 6,
      output: 3,
      cacheRead: 2,
      cacheWrite: 1,
      totalTokens: total,
      cost: { total: total / 1000 },
    },
  };
}

describe("parseDispatch", () => {
  it.each(REASONS)("reads the reason %s", (reason) => {
    expect(
      parseDispatch(
        `Dispatch: github.com/DocksDocks/fixture#7 plan round 1 full; reason ${reason}`,
      ),
    ).toStrictEqual({
      repository: "github.com/DocksDocks/fixture",
      plan: 7,
      phase: "plan",
      round: 1,
      lens: "full",
      reason,
    });
  });

  it("finds the one line inside an indented task text with CRLF line ends", () => {
    expect(parseDispatch(`Review round 3.\r\n  ${LINE}\r\nRead the diff.\r\n`)).toStrictEqual(
      DISPATCH,
    );
  });

  it.each([
    ["no Dispatch line", "Review round 3 of plan #7."],
    ["no reason", LINE.replace("; reason new-head", "")],
    ["round 0", LINE.replace("round 3", "round 0")],
    ["a repository without a host", LINE.replace("github.com/", "")],
    ["trailing words", `${LINE} please`],
    ["a lower-case label", LINE.replace("Dispatch:", "dispatch:")],
    ["two Dispatch lines", `${LINE}\n${LINE.replace("round 3", "round 4")}`],
    ["a template line", "Dispatch: <host>/<owner>/<repo>#<n> <plan|code> round <k> <lens>"],
  ])("returns nothing for %s", (_label, text) => {
    expect(parseDispatch(text)).toBeUndefined();
  });
});

describe("runUsage", () => {
  it("sums the usage and lists each model of the assistant messages since the start", () => {
    const messages: Array<RunMessage> = [
      assistant(50, "gpt-old", 999),
      { role: "user", timestamp: 100 },
      assistant(110, "gpt-6.2-sol", 100),
      { role: "toolResult", timestamp: 120 },
      assistant(130, "gpt-6.2-sol", 40),
      { ...assistant(140, "claude-sonnet-5-5", 60), provider: "anthropic" },
    ];
    expect(runUsage(messages, 100)).toStrictEqual({
      models: ["openai-codex/gpt-6.2-sol", "anthropic/claude-sonnet-5-5"],
      tokens: { input: 182, output: 9, cacheRead: 6, cacheWrite: 3, total: 200 },
      cost: 0.2,
    });
  });

  it("reports tokens and cost as unknown, not 0, when a message lacks its token counts", () => {
    const missing = assistant(120, "gpt-6.2-sol", 0);
    const messages: Array<RunMessage> = [
      assistant(110, "gpt-6.2-sol", 100),
      { ...missing, usage: missing.usage && { ...missing.usage, tokensMissing: true } },
    ];
    expect(runUsage(messages, 100)).toStrictEqual({
      models: ["openai-codex/gpt-6.2-sol"],
      tokens: null,
      cost: null,
    });
    expect(runUsage([{ role: "user", timestamp: 110 }], 100)).toStrictEqual({
      models: [],
      tokens: null,
      cost: null,
    });
  });
});

describe("dispatchRow", () => {
  const run = {
    dispatch: DISPATCH,
    sessionId: "session-1",
    agent: "code-reviewer",
    startedAt: 100,
    endedAt: 400,
    messages: [assistant(110, "gpt-6.2-sol", 100)],
    ompVersion: FAKE_OMP_VERSION,
  };

  it.each([
    ...REASONS.map((reason) => ({ phase: "code", lens: "full", reason })),
    ...CODE_LENSES.map((lens) => ({ phase: "code", lens, reason: "new-head" })),
    ...PLAN_LENSES.map((lens) => ({ phase: "plan", lens, reason: "new-head" })),
  ])(
    "builds a row that the record command accepts from the line of a $phase round $lens; reason $reason",
    ({ phase, lens, reason }) => {
      const line = `Dispatch: github.com/DocksDocks/fixture#7 ${phase} round 3 ${lens}; reason ${reason}`;
      const dispatch = parseDispatch(line);
      expect(dispatch).toBeDefined();
      const row = dispatchRow({ ...run, dispatch: dispatch ?? DISPATCH, routes: undefined });
      expect(parseDispatchRow(JSON.stringify(row))).toStrictEqual(row);
    },
  );

  it("splits the spawn patterns into the intended route and its fallbacks, or null when unknown", () => {
    expect(dispatchRow({ ...run, routes: ["a/one:high", "b/two:high"] })).toMatchObject({
      intendedRoute: "a/one:high",
      fallbackRoutes: ["b/two:high"],
    });
    expect(dispatchRow({ ...run, routes: undefined })).toMatchObject({
      intendedRoute: null,
      fallbackRoutes: null,
    });
  });
});

function cli(home: string, ...args: ReadonlyArray<string>): void {
  const result = spawnSync(BUN_RUNTIME, [cliEntry(), "telemetry", ...args], {
    env: childEnv({ HOME: home, USERPROFILE: home }),
    encoding: "utf8",
  });
  expect(result.status, result.stderr).toBe(0);
}

describe("telemetryEnabledSince", () => {
  it("reads a missing kit.db, a v1 kit.db, and an off setting as off, without a write", () => {
    const home = tempDir("review-telemetry-probe-");
    expect(telemetryEnabledSince(home)).toBeUndefined();
    expect(existsSync(kitDbFile(home))).toBe(false);

    createV1Store(home);
    const v1 = storeSchema(home);
    expect(telemetryEnabledSince(home)).toBeUndefined();
    expect(storeSchema(home)).toStrictEqual(v1);

    const before = Date.now();
    cli(home, "on");
    expect(telemetryEnabledSince(home)).toBeGreaterThanOrEqual(before);
    cli(home, "off");
    expect(telemetryEnabledSince(home)).toBeUndefined();
  });
});

interface Recorder {
  readonly env: Readonly<Record<string, string>>;
  readonly started: () => string;
  readonly done: () => string;
}

function recorder(home: string): Recorder {
  const bin = path.join(home, "bin");
  mkdirSync(bin);
  const started = path.join(home, "record-started.log");
  const done = path.join(home, "record-done.log");
  const shim = path.join(bin, "docks-kit");
  writeFileSync(
    shim,
    [
      "#!/bin/sh",
      "row=$(cat)",
      `printf '%s\\n' "$row" >> ${shellQuote(started)}`,
      `printf '%s' "$row" | ${shellQuote(BUN_RUNTIME)} ${shellQuote(cliEntry())} "$@"`,
      `printf '%s\\n' "$row" >> ${shellQuote(done)}`,
      "",
    ].join("\n"),
  );
  chmodSync(shim, 0o755);
  const read = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "");
  return {
    env: {
      PATH: `${bin}${path.delimiter}${process.env["PATH"] ?? ""}`,
      HOME: home,
      USERPROFILE: home,
    },
    started: () => read(started),
    done: () => read(done),
  };
}

function handler(registrations: Registrations<unknown>, name: string) {
  const found = registrations.handlers.get(name);
  if (found === undefined) throw new Error(`no ${name} handler`);
  return found;
}

async function reviewerRun(
  shim: Recorder,
  sessionId: string,
  during: () => void = () => {},
): Promise<void> {
  const reviewerCtx = {
    agent: { kind: "sub", id: "Lens", name: "code-reviewer", depth: 1, parentId: "Main" },
    sessionManager: { getSessionId: () => sessionId },
  };
  const main = await extensionRegistrations<unknown>(EXTENSION);
  const reviewer = await extensionRegistrations<unknown>(EXTENSION);
  await withEnv(shim.env, async () => {
    await handler(main, "before_subagent_spawn")(
      { agent: "code-reviewer", patterns: ["a/one:high", "b/two:high"] },
      { agent: { kind: "main", id: "Main", name: "main", depth: 0 } },
    );
    await handler(reviewer, "before_agent_start")(
      { reason: "prompt", prompt: `Review this.\n${LINE}\n` },
      reviewerCtx,
    );
    during();
    const answered = Date.now() + 1;
    await handler(reviewer, "agent_end")(
      {
        messages: [{ role: "user", timestamp: answered }, assistant(answered, "gpt-6.2-sol", 100)],
      },
      reviewerCtx,
    );
  });
}

const recorded = (log: string, sessionId: string): boolean =>
  log.includes(`"dispatchKey":"${sessionId}"`);

const WAIT = { timeout: 20_000, interval: 100 };

function rows(home: string): Array<Record<string, unknown>> {
  if (!existsSync(kitDbFile(home))) return [];
  const db = new DatabaseSync(kitDbFile(home), { readOnly: true });
  try {
    return db.prepare("SELECT * FROM review_dispatch").all();
  } finally {
    db.close();
  }
}

describe.skipIf(process.platform === "win32")("the review-telemetry extension", () => {
  it(
    "records a reviewer run that starts and ends while telemetry is on",
    async () => {
      const home = tempDir("review-telemetry-");
      cli(home, "on");
      await reviewerRun(recorder(home), "session-7");

      await vi.waitFor(() => expect(rows(home)).toHaveLength(1), WAIT);
      expect(rows(home)[0]).toMatchObject({
        dispatch_key: "session-7",
        repository: DISPATCH.repository,
        plan: 7,
        phase: "code",
        round: 3,
        lens: "correctness",
        reason: "new-head",
        agent: "code-reviewer",
        models: '["openai-codex/gpt-6.2-sol"]',
        intended_route: "a/one:high",
        fallback_routes: '["b/two:high"]',
        total_tokens: 100,
        cost: 0.1,
        omp_version: FAKE_OMP_VERSION,
      });
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "hands off nothing for a run that starts while telemetry is off, also when it is turned on before the end",
    async () => {
      const home = tempDir("review-telemetry-off-");
      const shim = recorder(home);
      await reviewerRun(shim, "session-7", () => cli(home, "on"));
      await reviewerRun(shim, "session-8");
      await vi.waitFor(() => expect(recorded(shim.done(), "session-8")).toBe(true), WAIT);
      expect(recorded(shim.started(), "session-7")).toBe(false);
      expect(rows(home).map((row) => row["dispatch_key"])).toStrictEqual(["session-8"]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "stores nothing for a run that telemetry off and on again split into two intervals",
    async () => {
      const home = tempDir("review-telemetry-gap-");
      cli(home, "on");
      const shim = recorder(home);
      await reviewerRun(shim, "session-7", () => {
        cli(home, "off");
        cli(home, "on");
      });
      await vi.waitFor(() => expect(recorded(shim.done(), "session-7")).toBe(true), WAIT);
      expect(rows(home)).toStrictEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );
});
