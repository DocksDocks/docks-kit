import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import { PlanProcess } from "../../../src/plan/services";

import type { StubState } from "../../fixtures/gh-stub/state.ts";
import {
  PLAN_CLI_HOST_SUPPORTED,
  type PlanCliContext,
  type PlanResult,
  planCliContext,
} from "../../lib/plan/harness";
import { SPAWN_TIMEOUT_MS } from "../../lib/spawnTimeout";

// `docks-kit plan land-confirm` (contract, Ultra-yolo runs, the checks after a 200 merge). Each case confirms the
// landing of pull request 7 against the record that land-check wrote, with recorded GitHub responses.

const HOST = "github.com";
const NWO = "DocksDocks/fixture";
const DEFAULT = "main";
const PR = 7;
const PR_URL = `https://${HOST}/${NWO}/pull/${PR}`;
const HEAD = "a1".repeat(20);
const BASE = "b2".repeat(20);
const MERGE = "d4".repeat(20);
const OTHER = "e5".repeat(20);
const DEVIATION = "report a landing deviation and run no later step";
const NO_RECORD = `land-confirm: no land-check record for pull request #${PR} with head ${HEAD} and base ${BASE}; ${DEVIATION}\n`;

// The contract's MergedEvent query.
const MERGED_EVENT_QUERY =
  "query($owner: String!, $repo: String!, $number: Int!) { repository(owner: $owner, name: $repo) { pullRequest(number: $number) { timelineItems(itemTypes: MERGED_EVENT, first: 1) { nodes { ... on MergedEvent { mergeRefName commit { oid } } } } } } }";

// The four reads of land-confirm, in order: they pin the host, the repository, and the default branch of the record.
const READS: ReadonlyArray<Array<string>> = [
  ["pr", "view", PR_URL, "--json", "state,mergeCommit"],
  [
    "api",
    "graphql",
    "--hostname",
    HOST,
    "-f",
    "owner=DocksDocks",
    "-f",
    "repo=fixture",
    "-F",
    `number=${PR}`,
    "-f",
    `query=${MERGED_EVENT_QUERY}`,
  ],
  ["api", "--hostname", HOST, `repos/${NWO}/compare/${MERGE}...${DEFAULT}`],
  ["api", "--hostname", HOST, `repos/${NWO}/commits/${MERGE}`],
];

const CHECK_LINES = [
  "check 1 merged: ok",
  "check 2 merged-event: ok",
  "check 3 on-default: ok",
  "check 4 parents: ok",
];

/** The responses of the four reads; a case changes one. */
type Responses = {
  merged: unknown;
  mergedEvent: unknown;
  compare: unknown;
  commit: unknown;
};

function landedResponses(): Responses {
  return {
    merged: { state: "MERGED", mergeCommit: { oid: MERGE } },
    mergedEvent: {
      data: {
        repository: {
          pullRequest: {
            timelineItems: { nodes: [{ mergeRefName: DEFAULT, commit: { oid: MERGE } }] },
          },
        },
      },
    },
    compare: { status: "identical", ahead_by: 0, behind_by: 0, total_commits: 0 },
    commit: { sha: MERGE, parents: [{ sha: BASE }, { sha: HEAD }] },
  };
}

// The record that land-check writes after gate 8.
function recordText(base = BASE): string {
  return [
    `host ${HOST}`,
    `repository ${NWO}`,
    `default ${DEFAULT}`,
    `pull request ${PR}`,
    `head ${HEAD}`,
    `base ${base}`,
    "",
  ].join("\n");
}

function writeRecord(context: PlanCliContext, text: string): void {
  const folder = join(context.scratch, ".git", "docks-review");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  writeFileSync(join(folder, `land-${PR}.record`), text, { mode: 0o600 });
}

function landConfirm(context: PlanCliContext, responses: Responses): PlanResult {
  const replies = [responses.merged, responses.mergedEvent, responses.compare, responses.commit];
  context.updateState((state) => {
    const recorded: NonNullable<StubState["recorded"]> = READS.map((args, index) => ({
      args,
      stdout: `${JSON.stringify(replies[index])}\n`,
    }));
    state.recorded = recorded;
  });
  // As land-check: Git finds the scratch repository, never a repository that the caller's environment names.
  return context.runWithEnv(
    {},
    "land-confirm",
    "--pr",
    String(PR),
    "--merge",
    MERGE,
    "--base",
    BASE,
    "--head",
    HEAD,
  );
}

function expectNoMerge(context: PlanCliContext): void {
  const merges = context
    .loadState()
    .calls.filter(
      (call) =>
        call.some((argument) => argument.includes(`pulls/${PR}/merge`)) ||
        (call[0] === "pr" && call[1] === "merge"),
    );
  expect(merges).toStrictEqual([]);
}

