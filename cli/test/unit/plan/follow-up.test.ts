import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";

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
const HEAD_256 = `${HEAD}89abcdef01234567abcdef01`;
const UNKNOWN = "the create result is unknown; do not retry";

// The pass response of a plan pass that files (Plan pass item 3) and of a code pass that files (Code pass item 4): the
// pending header (D20), then free text.
const planPending = (round = 3): string =>
  `#### Manager response to round ${round}\n\nPlan pass: item 3, round ${round}\n\nFollow-up issue: pending\n\n- [LOW] research_gap - Research - LOW\n`;
const codePending = (round = 5, head = HEAD): string =>
  `#### Manager response to round ${round}\n\nLanding: Code pass item 4, reviewed head ${head}\n\nFollow-up issue: pending\n\n- [LOW] Bug - src/parser.mjs:4 - LOW\n`;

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
  readonly env?: NodeJS.ProcessEnv;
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
    "--reviewed-blob",
    blob,
  );
}

const issueCount = (context: PlanCliContext): number => context.loadState().issues.length;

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

describe.skipIf(!PLAN_CLI_HOST_SUPPORTED)("plan follow-up", () => {
  it(
    "files a plan pass",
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
      expect(issueCount(context)).toBe(2);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "files a plan pass when git hash-object succeeds with a warning on stderr",
    () => {
      const context = planCliContext();
      const plan = context.createPlan("reviewed plan");
      const blob = exportedBlob(context, plan);
      const warningGit = warningGitPath(context);
      const result = followUp(context, plan, {
        pending: comment(context, plan, planPending()),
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
      const plan = context.createPlan("reviewed code");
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
      const plan = context.createPlan("early plan");
      const blob = exportedBlob(context, plan);
      const early = comment(context, plan, planPending(2));
      // Each row: the phase, the --round value, and the exact refusal. A plan filing needs round 3 or later; a code
      // filing has no round floor, so only the malformed-round check refuses its round 0.
      const cases: ReadonlyArray<readonly ["plan" | "code", string, string]> = [
        ["plan", "2", "invalid --round: 2 (a plan filing pass is round 3 or later)"],
        ["plan", "9007199254740993", "invalid --round: 9007199254740993"],
        // A numeric spelling that is not decimal digits is a malformed round.
        ["plan", "3e0", "invalid --round: 3e0"],
        // An empty value is a malformed round, not a missing option.
        ["plan", "", "invalid --round: "],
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
      const plan = context.createPlan("item 1 plan");
      const itemOne = `Landing: Code pass item 1, reviewed head ${HEAD}`;
      const cases: ReadonlyArray<readonly [string, string]> = [
        [
          `#### Manager response to round 5\n\n${itemOne}\n\nFollow-up issue: pending\n`,
          "does not start with the pending header of code round 5 (line 3)",
        ],
        [`${codePending()}\n${itemOne}\n`, "holds another pass or pending line (line 9)"],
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
      const plan = context.createPlan("phase plan");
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
      const plan = context.createPlan("header plan");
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
        [landing, 9],
        [`   ${pass}`, 9],
        [`A note.\n\n  ${pendingLine}`, 11],
        [`A note.\r${pendingLine}`, 10],
        [`A note.\r\nLanding: Code pass item 4, reviewed head ${HEAD_256}`, 10],
      ] as const) {
        const id = comment(context, plan, `${planPending()}\n${extra}\n`);
        refuse(
          followUp(context, plan, { pending: id, blob }),
          `comment ${id} holds another pass or pending line (line ${line}); no issue created`,
        );
      }
      expect(issueCount(context)).toBe(1);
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
      const plan = context.createPlan(`printed ${printed}`);
      const filing = { pending: comment(context, plan, codePending()), phase: "code", blob: "-" };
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
});
