import { describe, expect, it } from "vitest";

import { issueConnectionSelection } from "../../../src/plan/github";
import { PLAN_LABELS } from "../../../src/plan/records";
import type { StubChange, StubReference } from "../../fixtures/gh-stub/state";
import {
  PLAN_CLI_HOST_SUPPORTED,
  type PartialMerge,
  type PartialMergeOptions,
  type PlanCliContext,
  type PlanResult,
  closedBy,
  expectSuccess,
  planCliContext,
  refuse,
} from "../../lib/plan/harness";
import { SPAWN_TIMEOUT_MS } from "../../lib/spawnTimeout";

// The fake gh counts the GraphQL reads of each issue and lands a scheduled change once the plan has served
// `afterReads` of them. These cases expect `reopen` to read the plan once per poll, the first read being
// poll 1, and once more after the settle wait, right before its single write request.
const SETTLE_WAIT = 10_000;
const ONGOING = {
  state: "OPEN",
  stateReason: null,
  labels: ["plan", "plan:ongoing"],
  assignees: [],
  comments: [],
};

function reopenComment(pr: number): string {
  return `Reopened: partial pull request #${pr} closed this plan through its linked branch. Work continues.`;
}

function stuckRefusal(number: number): string {
  return `GitHub left plan #${number} closed with reason REOPENED and refuses every state change; ask GitHub Support to repair it`;
}

function settleRefusal(number: number): string {
  return `plan #${number} changed during the settle wait; run reopen again`;
}

function closedAgainRefusal(number: number): string {
  return `plan #${number} closed again after the reopen; no comment was posted; run reopen again`;
}

function childPlanRefusal(number: number): string {
  return `plan #${number} uses child plans; a partial pull request is not allowed (open a child plan with new --parent ${number})`;
}

// A close that lands after the merge of the pull request and after the first write of the reopen.
const LATER_CLOSE = "2026-08-21T00:00:09Z";

// Every reopen skips its waits, so its pauses and its settle wait return at once and get recorded.
function reopen({ runSkippingWaits }: PlanCliContext, plan: PartialMerge): PlanResult {
  return runSkippingWaits("reopen", String(plan.number), "--pr", String(plan.pr));
}

// The plan fields that a reopen may change; a comment reduces to its author and body.
function stored({ issue }: PlanCliContext, number: number) {
  const { state, stateReason, labels, assignees, comments } = issue(number);
  return {
    state,
    stateReason,
    labels,
    assignees,
    comments: comments?.map(({ author, body }) => ({ author, body })),
  };
}

// The data of a pull request read for an unmerged `plan.pr` that closes the plan, as GitHub answers it, with the
// `pullRequest` fields of `replaced` in place of its own. `graphqlMissingData` serves it for the next page read.
function unmergedRead(plan: PartialMerge, replaced: Readonly<Record<string, unknown>>) {
  return {
    repository: {
      nameWithOwner: "DocksDocks/fixture",
      issue: { body: "<!-- plan-contract: v4 -->\n\n## Goal\n\nWork.\n" },
      pullRequest: {
        url: `https://github.com/DocksDocks/fixture/pull/${plan.pr}`,
        merged: false,
        mergedAt: null,
        baseRefName: "main",
        body: null,
        headRefOid: `head${plan.pr}`,
        mergeCommit: null,
        closingIssuesReferences: {
          nodes: [{ number: plan.number, repository: { nameWithOwner: "DocksDocks/fixture" } }],
          pageInfo: { hasNextPage: false, endCursor: null },
        },
        ...replaced,
      },
    },
  };
}

// A closing reference whose issue number is a string.
function malformedReferences(plan: PartialMerge) {
  return {
    closingIssuesReferences: {
      nodes: [{ number: String(plan.number), repository: { nameWithOwner: "DocksDocks/fixture" } }],
      pageInfo: { hasNextPage: false, endCursor: null },
    },
  };
}

const MALFORMED_REFERENCES = "gh api graphql returned malformed closing issue references";
const MALFORMED_PULL_REQUEST = "gh api graphql returned malformed pull request";

