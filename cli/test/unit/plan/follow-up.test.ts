import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  PLAN_CLI_HOST_SUPPORTED,
  type PlanCliContext,
  type PlanResult,
  body,
  expectSuccess,
  planCliContext,
  refuse,
} from "../../lib/plan/harness";
import { SPAWN_TIMEOUT_MS } from "../../lib/spawnTimeout";

const TITLE = "Follow-up review findings (#1, plan pass round 3)";
const FINDINGS = "DocksDocks/fixture#1\n\n- round 3 `src/parser.mjs:4` LOW\n";
const TARGET = "github.com/DocksDocks/fixture";
const PENDING = "#### Manager response to round 3\n\nPlan pass: item 3\nFollow-up issue: pending\n";
const UNKNOWN = "the create result is unknown; do not retry";

// The blob ID of the plan export, as the round's `Reviewed export:` line records it.
function exportedBlob(context: PlanCliContext, number: number): string {
  const result = spawnSync("git", ["hash-object", "--no-filters", context.exported(number)], {
    cwd: context.scratch,
    encoding: "utf8",
  });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout.trim();
}

// Post a comment on the plan and return its `fullDatabaseId`.
function comment(
  context: PlanCliContext,
  number: number,
  text = PENDING,
  author = "plan-agent",
): string {
  context.addIssueComment(number, text, author);
  return String(context.issue(number).comments?.at(-1)?.id);
}

function followUp(
  context: PlanCliContext,
  number: number,
  blob: string,
  pending: string,
  repo = TARGET,
): PlanResult {
  const file = join(context.scratch, "follow-up.md");
  writeFileSync(file, FINDINGS);
  return context.run(
    "follow-up",
    String(number),
    "--repo",
    repo,
    "--pending",
    pending,
    "--title",
    TITLE,
    "--body-file",
    file,
    "--reviewed-blob",
    blob,
  );
}

const issueCount = (context: PlanCliContext): number => context.loadState().issues.length;

