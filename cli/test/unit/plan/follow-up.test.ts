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

const FINDINGS = "DocksDocks/fixture#1\n\n- round 3 `src/parser.mjs:4` LOW\n";
const TARGET = "github.com/DocksDocks/fixture";
const HEAD = "0123456789abcdef0123456789abcdef01234567";
const UNKNOWN = "the create result is unknown; do not retry";

// The pass response of a plan pass that files (Plan pass item 3) and of a code pass that files (Code pass item 4).
const planPending = (round = 3): string =>
  `#### Manager response to round ${round}\n\nPlan pass: item 3, round ${round}\n\n- [LOW] research_gap - Research - LOW\n\nFollow-up issue: pending\n`;
const codePending = (round = 5): string =>
  `#### Manager response to round ${round}\n\nLanding: Code pass item 4, reviewed head ${HEAD}\n\n- [LOW] Bug - src/parser.mjs:4 - LOW\n\nFollow-up issue: pending\n`;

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
  text: string,
  author = "plan-agent",
): string {
  context.addIssueComment(number, text, author);
  return String(context.issue(number).comments?.at(-1)?.id);
}

// Post `count` comments, so that later comments come on a later page of a 100-comment read.
function fill(context: PlanCliContext, number: number, count: number): void {
  for (let index = 0; index < count; index += 1) comment(context, number, `note ${index}`);
}

interface Filing {
  readonly pending: string;
  readonly phase?: string;
  readonly round?: number | string;
  readonly blob: string;
  readonly repo?: string;
}

function followUp(context: PlanCliContext, number: number, filing: Filing): PlanResult {
  const { pending, phase = "plan", round = phase === "code" ? 5 : 3, blob, repo = TARGET } = filing;
  const file = join(context.scratch, "follow-up.md");
  writeFileSync(file, FINDINGS);
  return context.run(
    "follow-up",
    String(number),
    "--repo",
    repo,
    "--pending",
    pending,
    "--phase",
    phase,
    "--round",
    String(round),
    "--title",
    `Follow-up review findings (#${number}, ${phase} pass round ${round})`,
    "--body-file",
    file,
    "--reviewed-blob",
    blob,
  );
}

const issueCount = (context: PlanCliContext): number => context.loadState().issues.length;

