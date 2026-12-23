import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";

import { Effect, Layer } from "effect";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { fileFollowUp } from "../../../src/plan/commands/followUp";
import { PlanOutput } from "../../../src/plan/output";
import { PlanFiles, PlanProcess, PlanRepository, PlanWaits } from "../../../src/plan/services";

import {
  PLAN_CLI_HOST_SUPPORTED,
  type PlanCliContext,
  type PlanResult,
  body,
  expectSuccess,
  planCliContext,
  refuse,
} from "../../lib/plan/harness";
import type { StubReaction, StubState } from "../../fixtures/gh-stub/state";
import { SPAWN_TIMEOUT_MS } from "../../lib/spawnTimeout";

const FINDINGS = "DocksDocks/fixture#1\n\n- round 3 `src/parser.mjs:4` LOW\n";
const TARGET = "github.com/DocksDocks/fixture";
const HEAD = "0123456789abcdef0123456789abcdef01234567";
const HEAD_256 = `${HEAD}89abcdef01234567abcdef01`;
const UNKNOWN =
  "the create result is unknown; run this follow-up once more with --reuse-only: it only reuses an issue that holds the marker";
const REQUIRED =
  "follow-up requires --repo, --pending, --phase, --round, --title, --body-file, --reviewed-blob, and --locked";
const LOCK = "Filing lock: rocket";
const STUB_EPOCH = Date.parse("2026-08-20T20:00:00Z");
const TEN_MINUTES_S = 600;
const ISSUE_77 = "https://github.com/DocksDocks/fixture/issues/77";

// The pass response of a plan pass that files (Plan pass item 3) and of a code pass that files (Code pass item 4): the
// pending header (D20), then free text.
const planPending = (round = 3, lock = true): string =>
  `#### Manager response to round ${round}\n\nPlan pass: item 3, round ${round}\n\nFollow-up issue: pending\n${lock ? `${LOCK}\n` : ""}\n- [LOW] research_gap - Research - LOW\n`;
const codePending = (round = 5, head = HEAD, lock = true): string =>
  `#### Manager response to round ${round}\n\nLanding: Code pass item 4, reviewed head ${head}\n\nFollow-up issue: pending\n${lock ? `${LOCK}\n` : ""}\n- [LOW] Bug - src/parser.mjs:4 - LOW\n`;

const codeRound = (round = 5, verdict = "pass"): string =>
  `### Code review round ${round}\n\nCode-review: ${verdict}\n\nNone.\n`;
const planRound = (blob: string, round = 3): string =>
  `### Plan review round ${round}\n\nPlan-review: pass\n\nNone.\n\nReviewed export: plan-review round ${round} blob ${blob}\n`;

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

function filed(
  context: PlanCliContext,
  number: number,
  pass: { readonly phase: "plan" | "code"; readonly blob?: string; readonly lock?: boolean },
): string {
  const { phase, blob = "", lock = true } = pass;
  comment(context, number, phase === "plan" ? planRound(blob) : codeRound());
  return comment(
    context,
    number,
    phase === "plan" ? planPending(3, lock) : codePending(5, HEAD, lock),
  );
}

interface Filing {
  readonly pending: string;
  readonly phase?: string;
  readonly round?: number | string;
  readonly blob: string;
  readonly repo?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly omitBlob?: boolean;
  readonly omitLocked?: boolean;
  readonly reuseOnly?: boolean;
  readonly confirmedAt?: string;
}

function followUp(context: PlanCliContext, number: number, filing: Filing): PlanResult {
  const { pending, phase = "plan", round = phase === "code" ? 5 : 3, blob, repo = TARGET } = filing;
  const file = join(context.scratch, "follow-up.md");
  writeFileSync(file, FINDINGS);
  const run = (...args: ReadonlyArray<string>): PlanResult =>
    filing.env === undefined
      ? context.run(...args)
      : context.runWithEnv({ env: filing.env }, ...args);
  return run(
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
    ...(filing.omitBlob === true ? [] : ["--reviewed-blob", blob]),
    ...(filing.omitLocked === true ? [] : ["--locked"]),
    ...(filing.reuseOnly === true ? ["--reuse-only"] : []),
    ...(filing.confirmedAt === undefined ? [] : ["--confirmed-at", filing.confirmedAt]),
  );
}

const issueCount = (context: PlanCliContext): number => context.loadState().issues.length;

const markerLine = (number: number, pending: string): string =>
  `Pending response: https://github.com/DocksDocks/fixture/issues/${number}#issuecomment-${pending}`;

function pendingComment(context: PlanCliContext, number: number, pending: string) {
  const found = context.issue(number).comments?.find((entry) => String(entry.id) === pending);
  if (found === undefined) throw new Error(`plan #${number} has no comment ${pending}`);
  return found;
}

const reactions = (
  context: PlanCliContext,
  number: number,
  pending: string,
): ReadonlyArray<StubReaction> => pendingComment(context, number, pending).reactions ?? [];

function stubSeconds(state: StubState): number {
  const comments = state.issues.flatMap((issue) => issue.comments ?? []);
  const latest = comments.map((entry) => (Date.parse(entry.createdAt ?? "") - STUB_EPOCH) / 1000);
  return Math.max(state.clock ?? 0, ...latest);
}

function advance(context: PlanCliContext, seconds: number): void {
  context.updateState((state) => {
    state.clock = stubSeconds(state) + seconds;
  });
}

function addIssue(
  context: PlanCliContext,
  issue: { readonly title: string; readonly body: string },
): string {
  let url = "";
  context.updateState((state) => {
    const number = state.nextIssue++;
    const at = new Date(STUB_EPOCH + (stubSeconds(state) + 1) * 1000).toISOString();
    url = `https://github.com/${state.repo.nameWithOwner}/issues/${number}`;
    state.issues.push({
      number,
      ...issue,
      state: "OPEN",
      stateReason: null,
      labels: [],
      url,
      createdAt: at,
      updatedAt: at,
      author: "plan-agent",
    });
  });
  return url;
}

function holdLock(
  context: PlanCliContext,
  number: number,
  pending: string,
  secondsAfterPending = 0,
): void {
  context.updateIssue(number, (entry) => {
    const target = entry.comments?.find((candidate) => String(candidate.id) === pending);
    if (target === undefined) throw new Error(`plan #${number} has no comment ${pending}`);
    const at = new Date(
      Date.parse(target.createdAt ?? "") + secondsAfterPending * 1000,
    ).toISOString();
    target.reactions = [{ id: 900, login: "plan-agent", content: "rocket", created_at: at }];
  });
}

const secondsIso = (time: number): string => new Date(time).toISOString().replace(".000Z", "Z");

function setClock(context: PlanCliContext, time: number): void {
  context.updateState((state) => {
    state.clock = (time - STUB_EPOCH) / 1000;
  });
}

const confirmationText = (pending: string, since: string): string =>
  `comment ${pending}: no issue that plan-agent created since ${since} holds its marker; ask the user to confirm that the earlier session stopped and that no other session works on the plan, then run follow-up with --confirmed-at now; no issue created`;