describe.skipIf(!PLAN_CLI_HOST_SUPPORTED)("plan follow-up", () => {
  it(
    "files for the sole owner and the reviewed export",
    () => {
      const context = planCliContext();
      const plan = context.createPlan("reviewed plan");
      const pending = comment(context, plan);
      const result = followUp(context, plan, exportedBlob(context, plan), pending);
      expectSuccess(result, "follow-up");
      const created = context.loadState().issues.at(-1);
      expect(result.stdout).toBe(`${created?.url}\n`);
      expect(created).toMatchObject({ title: TITLE, body: FINDINGS });

      expectSuccess(followUp(context, plan, "-", pending), "follow-up of a code pass");
      expect(issueCount(context)).toBe(3);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "uses one token pinned to the host and repository",
    () => {
      const context = planCliContext();
      const plan = context.createPlan("pinned plan");
      const pending = comment(context, plan);
      context.updateState((state) => {
        state.authToken = "gho_resolved_once";
        state.recordTokens = true;
        state.calls = [];
      });
      expectSuccess(followUp(context, plan, "-", pending), "follow-up");
      const { calls, tokens } = context.loadState();
      expect(calls.map((call) => call.slice(0, 2).join(" "))).toEqual([
        "auth token",
        "api graphql",
        "issue create",
      ]);
      expect(calls[0]).toEqual(["auth", "token", "--hostname", "github.com"]);
      expect(calls[1].slice(2, 4)).toEqual(["--hostname", "github.com"]);
      expect(calls[2].slice(-2)).toEqual(["--repo", TARGET]);
      expect(tokens?.slice(1)).toEqual([
        ["api graphql", "gho_resolved_once", "gho_resolved_once"],
        ["issue create", "gho_resolved_once", "gho_resolved_once"],
      ]);
      expect(calls.flat().some((argument) => argument.includes("gho_resolved_once"))).toBe(false);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses another owner, a second actor, or a count mismatch",
    () => {
      const context = planCliContext();
      const plan = context.createPlan("handed-off plan");
      const pending = comment(context, plan);
      context.updateIssue(plan, (entry) => {
        entry.assignees = ["other-agent"];
      });
      refuse(
        followUp(context, plan, "-", pending),
        `plan #${plan} is not owned by plan-agent alone (assigned: other-agent; count 1); no issue created`,
      );
      context.updateIssue(plan, (entry) => {
        entry.assignees = ["plan-agent"];
        entry.botAssignees = ["review-bot"];
      });
      refuse(
        followUp(context, plan, "-", pending),
        `plan #${plan} is not owned by plan-agent alone (assigned: plan-agent, review-bot; count 2); no issue created`,
      );
      context.updateIssue(plan, (entry) => {
        delete entry.botAssignees;
        entry.assignedActorCount = 2;
      });
      refuse(
        followUp(context, plan, "-", pending),
        `plan #${plan} is not owned by plan-agent alone (assigned: plan-agent; count 2); no issue created`,
      );
      expect(issueCount(context)).toBe(1);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses a foreign, edited, or plain pending comment",
    () => {
      const context = planCliContext();
      const plan = context.createPlan("pending plan");
      const foreign = comment(context, plan, PENDING, "other-agent");
      refuse(
        followUp(context, plan, "-", foreign),
        `comment ${foreign} is by other-agent, not plan-agent; no issue created`,
      );
      const edited = comment(context, plan);
      context.updateIssue(plan, (entry) => {
        const last = entry.comments?.at(-1);
        if (last) last.lastEditedAt = "2026-08-21T00:00:00Z";
      });
      refuse(
        followUp(context, plan, "-", edited),
        `comment ${edited} was edited; no issue created`,
      );
      const plain = comment(
        context,
        plan,
        "#### Manager response to round 3\n\nPlan pass: item 3\n",
      );
      refuse(
        followUp(context, plan, "-", plain),
        `comment ${plain} holds no \`Follow-up issue: pending\` line; no issue created`,
      );
      refuse(
        followUp(context, plan, "-", "999"),
        `plan #${plan} has no comment 999; no issue created`,
      );
      expect(issueCount(context)).toBe(1);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses a non-plan issue and a changed body",
    () => {
      const context = planCliContext();
      const plan = context.createPlan("edited plan");
      const pending = comment(context, plan);
      const blob = exportedBlob(context, plan);
      context.updateIssue(plan, (entry) => {
        entry.body = `${entry.body}\nOne more line.\n`;
      });
      const current = exportedBlob(context, plan);
      refuse(
        followUp(context, plan, blob, pending),
        `plan #${plan} body is blob ${current}, not the reviewed export ${blob}; no issue created`,
      );
      context.updateIssue(plan, (entry) => {
        entry.body = body().replace(/^<!-- plan-contract: v5 -->\n/, "");
      });
      refuse(followUp(context, plan, "-", pending), `unreadable plan contract: #${plan}`);
      expect(issueCount(context)).toBe(1);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses a renamed repository and a failed token read",
    () => {
      const context = planCliContext();
      const plan = context.createPlan("moved plan");
      const pending = comment(context, plan);
      context.updateState((state) => {
        state.repo.formerNames = ["DocksDocks/old-fixture"];
      });
      refuse(
        followUp(context, plan, "-", pending, "github.com/DocksDocks/old-fixture"),
        "github.com/DocksDocks/old-fixture resolves to DocksDocks/fixture; no issue created",
      );
      context.updateState((state) => {
        state.authTokenError = "no oauth token found for github.com";
        state.calls = [];
      });
      refuse(
        followUp(context, plan, "-", pending),
        "gh auth token failed: no oauth token found for github.com",
      );
      context.updateState((state) => {
        delete state.authTokenError;
        state.authToken = "";
      });
      refuse(
        followUp(context, plan, "-", pending),
        "gh auth token printed no token for github.com; no issue created",
      );
      expect(context.loadState().calls.map(([group]) => group)).toEqual(["auth", "auth"]);
      expect(issueCount(context)).toBe(1);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "exits 1 on a failed read and 3 on an unknown create",
    () => {
      const context = planCliContext();
      const plan = context.createPlan("unreadable plan");
      const pending = comment(context, plan);
      context.updateIssue(plan, (entry) => {
        entry.readError = "HTTP 502: Bad Gateway";
      });
      refuse(followUp(context, plan, "-", pending), "gh api graphql failed: HTTP 502: Bad Gateway");
      expect(issueCount(context)).toBe(1);

      context.updateIssue(plan, (entry) => {
        delete entry.readError;
      });
      context.updateState((state) => {
        state.issueCreateErrorOnce = "HTTP 503: Service Unavailable";
      });
      const failed = followUp(context, plan, "-", pending);
      expect(failed.status).toBe(3);
      expect(failed.stderr).toBe(
        `gh issue create failed: HTTP 503: Service Unavailable: ${UNKNOWN}\n`,
      );
      expect(issueCount(context)).toBe(1);

      context.updateState((state) => {
        state.issueCreateLostOnce = "HTTP 504: Gateway Timeout";
      });
      const lost = followUp(context, plan, "-", pending);
      expect(lost.status).toBe(3);
      expect(lost.stderr).toBe(`gh issue create failed: HTTP 504: Gateway Timeout: ${UNKNOWN}\n`);
      expect(issueCount(context)).toBe(2);
    },
    SPAWN_TIMEOUT_MS,
  );
});