describe.skipIf(!PLAN_CLI_HOST_SUPPORTED)("plan follow-up", () => {
  it(
    "files a plan pass and a code pass",
    () => {
      const context = planCliContext();
      const plan = context.createPlan("reviewed plan");
      const blob = exportedBlob(context, plan);
      const planResult = followUp(context, plan, {
        pending: comment(context, plan, planPending()),
        blob,
      });
      expectSuccess(planResult, "follow-up of a plan pass");
      const planIssue = context.loadState().issues.at(-1);
      expect(planResult.stdout).toBe(`${planIssue?.url}\n`);
      expect(planIssue).toMatchObject({
        title: `Follow-up review findings (#${plan}, plan pass round 3)`,
        body: FINDINGS,
      });

      const codeResult = followUp(context, plan, {
        pending: comment(context, plan, codePending()),
        phase: "code",
        blob: "-",
      });
      expectSuccess(codeResult, "follow-up of a code pass");
      expect(context.loadState().issues.at(-1)).toMatchObject({
        title: `Follow-up review findings (#${plan}, code pass round 5)`,
      });
      expect(issueCount(context)).toBe(3);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "uses one token on the named host",
    () => {
      const context = planCliContext();
      const plan = context.createPlan("pinned plan");
      const pending = comment(context, plan, codePending());
      context.updateState((state) => {
        state.authToken = "gho_resolved_once";
        state.recordTokens = true;
        state.calls = [];
      });
      expectSuccess(followUp(context, plan, { pending, phase: "code", blob: "-" }), "follow-up");
      const { calls, tokens } = context.loadState();
      expect(calls.map((call) => call.slice(0, 2).join(" "))).toEqual([
        "auth token",
        "api graphql",
        "api graphql",
        "issue create",
      ]);
      expect(calls[0]).toEqual(["auth", "token", "--hostname", "github.com"]);
      expect(calls[1].slice(2, 4)).toEqual(["--hostname", "github.com"]);
      expect(calls[2].slice(2, 4)).toEqual(["--hostname", "github.com"]);
      expect(calls[3].slice(-2)).toEqual(["--repo", TARGET]);
      expect(tokens?.slice(1)).toEqual([
        ["api graphql", "gho_resolved_once", "gho_resolved_once"],
        ["api graphql", "gho_resolved_once", "gho_resolved_once"],
        ["issue create", "gho_resolved_once", "gho_resolved_once"],
      ]);
      expect(calls.flat().some((argument) => argument.includes("gho_resolved_once"))).toBe(false);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses another or a second owner",
    () => {
      const context = planCliContext();
      const plan = context.createPlan("handed-off plan");
      const pending = comment(context, plan, codePending());
      const filing = { pending, phase: "code", blob: "-" };
      context.updateIssue(plan, (entry) => {
        entry.assignees = ["other-agent"];
      });
      refuse(
        followUp(context, plan, filing),
        `plan #${plan} is not owned by plan-agent alone (assigned: other-agent; count 1); no issue created`,
      );
      context.updateIssue(plan, (entry) => {
        entry.assignees = ["plan-agent"];
        entry.botAssignees = ["review-bot"];
      });
      refuse(
        followUp(context, plan, filing),
        `plan #${plan} is not owned by plan-agent alone (assigned: plan-agent, review-bot; count 2); no issue created`,
      );
      context.updateIssue(plan, (entry) => {
        delete entry.botAssignees;
        entry.assignedActorCount = 2;
      });
      refuse(
        followUp(context, plan, filing),
        `plan #${plan} is not owned by plan-agent alone (assigned: plan-agent; count 2); no issue created`,
      );
      expect(issueCount(context)).toBe(1);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses a foreign, edited, or plain comment",
    () => {
      const context = planCliContext();
      const plan = context.createPlan("pending plan");
      const code = (pending: string): Filing => ({ pending, phase: "code", blob: "-" });
      const foreign = comment(context, plan, codePending(), "other-agent");
      refuse(
        followUp(context, plan, code(foreign)),
        `comment ${foreign} is by other-agent, not plan-agent; no issue created`,
      );
      const edited = comment(context, plan, codePending());
      context.updateIssue(plan, (entry) => {
        const last = entry.comments?.at(-1);
        if (last) last.lastEditedAt = "2026-08-21T00:00:00Z";
      });
      refuse(
        followUp(context, plan, code(edited)),
        `comment ${edited} was edited; no issue created`,
      );
      const plain = comment(context, plan, codePending().replace("Follow-up issue: pending\n", ""));
      refuse(
        followUp(context, plan, code(plain)),
        `comment ${plain} holds no \`Follow-up issue: pending\` line at column 0; no issue created`,
      );
      refuse(
        followUp(context, plan, code("999")),
        `plan #${plan} has no comment 999; no issue created`,
      );
      expect(issueCount(context)).toBe(1);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses another phase or round",
    () => {
      const context = planCliContext();
      const plan = context.createPlan("phase plan");
      const blob = exportedBlob(context, plan);
      const planResponse = comment(context, plan, planPending());
      const codeResponse = comment(context, plan, codePending());
      refuse(
        followUp(context, plan, { pending: planResponse, phase: "code", round: 3, blob: "-" }),
        `comment ${planResponse} holds no \`Landing: Code pass item 4, reviewed head <sha>\` line; no issue created`,
      );
      refuse(
        followUp(context, plan, { pending: codeResponse, phase: "plan", round: 5, blob }),
        `comment ${codeResponse} holds no \`Plan pass: item 3, round 5\` line; no issue created`,
      );
      refuse(
        followUp(context, plan, { pending: planResponse, round: 4, blob }),
        `comment ${planResponse} is no manager response to round 4; no issue created`,
      );
      refuse(
        followUp(context, plan, { pending: planResponse, blob: "-" }),
        "--phase plan requires --reviewed-blob <oid>, not -",
      );
      refuse(
        followUp(context, plan, { pending: codeResponse, phase: "code", blob }),
        `--phase code requires --reviewed-blob -, not ${blob}`,
      );
      refuse(
        followUp(context, plan, { pending: planResponse, round: 2, blob }),
        "invalid --round: 2 (a filing pass is round 3 or later)",
      );
      refuse(
        followUp(context, plan, { pending: planResponse, round: "9007199254740993", blob }),
        "invalid --round: 9007199254740993 (a filing pass is round 3 or later)",
      );
      refuse(
        followUp(context, plan, { pending: planResponse, phase: "landing", blob }),
        "invalid --phase: landing (use plan or code)",
      );
      expect(issueCount(context)).toBe(1);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses any Markdown container in the pending response",
    () => {
      const context = planCliContext();
      const plan = context.createPlan("quoted plan");
      const blob = exportedBlob(context, plan);
      const landing = `Landing: Code pass item 4, reviewed head ${HEAD}`;
      const withBlock = (block: string): string =>
        planPending().replace("\n\n- [LOW]", `\n\n${block}\n\n- [LOW]`);
      for (const block of [
        `\`\`\`text\n${landing}\n\`\`\``,
        `~~~\n${landing}\n~~~`,
        `> ${landing}`,
        `> A quoted note\n${landing}`,
        `\t${landing}`,
        `    ${landing}`,
        `Some prose <!--\n${landing}\n-->`,
      ]) {
        const id = comment(context, plan, withBlock(block));
        refuse(
          followUp(context, plan, { pending: id, blob }),
          `comment ${id} holds a quote, code, indented line, tab, or HTML comment (line 5); no issue created`,
        );
      }
      const both = comment(context, plan, withBlock(`  ${landing}`));
      refuse(
        followUp(context, plan, { pending: both, blob }),
        `comment ${both} holds 2 pass lines, not one; no issue created`,
      );
      const twice = comment(context, plan, `${planPending()}Follow-up issue: pending\n`);
      refuse(
        followUp(context, plan, { pending: twice, blob }),
        `comment ${twice} holds 2 \`Follow-up issue: pending\` lines, not one; no issue created`,
      );
      const shifted = comment(
        context,
        plan,
        planPending().replace("Follow-up issue: pending", "  Follow-up issue: pending"),
      );
      refuse(
        followUp(context, plan, { pending: shifted, blob }),
        `comment ${shifted} holds no \`Follow-up issue: pending\` line at column 0; no issue created`,
      );
      expect(issueCount(context)).toBe(1);
      const clean = comment(context, plan, withBlock("A note in plain prose."));
      expectSuccess(followUp(context, plan, { pending: clean, blob }), "clean pending response");
      expect(issueCount(context)).toBe(2);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses a comment or body changed before the final read",
    () => {
      const context = planCliContext();
      const plan = context.createPlan("final read plan");
      const pending = comment(context, plan, codePending());
      const filing = { pending, phase: "code", blob: "-" };
      const nextRead = (): number => (context.issue(plan).graphqlReads ?? 0) + 1;
      const stored = context.issue(plan).comments ?? [];
      context.schedule(plan, {
        afterReads: nextRead(),
        comments: stored.map((entry) =>
          String(entry.id) === pending
            ? {
                ...entry,
                body: entry.body.replace("- [LOW]", "- [HIGH]"),
                lastEditedAt: "2026-08-21T00:00:00Z",
              }
            : entry,
        ),
      });
      refuse(
        followUp(context, plan, filing),
        `comment ${pending} changed during the read; no issue created`,
      );
      context.updateIssue(plan, (entry) => {
        entry.comments = stored;
      });
      context.schedule(plan, {
        afterReads: nextRead(),
        comments: stored.filter((entry) => String(entry.id) !== pending),
      });
      refuse(followUp(context, plan, filing), `comment ${pending} is gone; no issue created`);
      context.updateIssue(plan, (entry) => {
        entry.comments = stored;
      });
      context.schedule(plan, { afterReads: nextRead(), body: `${body()}\nOne more line.\n` });
      refuse(
        followUp(context, plan, filing),
        `plan #${plan} changed during the read (body); no issue created`,
      );
      context.updateIssue(plan, (entry) => {
        entry.body = body();
      });
      expect(issueCount(context)).toBe(1);
      expectSuccess(followUp(context, plan, filing), "follow-up with a stable pending comment");
      expect(issueCount(context)).toBe(2);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses a non-plan issue and a changed body",
    () => {
      const context = planCliContext();
      const plan = context.createPlan("edited plan");
      const pending = comment(context, plan, planPending());
      const blob = exportedBlob(context, plan);
      context.updateIssue(plan, (entry) => {
        entry.body = `${entry.body}\nOne more line.\n`;
      });
      const current = exportedBlob(context, plan);
      refuse(
        followUp(context, plan, { pending, blob }),
        `plan #${plan} body is blob ${current}, not the reviewed export ${blob}; no issue created`,
      );
      const codeResponse = comment(context, plan, codePending());
      context.updateIssue(plan, (entry) => {
        entry.body = body().replace(/^<!-- plan-contract: v5 -->\n/, "");
      });
      refuse(
        followUp(context, plan, { pending: codeResponse, phase: "code", blob: "-" }),
        `unreadable plan contract: #${plan}`,
      );
      expect(issueCount(context)).toBe(1);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses a change on a later page",
    () => {
      const context = planCliContext();
      const plan = context.createPlan("long plan");
      const blob = exportedBlob(context, plan);
      fill(context, plan, 120);
      const pending = comment(context, plan, planPending());
      const nextRead = (): number => (context.issue(plan).graphqlReads ?? 0) + 1;
      context.schedule(plan, { afterReads: nextRead(), body: `${body()}\nLater line.\n` });
      refuse(
        followUp(context, plan, { pending, blob }),
        `plan #${plan} changed during the read (body); no issue created`,
      );
      context.updateIssue(plan, (entry) => {
        entry.body = body();
      });
      context.schedule(plan, { afterReads: nextRead(), assignees: ["other-agent"] });
      refuse(
        followUp(context, plan, { pending, blob }),
        `plan #${plan} changed during the read (assigned actors); no issue created`,
      );
      context.updateIssue(plan, (entry) => {
        entry.assignees = ["plan-agent"];
      });
      expectSuccess(followUp(context, plan, { pending, blob }), "follow-up across two pages");
      expect(issueCount(context)).toBe(2);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses another repository or URL and a failed token",
    () => {
      const context = planCliContext();
      const plan = context.createPlan("moved plan");
      const pending = comment(context, plan, codePending());
      const filing = { pending, phase: "code", blob: "-" };
      context.updateState((state) => {
        state.repo.formerNames = ["DocksDocks/old-fixture"];
      });
      refuse(
        followUp(context, plan, { ...filing, repo: "github.com/DocksDocks/old-fixture" }),
        "github.com/DocksDocks/old-fixture resolves to DocksDocks/fixture; no issue created",
      );
      const url = context.issue(plan).url;
      context.updateIssue(plan, (entry) => {
        entry.url = "https://ghe.example.com/DocksDocks/fixture/issues/1";
      });
      refuse(
        followUp(context, plan, filing),
        `plan #${plan} reads as https://ghe.example.com/DocksDocks/fixture/issues/1, not ${url}; no issue created`,
      );
      context.updateIssue(plan, (entry) => {
        entry.url = url;
      });
      context.updateState((state) => {
        state.authTokenError = "no oauth token found for github.com";
        state.calls = [];
      });
      refuse(
        followUp(context, plan, filing),
        "gh auth token failed: no oauth token found for github.com",
      );
      context.updateState((state) => {
        delete state.authTokenError;
        state.authToken = "";
      });
      refuse(
        followUp(context, plan, filing),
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
      const filing = { pending: comment(context, plan, codePending()), phase: "code", blob: "-" };
      context.updateIssue(plan, (entry) => {
        entry.readError = "HTTP 502: Bad Gateway";
      });
      refuse(followUp(context, plan, filing), "gh api graphql failed: HTTP 502: Bad Gateway");
      expect(issueCount(context)).toBe(1);

      context.updateIssue(plan, (entry) => {
        delete entry.readError;
      });
      context.updateState((state) => {
        state.issueCreateErrorOnce = "HTTP 503: Service Unavailable";
      });
      const failed = followUp(context, plan, filing);
      expect(failed.status).toBe(3);
      expect(failed.stderr).toBe(
        `gh issue create failed: HTTP 503: Service Unavailable: ${UNKNOWN}\n`,
      );
      expect(issueCount(context)).toBe(1);

      context.updateState((state) => {
        state.issueCreateLostOnce = "HTTP 504: Gateway Timeout";
      });
      const lost = followUp(context, plan, filing);
      expect(lost.status).toBe(3);
      expect(lost.stderr).toBe(`gh issue create failed: HTTP 504: Gateway Timeout: ${UNKNOWN}\n`);
      expect(issueCount(context)).toBe(2);
    },
    SPAWN_TIMEOUT_MS,
  );
});