function confirm(
  context: PlanCliContext,
  number: number,
  filing: Filing,
): { readonly confirmed: string; readonly deadline: string } {
  const recorded = followUp(context, number, { ...filing, confirmedAt: "now" });
  expect(recorded.status).toBe(1);
  const time =
    /^confirmation time (\S+); run follow-up again with --confirmed-at \1 after (\S+); no issue created\n$/.exec(
      recorded.stderr,
    );
  expect(time, recorded.stderr).not.toBeNull();
  const confirmed = time?.[1] ?? "";
  const early = followUp(context, number, { ...filing, confirmedAt: confirmed });
  expect(early.status).toBe(1);
  expect(
    early.stderr.startsWith(
      `comment ${filing.pending}: run follow-up again with --confirmed-at ${confirmed} after `,
    ),
    early.stderr,
  ).toBe(true);
  expect(early.stderr.endsWith(" s from now; no issue created\n"), early.stderr).toBe(true);
  return { confirmed, deadline: time?.[2] ?? "" };
}

const stubClock = (context: PlanCliContext): number =>
  STUB_EPOCH + (context.loadState().clock ?? 0) * 1000;

function expectPermit(result: PlanResult, number: number, pending: string): void {
  expect(result.status, result.stderr).toBe(1);
  expect(result.stderr.startsWith(`no issue matches comment ${pending} at `), result.stderr).toBe(
    true,
  );
  expect(
    result.stderr.endsWith(
      `; file the issue by hand as plan-agent with the line ${markerLine(number, pending)} now, then run follow-up again with --reuse-only; no issue created\n`,
    ),
    result.stderr,
  ).toBe(true);
}

function warningGitPath(context: PlanCliContext): {
  readonly path: string;
  readonly marker: string;
} {
  const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  expect(realGit).not.toBe("");
  const folder = join(context.scratch, ".git", "warning-git");
  const marker = join(folder, "hash-object-ran");
  mkdirSync(folder, { recursive: true });
  const script = join(folder, "git");
  writeFileSync(
    script,
    `#!/bin/sh\nfor arg in "$@"; do\n  if [ "$arg" = hash-object ]; then\n    echo "warning: unable to access attributes" >&2\n    : > '${marker}'\n  fi\ndone\nexec '${realGit}' "$@"\n`,
  );
  chmodSync(script, 0o755);
  return { path: `${folder}${delimiter}${context.env["PATH"] ?? ""}`, marker };
}

function failingHashObjectPath(context: PlanCliContext): string {
  const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  expect(realGit).not.toBe("");
  const folder = join(context.scratch, ".git", "failing-git");
  mkdirSync(folder, { recursive: true });
  const script = join(folder, "git");
  writeFileSync(
    script,
    `#!/bin/sh\nfor arg in "$@"; do\n  if [ "$arg" = hash-object ]; then\n    echo "fatal: hash-object failed" >&2\n    exit 1\n  fi\ndone\nexec '${realGit}' "$@"\n`,
  );
  chmodSync(script, 0o755);
  return `${folder}${delimiter}${context.env["PATH"] ?? ""}`;
}

const stubbedPlan = (context: PlanCliContext, title: string): number =>
  context.stubPlan(body(), title, { labels: ["plan", "plan:drafting"] });

const rocketsOf = (context: PlanCliContext, number: number, pending: string) =>
  reactions(context, number, pending).map((entry) => [entry.login, entry.content]);

