import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  PLAN_CLI_HOST_SUPPORTED,
  type PlanCliContext,
  type PlanResult,
  expectSuccess,
  planCliContext,
  refuse,
} from "../../lib/plan/harness";
import { SPAWN_TIMEOUT_MS } from "../../lib/spawnTimeout";

const TITLE = "Follow-up review findings (#1, plan pass round 3)";
const FINDINGS = "DocksDocks/fixture#1\n\n- round 3 `src/parser.mjs:4` LOW\n";

// The blob ID of the plan export, as the round's `Reviewed export:` line records it.
function exportedBlob(context: PlanCliContext, number: number): string {
  const result = spawnSync("git", ["hash-object", "--no-filters", context.exported(number)], {
    cwd: context.scratch,
    encoding: "utf8",
  });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout.trim();
}

function followUp(context: PlanCliContext, number: number, blob: string): PlanResult {
  const file = join(context.scratch, "follow-up.md");
  writeFileSync(file, FINDINGS);
  return context.run(
    "follow-up",
    String(number),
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
    "files and prints the URL when the viewer is the sole assignee and the body is the reviewed export",
    () => {
      const context = planCliContext();
      const plan = context.createPlan("reviewed plan");
      const result = followUp(context, plan, exportedBlob(context, plan));
      expectSuccess(result, "follow-up");
      const created = context.loadState().issues.at(-1);
      expect(result.stdout).toBe(`${created?.url}\n`);
      expect(created).toMatchObject({ title: TITLE, body: FINDINGS });

      const code = followUp(context, plan, "-");
      expectSuccess(code, "follow-up of a code pass");
      expect(issueCount(context)).toBe(3);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses another owner or a second assigned actor",
    () => {
      const context = planCliContext();
      const plan = context.createPlan("handed-off plan");
      const blob = exportedBlob(context, plan);
      context.updateIssue(plan, (entry) => {
        entry.assignees = ["other-agent"];
      });
      refuse(
        followUp(context, plan, blob),
        `plan #${plan} is not owned by plan-agent alone (assigned: other-agent); no issue created`,
      );
      context.updateIssue(plan, (entry) => {
        entry.assignees = ["plan-agent"];
        entry.botAssignees = ["review-bot"];
      });
      refuse(
        followUp(context, plan, "-"),
        `plan #${plan} is not owned by plan-agent alone (assigned: plan-agent, review-bot); no issue created`,
      );
      expect(issueCount(context)).toBe(1);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses a plan pass whose body is not the reviewed export",
    () => {
      const context = planCliContext();
      const plan = context.createPlan("edited plan");
      const blob = exportedBlob(context, plan);
      context.updateIssue(plan, (entry) => {
        entry.body = `${entry.body}\nOne more line.\n`;
      });
      const current = exportedBlob(context, plan);
      refuse(
        followUp(context, plan, blob),
        `plan #${plan} body is blob ${current}, not the reviewed export ${blob}; no issue created`,
      );
      expect(issueCount(context)).toBe(1);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses a failed read and reports a failed create",
    () => {
      const context = planCliContext();
      const plan = context.createPlan("unreadable plan");
      context.updateIssue(plan, (entry) => {
        entry.readError = "HTTP 502: Bad Gateway";
      });
      refuse(followUp(context, plan, "-"), "gh api graphql failed: HTTP 502: Bad Gateway");
      expect(issueCount(context)).toBe(1);

      context.updateIssue(plan, (entry) => {
        delete entry.readError;
      });
      context.updateState((state) => {
        state.issueCreateErrorOnce = "HTTP 503: Service Unavailable";
      });
      refuse(followUp(context, plan, "-"), "gh issue create failed: HTTP 503: Service Unavailable");
      expect(issueCount(context)).toBe(1);
    },
    SPAWN_TIMEOUT_MS,
  );
});