describe.skipIf(!PLAN_CLI_HOST_SUPPORTED)("plan reopen", () => {
  it(
    "reopen waits for the close by the pull request, then reopens with the contract comment and a claim",
    () => {
      const context = planCliContext();
      const plan = context.partialMerge("reopen after the close");
      // GitHub records the close on the third read, so the helper pauses 250 ms and 500 ms before it sees it.
      context.schedule(plan.number, { afterReads: 3, ...closedBy(plan.closer) });
      const result = reopen(context, plan);
      expectSuccess(result, "reopen");
      expect(result.stdout).toBe(`plan #${plan.number} reopened: ongoing\n`);
      expect(result.stderr).toBe("");
      expect(context.waits()).toStrictEqual([250, 500, SETTLE_WAIT]);
      expect(stored(context, plan.number)).toStrictEqual({
        ...ONGOING,
        stateReason: "REOPENED",
        assignees: ["plan-agent"],
        comments: [{ author: "plan-agent", body: reopenComment(plan.pr) }],
      });
      expect(
        context.writes().length,
        "the reopen and the claim land in one request, and the comment in a second",
      ).toBe(2);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "reopen restores the ongoing phase label of a plan that lost it, in the same request",
    () => {
      const context = planCliContext();
      const plan = context.partialMerge("reopen without a phase label", {
        assignees: ["plan-agent"],
      });
      context.updateIssue(plan.number, (entry) => {
        entry.labels = ["plan"];
      });
      context.schedule(plan.number, { afterReads: 0, ...closedBy(plan.closer) });
      const result = reopen(context, plan);
      expectSuccess(result, "reopen a plan without a phase label");
      expect(result.stdout).toBe(`plan #${plan.number} reopened: ongoing\n`);
      expect(stored(context, plan.number).labels).toStrictEqual(["plan", "plan:ongoing"]);
      expect(
        context.writes().length,
        "the reopen and the label land in one request, and the comment in a second",
      ).toBe(2);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "reopen accepts the close by a commit of the merged pull request and leaves an owned plan with its owner",
    () => {
      const context = planCliContext();
      const plan = context.partialMerge("commit close", { assignees: ["plan-agent"] });
      const oid = "c0ffee0000000000000000000000000000000001";
      context.updateState((state) => {
        state.commits = [{ oid, associatedPullRequests: [{ number: plan.pr }] }];
      });
      context.schedule(plan.number, {
        afterReads: 0,
        ...closedBy({ __typename: "Commit", oid }),
      });
      const result = reopen(context, plan);
      expectSuccess(result, "reopen after a commit close");
      expect(result.stdout).toBe(`plan #${plan.number} reopened: ongoing\n`);
      expect(context.waits()).toStrictEqual([SETTLE_WAIT]);
      expect(stored(context, plan.number)).toStrictEqual({
        ...ONGOING,
        stateReason: "REOPENED",
        assignees: ["plan-agent"],
        comments: [{ author: "plan-agent", body: reopenComment(plan.pr) }],
      });
      expect(context.writes().length).toBe(2);
      // An owned plan gets no claim, not even one that leaves the owner list as it is.
      expect(context.issue(plan.number).assigneeWrites ?? 0).toBe(0);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "reopen finds the merged pull request of a commit closer beyond the first page of its pull requests",
    () => {
      const context = planCliContext();
      const plan = context.partialMerge("commit close beyond the first page");
      const oid = "c0ffee0000000000000000000000000000000002";
      // GitHub returns the pull requests of a commit 100 per page; the merged pull request comes after 100 others.
      const others = Array.from({ length: 100 }, (_, index) => ({
        number: 10_000 + index,
        state: "MERGED",
        mergedAt: "2026-08-21T00:00:00Z",
        baseRefName: "release",
      }));
      context.updateState((state) => {
        state.commits = [{ oid, associatedPullRequests: [...others, { number: plan.pr }] }];
      });
      context.schedule(plan.number, {
        afterReads: 0,
        ...closedBy({ __typename: "Commit", oid }),
      });
      const result = reopen(context, plan);
      expectSuccess(result, "reopen after a commit close whose pull request is on the second page");
      expect(result.stdout).toBe(`plan #${plan.number} reopened: ongoing\n`);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "reopen writes nothing when the merged pull request does not close the plan",
    () => {
      const context = planCliContext();
      const plan = context.partialMerge("not closed by the pull request", { closes: false });
      const result = reopen(context, plan);
      expectSuccess(result, "reopen without a closing reference");
      expect(result.stdout).toBe(
        `pull request #${plan.pr} does not close plan #${plan.number}; nothing to reopen\n`,
      );
      expect(result.stderr).toBe("");
      expect(stored(context, plan.number)).toStrictEqual(ONGOING);
      expect(context.writes()).toStrictEqual([]);
      expect(context.waits()).toStrictEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "reopen leaves a retired plan untouched when the merged pull request does not close it",
    () => {
      const context = planCliContext();
      // The shape of probe issue #94: retired, unlabelled, owned by the viewer, and not closed by #95.
      const plan = context.partialMerge("retired probe", {
        assignees: ["plan-agent"],
        closes: false,
      });
      context.updateIssue(plan.number, (entry) => {
        entry.state = "CLOSED";
        entry.stateReason = "NOT_PLANNED";
        entry.labels = [];
      });
      const result = reopen(context, plan);
      expectSuccess(result, "reopen a retired plan");
      expect(result.stdout).toBe(
        `pull request #${plan.pr} does not close plan #${plan.number}; nothing to reopen\n`,
      );
      expect(stored(context, plan.number)).toStrictEqual({
        ...ONGOING,
        state: "CLOSED",
        stateReason: "NOT_PLANNED",
        labels: [],
        assignees: ["plan-agent"],
      });
      expect(context.writes()).toStrictEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "reopen refuses a pull request that has not merged",
    () => {
      const context = planCliContext();
      const plan = context.partialMerge("unmerged pull request", { merged: false });
      refuse(reopen(context, plan), `pull request #${plan.pr} is not merged`);
      expect(stored(context, plan.number)).toStrictEqual(ONGOING);
      expect(context.writes()).toStrictEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  // The pull request read checks its closing references, then its merge fields, before it decides that the pull request
  // has not merged; an unmerged pull request is no reason to skip a malformed field.
  for (const [name, replaced, message] of [
    ["well-formed fields", () => ({}), (plan) => `pull request #${plan.pr} is not merged`],
    ["malformed closing references", malformedReferences, () => MALFORMED_REFERENCES],
    ["a head commit without an oid", () => ({ headRefOid: null }), () => MALFORMED_PULL_REQUEST],
    [
      "a merge commit without an oid",
      () => ({ mergeCommit: { oid: "", associatedPullRequests: null } }),
      () => MALFORMED_PULL_REQUEST,
    ],
    [
      "malformed closing references and a head commit without an oid",
      (plan) => ({ ...malformedReferences(plan), headRefOid: null }),
      () => MALFORMED_REFERENCES,
    ],
  ] as const satisfies ReadonlyArray<
    readonly [
      string,
      (plan: PartialMerge) => Readonly<Record<string, unknown>>,
      (plan: PartialMerge) => string,
    ]
  >) {
    it(
      `reopen answers an unmerged pull request read with ${name} from that read alone and writes nothing`,
      () => {
        const context = planCliContext();
        const plan = context.partialMerge(`unmerged pull request with ${name}`, { merged: false });
        context.updateState((state) => {
          state.graphqlMissingData = { on: "page", data: unmergedRead(plan, replaced(plan)) };
        });
        refuse(reopen(context, plan), message(plan));
        const state = context.loadState();
        expect(state.graphqlMissingData, "the pull request read got the response").toBeUndefined();
        expect(
          state.calls.filter(([group, command]) => group === "api" && command === "graphql"),
          "the pull request read is the only GraphQL read",
        ).toHaveLength(1);
        expect(stored(context, plan.number)).toStrictEqual(ONGOING);
        expect(context.writes()).toStrictEqual([]);
        expect(context.waits()).toStrictEqual([]);
      },
      SPAWN_TIMEOUT_MS,
    );
  }

  it(
    "reopen refuses a v5 plan before any wait or write, and names child plans",
    () => {
      const context = planCliContext();
      // A v5 plan lands each pull request through a child plan, so a partial pull request that closed it is refused.
      const plan = context.partialMerge("v5 partial pull request", { version: 5 });
      context.schedule(plan.number, { afterReads: 0, ...closedBy(plan.closer) });
      refuse(reopen(context, plan), childPlanRefusal(plan.number));
      expect(context.writes()).toStrictEqual([]);
      expect(context.waits()).toStrictEqual([]);
      expect(context.issue(plan.number).state, "the plan stays closed").toBe("CLOSED");
    },
    SPAWN_TIMEOUT_MS,
  );

  for (const [name, options] of [
    ["an unmerged pull request", { merged: false }],
    ["a pull request that does not close the plan", { closes: false }],
  ] as const satisfies ReadonlyArray<readonly [string, PartialMergeOptions]>) {
    it(
      `reopen refuses a v5 plan with ${name} before it reads the pull request`,
      () => {
        const context = planCliContext();
        const plan = context.partialMerge(`v5 plan with ${name}`, { version: 5, ...options });
        refuse(reopen(context, plan), childPlanRefusal(plan.number));
        expect(
          context
            .loadState()
            .calls.filter(([group, command]) => group === "api" && command === "graphql"),
          "only the combined pull request and issue body read runs",
        ).toHaveLength(1);
        expect(context.writes()).toStrictEqual([]);
        expect(stored(context, plan.number)).toStrictEqual(ONGOING);
      },
      SPAWN_TIMEOUT_MS,
    );
  }

  it(
    "reopen refuses a plan that another closer closed after the pull request merged",
    () => {
      const context = planCliContext();
      const plan = context.partialMerge("closed by another pull request");
      const other = {
        __typename: "PullRequest",
        number: plan.pr + 1,
        url: `https://github.com/DocksDocks/fixture/pull/${plan.pr + 1}`,
        state: "MERGED",
        mergedAt: "2026-08-21T00:00:05Z",
        baseRefName: "main",
        repository: { nameWithOwner: "DocksDocks/fixture" },
      } satisfies StubReference;
      context.schedule(plan.number, {
        afterReads: 0,
        ...closedBy(other, "2026-08-21T00:00:06Z"),
      });
      refuse(
        reopen(context, plan),
        `plan #${plan.number} was closed by ${other.url} after pull request #${plan.pr} merged; reopen it by hand only if that close was a mistake`,
      );
      expect(stored(context, plan.number)).toStrictEqual({
        ...ONGOING,
        state: "CLOSED",
        stateReason: "COMPLETED",
      });
      expect(context.writes()).toStrictEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "reopen refuses a plan that GitHub left closed with reason REOPENED, and show advises GitHub Support",
    () => {
      const context = planCliContext();
      const plan = context.partialMerge("stuck before the reopen");
      // A hand reopen raced GitHub's close, as in #90.
      context.schedule(plan.number, {
        afterReads: 0,
        ...closedBy(plan.closer),
        stateReason: "REOPENED",
      });
      refuse(reopen(context, plan), stuckRefusal(plan.number));
      expect(stored(context, plan.number)).toStrictEqual({
        ...ONGOING,
        state: "CLOSED",
        stateReason: "REOPENED",
      });
      expect(context.writes()).toStrictEqual([]);
      const shown = context.run("show", String(plan.number));
      expectSuccess(shown, "show a stuck plan");
      const lines = shown.stdout.split("\n");
      expect(lines[0]).toBe(
        `#${plan.number} · unreadable · stuck before the reopen · https://github.com/DocksDocks/fixture/issues/${plan.number}`,
      );
      expect(
        lines.includes(
          "advice: GitHub left this issue closed with reason REOPENED and refuses every state change; ask GitHub Support to repair it, and record step results in an issue comment until then",
        ),
        shown.stdout,
      ).toBe(true);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "reopen refuses when GitHub leaves the plan closed with reason REOPENED after the reopen",
    () => {
      const context = planCliContext();
      const plan = context.partialMerge("stuck after the reopen");
      context.schedule(plan.number, { afterReads: 0, ...closedBy(plan.closer) });
      context.updateState((state) => {
        state.reopenLeavesClosed = true;
      });
      refuse(reopen(context, plan), stuckRefusal(plan.number));
      // The reopen request ran every field: the claim landed and only the state stuck. The comment, a second request,
      // is not posted, so no "Reopened:" comment claims work that cannot continue.
      expect(stored(context, plan.number)).toStrictEqual({
        ...ONGOING,
        state: "CLOSED",
        stateReason: "REOPENED",
        assignees: ["plan-agent"],
      });
      expect(context.writes().length).toBe(1);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "reopen names the comment to post when the comment request fails after the reopen landed",
    () => {
      const context = planCliContext();
      const plan = context.partialMerge("comment request fails");
      context.schedule(plan.number, { afterReads: 0, ...closedBy(plan.closer) });
      context.updateState((state) => {
        state.addCommentErrorOnce = "Something went wrong while executing your query.";
      });
      const result = reopen(context, plan);
      refuse(
        result,
        `plan #${plan.number} is open again, but its reopen comment did not post (gh api graphql failed: gh: Something went wrong while executing your query.); post this comment as the plan owner: ${reopenComment(plan.pr)}`,
      );
      expect(result.stdout, "no reopened status is reported").toBe("");
      // The reopen and the claim landed in the first request; the comment did not.
      expect(stored(context, plan.number)).toStrictEqual({
        ...ONGOING,
        stateReason: "REOPENED",
        assignees: ["plan-agent"],
      });
      expect(context.writes().length).toBe(2);
    },
    SPAWN_TIMEOUT_MS,
  );

  for (const [name, change] of [
    ["as completed", {}],
    ["as not planned", { stateReason: "NOT_PLANNED" }],
  ] as const satisfies ReadonlyArray<readonly [string, StubChange]>) {
    it(
      `reopen names its rerun when another actor closes the plan ${name} right after the write`,
      () => {
        const context = planCliContext();
        const plan = context.partialMerge(`closed ${name} after the reopen`);
        context.schedule(plan.number, { afterReads: 0, ...closedBy(plan.closer) });
        context.updateState((state) => {
          state.afterMutationOnce = {
            issue: plan.number,
            ...closedBy(null, LATER_CLOSE),
            ...change,
          };
        });
        const result = reopen(context, plan);
        refuse(result, closedAgainRefusal(plan.number));
        expect(result.stdout, "no reopened status is reported").toBe("");
        expect(context.writes().length).toBe(1);
        // The rerun reads the close by the other actor and leaves it to a hand decision.
        refuse(
          reopen(context, plan),
          `plan #${plan.number} was closed by an unknown closer after pull request #${plan.pr} merged; reopen it by hand only if that close was a mistake`,
        );
        expect(context.writes().length, "the rerun writes nothing").toBe(1);
        const { state, stateReason } = context.issue(plan.number);
        const expectedReason: string = "stateReason" in change ? change.stateReason : "COMPLETED";
        expect([state, stateReason]).toStrictEqual(["CLOSED", expectedReason]);
      },
      SPAWN_TIMEOUT_MS,
    );
  }

  it(
    "reopen names its rerun, which reopens the plan, when the pull request closes it again right after the write",
    () => {
      const context = planCliContext();
      const plan = context.partialMerge("closed again by the pull request");
      context.schedule(plan.number, { afterReads: 0, ...closedBy(plan.closer) });
      context.updateState((state) => {
        state.afterMutationOnce = { issue: plan.number, ...closedBy(plan.closer, LATER_CLOSE) };
      });
      refuse(reopen(context, plan), closedAgainRefusal(plan.number));
      const result = reopen(context, plan);
      expectSuccess(result, "reopen after the new close");
      expect(result.stdout).toBe(`plan #${plan.number} reopened: ongoing\n`);
      // The first attempt refused before its comment, so only the rerun's comment is posted.
      expect(stored(context, plan.number)).toStrictEqual({
        ...ONGOING,
        stateReason: "REOPENED",
        assignees: ["plan-agent"],
        comments: [{ author: "plan-agent", body: reopenComment(plan.pr) }],
      });
      expect(context.writes().length).toBe(3);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "reopen refuses with the stuck state when GitHub answers the reopen with an error",
    () => {
      const context = planCliContext();
      const plan = context.partialMerge("reopen answered with an error");
      // Another reopen races GitHub's close after the helper's last read, so the issue is stuck at the write.
      context.schedule(plan.number, { afterReads: 0, ...closedBy(plan.closer) });
      context.updateState((state) => {
        state.beforeMutationOnce = { issue: plan.number, stateReason: "REOPENED" };
      });
      refuse(reopen(context, plan), stuckRefusal(plan.number));
      const { state, stateReason } = context.issue(plan.number);
      expect([state, stateReason]).toStrictEqual(["CLOSED", "REOPENED"]);
      expect(context.writes().length, "the helper does not retry the reopen").toBe(1);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "reopen refuses before any write when the plan changed after the settle read",
    () => {
      const context = planCliContext();
      const plan = context.partialMerge("reclosed as not planned before the reopen");
      // A close as not planned lands after the settle read and before the read right before the reopen.
      context.schedule(
        plan.number,
        { afterReads: 0, ...closedBy(plan.closer) },
        { afterReads: 3, stateReason: "NOT_PLANNED" },
      );
      refuse(reopen(context, plan), "plan issue changed remotely; re-read and retry");
      expect(context.issue(plan.number).state).toBe("CLOSED");
      expect(context.writes(), "no reopen and no comment").toStrictEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "reopen posts no comment when its claim did not land",
    () => {
      const context = planCliContext();
      const plan = context.partialMerge("claim dropped by the reopen write");
      context.schedule(plan.number, { afterReads: 0, ...closedBy(plan.closer) });
      context.updateState((state) => {
        state.mutationDropsAssigneesOnce = true;
      });
      refuse(
        reopen(context, plan),
        `plan #${plan.number} reopened, but its claim did not land; no comment was posted; run status ${plan.number} ongoing to set the phase label plan:ongoing and the claim, then post this comment as the plan owner: ${reopenComment(plan.pr)}`,
      );
      expect(stored(context, plan.number)).toStrictEqual({
        ...ONGOING,
        stateReason: "REOPENED",
      });
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "reopen advises status blocked with a reason when a blocked plan's claim did not land",
    () => {
      const context = planCliContext();
      const plan = context.partialMerge("blocked plan, claim dropped");
      context.updateIssue(plan.number, (entry) => {
        entry.labels = ["plan", "plan:blocked"];
      });
      context.schedule(plan.number, { afterReads: 0, ...closedBy(plan.closer) });
      context.updateState((state) => {
        state.mutationDropsAssigneesOnce = true;
      });
      refuse(
        reopen(context, plan),
        `plan #${plan.number} reopened, but its claim did not land; no comment was posted; run status ${plan.number} blocked --reason <reason> to set the phase label plan:blocked and the claim, then post this comment as the plan owner: ${reopenComment(plan.pr)}`,
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "reopen names a foreign owner that appears after the reopen write and posts no comment",
    () => {
      const context = planCliContext();
      const plan = context.partialMerge("foreign owner after the reopen");
      context.schedule(plan.number, { afterReads: 0, ...closedBy(plan.closer) });
      context.updateState((state) => {
        state.afterMutationOnce = { issue: plan.number, assignees: ["plan-agent", "other-agent"] };
      });
      refuse(
        reopen(context, plan),
        `plan #${plan.number} reopened, but it reads phase labels plan:ongoing and owners plan-agent, other-agent; no comment was posted; settle the ownership with other-agent by hand, then post this comment as the plan owner: ${reopenComment(plan.pr)}`,
      );
      expect(context.writes().length, "the reopen only").toBe(1);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "reopen prints the open status and writes nothing for a plan reopened after the pull request closed it",
    () => {
      const context = planCliContext();
      const plan = context.partialMerge("already reopened");
      context.schedule(plan.number, {
        afterReads: 0,
        ...closedBy(plan.closer),
        state: "OPEN",
        stateReason: "REOPENED",
      });
      const result = reopen(context, plan);
      expectSuccess(result, "reopen an open plan");
      expect(result.stdout).toBe(`plan #${plan.number} is open: ongoing\n`);
      expect(result.stderr).toBe("");
      expect(stored(context, plan.number)).toStrictEqual({ ...ONGOING, stateReason: "REOPENED" });
      expect(context.writes()).toStrictEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "reopen prints the open status and writes nothing when someone reopens the plan during the settle wait",
    () => {
      const context = planCliContext();
      const plan = context.partialMerge("reopened during the settle wait");
      context.schedule(
        plan.number,
        { afterReads: 0, ...closedBy(plan.closer) },
        { afterReads: 2, state: "OPEN", stateReason: "REOPENED" },
      );
      const result = reopen(context, plan);
      expectSuccess(result, "reopen a plan reopened meanwhile");
      expect(result.stdout).toBe(`plan #${plan.number} is open: ongoing\n`);
      expect(result.stderr).toBe("");
      expect(context.waits()).toStrictEqual([SETTLE_WAIT]);
      expect(stored(context, plan.number)).toStrictEqual({ ...ONGOING, stateReason: "REOPENED" });
      expect(context.writes()).toStrictEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "reopen refuses a plan whose latest close changes during the settle wait",
    () => {
      const context = planCliContext();
      const plan = context.partialMerge("closed again during the settle wait");
      // A later close by the same pull request replaces the latest close, so only the time of the close differs.
      const laterClose = "2026-08-21T00:00:09Z";
      context.schedule(
        plan.number,
        { afterReads: 0, ...closedBy(plan.closer) },
        { afterReads: 2, ...closedBy(plan.closer, laterClose) },
      );
      refuse(reopen(context, plan), settleRefusal(plan.number));
      expect(context.waits()).toStrictEqual([SETTLE_WAIT]);
      expect(stored(context, plan.number)).toStrictEqual({
        ...ONGOING,
        state: "CLOSED",
        stateReason: "COMPLETED",
      });
      expect(context.issue(plan.number).timelineItems?.at(-1)?.createdAt).toBe(laterClose);
      expect(context.writes()).toStrictEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "reopen refuses a plan that someone closes as not planned during the settle wait",
    () => {
      const context = planCliContext();
      const plan = context.partialMerge("not planned during the settle wait");
      // The latest close stays the same. A closed plan takes its status from the close reason, so the plan reads
      // retired instead of finished.
      context.schedule(
        plan.number,
        { afterReads: 0, ...closedBy(plan.closer) },
        { afterReads: 2, stateReason: "NOT_PLANNED" },
      );
      refuse(reopen(context, plan), settleRefusal(plan.number));
      expect(context.waits()).toStrictEqual([SETTLE_WAIT]);
      expect(stored(context, plan.number)).toStrictEqual({
        ...ONGOING,
        state: "CLOSED",
        stateReason: "NOT_PLANNED",
      });
      expect(context.writes()).toStrictEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "reopen refuses after 34 reads when GitHub never closes the plan for the merged pull request",
    () => {
      const context = planCliContext();
      const plan = context.partialMerge("never closed");
      // The latest close is older than this merge: a commit that an earlier partial pull request merged, and that
      // this pull request also contains, closed the plan before someone reopened it.
      const earlier = plan.pr - 1;
      const oid = "c0ffee0000000000000000000000000000000002";
      context.updateState((state) => {
        state.prs.push({
          number: earlier,
          url: `https://github.com/DocksDocks/fixture/pull/${earlier}`,
          state: "MERGED",
          mergedAt: "2026-08-20T22:00:00Z",
          baseRefName: "main",
          repository: "DocksDocks/fixture",
          closingIssuesReferences: [plan.number],
        });
        state.commits = [
          { oid, associatedPullRequests: [{ number: earlier }, { number: plan.pr }] },
        ];
      });
      context.updateIssue(plan.number, (entry) => {
        entry.stateReason = "REOPENED";
        entry.timelineItems = [
          {
            __typename: "ClosedEvent",
            closer: { __typename: "Commit", oid },
            createdAt: "2026-08-20T22:00:02Z",
          },
        ];
      });
      refuse(
        reopen(context, plan),
        `GitHub has not closed plan #${plan.number} for pull request #${plan.pr} yet; run reopen again once it has`,
      );
      expect(context.issue(plan.number).graphqlReads).toBe(35);
      // The pause starts at 250 ms and doubles up to 2 s between reads; no settle wait follows.
      expect(context.waits()).toStrictEqual([
        250,
        500,
        1000,
        ...Array.from({ length: 30 }, () => 2000),
      ]);
      expect(stored(context, plan.number)).toStrictEqual({ ...ONGOING, stateReason: "REOPENED" });
      expect(context.writes()).toStrictEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "reopen refuses after 34 reads when another closer closed the plan before the pull request merged",
    () => {
      const context = planCliContext();
      const plan = context.partialMerge("closed before the merge");
      const earlier = {
        __typename: "PullRequest",
        number: plan.pr - 1,
        url: `https://github.com/DocksDocks/fixture/pull/${plan.pr - 1}`,
        state: "MERGED",
        mergedAt: "2026-08-20T22:00:00Z",
        baseRefName: "main",
        repository: { nameWithOwner: "DocksDocks/fixture" },
      } satisfies StubReference;
      // GitHub cannot close a closed issue, so this merge adds no close, and "run reopen again" would loop forever.
      context.schedule(plan.number, {
        afterReads: 0,
        ...closedBy(earlier, "2026-08-20T22:00:02Z"),
      });
      refuse(
        reopen(context, plan),
        `plan #${plan.number} was closed by ${earlier.url} before pull request #${plan.pr} merged; reopen it by hand only if that close was a mistake`,
      );
      expect(context.issue(plan.number).graphqlReads).toBe(35);
      expect(context.waits()).toStrictEqual([
        250,
        500,
        1000,
        ...Array.from({ length: 30 }, () => 2000),
      ]);
      expect(stored(context, plan.number)).toStrictEqual({
        ...ONGOING,
        state: "CLOSED",
        stateReason: "COMPLETED",
      });
      expect(context.writes()).toStrictEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "reopen refuses a plan that another login claims during the settle wait",
    () => {
      const context = planCliContext();
      const plan = context.partialMerge("claimed during the settle wait");
      context.schedule(
        plan.number,
        { afterReads: 0, ...closedBy(plan.closer) },
        { afterReads: 2, assignees: ["other-agent"] },
      );
      refuse(reopen(context, plan), `plan #${plan.number} is owned by other-agent`);
      expect(context.waits()).toStrictEqual([SETTLE_WAIT]);
      expect(stored(context, plan.number)).toStrictEqual({
        ...ONGOING,
        state: "CLOSED",
        stateReason: "COMPLETED",
        assignees: ["other-agent"],
      });
      expect(context.writes()).toStrictEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "reopen refuses an assigned viewer without a login in its pre-write response",
    () => {
      const context = planCliContext();
      const plan = context.partialMerge("viewer login missing from guarded read", {
        assignees: ["plan-agent"],
      });
      context.schedule(plan.number, { afterReads: 0, ...closedBy(plan.closer) });
      const storedIssue = context.issue(plan.number);
      const closedEventFields =
        "... on ClosedEvent{id createdAt closer{__typename ... on PullRequest{number url state mergedAt baseRefName repository{nameWithOwner}} ... on Commit{oid}}}";
      const preWriteQuery = `query($owner:String!,$name:String!,$number:Int!){viewer{login} repository(owner:$owner,name:$name){issue(number:$number){id body state stateReason ${issueConnectionSelection("labels", "name")} ${issueConnectionSelection("assignedActors", "... on Actor{login} ... on Node{id}")} latestClosure:timelineItems(last:1,itemTypes:[CLOSED_EVENT]){nodes{${closedEventFields}}}}}}`;
      context.updateState((state) => {
        state.recorded = [
          {
            args: [
              "api",
              "graphql",
              "-f",
              `query=${preWriteQuery}`,
              "-f",
              "owner=DocksDocks",
              "-f",
              "name=fixture",
              "-F",
              `number=${plan.number}`,
            ],
            stdout: `${JSON.stringify({
              data: {
                viewer: { login: "plan-agent" },
                repository: {
                  issue: {
                    id: `I_${plan.number}`,
                    body: storedIssue.body,
                    state: "CLOSED",
                    stateReason: "COMPLETED",
                    labels: {
                      nodes: storedIssue.labels.map((name) => ({ name })),
                      pageInfo: { hasNextPage: false, endCursor: null },
                    },
                    assignedActors: {
                      nodes: [{ id: "U_plan-agent" }],
                      pageInfo: { hasNextPage: false, endCursor: null },
                    },
                    latestClosure: {
                      nodes: [
                        {
                          id: `CE_${plan.number}_1`,
                          createdAt: "2026-08-21T00:00:02Z",
                          closer: {
                            __typename: "PullRequest",
                            number: plan.pr,
                            url: `https://github.com/DocksDocks/fixture/pull/${plan.pr}`,
                            state: "MERGED",
                            mergedAt: "2026-08-21T00:00:00Z",
                            baseRefName: "main",
                            repository: { nameWithOwner: "DocksDocks/fixture" },
                          },
                        },
                      ],
                    },
                  },
                },
              },
            })}\n`,
          },
        ];
      });
      refuse(reopen(context, plan), `plan #${plan.number} is owned by undefined`);
      expect(context.issue(plan.number).state).toBe("CLOSED");
      expect(context.writes()).toStrictEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "reopen refuses a plan that another login claims after the settle-wait read, right before the write",
    () => {
      const context = planCliContext();
      const plan = context.partialMerge("claimed before the write");
      // The claim lands after the read that follows the settle wait, so only the pre-write read can see it.
      context.schedule(
        plan.number,
        { afterReads: 0, ...closedBy(plan.closer) },
        { afterReads: 3, assignees: ["other-agent"] },
      );
      refuse(reopen(context, plan), `plan #${plan.number} is owned by other-agent`);
      expect(context.waits()).toStrictEqual([SETTLE_WAIT]);
      expect(stored(context, plan.number)).toStrictEqual({
        ...ONGOING,
        state: "CLOSED",
        stateReason: "COMPLETED",
        assignees: ["other-agent"],
      });
      expect(context.writes()).toStrictEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  for (const [name, change, message] of [
    ["a new close time", (plan) => closedBy(plan.closer, LATER_CLOSE), settleRefusal],
    ["a new closer", () => closedBy(null), settleRefusal],
    [
      "a body change",
      () => ({ body: "<!-- plan-contract: v4 -->\n\nChanged remotely.\n" }),
      () => "plan issue changed remotely; re-read and retry",
    ],
    [
      "a phase label change",
      () => ({ labels: ["plan", "plan:blocked"] }),
      () => "plan issue changed remotely; re-read and retry",
    ],
  ] as const satisfies ReadonlyArray<
    readonly [string, (plan: PartialMerge) => StubChange, (number: number) => string]
  >) {
    it(
      `reopen refuses ${name} that lands after its settle read and writes nothing`,
      () => {
        const context = planCliContext();
        const plan = context.partialMerge(`${name} after the settle read`);
        context.schedule(
          plan.number,
          { afterReads: 0, ...closedBy(plan.closer) },
          { afterReads: 3, ...change(plan) },
        );
        refuse(reopen(context, plan), message(plan.number));
        expect(context.issue(plan.number).state).toBe("CLOSED");
        expect(context.writes()).toStrictEqual([]);
      },
      SPAWN_TIMEOUT_MS,
    );
  }

  it(
    "reopen refuses a foreign owner that only its last read before the write shows",
    () => {
      const context = planCliContext();
      const plan = context.partialMerge("claimed after the settle read");
      context.schedule(
        plan.number,
        { afterReads: 0, ...closedBy(plan.closer) },
        { afterReads: 3, assignees: ["other-agent"] },
      );
      refuse(reopen(context, plan), `plan #${plan.number} is owned by other-agent`);
      expect(stored(context, plan.number)).toStrictEqual({
        ...ONGOING,
        state: "CLOSED",
        stateReason: "COMPLETED",
        assignees: ["other-agent"],
      });
      expect(context.writes()).toStrictEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "reopen admits an unassigned plan claimed by the acting login before its single-read pre-write check",
    () => {
      const context = planCliContext();
      const plan = context.partialMerge(
        "acting login claims before the single-read pre-write check",
      );
      context.schedule(
        plan.number,
        { afterReads: 0, ...closedBy(plan.closer) },
        { afterReads: 3, assignees: ["plan-agent"] },
      );
      const result = reopen(context, plan);
      expectSuccess(result, "reopen with acting login claim");
      expect(context.waits()).toStrictEqual([SETTLE_WAIT]);
      expect(stored(context, plan.number)).toStrictEqual({
        ...ONGOING,
        stateReason: "REOPENED",
        assignees: ["plan-agent"],
        comments: [{ author: "plan-agent", body: reopenComment(plan.pr) }],
      });
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "reopen reports a failed first request with the state that the plan reads after it",
    () => {
      // The request fails before any field runs, so the plan reads closed and the rerun is the next step.
      const failed = planCliContext();
      const closed = failed.partialMerge("reopen request fails before its fields");
      failed.schedule(closed.number, { afterReads: 0, ...closedBy(closed.closer) });
      failed.updateState((state) => {
        state.issueEditError = "write request unavailable";
      });
      refuse(
        reopen(failed, closed),
        `the reopen request of plan #${closed.number} failed (gh api graphql failed: write request unavailable); it reads closed with phase labels plan:ongoing and owners none; no comment was posted; run reopen again`,
      );
      expect(stored(failed, closed.number)).toStrictEqual({
        ...ONGOING,
        state: "CLOSED",
        stateReason: "COMPLETED",
      });

      // The fields ran and the response holds an error, so the plan reads open and only the comment is left.
      const landed = planCliContext();
      const open = landed.partialMerge("reopen request lands with an error");
      landed.schedule(open.number, { afterReads: 0, ...closedBy(open.closer) });
      landed.updateState((state) => {
        state.graphqlError = { on: "mutation", message: "Something went wrong." };
      });
      refuse(
        reopen(landed, open),
        `plan #${open.number} reopened, but its request failed (gh api graphql returned errors: Something went wrong.); it reads open with phase labels plan:ongoing and owners plan-agent; no comment was posted; post this comment as the plan owner: ${reopenComment(open.pr)}`,
      );
      expect(stored(landed, open.number)).toStrictEqual({
        ...ONGOING,
        stateReason: "REOPENED",
        assignees: ["plan-agent"],
      });
      expect(landed.writes().length, "the reopen only").toBe(1);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "reopen counts a comment request that fails after the comment posted as posted",
    () => {
      const context = planCliContext();
      const plan = context.partialMerge("comment posted, then its request fails");
      context.schedule(plan.number, { afterReads: 0, ...closedBy(plan.closer) });
      context.updateState((state) => {
        // The clock of the fake gh runs past the close, so the posted comment is newer than the close.
        state.clock = 20_000;
        state.addCommentErrorAfterPostOnce = "Something went wrong while executing your query.";
      });
      const result = reopen(context, plan);
      expectSuccess(result, "reopen with a comment that posted before its request failed");
      expect(result.stdout).toBe(`plan #${plan.number} reopened: ongoing\n`);
      expect(stored(context, plan.number)).toStrictEqual({
        ...ONGOING,
        stateReason: "REOPENED",
        assignees: ["plan-agent"],
        comments: [{ author: "plan-agent", body: reopenComment(plan.pr) }],
      });
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "reopen names the plan label repair when the plan loses its base label right after the reopen write",
    () => {
      const context = planCliContext();
      const plan = context.partialMerge("base label goes after the reopen");
      context.schedule(plan.number, { afterReads: 0, ...closedBy(plan.closer) });
      context.updateState((state) => {
        state.afterMutationOnce = { issue: plan.number, labels: ["plan:ongoing"] };
      });
      refuse(
        reopen(context, plan),
        `plan #${plan.number} reopened, but it reads phase labels plan:ongoing and owners plan-agent; no comment was posted; add the plan label with \`gh issue edit ${plan.number} --add-label plan\`, then post this comment as the plan owner: ${reopenComment(plan.pr)}`,
      );
      expect(context.writes().length, "the reopen only").toBe(1);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "reopen refuses a closed plan without the plan label, names the label repair, and writes nothing",
    () => {
      const context = planCliContext();
      const plan = context.partialMerge("closed without the base label");
      context.updateIssue(plan.number, (entry) => {
        entry.labels = ["plan:ongoing"];
      });
      context.schedule(plan.number, { afterReads: 0, ...closedBy(plan.closer) });
      refuse(
        reopen(context, plan),
        `plan #${plan.number} lacks the plan label; add it with \`gh issue edit ${plan.number} --add-label plan\``,
      );
      expect(stored(context, plan.number)).toStrictEqual({
        ...ONGOING,
        state: "CLOSED",
        stateReason: "COMPLETED",
        labels: ["plan:ongoing"],
      });
      expect(context.writes()).toStrictEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  const extraLabels = Array.from({ length: 99 }, (_, index) => `topic:${index}`);
  const extraBots = Array.from({ length: 100 }, (_, index) => `bot-${index}`);
  it.each([
    [
      "label #101 changing to plan:blocked before the last read",
      ["plan", ...extraLabels, "plan:ongoing"],
      9,
      { labels: ["plan", ...extraLabels, "plan:blocked"] },
      () => "plan issue changed remotely; re-read and retry",
      10,
    ],
    [
      "phase label #2 changing to plan:blocked immediately before the final page-2 read",
      ["plan", "plan:ongoing", ...extraLabels],
      9,
      { labels: ["plan", "plan:blocked", ...extraLabels] },
      () => "plan issue changed remotely; re-read and retry",
      10,
    ],
    [
      "label #101 changing to plan:blocked before the second-to-last read",
      ["plan", ...extraLabels, "plan:ongoing"],
      8,
      { labels: ["plan", ...extraLabels, "plan:blocked"] },
      () => "plan issue changed remotely; re-read and retry",
      10,
    ],
    [
      "foreign bot addition before pass 1 of 101-label pagination",
      ["plan", ...extraLabels, "plan:ongoing"],
      6,
      { botAssignees: ["review-bot"] },
      (number: number) => `plan #${number} is owned by review-bot`,
      10,
    ],
    [
      "foreign bot addition before the last read of 101-label pagination",
      ["plan", ...extraLabels, "plan:ongoing"],
      9,
      { botAssignees: ["review-bot"] },
      () => "plan issue changed remotely; re-read and retry",
      10,
    ],
    [
      "user owner change immediately before the last read of 101-label pagination",
      ["plan", ...extraLabels, "plan:ongoing"],
      9,
      { assignees: ["other-agent"] },
      () => "plan issue changed remotely; re-read and retry",
      10,
    ],
    [
      "more than 100 assignedActors",
      ["plan", "plan:ongoing"],
      3,
      { botAssignees: extraBots },
      (number: number) =>
        `plan #${number} has more than 100 assignees and cannot be verified in a single GraphQL read before write; reduce them to 100 or fewer and retry`,
      4,
    ],
  ] as const satisfies ReadonlyArray<
    readonly [string, ReadonlyArray<string>, number, StubChange, (number: number) => string, number]
  >)(
    "reopen refuses before mutating on %s",
    (label, initialLabels, afterOffset, change, expectedMessage, expectedReads) => {
      const context = planCliContext();
      const plan = context.partialMerge(`reopen pagination guard: ${label}`, {
        assignees: ["plan-agent"],
      });
      context.updateIssue(plan.number, (entry) => {
        entry.labels = [...initialLabels];
      });
      const baseReads = context.issue(plan.number).graphqlReads ?? 0;
      context.schedule(
        plan.number,
        { afterReads: baseReads, ...closedBy(plan.closer) },
        { afterReads: baseReads + afterOffset, ...change },
      );
      refuse(reopen(context, plan), expectedMessage(plan.number));
      expect(context.issue(plan.number).state, label).toBe("CLOSED");
      expect(context.writes(), label).toStrictEqual([]);
      expect(context.issue(plan.number).pendingChanges ?? [], label).toStrictEqual([]);
      expect(context.issue(plan.number).graphqlReads, label).toBe(baseReads + expectedReads);
      expect(
        context.loadState().calls.some((call) => call[0] === "issue" && call[1] === "view"),
        label,
      ).toBe(false);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "reopen succeeds cleanly on an unchanged 101-label plan without gh issue view",
    () => {
      const context = planCliContext();
      const plan = context.partialMerge("unchanged 101-label reopen", {
        assignees: ["plan-agent"],
      });
      context.updateIssue(plan.number, (entry) => {
        entry.labels = ["plan", ...extraLabels, "plan:ongoing"];
      });
      context.schedule(plan.number, { afterReads: 0, ...closedBy(plan.closer) });
      const result = reopen(context, plan);
      expectSuccess(result, "reopen unchanged 101-label plan");
      expect(result.stdout).toBe(`plan #${plan.number} reopened: ongoing\n`);
      expect(stored(context, plan.number)).toStrictEqual({
        state: "OPEN",
        stateReason: "REOPENED",
        labels: ["plan", ...extraLabels, "plan:ongoing"],
        assignees: ["plan-agent"],
        comments: [{ author: "plan-agent", body: reopenComment(plan.pr) }],
      });
      expect(
        context.loadState().calls.some((call) => call[0] === "issue" && call[1] === "view"),
      ).toBe(false);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "reopen refuses when the closing commit loses its qualifying associatedPullRequests entry immediately before the final read",
    () => {
      const closedEventFields =
        "... on ClosedEvent{id createdAt closer{__typename ... on PullRequest{number url state mergedAt baseRefName repository{nameWithOwner}} ... on Commit{oid associatedPullRequests(first:100){nodes{number url state mergedAt baseRefName repository{nameWithOwner}} pageInfo{hasNextPage endCursor}}}}}";
      const commitReply = (
        planNumber: number,
        body: string,
        oid: string,
        associatedPullRequests: ReadonlyArray<Record<string, unknown>>,
        labelNodes: ReadonlyArray<{ readonly name: string }>,
        firstLabelNodes?: ReadonlyArray<{ readonly name: string }>,
      ): string =>
        `${JSON.stringify({
          data: {
            viewer: { login: "plan-agent" },
            repository: {
              issue: {
                ...(firstLabelNodes ? { firstLabels: { nodes: firstLabelNodes } } : {}),
                id: `I_${planNumber}`,
                body,
                state: "CLOSED",
                stateReason: "COMPLETED",
                labels: {
                  nodes: labelNodes,
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
                assignedActors: {
                  nodes: [{ id: "U_plan-agent", login: "plan-agent" }],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
                latestClosure: {
                  nodes: [
                    {
                      id: `CE_${planNumber}_1`,
                      createdAt: "2026-08-21T00:00:02Z",
                      closer: {
                        __typename: "Commit",
                        oid,
                        associatedPullRequests: {
                          nodes: associatedPullRequests,
                          pageInfo: { hasNextPage: false, endCursor: null },
                        },
                      },
                    },
                  ],
                },
              },
            },
          },
        })}\n`;

      const singlePage = planCliContext();
      const singlePlan = singlePage.partialMerge(
        "commit closer drops qualifying PR before single-page final read",
        { assignees: ["plan-agent"] },
      );
      const singleOid = "c0ffee0000000000000000000000000000000098";
      const singleStored = singlePage.issue(singlePlan.number);
      const singlePreWriteQuery = `query($owner:String!,$name:String!,$number:Int!){viewer{login} repository(owner:$owner,name:$name){issue(number:$number){id body state stateReason ${issueConnectionSelection("labels", "name")} ${issueConnectionSelection("assignedActors", "... on Actor{login} ... on Node{id}")} latestClosure:timelineItems(last:1,itemTypes:[CLOSED_EVENT]){nodes{${closedEventFields}}}}}}`;
      singlePage.updateState((state) => {
        state.commits = [{ oid: singleOid, associatedPullRequests: [{ number: singlePlan.pr }] }];
        state.recorded = [
          {
            args: [
              "api",
              "graphql",
              "-f",
              `query=${singlePreWriteQuery}`,
              "-f",
              "owner=DocksDocks",
              "-f",
              "name=fixture",
              "-F",
              `number=${singlePlan.number}`,
            ],
            stdout: commitReply(
              singlePlan.number,
              singleStored.body,
              singleOid,
              [],
              singleStored.labels.map((name) => ({ name })),
            ),
          },
        ];
      });
      singlePage.schedule(singlePlan.number, {
        afterReads: 0,
        ...closedBy({ __typename: "Commit", oid: singleOid }),
      });
      refuse(reopen(singlePage, singlePlan), settleRefusal(singlePlan.number));
      expect(singlePage.issue(singlePlan.number).state).toBe("CLOSED");
      expect(singlePage.writes()).toStrictEqual([]);
      expect(singlePage.loadState().recorded).toStrictEqual([]);

      const multiPage = planCliContext();
      const multiPlan = multiPage.partialMerge(
        "commit closer drops qualifying PR before multi-page final read",
        { assignees: ["plan-agent"] },
      );
      const multiOid = "c0ffee0000000000000000000000000000000099";
      const multiLabels = ["plan", ...extraLabels, "plan:ongoing"];
      multiPage.updateIssue(multiPlan.number, (entry) => {
        entry.labels = [...multiLabels];
      });
      const multiStored = multiPage.issue(multiPlan.number);
      const nextPageQuery = `query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){issue(number:$number){firstLabels:labels(first:100){nodes{name}} id body state stateReason ${issueConnectionSelection("labels", "name", "", true)} ${issueConnectionSelection("assignedActors", "... on Actor{login} ... on Node{id}")} latestClosure:timelineItems(last:1,itemTypes:[CLOSED_EVENT]){nodes{${closedEventFields}}}}}}`;
      const page2Args = [
        "api",
        "graphql",
        "-f",
        `query=${nextPageQuery}`,
        "-f",
        "owner=DocksDocks",
        "-f",
        "name=fixture",
        "-F",
        `number=${multiPlan.number}`,
        "-f",
        "after=labels:100",
      ];
      const page1LabelNodes = multiLabels.slice(0, 100).map((name) => ({ name }));
      const page2LabelNodes = multiLabels.slice(100).map((name) => ({ name }));
      const qualifyingPr = {
        number: multiPlan.pr,
        url: `https://github.com/DocksDocks/fixture/pull/${multiPlan.pr}`,
        state: "MERGED",
        mergedAt: "2026-08-21T00:00:00Z",
        baseRefName: "main",
        repository: { nameWithOwner: "DocksDocks/fixture" },
      };
      multiPage.updateState((state) => {
        state.commits = [{ oid: multiOid, associatedPullRequests: [{ number: multiPlan.pr }] }];
        state.recorded = [
          {
            args: page2Args,
            stdout: commitReply(
              multiPlan.number,
              multiStored.body,
              multiOid,
              [qualifyingPr],
              page2LabelNodes,
              page1LabelNodes,
            ),
          },
          {
            args: page2Args,
            stdout: commitReply(
              multiPlan.number,
              multiStored.body,
              multiOid,
              [],
              page2LabelNodes,
              page1LabelNodes,
            ),
          },
        ];
      });
      multiPage.schedule(multiPlan.number, {
        afterReads: 0,
        ...closedBy({ __typename: "Commit", oid: multiOid }),
      });
      refuse(reopen(multiPage, multiPlan), "plan issue changed remotely; re-read and retry");
      expect(multiPage.issue(multiPlan.number).state).toBe("CLOSED");
      expect(multiPage.writes()).toStrictEqual([]);
      expect(multiPage.loadState().recorded).toStrictEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  const extraAssociatedPrs: ReadonlyArray<StubReference> = Array.from(
    { length: 100 },
    (_, index) => ({
      number: 5000 + index,
      baseRefName: "main",
    }),
  );

  it.each([
    [
      "single-page labels with late body edit",
      ["plan", "plan:ongoing"],
      4,
      (body: string) => ({ body: `${body}\nLate edit.\n` }),
      5,
    ],
    [
      "single-page labels with late foreign owner",
      ["plan", "plan:ongoing"],
      4,
      () => ({ assignees: ["other-agent"] }),
      5,
    ],
    [
      "single-page labels with late plan:blocked phase label",
      ["plan", "plan:ongoing"],
      4,
      () => ({ labels: ["plan", "plan:blocked"] }),
      5,
    ],
    [
      "101 labels with late body edit",
      ["plan", "plan:ongoing", ...extraLabels],
      9,
      (body: string) => ({ body: `${body}\nLate edit.\n` }),
      10,
    ],
    [
      "101 labels with late foreign owner",
      ["plan", "plan:ongoing", ...extraLabels],
      9,
      () => ({ assignees: ["other-agent"] }),
      10,
    ],
    [
      "101 labels with late page-1 plan:blocked phase label",
      ["plan", "plan:ongoing", ...extraLabels],
      9,
      () => ({ labels: ["plan", "plan:blocked", ...extraLabels] }),
      10,
    ],
    [
      "101 labels with late page-2 plan:blocked phase label",
      ["plan", ...extraLabels, "plan:ongoing"],
      9,
      () => ({ labels: ["plan", ...extraLabels, "plan:blocked"] }),
      10,
    ],
  ] as const satisfies ReadonlyArray<
    readonly [string, ReadonlyArray<string>, number, (body: string) => StubChange, number]
  >)(
    "reopen on 101-associated-PR closing commit refuses before mutating on %s",
    (label, initialLabels, afterOffset, makeChange, expectedReads) => {
      const context = planCliContext();
      const plan = context.partialMerge(`101-PR commit closer: ${label}`, {
        assignees: ["plan-agent"],
      });
      const oid = "c0ffee0000000000000000000000000000000101";
      context.updateState((state) => {
        state.commits = [
          {
            oid,
            associatedPullRequests: [...extraAssociatedPrs, { number: plan.pr }],
          },
        ];
      });
      context.updateIssue(plan.number, (entry) => {
        entry.labels = [...initialLabels];
      });
      const baseReads = context.issue(plan.number).graphqlReads ?? 0;
      context.schedule(
        plan.number,
        { afterReads: baseReads, ...closedBy({ __typename: "Commit", oid }) },
        { afterReads: baseReads + afterOffset, ...makeChange(context.issue(plan.number).body) },
      );
      refuse(reopen(context, plan), "plan issue changed remotely; re-read and retry");
      expect(context.issue(plan.number).state, label).toBe("CLOSED");
      expect(context.writes(), label).toStrictEqual([]);
      expect(context.issue(plan.number).pendingChanges ?? [], label).toStrictEqual([]);
      expect(context.issue(plan.number).graphqlReads, label).toBe(baseReads + expectedReads);
      const calls = context.loadState().calls;
      const lastIndex = (needle: string): number =>
        calls.reduce(
          (last, call, index) => (call.some((arg) => arg.includes(needle)) ? index : last),
          -1,
        );
      const lastCommitPrCall = lastIndex("commit:object(expression:$oid)");
      const lastParentReadCall = lastIndex("issue(number:$number)");
      expect(lastCommitPrCall, label).toBeGreaterThan(-1);
      expect(lastParentReadCall, label).toBeGreaterThan(lastCommitPrCall);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "reopen succeeds on an unchanged 101-associated-PR closing commit with final parent read strictly last before reopenIssue",
    () => {
      for (const [name, initialLabels] of [
        ["single-page labels", ["plan", "plan:ongoing"]],
        ["101 labels", ["plan", ...extraLabels, "plan:ongoing"]],
      ] as const) {
        const context = planCliContext();
        const plan = context.partialMerge(`unchanged 101-PR commit closer: ${name}`, {
          assignees: ["plan-agent"],
        });
        const oid = "c0ffee0000000000000000000000000000000102";
        context.updateState((state) => {
          state.commits = [
            {
              oid,
              associatedPullRequests: [...extraAssociatedPrs, { number: plan.pr }],
            },
          ];
        });
        context.updateIssue(plan.number, (entry) => {
          entry.labels = [...initialLabels];
        });
        context.schedule(plan.number, {
          afterReads: 0,
          ...closedBy({ __typename: "Commit", oid }),
        });
        const result = reopen(context, plan);
        expectSuccess(result, `reopen unchanged 101-PR commit (${name})`);
        expect(result.stdout, name).toBe(`plan #${plan.number} reopened: ongoing\n`);
        const calls = context.loadState().calls;
        const reopenMutationIndex = calls.findIndex((call) =>
          call.some((arg) => arg.includes("reopenIssue(")),
        );
        const beforeMutation = calls.slice(0, reopenMutationIndex);
        const lastIndexBefore = (needle: string): number =>
          beforeMutation.reduce(
            (last, call, index) => (call.some((arg) => arg.includes(needle)) ? index : last),
            -1,
          );
        const lastCommitPrCall = lastIndexBefore("commit:object(expression:$oid)");
        const lastParentReadCall = lastIndexBefore("issue(number:$number)");
        expect(reopenMutationIndex, name).toBeGreaterThan(0);
        expect(lastCommitPrCall, name).toBeGreaterThan(-1);
        expect(lastParentReadCall, name).toBe(reopenMutationIndex - 1);
        expect(lastParentReadCall, name).toBeGreaterThan(lastCommitPrCall);
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "reopen refuses when page 2 of 101+ associatedPullRequests changes before the final read and writes nothing",
    () => {
      const context = planCliContext();
      const plan = context.partialMerge("101-PR commit drops page-2 qualifying PR", {
        assignees: ["plan-agent"],
      });
      const oid = "c0ffee0000000000000000000000000000000103";
      const page2Query =
        "query($owner:String!,$name:String!,$oid:String!,$after:String!){repository(owner:$owner,name:$name){commit:object(expression:$oid){... on Commit{associatedPullRequests(first:100,after:$after){nodes{number url state mergedAt baseRefName repository{nameWithOwner}} pageInfo{hasNextPage endCursor}}}}}}";
      const page2Args = [
        "api",
        "graphql",
        "-f",
        `query=${page2Query}`,
        "-f",
        "owner=DocksDocks",
        "-f",
        "name=fixture",
        "-f",
        `oid=${oid}`,
        "-f",
        "after=associatedPullRequests:100",
      ];
      const page2Reply = (nodes: ReadonlyArray<Record<string, unknown>>): string =>
        `${JSON.stringify({
          data: {
            repository: {
              commit: {
                associatedPullRequests: {
                  nodes,
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            },
          },
        })}\n`;
      const qualifyingPr = {
        number: plan.pr,
        url: `https://github.com/DocksDocks/fixture/pull/${plan.pr}`,
        state: "MERGED",
        mergedAt: "2026-08-21T00:00:00Z",
        baseRefName: "main",
        repository: { nameWithOwner: "DocksDocks/fixture" },
      };
      context.updateState((state) => {
        state.commits = [
          {
            oid,
            associatedPullRequests: [...extraAssociatedPrs, { number: plan.pr }],
          },
        ];
        state.recorded = [
          { args: page2Args, stdout: page2Reply([qualifyingPr]) },
          { args: page2Args, stdout: page2Reply([qualifyingPr]) },
          { args: page2Args, stdout: page2Reply([]) },
        ];
      });
      context.schedule(plan.number, {
        afterReads: 0,
        ...closedBy({ __typename: "Commit", oid }),
      });
      refuse(reopen(context, plan), settleRefusal(plan.number));
      expect(context.issue(plan.number).state).toBe("CLOSED");
      expect(context.writes()).toStrictEqual([]);
      expect(context.loadState().recorded).toStrictEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "reopen refuses a distinct ClosedEvent.id with identical createdAt and closer and writes nothing",
    () => {
      for (const [name, afterReads] of [
        ["during the settle wait", 2],
        ["immediately before the pre-write read", 3],
      ] as const) {
        const context = planCliContext();
        const plan = context.partialMerge(`distinct ClosedEvent.id ${name}`, {
          assignees: ["plan-agent"],
        });
        context.schedule(
          plan.number,
          { afterReads: 0, ...closedBy(plan.closer) },
          { afterReads, ...closedBy(plan.closer) },
        );
        refuse(reopen(context, plan), settleRefusal(plan.number));
        expect(context.issue(plan.number).state, name).toBe("CLOSED");
        expect(context.writes(), name).toStrictEqual([]);
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it.each([
    "before the settle read",
    "before the pre-write read",
    "before the final pre-write read on a 101-associated-PR commit",
  ] as const)(
    "reopen succeeds cleanly when unrelated commit PR metadata changes %s",
    (timing) => {
      const closedEventFields =
        "... on ClosedEvent{id createdAt closer{__typename ... on PullRequest{number url state mergedAt baseRefName repository{nameWithOwner}} ... on Commit{oid associatedPullRequests(first:100){nodes{number url state mergedAt baseRefName repository{nameWithOwner}} pageInfo{hasNextPage endCursor}}}}}";
      const repositoryLabels = PLAN_LABELS.map(
        (name) => `${name.split(":").at(-1)}:label(name:"${name}"){name id}`,
      ).join(" ");
      const reopenIssueFields = [
        "number title body state stateReason url createdAt updatedAt",
        issueConnectionSelection("labels", "name id"),
        issueConnectionSelection("assignedActors", "... on Actor{login}"),
        "",
        "",
        `latestClosure:timelineItems(last:1,itemTypes:[CLOSED_EVENT]){nodes{${closedEventFields}}}`,
        "",
        "",
      ].join(" ");
      const reopenSnapshotQuery = `query($owner:String!,$name:String!,$number:Int!){viewer{login id} repository(owner:$owner,name:$name){nameWithOwner visibility  ${repositoryLabels} issue(number:$number){${reopenIssueFields}}}}`;
      const preWriteQuery = `query($owner:String!,$name:String!,$number:Int!){viewer{login} repository(owner:$owner,name:$name){issue(number:$number){id body state stateReason ${issueConnectionSelection("labels", "name")} ${issueConnectionSelection("assignedActors", "... on Actor{login} ... on Node{id}")} latestClosure:timelineItems(last:1,itemTypes:[CLOSED_EVENT]){nodes{${closedEventFields}}}}}}`;
      const parentQuery = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issue(number:$number){id body state stateReason ${issueConnectionSelection("labels", "name")} ${issueConnectionSelection("assignedActors", "... on Actor{login} ... on Node{id}")} latestClosure:timelineItems(last:1,itemTypes:[CLOSED_EVENT]){nodes{${closedEventFields}}}}}}`;
      const labelNode = (name: string) => ({
        name,
        id: `LA_${Buffer.from(name.toLowerCase(), "utf8").toString("base64url")}`,
      });
      const context = planCliContext();
      const plan = context.partialMerge(`unrelated commit PR metadata ${timing}`, {
        assignees: ["plan-agent"],
      });
      const oid = "c0ffee0000000000000000000000000000000104";
      const storedIssue = context.issue(plan.number);
      const qualifyingPr = {
        number: plan.pr,
        url: `https://github.com/DocksDocks/fixture/pull/${plan.pr}`,
        state: "MERGED",
        mergedAt: "2026-08-21T00:00:00Z",
        baseRefName: "main",
        repository: { nameWithOwner: "DocksDocks/fixture" },
      };
      const unrelatedOpenPr = {
        number: 6200,
        url: "https://github.com/DocksDocks/fixture/pull/6200",
        state: "OPEN",
        mergedAt: null,
        baseRefName: "main",
        repository: { nameWithOwner: "DocksDocks/fixture" },
      };
      const unrelatedClosedRetargetedPr = {
        ...unrelatedOpenPr,
        state: "CLOSED",
        baseRefName: "release",
      };
      const addedUnrelatedPr = {
        number: 6201,
        url: "https://github.com/DocksDocks/fixture/pull/6201",
        state: "OPEN",
        mergedAt: null,
        baseRefName: "feature",
        repository: { nameWithOwner: "DocksDocks/fixture" },
      };
      const snapshotReply = (associatedPrs: ReadonlyArray<Record<string, unknown>>): string =>
        `${JSON.stringify({
          data: {
            viewer: { login: "plan-agent", id: "U_plan-agent" },
            repository: {
              nameWithOwner: "DocksDocks/fixture",
              visibility: "PUBLIC",
              ...Object.fromEntries(
                PLAN_LABELS.map((name) => [name.split(":").at(-1) ?? name, labelNode(name)]),
              ),
              issue: {
                number: plan.number,
                title: storedIssue.title,
                body: storedIssue.body,
                state: "CLOSED",
                stateReason: "COMPLETED",
                url: `https://github.com/DocksDocks/fixture/issues/${plan.number}`,
                createdAt: storedIssue.createdAt,
                updatedAt: storedIssue.updatedAt,
                labels: {
                  nodes: storedIssue.labels.map(labelNode),
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
                assignedActors: {
                  nodes: [{ login: "plan-agent" }],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
                latestClosure: {
                  nodes: [
                    {
                      id: `CE_${plan.number}_1`,
                      createdAt: "2026-08-21T00:00:02Z",
                      closer: {
                        __typename: "Commit",
                        oid,
                        associatedPullRequests: {
                          nodes: associatedPrs,
                          pageInfo: { hasNextPage: false, endCursor: null },
                        },
                      },
                    },
                  ],
                },
              },
            },
          },
        })}\n`;
      const preWriteReply = (
        associatedPrs: ReadonlyArray<Record<string, unknown>>,
        hasNextPage: boolean,
        endCursor: string | null,
        includeViewer: boolean,
      ): string =>
        `${JSON.stringify({
          data: {
            ...(includeViewer ? { viewer: { login: "plan-agent" } } : {}),
            repository: {
              issue: {
                id: `I_${plan.number}`,
                body: storedIssue.body,
                state: "CLOSED",
                stateReason: "COMPLETED",
                labels: {
                  nodes: storedIssue.labels.map((name) => ({ name })),
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
                assignedActors: {
                  nodes: [{ id: "U_plan-agent", login: "plan-agent" }],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
                latestClosure: {
                  nodes: [
                    {
                      id: `CE_${plan.number}_1`,
                      createdAt: "2026-08-21T00:00:02Z",
                      closer: {
                        __typename: "Commit",
                        oid,
                        associatedPullRequests: {
                          nodes: associatedPrs,
                          pageInfo: { hasNextPage, endCursor },
                        },
                      },
                    },
                  ],
                },
              },
            },
          },
        })}\n`;
      const preWriteArgs = [
        "api",
        "graphql",
        "-f",
        `query=${preWriteQuery}`,
        "-f",
        "owner=DocksDocks",
        "-f",
        "name=fixture",
        "-F",
        `number=${plan.number}`,
      ];
      const parentArgs = [
        "api",
        "graphql",
        "-f",
        `query=${parentQuery}`,
        "-f",
        "owner=DocksDocks",
        "-f",
        "name=fixture",
        "-F",
        `number=${plan.number}`,
      ];
      if (timing === "before the final pre-write read on a 101-associated-PR commit") {
        const page1Mutated = extraAssociatedPrs.map((entry, index) => ({
          number: entry.number,
          url: `https://github.com/DocksDocks/fixture/pull/${entry.number}`,
          state: index === 0 ? "CLOSED" : "MERGED",
          mergedAt: index === 0 ? null : "2026-08-21T00:00:00Z",
          baseRefName: index === 0 ? "release" : "main",
          repository: { nameWithOwner: "DocksDocks/fixture" },
        }));
        context.updateState((state) => {
          state.commits = [
            {
              oid,
              associatedPullRequests: [
                { number: 5000, state: "OPEN", mergedAt: null, baseRefName: "main" },
                ...extraAssociatedPrs.slice(1),
                { number: plan.pr },
              ],
            },
          ];
          state.recorded = [
            {
              args: parentArgs,
              stdout: preWriteReply(page1Mutated, true, "associatedPullRequests:100", false),
            },
          ];
        });
      } else {
        const mutatedNodes = [unrelatedClosedRetargetedPr, qualifyingPr, addedUnrelatedPr];
        context.updateState((state) => {
          state.commits = [
            {
              oid,
              associatedPullRequests: [
                { number: 6200, state: "OPEN", mergedAt: null, baseRefName: "main" },
                { number: plan.pr },
              ],
            },
          ];
          state.recorded =
            timing === "before the settle read"
              ? [
                  {
                    args: [
                      "api",
                      "graphql",
                      "-f",
                      `query=${reopenSnapshotQuery}`,
                      "-f",
                      "owner=DocksDocks",
                      "-f",
                      "name=fixture",
                      "-F",
                      `number=${plan.number}`,
                    ],
                    stdout: snapshotReply(mutatedNodes),
                  },
                  {
                    args: preWriteArgs,
                    stdout: preWriteReply(mutatedNodes, false, null, true),
                  },
                ]
              : [
                  {
                    args: preWriteArgs,
                    stdout: preWriteReply(mutatedNodes, false, null, true),
                  },
                ];
        });
      }
      context.schedule(plan.number, {
        afterReads: 0,
        ...closedBy({ __typename: "Commit", oid }),
      });
      const result = reopen(context, plan);
      expectSuccess(result, `reopen unrelated PR metadata (${timing})`);
      expect(result.stdout, timing).toBe(`plan #${plan.number} reopened: ongoing\n`);
      expect(stored(context, plan.number), timing).toStrictEqual({
        ...ONGOING,
        stateReason: "REOPENED",
        assignees: ["plan-agent"],
        comments: [{ author: "plan-agent", body: reopenComment(plan.pr) }],
      });
      expect(context.loadState().recorded, timing).toStrictEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it.each([
    [
      "initial read omitting associatedPullRequests",
      false,
      false,
      "initial-omit",
      "gh api graphql returned malformed associated pull requests",
    ],
    [
      "single-page-label pre-write read omitting associatedPullRequests",
      false,
      false,
      "single-first-omit",
      "gh api graphql returned malformed associated pull requests",
    ],
    [
      "single-page-label final parent read omitting associatedPullRequests after 101-PR hydration",
      false,
      true,
      "single-final-omit",
      "gh api graphql returned malformed associated pull requests",
    ],
    [
      "101-label final parent read omitting associatedPullRequests",
      true,
      false,
      "multi-final-omit",
      "gh api graphql returned malformed associated pull requests",
    ],
    [
      "single-page-label final parent read flipping pagination true to false without qualifying PR",
      false,
      true,
      "single-flip-drop",
      "plan issue changed remotely; re-read and retry",
    ],
    [
      "single-page-label final parent read shifting pagination endCursor",
      false,
      true,
      "single-cursor-shift",
      "plan issue changed remotely; re-read and retry",
    ],
    [
      "101-label final parent read flipping pagination false to true leaving qualifying PR unverified",
      true,
      false,
      "multi-flip-unverified",
      "plan issue changed remotely; re-read and retry",
    ],
    [
      "101-label final parent read flipping pagination true to false without qualifying PR",
      true,
      true,
      "multi-flip-drop",
      "plan issue changed remotely; re-read and retry",
    ],
    [
      "101-label final parent read shifting pagination endCursor",
      true,
      true,
      "multi-cursor-shift",
      "plan issue changed remotely; re-read and retry",
    ],
  ] as const)(
    "reopen refuses before mutating on %s",
    (label, paginatedLabels, paginatedPrs, mode, expectedMessage) => {
      const closedEventFields =
        "... on ClosedEvent{id createdAt closer{__typename ... on PullRequest{number url state mergedAt baseRefName repository{nameWithOwner}} ... on Commit{oid associatedPullRequests(first:100){nodes{number url state mergedAt baseRefName repository{nameWithOwner}} pageInfo{hasNextPage endCursor}}}}}";
      const repositoryLabels = PLAN_LABELS.map(
        (name) => `${name.split(":").at(-1)}:label(name:"${name}"){name id}`,
      ).join(" ");
      const reopenIssueFields = [
        "number title body state stateReason url createdAt updatedAt",
        issueConnectionSelection("labels", "name id"),
        issueConnectionSelection("assignedActors", "... on Actor{login}"),
        "",
        "",
        `latestClosure:timelineItems(last:1,itemTypes:[CLOSED_EVENT]){nodes{${closedEventFields}}}`,
        "",
        "",
      ].join(" ");
      const reopenSnapshotQuery = `query($owner:String!,$name:String!,$number:Int!){viewer{login id} repository(owner:$owner,name:$name){nameWithOwner visibility  ${repositoryLabels} issue(number:$number){${reopenIssueFields}}}}`;
      const preWriteQuery = `query($owner:String!,$name:String!,$number:Int!){viewer{login} repository(owner:$owner,name:$name){issue(number:$number){id body state stateReason ${issueConnectionSelection("labels", "name")} ${issueConnectionSelection("assignedActors", "... on Actor{login} ... on Node{id}")} latestClosure:timelineItems(last:1,itemTypes:[CLOSED_EVENT]){nodes{${closedEventFields}}}}}}`;
      const parentQuery = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issue(number:$number){id body state stateReason ${issueConnectionSelection("labels", "name")} ${issueConnectionSelection("assignedActors", "... on Actor{login} ... on Node{id}")} latestClosure:timelineItems(last:1,itemTypes:[CLOSED_EVENT]){nodes{${closedEventFields}}}}}}`;
      const nextPageQuery = `query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){issue(number:$number){firstLabels:labels(first:100){nodes{name}} id body state stateReason ${issueConnectionSelection("labels", "name", "", true)} ${issueConnectionSelection("assignedActors", "... on Actor{login} ... on Node{id}")} latestClosure:timelineItems(last:1,itemTypes:[CLOSED_EVENT]){nodes{${closedEventFields}}}}}}`;
      const labelNode = (name: string) => ({
        name,
        id: `LA_${Buffer.from(name.toLowerCase(), "utf8").toString("base64url")}`,
      });
      const context = planCliContext();
      const plan = context.partialMerge(`inconsistent association evidence: ${label}`, {
        assignees: ["plan-agent"],
      });
      const oid = "c0ffee0000000000000000000000000000000105";
      const allLabels = paginatedLabels
        ? ["plan", ...extraLabels, "plan:ongoing"]
        : ["plan", "plan:ongoing"];
      context.updateIssue(plan.number, (entry) => {
        entry.labels = [...allLabels];
      });
      const storedIssue = context.issue(plan.number);
      const qualifyingPr = {
        number: plan.pr,
        url: `https://github.com/DocksDocks/fixture/pull/${plan.pr}`,
        state: "MERGED",
        mergedAt: "2026-08-21T00:00:00Z",
        baseRefName: "main",
        repository: { nameWithOwner: "DocksDocks/fixture" },
      };
      const unrelatedPage1 = extraAssociatedPrs.map((entry) => ({
        number: entry.number,
        url: `https://github.com/DocksDocks/fixture/pull/${entry.number}`,
        state: "MERGED",
        mergedAt: "2026-08-21T00:00:00Z",
        baseRefName: "main",
        repository: { nameWithOwner: "DocksDocks/fixture" },
      }));
      const page1LabelNodes = allLabels.slice(0, 100).map((name) => ({ name }));
      const page2LabelNodes = allLabels.slice(100).map((name) => ({ name }));
      const issueReply = (
        closer: Record<string, unknown>,
        options: {
          readonly includeViewer?: boolean;
          readonly labelNodes?: ReadonlyArray<{ readonly name: string }>;
          readonly firstLabelNodes?: ReadonlyArray<{ readonly name: string }>;
        } = {},
      ): string =>
        `${JSON.stringify({
          data: {
            ...(options.includeViewer ? { viewer: { login: "plan-agent" } } : {}),
            repository: {
              issue: {
                ...(options.firstLabelNodes
                  ? { firstLabels: { nodes: options.firstLabelNodes } }
                  : {}),
                id: `I_${plan.number}`,
                body: storedIssue.body,
                state: "CLOSED",
                stateReason: "COMPLETED",
                labels: {
                  nodes: options.labelNodes ?? page1LabelNodes,
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
                assignedActors: {
                  nodes: [{ id: "U_plan-agent", login: "plan-agent" }],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
                latestClosure: {
                  nodes: [
                    {
                      id: `CE_${plan.number}_1`,
                      createdAt: "2026-08-21T00:00:02Z",
                      closer,
                    },
                  ],
                },
              },
            },
          },
        })}\n`;
      const page2Args = [
        "api",
        "graphql",
        "-f",
        `query=${nextPageQuery}`,
        "-f",
        "owner=DocksDocks",
        "-f",
        "name=fixture",
        "-F",
        `number=${plan.number}`,
        "-f",
        "after=labels:100",
      ];
      const parentArgs = [
        "api",
        "graphql",
        "-f",
        `query=${parentQuery}`,
        "-f",
        "owner=DocksDocks",
        "-f",
        "name=fixture",
        "-F",
        `number=${plan.number}`,
      ];
      const preWriteArgs = [
        "api",
        "graphql",
        "-f",
        `query=${preWriteQuery}`,
        "-f",
        "owner=DocksDocks",
        "-f",
        "name=fixture",
        "-F",
        `number=${plan.number}`,
      ];
      const goodSinglePrCloser = {
        __typename: "Commit",
        oid,
        associatedPullRequests: {
          nodes: [qualifyingPr],
          pageInfo: { hasNextPage: false, endCursor: null },
        },
      };
      const goodPaginatedCloser = {
        __typename: "Commit",
        oid,
        associatedPullRequests: {
          nodes: unrelatedPage1,
          pageInfo: { hasNextPage: true, endCursor: "associatedPullRequests:100" },
        },
      };
      const omittedCloser = { __typename: "Commit", oid };
      const flippedDropCloser = {
        __typename: "Commit",
        oid,
        associatedPullRequests: {
          nodes: unrelatedPage1,
          pageInfo: { hasNextPage: false, endCursor: null },
        },
      };
      const shiftedCursorCloser = {
        __typename: "Commit",
        oid,
        associatedPullRequests: {
          nodes: unrelatedPage1,
          pageInfo: { hasNextPage: true, endCursor: "associatedPullRequests:101" },
        },
      };
      const recordedByMode = {
        "initial-omit": [
          {
            args: [
              "api",
              "graphql",
              "-f",
              `query=${reopenSnapshotQuery}`,
              "-F",
              "owner={owner}",
              "-F",
              "name={repo}",
              "-F",
              `number=${plan.number}`,
            ],
            stdout: `${JSON.stringify({
              data: {
                viewer: { login: "plan-agent", id: "U_plan-agent" },
                repository: {
                  nameWithOwner: "DocksDocks/fixture",
                  visibility: "PUBLIC",
                  ...Object.fromEntries(
                    PLAN_LABELS.map((name) => [name.split(":").at(-1) ?? name, labelNode(name)]),
                  ),
                  issue: {
                    number: plan.number,
                    title: storedIssue.title,
                    body: storedIssue.body,
                    state: "CLOSED",
                    stateReason: "COMPLETED",
                    url: `https://github.com/DocksDocks/fixture/issues/${plan.number}`,
                    createdAt: storedIssue.createdAt,
                    updatedAt: storedIssue.updatedAt,
                    labels: {
                      nodes: allLabels.map(labelNode),
                      pageInfo: { hasNextPage: false, endCursor: null },
                    },
                    assignedActors: {
                      nodes: [{ login: "plan-agent" }],
                      pageInfo: { hasNextPage: false, endCursor: null },
                    },
                    latestClosure: {
                      nodes: [
                        {
                          id: `CE_${plan.number}_1`,
                          createdAt: "2026-08-21T00:00:02Z",
                          closer: omittedCloser,
                        },
                      ],
                    },
                  },
                },
              },
            })}\n`,
          },
        ],
        "single-first-omit": [
          { args: preWriteArgs, stdout: issueReply(omittedCloser, { includeViewer: true }) },
        ],
        "single-final-omit": [{ args: parentArgs, stdout: issueReply(omittedCloser) }],
        "multi-final-omit": [
          {
            args: page2Args,
            stdout: issueReply(goodSinglePrCloser, {
              labelNodes: page2LabelNodes,
              firstLabelNodes: page1LabelNodes,
            }),
          },
          {
            args: page2Args,
            stdout: issueReply(omittedCloser, {
              labelNodes: page2LabelNodes,
              firstLabelNodes: page1LabelNodes,
            }),
          },
        ],
        "single-flip-drop": [{ args: parentArgs, stdout: issueReply(flippedDropCloser) }],
        "single-cursor-shift": [{ args: parentArgs, stdout: issueReply(shiftedCursorCloser) }],
        "multi-flip-unverified": [
          {
            args: page2Args,
            stdout: issueReply(goodSinglePrCloser, {
              labelNodes: page2LabelNodes,
              firstLabelNodes: page1LabelNodes,
            }),
          },
          {
            args: page2Args,
            stdout: issueReply(goodPaginatedCloser, {
              labelNodes: page2LabelNodes,
              firstLabelNodes: page1LabelNodes,
            }),
          },
        ],
        "multi-flip-drop": [
          {
            args: page2Args,
            stdout: issueReply(goodPaginatedCloser, {
              labelNodes: page2LabelNodes,
              firstLabelNodes: page1LabelNodes,
            }),
          },
          {
            args: page2Args,
            stdout: issueReply(flippedDropCloser, {
              labelNodes: page2LabelNodes,
              firstLabelNodes: page1LabelNodes,
            }),
          },
        ],
        "multi-cursor-shift": [
          {
            args: page2Args,
            stdout: issueReply(goodPaginatedCloser, {
              labelNodes: page2LabelNodes,
              firstLabelNodes: page1LabelNodes,
            }),
          },
          {
            args: page2Args,
            stdout: issueReply(shiftedCursorCloser, {
              labelNodes: page2LabelNodes,
              firstLabelNodes: page1LabelNodes,
            }),
          },
        ],
      } as const;
      context.updateState((state) => {
        state.commits = [
          {
            oid,
            associatedPullRequests: paginatedPrs
              ? [...extraAssociatedPrs, { number: plan.pr }]
              : [{ number: plan.pr }],
          },
        ];
        state.recorded = recordedByMode[mode].map((entry) => ({
          args: [...entry.args],
          stdout: entry.stdout,
        }));
      });
      context.schedule(plan.number, {
        afterReads: 0,
        ...closedBy({ __typename: "Commit", oid }),
      });
      refuse(reopen(context, plan), expectedMessage);
      expect(context.issue(plan.number).state, label).toBe("CLOSED");
      expect(context.writes(), label).toStrictEqual([]);
      expect(context.loadState().recorded, label).toStrictEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it.each([
    [
      "PullRequest closer state before initial verification",
      "pullRequest",
      "initial",
      "state",
      false,
    ],
    ["PullRequest closer state before settle read", "pullRequest", "settle", "state", false],
    ["PullRequest closer mergedAt before settle read", "pullRequest", "settle", "mergedAt", false],
    [
      "PullRequest closer baseRefName before settle read",
      "pullRequest",
      "settle",
      "baseRefName",
      false,
    ],
    ["PullRequest closer url before settle read", "pullRequest", "settle", "url", false],
    [
      "PullRequest closer repository before settle read",
      "pullRequest",
      "settle",
      "repository",
      false,
    ],
    [
      "PullRequest closer state before single-page pre-write read",
      "pullRequest",
      "prewrite-single",
      "state",
      false,
    ],
    [
      "PullRequest closer mergedAt before single-page pre-write read",
      "pullRequest",
      "prewrite-single",
      "mergedAt",
      false,
    ],
    [
      "PullRequest closer baseRefName before single-page pre-write read",
      "pullRequest",
      "prewrite-single",
      "baseRefName",
      false,
    ],
    [
      "PullRequest closer url before single-page pre-write read",
      "pullRequest",
      "prewrite-single",
      "url",
      false,
    ],
    [
      "PullRequest closer repository before single-page pre-write read",
      "pullRequest",
      "prewrite-single",
      "repository",
      false,
    ],
    [
      "PullRequest closer baseRefName before 101-label final read",
      "pullRequest",
      "prewrite-multi",
      "baseRefName",
      true,
    ],
    [
      "Commit closer qualifying PR state before initial verification",
      "commit",
      "initial",
      "state",
      false,
    ],
    ["Commit closer qualifying PR state before settle read", "commit", "settle", "state", false],
    [
      "Commit closer qualifying PR mergedAt before settle read",
      "commit",
      "settle",
      "mergedAt",
      false,
    ],
    [
      "Commit closer qualifying PR baseRefName before settle read",
      "commit",
      "settle",
      "baseRefName",
      false,
    ],
    ["Commit closer qualifying PR url before settle read", "commit", "settle", "url", false],
    [
      "Commit closer qualifying PR repository before settle read",
      "commit",
      "settle",
      "repository",
      false,
    ],
    [
      "Commit closer qualifying PR association before settle read",
      "commit",
      "settle",
      "association",
      false,
    ],
    [
      "Commit closer qualifying PR state before single-page pre-write read",
      "commit",
      "prewrite-single",
      "state",
      false,
    ],
    [
      "Commit closer qualifying PR mergedAt before single-page pre-write read",
      "commit",
      "prewrite-single",
      "mergedAt",
      false,
    ],
    [
      "Commit closer qualifying PR baseRefName before single-page pre-write read",
      "commit",
      "prewrite-single",
      "baseRefName",
      false,
    ],
    [
      "Commit closer qualifying PR url before single-page pre-write read",
      "commit",
      "prewrite-single",
      "url",
      false,
    ],
    [
      "Commit closer qualifying PR repository before single-page pre-write read",
      "commit",
      "prewrite-single",
      "repository",
      false,
    ],
    [
      "Commit closer qualifying PR association before single-page pre-write read",
      "commit",
      "prewrite-single",
      "association",
      false,
    ],
    [
      "Commit closer qualifying PR baseRefName before 101-label final read",
      "commit",
      "prewrite-multi",
      "baseRefName",
      true,
    ],
  ] as const)(
    "reopen refuses before mutating when qualifying metadata changes: %s",
    (label, closerKind, stage, fieldName, paginatedLabels) => {
      const closedEventIdentityFields =
        "... on ClosedEvent{id createdAt closer{__typename ... on PullRequest{number url state mergedAt baseRefName repository{nameWithOwner}} ... on Commit{oid}}}";
      const closedEventCommitFields =
        "... on ClosedEvent{id createdAt closer{__typename ... on PullRequest{number url state mergedAt baseRefName repository{nameWithOwner}} ... on Commit{oid associatedPullRequests(first:100){nodes{number url state mergedAt baseRefName repository{nameWithOwner}} pageInfo{hasNextPage endCursor}}}}}";
      const preWriteClosureFields =
        closerKind === "commit" ? closedEventCommitFields : closedEventIdentityFields;
      const repositoryLabels = PLAN_LABELS.map(
        (name) => `${name.split(":").at(-1)}:label(name:"${name}"){name id}`,
      ).join(" ");
      const reopenIssueFields = [
        "number title body state stateReason url createdAt updatedAt",
        issueConnectionSelection("labels", "name id"),
        issueConnectionSelection("assignedActors", "... on Actor{login}"),
        "",
        "",
        `latestClosure:timelineItems(last:1,itemTypes:[CLOSED_EVENT]){nodes{${closedEventCommitFields}}}`,
        "",
        "",
      ].join(" ");
      const reopenSnapshotQuery = `query($owner:String!,$name:String!,$number:Int!){viewer{login id} repository(owner:$owner,name:$name){nameWithOwner visibility  ${repositoryLabels} issue(number:$number){${reopenIssueFields}}}}`;
      const preWriteQuery = `query($owner:String!,$name:String!,$number:Int!){viewer{login} repository(owner:$owner,name:$name){issue(number:$number){id body state stateReason ${issueConnectionSelection("labels", "name")} ${issueConnectionSelection("assignedActors", "... on Actor{login} ... on Node{id}")} latestClosure:timelineItems(last:1,itemTypes:[CLOSED_EVENT]){nodes{${preWriteClosureFields}}}}}}`;
      const nextPageQuery = `query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){issue(number:$number){firstLabels:labels(first:100){nodes{name}} id body state stateReason ${issueConnectionSelection("labels", "name", "", true)} ${issueConnectionSelection("assignedActors", "... on Actor{login} ... on Node{id}")} latestClosure:timelineItems(last:1,itemTypes:[CLOSED_EVENT]){nodes{${preWriteClosureFields}}}}}}`;
      const labelNode = (name: string) => ({
        name,
        id: `LA_${Buffer.from(name.toLowerCase(), "utf8").toString("base64url")}`,
      });
      const context = planCliContext();
      const plan = context.partialMerge(`qualifying metadata regression: ${label}`, {
        assignees: ["plan-agent"],
      });
      const oid = "c0ffee0000000000000000000000000000000106";
      const allLabels = paginatedLabels
        ? ["plan", ...extraLabels, "plan:ongoing"]
        : ["plan", "plan:ongoing"];
      context.updateIssue(plan.number, (entry) => {
        entry.labels = [...allLabels];
      });
      const storedIssue = context.issue(plan.number);
      const basePr = {
        number: plan.pr,
        url: `https://github.com/DocksDocks/fixture/pull/${plan.pr}`,
        state: "MERGED",
        mergedAt: "2026-08-21T00:00:00Z",
        baseRefName: "main",
        repository: { nameWithOwner: "DocksDocks/fixture" },
      };
      const mutatedPr =
        fieldName === "state"
          ? { ...basePr, state: "CLOSED" }
          : fieldName === "mergedAt"
            ? { ...basePr, mergedAt: "2026-08-21T00:00:01Z" }
            : fieldName === "baseRefName"
              ? { ...basePr, baseRefName: "release" }
              : fieldName === "url"
                ? { ...basePr, url: `https://github.com/DocksDocks/fixture/pull/${plan.pr}?alt=1` }
                : fieldName === "repository"
                  ? { ...basePr, repository: { nameWithOwner: "Other/repo" } }
                  : {
                      ...basePr,
                      number: plan.pr + 50,
                      url: `https://github.com/DocksDocks/fixture/pull/${plan.pr + 50}`,
                    };
      const makeCloser = (prNode: Record<string, unknown>, dropAssociation = false) =>
        closerKind === "pullRequest"
          ? { __typename: "PullRequest", ...prNode }
          : {
              __typename: "Commit",
              oid,
              associatedPullRequests: {
                nodes: dropAssociation ? [] : [prNode],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            };
      const goodCloser = makeCloser(basePr);
      const badCloser = makeCloser(mutatedPr, fieldName === "association");
      const page1LabelNodes = allLabels.slice(0, 100).map((name) => ({ name }));
      const page2LabelNodes = allLabels.slice(100).map((name) => ({ name }));
      const snapshotReply = (closer: Record<string, unknown>): string =>
        `${JSON.stringify({
          data: {
            viewer: { login: "plan-agent", id: "U_plan-agent" },
            repository: {
              nameWithOwner: "DocksDocks/fixture",
              visibility: "PUBLIC",
              ...Object.fromEntries(
                PLAN_LABELS.map((name) => [name.split(":").at(-1) ?? name, labelNode(name)]),
              ),
              issue: {
                number: plan.number,
                title: storedIssue.title,
                body: storedIssue.body,
                state: "CLOSED",
                stateReason: "COMPLETED",
                url: `https://github.com/DocksDocks/fixture/issues/${plan.number}`,
                createdAt: storedIssue.createdAt,
                updatedAt: storedIssue.updatedAt,
                labels: {
                  nodes: allLabels.map(labelNode),
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
                assignedActors: {
                  nodes: [{ login: "plan-agent" }],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
                latestClosure: {
                  nodes: [
                    {
                      id: `CE_${plan.number}_1`,
                      createdAt: "2026-08-21T00:00:02Z",
                      closer,
                    },
                  ],
                },
              },
            },
          },
        })}\n`;
      const preWriteReply = (
        closer: Record<string, unknown>,
        options: {
          readonly includeViewer?: boolean;
          readonly labelNodes?: ReadonlyArray<{ readonly name: string }>;
          readonly firstLabelNodes?: ReadonlyArray<{ readonly name: string }>;
        } = {},
      ): string =>
        `${JSON.stringify({
          data: {
            ...(options.includeViewer ? { viewer: { login: "plan-agent" } } : {}),
            repository: {
              issue: {
                ...(options.firstLabelNodes
                  ? { firstLabels: { nodes: options.firstLabelNodes } }
                  : {}),
                id: `I_${plan.number}`,
                body: storedIssue.body,
                state: "CLOSED",
                stateReason: "COMPLETED",
                labels: {
                  nodes: options.labelNodes ?? page1LabelNodes,
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
                assignedActors: {
                  nodes: [{ id: "U_plan-agent", login: "plan-agent" }],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
                latestClosure: {
                  nodes: [
                    {
                      id: `CE_${plan.number}_1`,
                      createdAt: "2026-08-21T00:00:02Z",
                      closer,
                    },
                  ],
                },
              },
            },
          },
        })}\n`;
      const snapshotArgs = (firstRead: boolean) => [
        "api",
        "graphql",
        "-f",
        `query=${reopenSnapshotQuery}`,
        ...(firstRead
          ? ["-F", "owner={owner}", "-F", "name={repo}"]
          : ["-f", "owner=DocksDocks", "-f", "name=fixture"]),
        "-F",
        `number=${plan.number}`,
      ];
      const preWriteArgs = [
        "api",
        "graphql",
        "-f",
        `query=${preWriteQuery}`,
        "-f",
        "owner=DocksDocks",
        "-f",
        "name=fixture",
        "-F",
        `number=${plan.number}`,
      ];
      const page2Args = [
        "api",
        "graphql",
        "-f",
        `query=${nextPageQuery}`,
        "-f",
        "owner=DocksDocks",
        "-f",
        "name=fixture",
        "-F",
        `number=${plan.number}`,
        "-f",
        "after=labels:100",
      ];
      context.updateState((state) => {
        if (closerKind === "commit")
          state.commits = [{ oid, associatedPullRequests: [{ number: plan.pr }] }];
        if (stage === "initial") {
          state.recorded = [{ args: snapshotArgs(true), stdout: snapshotReply(badCloser) }];
        } else if (stage === "settle") {
          state.recorded = [{ args: snapshotArgs(false), stdout: snapshotReply(badCloser) }];
        } else if (stage === "prewrite-single") {
          state.recorded = [
            { args: preWriteArgs, stdout: preWriteReply(badCloser, { includeViewer: true }) },
          ];
        } else {
          state.recorded = [
            {
              args: page2Args,
              stdout: preWriteReply(goodCloser, {
                labelNodes: page2LabelNodes,
                firstLabelNodes: page1LabelNodes,
              }),
            },
            {
              args: page2Args,
              stdout: preWriteReply(badCloser, {
                labelNodes: page2LabelNodes,
                firstLabelNodes: page1LabelNodes,
              }),
            },
          ];
        }
      });
      context.schedule(plan.number, {
        afterReads: 0,
        ...closedBy(closerKind === "commit" ? { __typename: "Commit", oid } : plan.closer),
      });
      const expectedMessage =
        stage === "initial"
          ? `plan #${plan.number} changed while verifying pull request #${plan.pr}; run reopen again`
          : stage === "prewrite-multi"
            ? "plan issue changed remotely; re-read and retry"
            : stage === "settle" && (fieldName === "repository" || fieldName === "association")
              ? `plan #${plan.number} was closed by ${closerKind === "commit" ? `commit ${oid}` : basePr.url} after pull request #${plan.pr} merged; reopen it by hand only if that close was a mistake`
              : settleRefusal(plan.number);
      refuse(reopen(context, plan), expectedMessage);
      expect(context.issue(plan.number).state, label).toBe("CLOSED");
      expect(context.writes(), label).toStrictEqual([]);
      expect(context.loadState().recorded, label).toStrictEqual([]);
      if (closerKind === "pullRequest" && stage === "prewrite-single") {
        expect(
          context
            .loadState()
            .calls.filter((call) =>
              call.some(
                (arg) =>
                  arg.includes(
                    "assignedActors(first:100){nodes{... on Actor{login} ... on Node{id}}",
                  ) && arg.includes("associatedPullRequests"),
              ),
            ),
          label,
        ).toStrictEqual([]);
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it.each(["within pass 1", "across pass 1 and pass 2"] as const)(
    "reopen retires a superseded hydrated cursor observation when qualifying PR appears on page 1 with unchanged cursor then disappears %s",
    (mode) => {
      const closedEventFields =
        "... on ClosedEvent{id createdAt closer{__typename ... on PullRequest{number url state mergedAt baseRefName repository{nameWithOwner}} ... on Commit{oid associatedPullRequests(first:100){nodes{number url state mergedAt baseRefName repository{nameWithOwner}} pageInfo{hasNextPage endCursor}}}}}";
      const firstPageQuery = `query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){issue(number:$number){id body state stateReason ${issueConnectionSelection("labels", "name", "", true)} ${issueConnectionSelection("assignedActors", "... on Actor{login} ... on Node{id}")} latestClosure:timelineItems(last:1,itemTypes:[CLOSED_EVENT]){nodes{${closedEventFields}}}}}}`;
      const nextPageQuery = `query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){issue(number:$number){firstLabels:labels(first:100){nodes{name}} id body state stateReason ${issueConnectionSelection("labels", "name", "", true)} ${issueConnectionSelection("assignedActors", "... on Actor{login} ... on Node{id}")} latestClosure:timelineItems(last:1,itemTypes:[CLOSED_EVENT]){nodes{${closedEventFields}}}}}}`;
      const context = planCliContext();
      const plan = context.partialMerge(`superseded cursor observation ${mode}`, {
        assignees: ["plan-agent"],
      });
      const oid = "c0ffee0000000000000000000000000000000107";
      const allLabels = ["plan", ...extraLabels, "plan:ongoing"];
      context.updateIssue(plan.number, (entry) => {
        entry.labels = [...allLabels];
      });
      const storedIssue = context.issue(plan.number);
      const qualifyingPr = {
        number: plan.pr,
        url: `https://github.com/DocksDocks/fixture/pull/${plan.pr}`,
        state: "MERGED",
        mergedAt: "2026-08-21T00:00:00Z",
        baseRefName: "main",
        repository: { nameWithOwner: "DocksDocks/fixture" },
      };
      const unrelatedPage1 = extraAssociatedPrs.map((entry) => ({
        number: entry.number,
        url: `https://github.com/DocksDocks/fixture/pull/${entry.number}`,
        state: "MERGED",
        mergedAt: "2026-08-21T00:00:00Z",
        baseRefName: "main",
        repository: { nameWithOwner: "DocksDocks/fixture" },
      }));
      const verifiedSameCursorCloser = {
        __typename: "Commit",
        oid,
        associatedPullRequests: {
          nodes: [qualifyingPr, ...unrelatedPage1.slice(1)],
          pageInfo: { hasNextPage: true, endCursor: "associatedPullRequests:100" },
        },
      };
      const paginatedSameCursorCloser = {
        __typename: "Commit",
        oid,
        associatedPullRequests: {
          nodes: unrelatedPage1,
          pageInfo: { hasNextPage: true, endCursor: "associatedPullRequests:100" },
        },
      };
      const page1LabelNodes = allLabels.slice(0, 100).map((name) => ({ name }));
      const page2LabelNodes = allLabels.slice(100).map((name) => ({ name }));
      const page1Reply = (closer: Record<string, unknown>): string =>
        `${JSON.stringify({
          data: {
            repository: {
              issue: {
                id: `I_${plan.number}`,
                body: storedIssue.body,
                state: "CLOSED",
                stateReason: "COMPLETED",
                labels: {
                  nodes: page1LabelNodes,
                  pageInfo: { hasNextPage: true, endCursor: "labels:100" },
                },
                assignedActors: {
                  nodes: [{ id: "U_plan-agent", login: "plan-agent" }],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
                latestClosure: {
                  nodes: [
                    {
                      id: `CE_${plan.number}_1`,
                      createdAt: "2026-08-21T00:00:02Z",
                      closer,
                    },
                  ],
                },
              },
            },
          },
        })}\n`;
      const page2Reply = (closer: Record<string, unknown>): string =>
        `${JSON.stringify({
          data: {
            repository: {
              issue: {
                firstLabels: { nodes: page1LabelNodes },
                id: `I_${plan.number}`,
                body: storedIssue.body,
                state: "CLOSED",
                stateReason: "COMPLETED",
                labels: {
                  nodes: page2LabelNodes,
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
                assignedActors: {
                  nodes: [{ id: "U_plan-agent", login: "plan-agent" }],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
                latestClosure: {
                  nodes: [
                    {
                      id: `CE_${plan.number}_1`,
                      createdAt: "2026-08-21T00:00:02Z",
                      closer,
                    },
                  ],
                },
              },
            },
          },
        })}\n`;
      const page1Args = [
        "api",
        "graphql",
        "-f",
        `query=${firstPageQuery}`,
        "-f",
        "owner=DocksDocks",
        "-f",
        "name=fixture",
        "-F",
        `number=${plan.number}`,
      ];
      const page2Args = [
        "api",
        "graphql",
        "-f",
        `query=${nextPageQuery}`,
        "-f",
        "owner=DocksDocks",
        "-f",
        "name=fixture",
        "-F",
        `number=${plan.number}`,
        "-f",
        "after=labels:100",
      ];
      context.updateState((state) => {
        state.commits = [
          {
            oid,
            associatedPullRequests: [...extraAssociatedPrs, { number: plan.pr }],
          },
        ];
        state.recorded =
          mode === "within pass 1"
            ? [
                { args: page1Args, stdout: page1Reply(verifiedSameCursorCloser) },
                { args: page2Args, stdout: page2Reply(paginatedSameCursorCloser) },
              ]
            : [
                { args: page1Args, stdout: page1Reply(verifiedSameCursorCloser) },
                { args: page2Args, stdout: page2Reply(verifiedSameCursorCloser) },
                { args: page1Args, stdout: page1Reply(paginatedSameCursorCloser) },
              ];
      });
      context.schedule(plan.number, {
        afterReads: 0,
        ...closedBy({ __typename: "Commit", oid }),
      });
      refuse(reopen(context, plan), "plan issue changed remotely; re-read and retry");
      expect(context.issue(plan.number).state, mode).toBe("CLOSED");
      expect(context.writes(), mode).toStrictEqual([]);
      expect(context.loadState().recorded, mode).toStrictEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );
});