describe.skipIf(!PLAN_CLI_HOST_SUPPORTED)("plan follow-up", () => {
  it(
    "files a plan pass",
    () => {
      const context = planCliContext();
      const plan = stubbedPlan(context, "reviewed plan");
      const blob = exportedBlob(context, plan);
      const pending = filed(context, plan, { phase: "plan", blob });
      const planResult = followUp(context, plan, { pending, blob });
      expectSuccess(planResult, "follow-up of a plan pass");
      const planIssue = context.loadState().issues.at(-1);
      expect(planResult.stdout).toBe(`${planIssue?.url}\n`);
      expect(planIssue).toMatchObject({
        title: `Follow-up review findings (#${plan}, plan pass round 3)`,
        body: `${FINDINGS}\n${markerLine(plan, pending)}\n`,
      });
      expect(issueCount(context)).toBe(2);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "files a plan pass when git hash-object succeeds with a warning on stderr",
    () => {
      const context = planCliContext();
      const plan = stubbedPlan(context, "reviewed plan");
      const blob = exportedBlob(context, plan);
      const warningGit = warningGitPath(context);
      const result = followUp(context, plan, {
        pending: filed(context, plan, { phase: "plan", blob }),
        blob,
        env: { PATH: warningGit.path },
      });
      expectSuccess(result, "follow-up with a git warning on stderr");
      expect(existsSync(warningGit.marker), "the warning git ran hash-object").toBe(true);
      expect(result.stdout).toBe(`${context.loadState().issues.at(-1)?.url}\n`);
      expect(issueCount(context)).toBe(2);
    },
    SPAWN_TIMEOUT_MS,
  );

  // One plan per case: the code phase files only one follow-up issue, and a later pass reuses it. A code pass files
  // in any round (contract, Code pass item 4), and each head width files. `%s` prints the whole title, which the plan's
  // test row names.
  it.each([
    ["files a code pass with a reviewed head of 40 hex digits", 5, HEAD],
    ["files a code pass with a reviewed head of 64 hex digits", 5, HEAD_256],
    ["files a code pass of round 1", 1, HEAD],
  ] as const)(
    "%s",
    (_title, round, head) => {
      const context = planCliContext();
      const plan = stubbedPlan(context, "reviewed code");
      comment(context, plan, codeRound(round));
      const codeResult = followUp(context, plan, {
        pending: comment(context, plan, codePending(round, head)),
        phase: "code",
        round,
        blob: "-",
      });
      expectSuccess(
        codeResult,
        `follow-up of a code pass of round ${round}, head of ${head.length}`,
      );
      expect(context.loadState().issues.at(-1)).toMatchObject({
        title: `Follow-up review findings (#${plan}, code pass round ${round})`,
      });
      expect(issueCount(context)).toBe(2);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses a plan pass before round 3 and a malformed round",
    () => {
      const context = planCliContext();
      const plan = stubbedPlan(context, "early plan");
      const blob = exportedBlob(context, plan);
      const early = comment(context, plan, planPending(2));
      // Each row: the phase, the --round value, and the exact refusal. A plan filing needs round 3 or later; a code
      // filing has no round floor, so only the malformed-round check refuses its round 0.
      const cases: ReadonlyArray<readonly ["plan" | "code", string, string]> = [
        ["plan", "2", "invalid --round: 2 (a plan filing pass is round 3 or later)"],
        ["plan", "9007199254740993", "invalid --round: 9007199254740993"],
        // A numeric spelling that is not decimal digits is a malformed round.
        ["plan", "3e0", "invalid --round: 3e0"],
        // An empty value is a missing value.
        ["plan", "", "--round has no value"],
        ["code", "0", "invalid --round: 0"],
      ];
      for (const [phase, round, error] of cases) {
        const reviewedBlob = phase === "plan" ? blob : "-";
        refuse(
          followUp(context, plan, { pending: early, phase, round, blob: reviewedBlob }),
          error,
        );
      }
      expect(issueCount(context)).toBe(1);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses a Code pass item 1 line in the pending header and after it",
    () => {
      // The header takes only Code pass item 4, while the tail scan refuses a Landing line of any item.
      const context = planCliContext();
      const plan = stubbedPlan(context, "item 1 plan");
      const itemOne = `Landing: Code pass item 1, reviewed head ${HEAD}`;
      const cases: ReadonlyArray<readonly [string, string]> = [
        [
          `#### Manager response to round 5\n\n${itemOne}\n\nFollow-up issue: pending\n`,
          "does not start with the pending header of code round 5 (line 3)",
        ],
        [`${codePending()}\n${itemOne}\n`, "holds another pass or pending line (line 10)"],
      ];
      for (const [text, error] of cases) {
        const id = comment(context, plan, text);
        refuse(
          followUp(context, plan, { pending: id, phase: "code", blob: "-" }),
          `comment ${id} ${error}; no issue created`,
        );
      }
      expect(issueCount(context)).toBe(1);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "uses one token on the named host",
    () => {
      const context = planCliContext();
      const plan = stubbedPlan(context, "pinned plan");
      const pending = filed(context, plan, { phase: "code" });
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
        "api graphql",
        "api --hostname",
        "api --hostname",
        "issue create",
      ]);
      expect(calls[0]).toEqual(["auth", "token", "--hostname", "github.com"]);
      for (const call of calls.slice(1, 4))
        expect(call[call.indexOf("--hostname") + 1]).toBe("github.com");
      for (const call of calls.slice(4, 6))
        expect(call.slice(1, 3)).toEqual(["--hostname", "github.com"]);
      expect(calls[6].slice(-2)).toEqual(["--repo", TARGET]);
      expect(tokens?.slice(1)).toEqual([
        ...Array.from({ length: 3 }, () => [
          "api graphql",
          "gho_resolved_once",
          "gho_resolved_once",
        ]),
        ...Array.from({ length: 2 }, () => [
          "api --hostname",
          "gho_resolved_once",
          "gho_resolved_once",
        ]),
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
      const plan = stubbedPlan(context, "handed-off plan");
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
      const plan = stubbedPlan(context, "pending plan");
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
        `comment ${plain} does not start with the pending header of code round 5 (line 5); no issue created`,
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
      const plan = stubbedPlan(context, "phase plan");
      const blob = exportedBlob(context, plan);
      const planResponse = comment(context, plan, planPending());
      const codeResponse = comment(context, plan, codePending());
      refuse(
        followUp(context, plan, { pending: planResponse, phase: "code", round: 3, blob: "-" }),
        `comment ${planResponse} does not start with the pending header of code round 3 (line 3); no issue created`,
      );
      refuse(
        followUp(context, plan, { pending: codeResponse, phase: "plan", round: 5, blob }),
        `comment ${codeResponse} does not start with the pending header of plan round 5 (line 3); no issue created`,
      );
      refuse(
        followUp(context, plan, { pending: planResponse, round: 4, blob }),
        `comment ${planResponse} does not start with the pending header of plan round 4 (line 1); no issue created`,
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
        followUp(context, plan, { pending: planResponse, phase: "landing", blob }),
        "invalid --phase: landing (use plan or code)",
      );
      expect(issueCount(context)).toBe(1);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "requires the pending header and no other pass or pending line",
    () => {
      const context = planCliContext();
      const plan = stubbedPlan(context, "header plan");
      const blob = exportedBlob(context, plan);
      const heading = "#### Manager response to round 3";
      const pass = "Plan pass: item 3, round 3";
      const pendingLine = "Follow-up issue: pending";
      const landing = `Landing: Code pass item 4, reviewed head ${HEAD}`;
      const cases: ReadonlyArray<readonly [string, number]> = [
        [`${heading}\n\n${pendingLine}\n\n${pass}\n`, 3],
        [`${heading}\n${pass}\n\n${pendingLine}\n`, 2],
        [`\n${heading}\n\n${pass}\n\n${pendingLine}\n`, 1],
        [`${heading}\n\n${pass}\n${pendingLine}\n`, 4],
        [`${heading}\n\n${pass}\n\nA note.\n`, 5],
        [`${heading}\n\n${pass}\n\n${pendingLine}\nA note.\n`, 6],
        [`${heading}\n\n  ${pass}\n\n${pendingLine}\n`, 3],
        [`${heading}\n\n- ${pass}\n\n  ${pendingLine}\n`, 3],
        [`${heading}\n\n> - ${pass}\n>\n> ${pendingLine}\n`, 3],
        [`${heading}\n\n<pre>\n${pass}\n\n${pendingLine}\n</pre>\n`, 3],
        [`${heading}\n\nPlan pass: item 3, round 4\n\n${pendingLine}\n`, 3],
        [`${heading}\n\n${pass}\n\n  ${pendingLine}\n`, 5],
        [`${heading}\r\n\r${pass}\n\n${pendingLine}\rA note.\n`, 6],
      ];
      for (const [text, line] of cases) {
        const id = comment(context, plan, text);
        refuse(
          followUp(context, plan, { pending: id, blob }),
          `comment ${id} does not start with the pending header of plan round 3 (line ${line}); no issue created`,
        );
      }
      const codeHeading = "#### Manager response to round 5";
      for (const head of [
        `  ${landing}`,
        landing.slice(0, -1),
        landing.replace(HEAD, HEAD.toUpperCase()),
      ]) {
        const id = comment(context, plan, `${codeHeading}\n\n${head}\n\n${pendingLine}\n`);
        refuse(
          followUp(context, plan, { pending: id, phase: "code", blob: "-" }),
          `comment ${id} does not start with the pending header of code round 5 (line 3); no issue created`,
        );
      }
      for (const [extra, line] of [
        [landing, 10],
        [`   ${pass}`, 10],
        [`A note.\n\n  ${pendingLine}`, 12],
        [`A note.\r${pendingLine}`, 11],
        [`A note.\r\nLanding: Code pass item 4, reviewed head ${HEAD_256}`, 11],
      ] as const) {
        const id = comment(context, plan, `${planPending()}\n${extra}\n`);
        refuse(
          followUp(context, plan, { pending: id, blob }),
          `comment ${id} holds another pass or pending line (line ${line}); no issue created`,
        );
      }
      expect(issueCount(context)).toBe(1);
      comment(context, plan, planRound(blob));
      const free = `${planPending()}\n> A quoted note.\n\n\`\`\`text\nsome code\nLanding: Code pass item 4, reviewed head <sha>\n\`\`\`\n\n<pre>\nraw text\n</pre>\n`;
      expectSuccess(
        followUp(context, plan, { pending: comment(context, plan, free), blob }),
        "header in order with free text",
      );
      expect(issueCount(context)).toBe(2);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses a comment or body changed before the final read",
    () => {
      const context = planCliContext();
      const plan = stubbedPlan(context, "final read plan");
      const pending = filed(context, plan, { phase: "code" });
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
      const plan = stubbedPlan(context, "edited plan");
      const blob = exportedBlob(context, plan);
      const pending = filed(context, plan, { phase: "plan", blob });
      context.updateIssue(plan, (entry) => {
        entry.body = `${entry.body}\nOne more line.\n`;
      });
      const current = exportedBlob(context, plan);
      refuse(
        followUp(context, plan, { pending, blob }),
        `plan #${plan} body is blob ${current}, not the reviewed export ${blob}; no issue created`,
      );
      expect(reactions(context, plan, pending)).toEqual([]);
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
      const plan = stubbedPlan(context, "long plan");
      const blob = exportedBlob(context, plan);
      fill(context, plan, 120);
      const pending = filed(context, plan, { phase: "plan", blob });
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
      const plan = stubbedPlan(context, "moved plan");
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
      const plan = stubbedPlan(context, "unreadable plan");
      const filing = { pending: filed(context, plan, { phase: "code" }), phase: "code", blob: "-" };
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
      const lost = followUp(context, plan, {
        ...filing,
        pending: filed(context, plan, { phase: "code" }),
      });
      expect(lost.status).toBe(3);
      expect(lost.stderr).toBe(`gh issue create failed: HTTP 504: Gateway Timeout: ${UNKNOWN}\n`);
      expect(issueCount(context)).toBe(2);
    },
    SPAWN_TIMEOUT_MS,
  );

  // Each printed text is no issue URL as the URL Standard parser writes it back. The issue exists, so the result is
  // unknown. Each text gets its own plan and deadline.
  it.each([
    { label: "a dot segment", printed: "https://github.com/DocksDocks/../issues/9" },
    {
      label: "a port out of range",
      printed: "https://github.com:99999/DocksDocks/fixture/issues/9",
    },
    { label: "a case change", printed: "https://GitHub.com/DocksDocks/fixture/issues/9" },
    { label: "a query", printed: "https://github.com/DocksDocks/fixture/issues/9?x=1" },
    { label: "a repository page", printed: "https://github.com/DocksDocks/fixture" },
  ])(
    "exits 3 when the create prints no canonical issue URL: $label",
    ({ printed }) => {
      const context = planCliContext();
      const plan = stubbedPlan(context, `printed ${printed}`);
      const filing = { pending: filed(context, plan, { phase: "code" }), phase: "code", blob: "-" };
      const before = issueCount(context);
      context.updateState((state) => {
        state.issueCreatePrintsOnce = printed;
      });
      const result = followUp(context, plan, filing);
      expect(result.status, printed).toBe(3);
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe(`gh issue create printed no issue URL: ${UNKNOWN}\n`);
      expect(issueCount(context)).toBe(before + 1);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "files one issue after an argument refusal and locks the pending comment",
    () => {
      const context = planCliContext();
      const plan = stubbedPlan(context, "argument plan");
      const pending = filed(context, plan, { phase: "code" });
      const filing = { pending, phase: "code", blob: "-" };
      for (const omitted of [{ omitBlob: true }, { omitLocked: true }]) {
        refuse(followUp(context, plan, { ...filing, ...omitted }), REQUIRED);
        expect(issueCount(context)).toBe(1);
        expect(reactions(context, plan, pending)).toEqual([]);
      }
      const result = followUp(context, plan, filing);
      expectSuccess(result, "the corrected follow-up");
      const created = context.loadState().issues.at(-1);
      expect(result.stdout).toBe(`${created?.url}\n`);
      expect(created?.body).toBe(`${FINDINGS}\n${markerLine(plan, pending)}\n`);
      expect(
        reactions(context, plan, pending).map((entry) => [entry.login, entry.content]),
      ).toEqual([["plan-agent", "rocket"]]);
      expect(issueCount(context)).toBe(2);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "reuses the issue of an attempt with an unknown result and creates none",
    () => {
      const context = planCliContext();
      const plan = stubbedPlan(context, "lost create plan");
      const filing = { pending: filed(context, plan, { phase: "code" }), phase: "code", blob: "-" };
      context.updateState((state) => {
        state.issueCreateLostOnce = "HTTP 504: Gateway Timeout";
      });
      const lost = followUp(context, plan, filing);
      expect(lost.status).toBe(3);
      expect(lost.stderr).toBe(`gh issue create failed: HTTP 504: Gateway Timeout: ${UNKNOWN}\n`);
      expect(rocketsOf(context, plan, filing.pending)).toEqual([["plan-agent", "rocket"]]);
      const issue = context.loadState().issues.at(-1);
      const pendingAt = Date.parse(pendingComment(context, plan, filing.pending).createdAt ?? "");
      expect(issue).toMatchObject({
        author: "plan-agent",
        createdAt: new Date(Math.max(stubClock(context), pendingAt + 1000)).toISOString(),
      });
      expect(issueCount(context)).toBe(2);
      const rerun = followUp(context, plan, { ...filing, reuseOnly: true });
      expectSuccess(rerun, "the rerun after exit 3");
      expect(rerun.stdout).toBe(`reused: ${issue?.url}\n`);
      expect(issueCount(context)).toBe(2);

      const failed = { ...filing, pending: filed(context, plan, { phase: "code" }) };
      context.updateState((state) => {
        state.issueCreateErrorOnce = "HTTP 503: Service Unavailable";
      });
      expect(followUp(context, plan, failed).status).toBe(3);
      expect(rocketsOf(context, plan, failed.pending)).toEqual([["plan-agent", "rocket"]]);
      refuse(
        followUp(context, plan, { ...failed, reuseOnly: true }),
        confirmationText(
          failed.pending,
          pendingComment(context, plan, failed.pending).createdAt ?? "",
        ),
      );
      expect(issueCount(context)).toBe(2);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "creates nothing when a receipt binds the pending comment",
    () => {
      const context = planCliContext();
      const plan = stubbedPlan(context, "receipt plan");
      const pending = filed(context, plan, { phase: "code" });
      const url = "https://github.com/DocksDocks/fixture/issues/77";
      const receipt = comment(context, plan, `Follow-up issue: ${url}\nFor: ${pending}\n`);
      comment(context, plan, `Follow-up issue: ${url}\nFor: ${pending}\n`);
      const result = followUp(context, plan, { pending, phase: "code", blob: "-" });
      expectSuccess(result, "follow-up with a receipt");
      expect(result.stdout).toBe(`resolved: ${url} by receipt ${receipt}\n`);
      expect(reactions(context, plan, pending)).toEqual([]);
      expect(issueCount(context)).toBe(1);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses two issues that hold the marker of the pending comment and creates none",
    () => {
      const context = planCliContext();
      const plan = stubbedPlan(context, "two marked plan");
      const pending = filed(context, plan, { phase: "code" });
      const first = addIssue(context, { title: "One", body: `${markerLine(plan, pending)}\n` });
      const second = addIssue(context, { title: "Two", body: `x\n${markerLine(plan, pending)}\n` });
      const since = pendingComment(context, plan, pending).createdAt ?? "";
      const numbers = [first, second].map((url) => `#${url.split("/").at(-1)}`).join(", ");
      refuse(
        followUp(context, plan, { pending, phase: "code", blob: "-" }),
        `issues ${numbers} that plan-agent created since ${since} match comment ${pending}; no issue created`,
      );
      expect(issueCount(context)).toBe(3);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "recovers an older pending comment in a new session, and a second recovery creates no duplicate",
    () => {
      const context = planCliContext();
      const plan = stubbedPlan(context, "older plan");
      const pending = filed(context, plan, { phase: "code", lock: false });
      const filing = { pending, phase: "code", blob: "-" };
      const before = pendingComment(context, plan, pending);
      addIssue(context, { title: "Another plan", body: "Unrelated.\n" });
      refuse(followUp(context, plan, filing), confirmationText(pending, before.createdAt ?? ""));
      expect(reactions(context, plan, pending)).toEqual([]);
      const { confirmed } = confirm(context, plan, filing);
      advance(context, TEN_MINUTES_S);
      expectPermit(followUp(context, plan, { ...filing, confirmedAt: confirmed }), plan, pending);
      expect(issueCount(context)).toBe(2);
      const url = addIssue(context, {
        title: "Filed by hand",
        body: `${FINDINGS}\n${markerLine(plan, pending)}\n`,
      });
      for (const run of ["second", "third"]) {
        const reused = followUp(context, plan, filing);
        expectSuccess(reused, `the ${run} recovery`);
        expect(reused.stdout).toBe(`reused: ${url}\n`);
      }
      expect(issueCount(context)).toBe(3);
      const receipt = comment(context, plan, `Follow-up issue: ${url}\nFor: ${pending}\n`);
      const resolved = followUp(context, plan, filing);
      expectSuccess(resolved, "the recovery after the receipt");
      expect(resolved.stdout).toBe(`resolved: ${url} by receipt ${receipt}\n`);
      const after = pendingComment(context, plan, pending);
      expect([after.body, after.lastEditedAt ?? null, after.reactions ?? []]).toEqual([
        before.body,
        null,
        [],
      ]);
      expect(issueCount(context)).toBe(3);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "reuses only the marked issue created after the pending comment, not an older issue or a pull request",
    () => {
      const context = planCliContext();
      const plan = stubbedPlan(context, "eligible issue plan");
      const pending = filed(context, plan, { phase: "code" });
      const marked = { title: "Marked", body: `${markerLine(plan, pending)}\n` };
      const older = Number(addIssue(context, marked).split("/").at(-1));
      const pullRequest = Number(addIssue(context, marked).split("/").at(-1));
      const eligible = addIssue(context, marked);
      const pendingAt = Date.parse(pendingComment(context, plan, pending).createdAt ?? "");
      context.updateIssue(older, (entry) => {
        entry.createdAt = new Date(pendingAt - 60_000).toISOString();
      });
      context.updateIssue(pullRequest, (entry) => {
        entry.pullRequest = true;
      });
      const result = followUp(context, plan, { pending, phase: "code", blob: "-" });
      expectSuccess(result, "follow-up with an older issue and a pull request");
      expect(result.stdout).toBe(`reused: ${eligible}\n`);
      expect(issueCount(context)).toBe(4);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "reuses the issue that an older helper filed for an older pending comment",
    () => {
      const context = planCliContext();
      const plan = stubbedPlan(context, "older helper plan");
      const pending = filed(context, plan, { phase: "code", lock: false });
      const url = addIssue(context, {
        title: `Follow-up review findings (#${plan}, code pass round 5)`,
        body: FINDINGS,
      });
      const result = followUp(context, plan, { pending, phase: "code", blob: "-" });
      expectSuccess(result, "follow-up of an older pending comment");
      expect(result.stdout).toBe(`reused: ${url}\n`);
      expect(issueCount(context)).toBe(2);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "reuses the issue of an older plan-pass pending comment with its reviewed export blob",
    () => {
      const context = planCliContext();
      const plan = stubbedPlan(context, "older plan pass");
      const blob = exportedBlob(context, plan);
      const pending = filed(context, plan, { phase: "plan", blob, lock: false });
      context.updateIssue(plan, (entry) => {
        entry.body = `${entry.body}\nA later edit.\n`;
      });
      const url = addIssue(context, {
        title: `Follow-up review findings (#${plan}, plan pass round 3)`,
        body: FINDINGS,
      });
      const other = "f".repeat(40);
      refuse(
        followUp(context, plan, { pending, blob: other }),
        `plan review round 3 reviewed round 3 blob ${blob}, not round 3 blob ${other}; no issue created`,
      );
      expect(reactions(context, plan, pending)).toEqual([]);
      expect(issueCount(context)).toBe(2);
      const result = followUp(context, plan, { pending, blob });
      expectSuccess(result, "follow-up of an older plan pass");
      expect(result.stdout).toBe(`reused: ${url}\n`);
      expect(issueCount(context)).toBe(2);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "permits a manual filing for an earlier lock only after the confirmation, 10 minutes, and a list with no match",
    () => {
      const cases = [
        { label: "a lock after the confirmation", lockS: 300, confirmAfterS: 0, late: false },
        { label: "a confirmation after the lock", lockS: 30, confirmAfterS: 120, late: false },
        {
          label: "an issue that appears before the time read",
          lockS: 30,
          confirmAfterS: 120,
          late: true,
        },
      ] as const;
      for (const row of cases) {
        const context = planCliContext();
        const plan = stubbedPlan(context, `held lock plan: ${row.label}`);
        const pending = filed(context, plan, { phase: "code" });
        const since = pendingComment(context, plan, pending).createdAt ?? "";
        const pendingAt = Date.parse(since);
        holdLock(context, plan, pending, row.lockS);
        const filing = { pending, phase: "code", blob: "-" };
        refuse(followUp(context, plan, filing), confirmationText(pending, since));
        advance(context, row.confirmAfterS);
        const confirmedAt = stubClock(context);
        const { confirmed, deadline } = confirm(context, plan, filing);
        const until = Math.max(confirmedAt, pendingAt + row.lockS * 1000) + TEN_MINUTES_S * 1000;
        expect([confirmed, deadline], row.label).toEqual([
          secondsIso(confirmedAt),
          secondsIso(until),
        ]);
        setClock(context, until - 1000);
        refuse(
          followUp(context, plan, { ...filing, confirmedAt: confirmed }),
          `comment ${pending}: run follow-up again with --confirmed-at ${confirmed} after ${secondsIso(until)}, 1 s from now; no issue created`,
        );
        setClock(context, until);
        if (row.late)
          context.updateState((state) => {
            state.issueBeforeTimeReadOnce = {
              title: "Filed late",
              body: `${FINDINGS}\n${markerLine(plan, pending)}\n`,
            };
          });
        const result = followUp(context, plan, { ...filing, confirmedAt: confirmed });
        if (row.late) {
          expectSuccess(result, row.label);
          expect(result.stdout).toBe(`reused: ${context.loadState().issues.at(-1)?.url}\n`);
        } else expectPermit(result, plan, pending);
        expect(reactions(context, plan, pending).map((entry) => entry.id)).toEqual([900]);
        expect(issueCount(context), row.label).toBe(row.late ? 2 : 1);
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it.each([
    { label: "a resolved filing", held: false },
    { label: "an earlier lock", held: true },
  ])(
    "resolves or waits on an earlier plan filing after a body edit: $label",
    ({ held }) => {
      const context = planCliContext();
      const plan = stubbedPlan(context, "edited filing plan");
      const blob = exportedBlob(context, plan);
      const pending = filed(context, plan, { phase: "plan", blob });
      const receipt = held
        ? undefined
        : comment(context, plan, `Follow-up issue: ${ISSUE_77}\nFor: ${pending}\n`);
      if (held) holdLock(context, plan, pending);
      context.updateIssue(plan, (entry) => {
        entry.body = `${entry.body}\nOne more line.\n`;
      });
      const result = followUp(context, plan, { pending, blob });
      if (receipt === undefined)
        refuse(
          result,
          confirmationText(pending, pendingComment(context, plan, pending).createdAt ?? ""),
        );
      else {
        expectSuccess(result, "follow-up of a resolved filing after a body edit");
        expect(result.stdout).toBe(`resolved: ${ISSUE_77} by receipt ${receipt}\n`);
      }
      expect(reactions(context, plan, pending).map((entry) => entry.id)).toEqual(held ? [900] : []);
      expect(issueCount(context)).toBe(1);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses an incomplete timeline entry before its lock",
    () => {
      const cases = [
        { label: "a pending comment time", entry: "pending" },
        { label: "a first review time", entry: "review" },
        { label: "an assignment time", entry: "assigned" },
        { label: "an unassignment date", entry: "unassigned" },
        { label: "a receipt body", entry: "receipt" },
      ] as const;
      for (const row of cases) {
        const context = planCliContext();
        const plan = stubbedPlan(context, `incomplete timeline plan: ${row.label}`);
        const pending = filed(context, plan, { phase: "code" });
        const review = String(context.issue(plan).comments?.at(-2)?.id);
        const receipt =
          row.entry === "receipt"
            ? comment(context, plan, `Follow-up issue: ${ISSUE_77}\nFor: ${pending}\n`)
            : "";
        context.updateIssue(plan, (entry) => {
          const timed = entry.comments?.find(
            (candidate) => String(candidate.id) === (row.entry === "review" ? review : pending),
          );
          if (timed !== undefined && (row.entry === "pending" || row.entry === "review"))
            timed.createdAt = "2026-08-20T20:00:99Z";
          if (row.entry === "assigned")
            entry.trustEvents = [{ __typename: "AssignedEvent", createdAt: "" }];
          if (row.entry === "unassigned")
            entry.trustEvents = [{ __typename: "UnassignedEvent", createdAt: "2026-12-16" }];
        });
        if (row.entry === "receipt")
          context.updateState((state) => {
            state.trustReadOmitsBodyOf = Number(receipt);
          });
        const held = {
          pending: `comment ${pending} with no string body or calendar-time createdAt`,
          review: `comment ${review} with no string body or calendar-time createdAt`,
          assigned: "an AssignedEvent with no calendar-time createdAt",
          unassigned: "an UnassignedEvent with no calendar-time createdAt",
          receipt: `comment ${receipt} with no string body or calendar-time createdAt`,
        }[row.entry];
        refuse(
          followUp(context, plan, { pending, phase: "code", blob: "-" }),
          `the filing read holds ${held}; no issue created`,
        );
        expect(reactions(context, plan, pending), row.label).toEqual([]);
        expect(issueCount(context), row.label).toBe(1);
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "reuses a plan-pass issue in a reuse-only run when git hash-object fails",
    () => {
      const context = planCliContext();
      const plan = stubbedPlan(context, "hashless plan");
      const blob = exportedBlob(context, plan);
      const pending = filed(context, plan, { phase: "plan", blob });
      context.updateState((state) => {
        state.issueCreateLostOnce = "HTTP 504: Gateway Timeout";
      });
      expect(followUp(context, plan, { pending, blob }).status).toBe(3);
      const issue = context.loadState().issues.at(-1);
      const result = followUp(context, plan, {
        pending,
        blob,
        reuseOnly: true,
        env: { PATH: failingHashObjectPath(context) },
      });
      expectSuccess(result, "the reuse-only rerun with a failing git hash-object");
      expect(result.stdout).toBe(`reused: ${issue?.url}\n`);
      expect(issueCount(context)).toBe(2);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses a confirmation when the time read of GitHub has no Date header",
    () => {
      const context = planCliContext();
      const plan = stubbedPlan(context, "dateless plan");
      const pending = filed(context, plan, { phase: "code" });
      holdLock(context, plan, pending);
      context.updateState((state) => {
        state.timeReadOmitsDateOnce = true;
      });
      refuse(
        followUp(context, plan, { pending, phase: "code", blob: "-", confirmedAt: "now" }),
        "cannot read the time of GitHub: the response has no Date header; no issue created",
      );
      expect(reactions(context, plan, pending).map((entry) => entry.id)).toEqual([900]);
      expect(issueCount(context)).toBe(1);
    },
    SPAWN_TIMEOUT_MS,
  );

  it.each([
    { label: "a fresh lock", held: false },
    { label: "an earlier lock", held: true },
  ])(
    "refuses a --confirmed-at that names no calendar time: $label",
    ({ held }) => {
      const context = planCliContext();
      const plan = stubbedPlan(context, "calendar plan");
      const pending = filed(context, plan, { phase: "code" });
      if (held) holdLock(context, plan, pending);
      const before = reactions(context, plan, pending);
      for (const confirmedAt of [
        "2026-99-99T99:99:99Z",
        "2026-02-30T12:00:00Z",
        "2026-12-16T24:00:00Z",
      ]) {
        refuse(
          followUp(context, plan, { pending, phase: "code", blob: "-", confirmedAt }),
          `invalid --confirmed-at: ${confirmedAt} (use now or a time such as 2026-12-16T12:00:00Z)`,
        );
        expect(reactions(context, plan, pending)).toEqual(before);
        expect(issueCount(context), confirmedAt).toBe(1);
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it.each([
    {
      label: "a receipt without its For line",
      receipts: () => [`Follow-up issue: ${ISSUE_77}\n`],
      error: (pending: string, ids: ReadonlyArray<string>) =>
        `the receipt ${ids[0]} of the pending response ${pending} is not exactly its Follow-up issue line and the line For: ${pending}; no issue created`,
    },
    {
      label: "a receipt for another pending comment",
      receipts: () => [`Follow-up issue: ${ISSUE_77}\nFor: 1\n`],
      error: (pending: string, ids: ReadonlyArray<string>) =>
        `the receipt ${ids[0]} of the pending response ${pending} is not exactly its Follow-up issue line and the line For: ${pending}; no issue created`,
    },
    {
      label: "receipts for two issues",
      receipts: (pending: string) => [
        `Follow-up issue: ${ISSUE_77}\nFor: ${pending}\n`,
        `Follow-up issue: ${ISSUE_77.replace("77", "78")}\nFor: ${pending}\n`,
      ],
      error: (pending: string) =>
        `the pending response ${pending} has receipts for 2 follow-up issues; no issue created`,
    },
  ])(
    "refuses a malformed or conflicting receipt and creates nothing: $label",
    ({ receipts, error }) => {
      const context = planCliContext();
      const plan = stubbedPlan(context, "receipt check plan");
      const pending = filed(context, plan, { phase: "code" });
      const ids = receipts(pending).map((text) => comment(context, plan, text));
      refuse(followUp(context, plan, { pending, phase: "code", blob: "-" }), error(pending, ids));
      expect(reactions(context, plan, pending)).toEqual([]);
      expect(issueCount(context)).toBe(1);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses when the lock reaction fails and files on the next run",
    () => {
      const context = planCliContext();
      const plan = stubbedPlan(context, "reaction failure plan");
      const filing = { pending: filed(context, plan, { phase: "code" }), phase: "code", blob: "-" };
      context.updateState((state) => {
        state.reactionErrorOnce = "HTTP 502: Bad Gateway";
      });
      refuse(
        followUp(context, plan, filing),
        `could not lock comment ${filing.pending}: HTTP 502: Bad Gateway; no issue created`,
      );
      expect(reactions(context, plan, filing.pending)).toEqual([]);
      expect(issueCount(context)).toBe(1);
      expectSuccess(followUp(context, plan, filing), "the corrected attempt");
      expect(reactions(context, plan, filing.pending)).toHaveLength(1);
      expect(issueCount(context)).toBe(2);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "creates nothing after a removed lock in a reuse-only or confirmation run",
    () => {
      const listFailure =
        "cannot list the issues of plan-agent: HTTP 502: Bad Gateway; no issue created";
      const cases = [
        { label: "--reuse-only", reuseOnly: true, listError: false, confirmed: "none" },
        { label: "a failed list", reuseOnly: true, listError: true, confirmed: "none" },
        { label: "--confirmed-at now", reuseOnly: false, listError: false, confirmed: "now" },
        {
          label: "--confirmed-at before the new lock",
          reuseOnly: false,
          listError: false,
          confirmed: "pending",
        },
      ] as const;
      for (const row of cases) {
        const context = planCliContext();
        const plan = stubbedPlan(context, `removed lock plan: ${row.label}`);
        const pending = filed(context, plan, { phase: "code" });
        const filing = { pending, phase: "code", blob: "-" };
        const since = pendingComment(context, plan, pending).createdAt ?? "";
        context.updateState((state) => {
          state.issueCreateErrorOnce = "HTTP 503: Service Unavailable";
        });
        expect(followUp(context, plan, filing).status, row.label).toBe(3);
        expect(rocketsOf(context, plan, pending), row.label).toEqual([["plan-agent", "rocket"]]);
        context.updateIssue(plan, (entry) => {
          const target = entry.comments?.find((candidate) => String(candidate.id) === pending);
          if (target !== undefined) target.reactions = [];
        });
        advance(context, TEN_MINUTES_S + 300);
        const lockAt = stubClock(context);
        if (row.listError)
          context.updateState((state) => {
            state.issueListErrorOnce = "HTTP 502: Bad Gateway";
          });
        const confirmedAt = {
          none: undefined,
          now: "now",
          pending: secondsIso(Date.parse(since)),
        }[row.confirmed];
        const result = followUp(context, plan, {
          ...filing,
          reuseOnly: row.reuseOnly,
          ...(confirmedAt === undefined ? {} : { confirmedAt }),
        });
        const deadline = secondsIso(lockAt + TEN_MINUTES_S * 1000);
        const expected = {
          none: row.listError ? listFailure : confirmationText(pending, since),
          now: `confirmation time ${secondsIso(lockAt)}; run follow-up again with --confirmed-at ${secondsIso(lockAt)} after ${deadline}; no issue created`,
          pending: `comment ${pending}: run follow-up again with --confirmed-at ${confirmedAt} after ${deadline}, ${TEN_MINUTES_S} s from now; no issue created`,
        }[row.confirmed];
        refuse(result, expected);
        const kept = reactions(context, plan, pending);
        expect(
          kept.map((entry) => [entry.login, entry.content, entry.created_at]),
          row.label,
        ).toEqual([["plan-agent", "rocket", new Date(lockAt).toISOString()]]);
        expect(issueCount(context), row.label).toBe(1);
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses a lock reaction of another status, content, or actor",
    () => {
      const actor = "GitHub returned a reaction that is not the rocket of plan-agent";
      const cases = [
        { answered: { status: "202 Accepted" }, reason: "GitHub answered HTTP 202" },
        { answered: { content: "heart" }, reason: actor },
        { answered: { login: "other-agent" }, reason: actor },
        { answered: { login: null }, reason: actor },
        { answered: { createdAt: "2026-12-16" }, reason: "GitHub returned a malformed reaction" },
      ];
      for (const { answered, reason } of cases) {
        const context = planCliContext();
        const plan = stubbedPlan(context, `reaction answer plan: ${JSON.stringify(answered)}`);
        const pending = filed(context, plan, { phase: "code" });
        context.updateState((state) => {
          state.reactionBodyOnce = answered;
        });
        refuse(
          followUp(context, plan, { pending, phase: "code", blob: "-" }),
          `could not lock comment ${pending}: ${reason}; no issue created`,
        );
        expect(
          reactions(context, plan, pending).map((entry) => [entry.login, entry.content]),
        ).toEqual([["plan-agent", "rocket"]]);
        expect(issueCount(context)).toBe(1);
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it.each([
    { label: "a lower-case rerun", first: TARGET, rerun: TARGET.toLowerCase() },
    { label: "a lower-case create", first: TARGET.toLowerCase(), rerun: TARGET },
  ])(
    "reuses the issue of a lost create when the rerun spells the repository in another case: $label",
    ({ first, rerun }) => {
      const context = planCliContext();
      const plan = stubbedPlan(context, "repository case plan");
      const pending = filed(context, plan, { phase: "code" });
      context.updateState((state) => {
        state.issueCreateLostOnce = "HTTP 504: Gateway Timeout";
      });
      expect(
        followUp(context, plan, { pending, phase: "code", blob: "-", repo: first }).status,
      ).toBe(3);
      expect(rocketsOf(context, plan, pending)).toEqual([["plan-agent", "rocket"]]);
      const issue = context.loadState().issues.at(-1);
      expect(issue?.body).toBe(`${FINDINGS}\n${markerLine(plan, pending)}\n`);
      const result = followUp(context, plan, {
        pending,
        phase: "code",
        blob: "-",
        repo: rerun,
        reuseOnly: true,
      });
      expectSuccess(result, "the rerun in another case");
      expect(result.stdout).toBe(`reused: ${issue?.url}\n`);
      expect(issueCount(context)).toBe(2);
    },
    SPAWN_TIMEOUT_MS,
  );

  it.each([
    { label: "a query", url: (issue: string) => `${issue}?x=1` },
    { label: "another number", url: (issue: string) => issue.replace(/\d+$/, "9") },
    {
      label: "another repository",
      url: (issue: string) => issue.replace("DocksDocks/fixture", "DocksDocks/other"),
    },
  ])(
    "refuses a marked issue whose URL is not its canonical URL: $label",
    ({ url }) => {
      const context = planCliContext();
      const plan = stubbedPlan(context, "issue url plan");
      const pending = filed(context, plan, { phase: "code" });
      const canonical = addIssue(context, {
        title: "Marked",
        body: `${markerLine(plan, pending)}\n`,
      });
      const number = Number(canonical.split("/").at(-1));
      context.updateIssue(number, (entry) => {
        entry.url = url(canonical);
      });
      refuse(
        followUp(context, plan, { pending, phase: "code", blob: "-" }),
        `issue #${number} matches comment ${pending}, but GitHub lists it as ${url(canonical)}, not ${canonical}; no issue created`,
      );
      expect(issueCount(context)).toBe(2);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "lets one of two competing recoveries create and gives the other only the reuse line",
    () => {
      const context = planCliContext();
      const plan = stubbedPlan(context, "competing plan");
      const filing = { pending: filed(context, plan, { phase: "code" }), phase: "code", blob: "-" };
      const first = followUp(context, plan, filing);
      expectSuccess(first, "the recovery that gets the lock");
      const issue = context.loadState().issues.at(-1);
      expect(first.stdout).toBe(`${issue?.url}\n`);
      const second = followUp(context, plan, filing);
      expectSuccess(second, "the competing recovery");
      expect(second.stdout).toBe(`reused: ${issue?.url}\n`);

      const held = { ...filing, pending: filed(context, plan, { phase: "code" }) };
      holdLock(context, plan, held.pending);
      const waiting = followUp(context, plan, held);
      expect(waiting.status).toBe(1);
      expect(waiting.stdout).toBe("");
      expect(issueCount(context)).toBe(2);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "reuses a marked issue created in the second of the pending comment",
    () => {
      const context = planCliContext();
      const plan = stubbedPlan(context, "same second plan");
      const pending = filed(context, plan, { phase: "code" });
      const at = pendingComment(context, plan, pending).createdAt ?? "";
      const url = addIssue(context, {
        title: "Same second",
        body: `${markerLine(plan, pending)}\n`,
      });
      context.updateIssue(Number(url.split("/").at(-1)), (entry) => {
        entry.createdAt = at;
        entry.updatedAt = at;
      });
      const result = followUp(context, plan, { pending, phase: "code", blob: "-" });
      expectSuccess(result, "follow-up with a same-second issue");
      expect(result.stdout).toBe(`reused: ${url}\n`);
      expect(issueCount(context)).toBe(2);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses a pending comment whose round is not the latest passing review or that no review precedes",
    () => {
      const context = planCliContext();
      const plan = stubbedPlan(context, "stale round plan");
      const pending = filed(context, plan, { phase: "code" });
      comment(context, plan, codeRound(6));
      refuse(
        followUp(context, plan, { pending, phase: "code", blob: "-" }),
        "the latest code review is round 6, not round 5; no issue created",
      );
      const other = stubbedPlan(context, "failed round plan");
      comment(context, other, codeRound(5, "fixes-required"));
      const failed = comment(context, other, codePending());
      refuse(
        followUp(context, other, { pending: failed, phase: "code", blob: "-" }),
        "the code review of round 5 reads fixes-required, not pass; no issue created",
      );
      const early = stubbedPlan(context, "early pending plan");
      const before = comment(context, early, codePending());
      const filing = { pending: before, phase: "code", blob: "-" };
      refuse(
        followUp(context, early, filing),
        `plan #${early} has no code review; no issue created`,
      );
      comment(context, early, codeRound());
      refuse(
        followUp(context, early, filing),
        `comment ${before} does not follow the code review of round 5; no issue created`,
      );
      expect(reactions(context, early, before)).toEqual([]);
      expect(issueCount(context)).toBe(3);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "removes its own lock when the issue list fails after it",
    () => {
      const badGateway = "HTTP 502: Bad Gateway";
      const failed = { list: { issueListErrorOnce: badGateway }, reason: badGateway };
      const cases = [
        { label: "a fresh lock", held: false, releaseError: undefined, ...failed },
        { label: "an earlier lock", held: true, releaseError: undefined, ...failed },
        {
          label: "a failed release",
          held: false,
          releaseError: "HTTP 500: Internal Server Error",
          ...failed,
        },
        {
          label: "a malformed list",
          held: false,
          releaseError: undefined,
          list: { issueListPrintsOnce: '[[{"number":"1"}]]' },
          reason: "GitHub returned a malformed issue list",
        },
        {
          label: "a list with no page",
          held: false,
          releaseError: undefined,
          list: { issueListPrintsOnce: "[]" },
          reason: "gh printed no page of the issue list",
        },
      ] as const;
      for (const row of cases) {
        const context = planCliContext();
        const plan = stubbedPlan(context, `list failure plan: ${row.label}`);
        const pending = filed(context, plan, { phase: "code" });
        const filing = { pending, phase: "code", blob: "-" };
        if (row.held) holdLock(context, plan, pending);
        context.updateState((state) => {
          Object.assign(state, row.list);
          if (row.releaseError !== undefined) state.reactionDeleteErrorOnce = row.releaseError;
        });
        const listFailure = `cannot list the issues of plan-agent: ${row.reason}; no issue created`;
        const result = followUp(context, plan, filing);
        const kept = reactions(context, plan, pending);
        refuse(
          result,
          row.releaseError === undefined
            ? listFailure
            : `the lock reaction ${kept[0]?.id} on comment ${pending} may remain: its release failed (${row.releaseError}); ${listFailure}`,
        );
        expect(kept, row.label).toHaveLength(row.held || row.releaseError !== undefined ? 1 : 0);
        if (row.held) expect(kept[0]?.id).toBe(900);
        expect(issueCount(context)).toBe(1);
        const next = followUp(context, plan, filing);
        if (kept.length === 0) {
          expectSuccess(next, "the next run");
          expect(issueCount(context)).toBe(2);
        } else {
          refuse(
            next,
            confirmationText(pending, pendingComment(context, plan, pending).createdAt ?? ""),
          );
          expect(issueCount(context)).toBe(1);
        }
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses a directory or oversized --body-file before acquiring the lock",
    () => {
      const context = planCliContext();
      const plan = stubbedPlan(context, "body-file bounds plan");
      const pending = filed(context, plan, { phase: "code" });
      const dirPath = join(context.scratch, "body-dir");
      mkdirSync(dirPath);
      const bigPath = join(context.scratch, "body-big.md");
      writeFileSync(bigPath, "x".repeat(262_145));
      const runWithBodyFile = (bodyFile: string) =>
        context.run(
          "follow-up",
          String(plan),
          "--repo",
          TARGET,
          "--pending",
          pending,
          "--phase",
          "code",
          "--round",
          "5",
          "--title",
          `Follow-up review findings (#${plan}, code pass round 5)`,
          "--body-file",
          bodyFile,
          "--reviewed-blob",
          "-",
          "--locked",
        );
      refuse(runWithBodyFile(dirPath), `${dirPath} is not a regular file; no issue created`);
      refuse(
        runWithBodyFile(bigPath),
        `${bigPath} holds 262145 bytes, more than 262144; no issue created`,
      );
      expect(reactions(context, plan, pending)).toEqual([]);
      expect(issueCount(context)).toBe(1);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "resolves a non-UTF-8 --body-file path through argumentBytes",
    async () => {
      const context = planCliContext();
      const plan = stubbedPlan(context, "raw body-file plan");
      const pending = filed(context, plan, { phase: "code" });
      const fakeProc = join(context.scratch, "fake-proc");
      mkdirSync(join(fakeProc, "self"), { recursive: true });
      const rawBodyBytes = Buffer.concat([
        Buffer.from(`${context.scratch}/body-`, "utf8"),
        Buffer.from([0xff]),
        Buffer.from(".md", "utf8"),
      ]);
      const displayPath = `${context.scratch}/body-\uFFFD.md`;
      const flags = [
        "--repo",
        TARGET,
        "--pending",
        pending,
        "--phase",
        "code",
        "--round",
        "5",
        "--title",
        `Follow-up review findings (#${plan}, code pass round 5)`,
        "--body-file",
        displayPath,
        "--reviewed-blob",
        "-",
        "--locked",
      ];
      const cmdlineParts = [
        Buffer.from("docks-kit"),
        Buffer.from("plan"),
        Buffer.from("follow-up"),
        Buffer.from(String(plan)),
        ...flags.map((flag) => (flag === displayPath ? rawBodyBytes : Buffer.from(flag, "utf8"))),
      ];
      writeFileSync(
        join(fakeProc, "self", "cmdline"),
        Buffer.concat(cmdlineParts.flatMap((part) => [part, Buffer.from([0])])),
      );
      vi.stubEnv("PLAN_CLI_PROC_ROOT", fakeProc);
      vi.stubEnv("PATH", context.env["PATH"] ?? "");
      vi.stubEnv("GH_STUB_STATE", context.env["GH_STUB_STATE"] ?? "");
      onTestFinished(() => {
        vi.unstubAllEnvs();
      });

      let readTarget: Buffer | undefined;
      const out: Array<string> = [];
      const files = Layer.succeed(
        PlanFiles,
        PlanFiles.of({
          ...PlanFiles.direct,
          readBounded: (target, limit) => {
            if (Buffer.isBuffer(target)) readTarget = target;
            expect(limit).toBe(262_144);
            return Effect.succeed({ kind: "ok", bytes: Buffer.from(FINDINGS, "utf8") });
          },
        }),
      );
      const layer = Layer.mergeAll(PlanProcess.layer, files, PlanWaits.layer, PlanRepository.layer);
      await Effect.runPromise(
        fileFollowUp([String(plan), ...flags]).pipe(
          Effect.provide(layer),
          Effect.provideService(PlanOutput, {
            writeOut: (chunk) => {
              out.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
            },
            writeError: () => {},
          }),
        ),
      );
      expect(readTarget).toEqual(rawBodyBytes);
      expect(out.join("")).toMatch(/^https:\/\/github\.com\/DocksDocks\/fixture\/issues\/\d+\n$/);
    },
    SPAWN_TIMEOUT_MS,
  );
});
