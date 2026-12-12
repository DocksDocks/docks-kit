import { spawnSync } from "node:child_process";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";

import {
  type Dispatch,
  dispatchRow,
  parseDispatch,
  type RunMessage,
  runUsage,
} from "../../../../SoT/.omp/plugin/extensions/review-telemetry-core.ts";
import { kitDbFile } from "../../../src/engine-native/kitDb";
import { parseDispatchRow } from "../../../src/engine-native/reviewTelemetry";
import { BUN_RUNTIME, cliEntry } from "../../lib/cliEntry";
import {
  EXTENSIONS_DIR,
  extensionRegistrations,
  FAKE_OMP_VERSION,
  tempDir,
  withEnv,
} from "../../lib/extensions/harness";
import { childEnv } from "../../lib/goldenResources";
import { docksKitShimEnv } from "../../lib/plan/harness";
import { SPAWN_TIMEOUT_MS } from "../../lib/spawnTimeout";

const EXTENSION = path.join(EXTENSIONS_DIR, "review-telemetry.ts");
const REASONS = ["first-round", "repair-check", "new-head", "base-moved", "re-entry", "redispatch"];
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
    ["an unknown reason", LINE.replace("new-head", "extra-pass")],
    ["no reason", LINE.replace("; reason new-head", "")],
    ["a panel lens on a plan round", LINE.replace("code round", "plan round")],
    ["an unknown lens", LINE.replace("correctness", "style")],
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

  it.each(REASONS)("builds a row that the record command accepts, with the reason %s", (reason) => {
    const row = dispatchRow({ ...run, dispatch: { ...DISPATCH, reason }, routes: undefined });
    expect(parseDispatchRow(JSON.stringify(row))).toStrictEqual(row);
  });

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

describe.skipIf(process.platform === "win32")("the review-telemetry extension", () => {
  it(
    "records a reviewer run through docks-kit telemetry record",
    async () => {
      const home = tempDir("review-telemetry-");
      const env = childEnv({ HOME: home, USERPROFILE: home });
      const on = spawnSync(BUN_RUNTIME, [cliEntry(), "telemetry", "on"], { env, encoding: "utf8" });
      expect(on.status, on.stderr).toBe(0);

      const main = await extensionRegistrations<unknown>(EXTENSION);
      const reviewer = await extensionRegistrations<unknown>(EXTENSION);
      const handler = (registrations: typeof main, name: string) => {
        const found = registrations.handlers.get(name);
        if (found === undefined) throw new Error(`no ${name} handler`);
        return found;
      };
      const mainCtx = { agent: { kind: "main", id: "Main", name: "main", depth: 0 } };
      const reviewerCtx = {
        agent: { kind: "sub", id: "Lens", name: "code-reviewer", depth: 1, parentId: "Main" },
        sessionManager: { getSessionId: () => "session-7" },
      };
      await handler(main, "before_subagent_spawn")(
        { agent: "code-reviewer", patterns: ["a/one:high", "b/two:high"] },
        mainCtx,
      );
      await handler(reviewer, "before_agent_start")(
        { reason: "prompt", prompt: `Review this.\n${LINE}\n` },
        reviewerCtx,
      );
      await handler(reviewer, "agent_start")({}, reviewerCtx);
      const answered = Date.now() + 1;
      await withEnv({ ...docksKitShimEnv(home), HOME: home, USERPROFILE: home }, () =>
        handler(reviewer, "agent_end")(
          {
            messages: [
              { role: "user", timestamp: answered },
              assistant(answered, "gpt-6.2-sol", 100),
            ],
          },
          reviewerCtx,
        ),
      );

      const rows = (): Array<Record<string, unknown>> => {
        const db = new DatabaseSync(kitDbFile(home), { readOnly: true });
        try {
          return db.prepare("SELECT * FROM review_dispatch").all();
        } finally {
          db.close();
        }
      };
      await vi.waitFor(() => expect(rows()).toHaveLength(1), { timeout: 20_000, interval: 100 });
      expect(rows()[0]).toMatchObject({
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
});
