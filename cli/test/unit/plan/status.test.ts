import { describe, expect, it } from "vitest";

import {
  PLAN_CLI_HOST_SUPPORTED,
  type PlanCliContext,
  body,
  expectSuccess,
  planCliContext,
  refuse,
} from "../../lib/plan/harness";
import { SPAWN_TIMEOUT_MS } from "../../lib/spawnTimeout";

// A plan whose event history shows that work started, while its phase label still reads drafting.
function frozenPlan({ createPlan, updateIssue }: PlanCliContext): number {
  const frozen = createPlan("frozen steps");
  updateIssue(frozen, (entry) => {
    entry.events = [{ event: "labeled", label: { name: "plan:ongoing" } }];
  });
  return frozen;
}

describe.skipIf(!PLAN_CLI_HOST_SUPPORTED)("plan status", () => {
  // The event history keeps step state frozen even if phase labels are reset. One case per step field keeps the
  // spawns of each case near one plan (see spawnTimeout.ts).
  const frozenFields: Array<[name: string, before: string, after: string]> = [
    ["Status", "| planned |", "| done |"],
    ["Id", "| fix_parser |", "| renamed |"],
    ["Depends", "| - |", "| 2 |"],
  ];
  it.each(frozenFields)(
    "history freezes the step %s once work starts",
    (name, before, after) => {
      const context = planCliContext();
      const frozen = frozenPlan(context);
      const result = context.edit(frozen, (text) => text.replace(before, after));
      expect(result.status, `${name} must stay frozen`).toBe(1);
      expect(result.stderr).toMatch(/^step state is frozen once work starts: .+\n$/);
      expect(context.issue(frozen).body, `${name} refusal must preserve the remote body`).toBe(
        body(),
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "history keeps a Task edit open once work starts",
    () => {
      const context = planCliContext();
      const frozen = frozenPlan(context);
      expectSuccess(
        context.edit(frozen, (text) => text.replace("Fix parser", "Repair parser")),
        "task text edit",
      );
      expect(context.issue(frozen).body).toMatch(/Repair parser/);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "a history event after the first page freezes step state",
    () => {
      const { issue, updateIssue, createPlan, edit } = planCliContext();
      const pagedHistory = createPlan("ongoing history beyond first page");
      updateIssue(pagedHistory, (entry) => {
        entry.events = [
          ...Array.from({ length: 100 }, () => ({
            event: "labeled",
            label: { name: "unrelated" },
          })),
          { event: "labeled", label: { name: "plan:ongoing" } },
        ];
      });
      refuse(
        edit(pagedHistory, (text) => text.replace("| planned |", "| done |")),
        "step state is frozen once work starts: step fix_parser status changed",
      );
      expect(issue(pagedHistory).body, "a late history event freezes the original step state").toBe(
        body(),
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "status lets drafting enter ongoing and refuses ongoing back to planned",
    () => {
      const { run, issue, createPlan } = planCliContext();
      // Labels cannot erase started work, but drafting can enter implementation.
      const transitions = createPlan("status transitions");
      expectSuccess(run("status", String(transitions), "ongoing"), "drafting to ongoing");
      expect(issue(transitions).labels.includes("plan:ongoing")).toBe(true);
      refuse(
        run("status", String(transitions), "planned"),
        "illegal plan status transition: ongoing -> planned",
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "status refuses drafting to planned once the history shows started work",
    () => {
      const context = planCliContext();
      refuse(
        context.run("status", String(frozenPlan(context)), "planned"),
        "illegal plan status transition: drafting -> planned",
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "phase labels compare case-insensitively and a transition removes the stored spelling",
    () => {
      const { run, issue, updateIssue, createPlan, edit } = planCliContext();
      // Phase labels compare case-insensitively and are removed by their stored spelling.
      const mixedLabels = createPlan("mixed-case labels");
      updateIssue(mixedLabels, (entry) => {
        entry.labels = ["plan", "Plan:Drafting"];
      });
      expect(run("show", String(mixedLabels)).stdout, "mixed-case phase label is read").toMatch(
        /· drafting ·/,
      );
      expectSuccess(
        run("status", String(mixedLabels), "planned"),
        "transition from a mixed-case label",
      );
      expect(issue(mixedLabels).labels, "the mixed-case label is removed").toStrictEqual([
        "plan",
        "plan:planned",
      ]);
      updateIssue(mixedLabels, (entry) => {
        entry.events = [{ event: "labeled", label: { name: "Plan:Ongoing" } }];
      });
      refuse(
        edit(mixedLabels, (text) => text.replace("| planned |", "| done |")),
        "step state is frozen once work starts: step fix_parser status changed",
      );
      refuse(
        run("status", String(mixedLabels), "drafting"),
        "illegal plan status transition: planned -> drafting",
      );
      expect(issue(mixedLabels).labels, "history keeps the plan out of drafting").toStrictEqual([
        "plan",
        "plan:planned",
      ]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "a phase label beyond the first label page is read and replaced, and other labels stay",
    () => {
      const { run, issue, updateIssue, createPlan } = planCliContext();
      const pagedLabels = createPlan("phase label beyond first page");
      const unrelatedLabels = Array.from({ length: 100 }, (_, index) => `topic:${index}`);
      updateIssue(pagedLabels, (entry) => {
        entry.labels = ["plan", ...unrelatedLabels, "Plan:Drafting"];
      });
      const pagedLabelShow = run("show", String(pagedLabels));
      expectSuccess(pagedLabelShow, "show label on second page");
      expect(pagedLabelShow.stdout).toMatch(/· drafting ·/);
      expectSuccess(
        run("status", String(pagedLabels), "planned"),
        "transition label on second page",
      );
      expect(
        issue(pagedLabels).labels,
        "phase repair preserves other labels and removes the stored spelling",
      ).toStrictEqual(["plan", ...unrelatedLabels, "plan:planned"]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "status creates a phase label that the repository lacks and applies it",
    () => {
      const { run, loadState, updateState, issue, createPlan } = planCliContext();
      // The target phase label can be missing, for example after someone deleted it from the repository.
      const unlabelled = createPlan("missing phase label");
      updateState((state) => {
        delete state.labels["plan:planned"];
      });
      expectSuccess(
        run("status", String(unlabelled), "planned"),
        "status with a missing phase label",
      );
      expect(
        Object.hasOwn(loadState().labels, "plan:planned"),
        "the status write creates the missing label",
      ).toBe(true);
      expect(issue(unlabelled).labels).toStrictEqual(["plan", "plan:planned"]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "step refuses to reopen a terminal row",
    () => {
      const { run, issue, createPlan } = planCliContext();
      // A terminal row cannot be reopened by the step command.
      const terminal = createPlan("terminal step", body("done"));
      expectSuccess(run("status", String(terminal), "ongoing"), "start terminal plan");
      refuse(
        run("step", String(terminal), "fix_parser", "in-flight"),
        "illegal step status transition: done -> in-flight",
      );
      expect(issue(terminal).body).toMatch(/\| `?done`? \|/);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "show succeeds with zero nested associatedPullRequests reads when a closing commit has 101+ associated PRs and page 2 fails",
    () => {
      const context = planCliContext();
      const plan = context.createPlan("closed by 101-PR commit", body("in-flight"));
      const closingOid = "c0ffee0000000000000000000000000000000202";
      const associatedPage2Query =
        "query($owner:String!,$name:String!,$oid:String!,$after:String!){repository(owner:$owner,name:$name){commit:object(expression:$oid){... on Commit{associatedPullRequests(first:100,after:$after){nodes{number url state mergedAt baseRefName repository{nameWithOwner}} pageInfo{hasNextPage endCursor}}}}}}";
      context.updateState((state) => {
        state.commits = [
          {
            oid: closingOid,
            associatedPullRequests: Array.from({ length: 101 }, (_, index) => ({
              number: 7000 + index,
              baseRefName: "main",
            })),
          },
        ];
        state.recorded = [
          {
            args: [
              "api",
              "graphql",
              "-f",
              `query=${associatedPage2Query}`,
              "-f",
              "owner=DocksDocks",
              "-f",
              "name=fixture",
              "-f",
              `oid=${closingOid}`,
              "-f",
              "after=associatedPullRequests:100",
            ],
            stderr: "gh: HTTP 502: Bad Gateway (https://api.github.com/graphql)\n",
            status: 1,
          },
        ];
      });
      context.updateIssue(plan, (entry) => {
        entry.state = "CLOSED";
        entry.stateReason = "COMPLETED";
        entry.labels = ["plan"];
        entry.timelineItems = [
          {
            __typename: "ClosedEvent",
            closer: { __typename: "Commit", oid: closingOid },
            createdAt: "2026-08-21T00:00:02Z",
          },
        ];
      });
      const shown = context.run("show", String(plan));
      expectSuccess(shown, "show closed plan with 101-PR commit closer");
      expect(shown.stdout).toContain(`closed by commit ${closingOid}`);
      const shownBody = context.run("show", String(plan), "--body");
      expectSuccess(shownBody, "show --body closed plan with 101-PR commit closer");
      expect(
        context
          .loadState()
          .calls.filter((call) => call.some((arg) => arg.includes("associatedPullRequests"))),
      ).toStrictEqual([]);
      expect(context.loadState().recorded).toHaveLength(1);

      const missingCommitCtx = planCliContext();
      const missingCommitPlan = missingCommitCtx.createPlan(
        "closed by unindexed commit",
        body("in-flight"),
      );
      const missingOid = "c0ffee0000000000000000000000000000000203";
      missingCommitCtx.updateIssue(missingCommitPlan, (entry) => {
        entry.state = "CLOSED";
        entry.stateReason = "COMPLETED";
        entry.labels = ["plan"];
        entry.timelineItems = [
          {
            __typename: "ClosedEvent",
            closer: { __typename: "Commit", oid: missingOid },
            createdAt: "2026-08-21T00:00:02Z",
          },
        ];
      });
      const missingShown = missingCommitCtx.run("show", String(missingCommitPlan));
      expectSuccess(missingShown, "show closed plan without commit association lookup");
      expect(missingShown.stdout).toContain(`closed by commit ${missingOid}`);
      expect(
        missingCommitCtx
          .loadState()
          .calls.filter((call) => call.some((arg) => arg.includes("associatedPullRequests"))),
      ).toStrictEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );
});