// The check lines before `check` and the one failure line.
function expectFailure(result: PlanResult, check: number, name: string, reason: string): void {
  expect(result.status, result.stderr).toBe(1);
  expect(result.stdout).toBe(
    CHECK_LINES.slice(0, check - 1)
      .map((line) => `${line}\n`)
      .join(""),
  );
  expect(result.stderr).toBe(
    `land-confirm: check ${check} ${name} failed: ${reason}; ${DEVIATION}\n`,
  );
}

describe.skipIf(!PLAN_CLI_HOST_SUPPORTED)("land-confirm", () => {
  it(
    "passes the four checks from the record without a repository read",
    () => {
      const context = planCliContext();
      writeRecord(context, recordText());
      const result = landConfirm(context, landedResponses());
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toBe("");
      expect(result.stdout).toBe(
        [...CHECK_LINES, "land-confirm: the landing holds", ""].join("\n"),
      );
      expect(context.loadState().calls).toStrictEqual(READS);
    },
    SPAWN_TIMEOUT_MS,
  );

  const checkCases: ReadonlyArray<
    readonly [number, string, string, (responses: Responses) => string]
  > = [
    [
      1,
      "the pull request is open",
      "merged",
      (responses) => {
        responses.merged = { state: "OPEN", mergeCommit: null };
        return `pull request ${PR} is OPEN, not MERGED`;
      },
    ],
    [
      2,
      "the merge went into release",
      "merged-event",
      (responses) => {
        responses.mergedEvent = {
          data: {
            repository: {
              pullRequest: {
                timelineItems: { nodes: [{ mergeRefName: "release", commit: { oid: MERGE } }] },
              },
            },
          },
        };
        return `the MergedEvent names release, not ${DEFAULT}`;
      },
    ],
    [
      2,
      "the event names another commit",
      "merged-event",
      (responses) => {
        responses.mergedEvent = {
          data: {
            repository: {
              pullRequest: {
                timelineItems: { nodes: [{ mergeRefName: DEFAULT, commit: { oid: OTHER } }] },
              },
            },
          },
        };
        return `the MergedEvent names commit ${OTHER}, not ${MERGE}`;
      },
    ],
    [
      3,
      "the default branch diverged",
      "on-default",
      (responses) => {
        responses.compare = { status: "diverged", ahead_by: 1, behind_by: 1, total_commits: 1 };
        return `compare ${MERGE}...${DEFAULT} reads diverged`;
      },
    ],
    [
      4,
      "the parents are swapped",
      "parents",
      (responses) => {
        responses.commit = { sha: MERGE, parents: [{ sha: HEAD }, { sha: BASE }] };
        return `${MERGE} has parents ${HEAD} ${BASE}, not ${BASE} ${HEAD}`;
      },
    ],
  ];
  it.each(checkCases)(
    "fails check %i: %s",
    (check, _title, name, arrange) => {
      const context = planCliContext();
      writeRecord(context, recordText());
      const responses = landedResponses();
      const reason = arrange(responses);
      expectFailure(landConfirm(context, responses), check, name, reason);
      expectNoMerge(context);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "fails check 1 on another merge commit",
    () => {
      const context = planCliContext();
      writeRecord(context, recordText());
      const responses = landedResponses();
      responses.merged = { state: "MERGED", mergeCommit: { oid: OTHER } };
      expectFailure(
        landConfirm(context, responses),
        1,
        "merged",
        `pull request ${PR} has merge commit ${OTHER}, not ${MERGE}`,
      );
      expectNoMerge(context);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses without a land-check record",
    () => {
      const context = planCliContext();
      const result = landConfirm(context, landedResponses());
      expect(result.status, result.stderr).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe(NO_RECORD);
      expect(context.loadState().calls).toStrictEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses a record for another base",
    () => {
      const context = planCliContext();
      writeRecord(context, recordText(OTHER));
      const result = landConfirm(context, landedResponses());
      expect(result.status, result.stderr).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe(NO_RECORD);
      expect(context.loadState().calls).toStrictEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  // The live process service with a deadline that a loaded runner meets: the child prints `ready` once it ignores
  // SIGTERM, and it still ends at the deadline (SIGKILL), so the read returns a timeout long before the child's sleep.
  it(
    "ends a timed child that ignores SIGTERM",
    async () => {
      const started = Date.now();
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const processes = yield* PlanProcess;
          yield* processes.setDeadline(5_000);
          return yield* processes.run("sh", ["-c", "trap '' TERM; echo ready; exec sleep 60"], {
            env: { PATH: process.env["PATH"] },
          });
        }).pipe(Effect.provide(PlanProcess.layer)),
      );
      expect(result.error?.code).toBe("ETIMEDOUT");
      expect(result.stdout).toBe("ready\n");
      expect(Date.now() - started).toBeLessThan(30_000);
    },
    SPAWN_TIMEOUT_MS,
  );
});
