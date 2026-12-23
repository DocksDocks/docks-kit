import { describe, expect, it } from "vitest";

import { completesPlanPass, goalClosures, strictPlan } from "../../../src/plan/dispositions";
import {
  delegationLinesRemovedOnly,
  findingListChange,
  holdsFindingList,
  plannedWorkChanges,
  postPassAdvice,
  type ReplayReading,
} from "../../../src/plan/planChanges";
import { normalizePlan, parsePlan } from "../../../src/plan/records";
import {
  type CommentSource,
  PLAN_PASS_FIELD,
  type ReviewKind,
  type Verdict,
  completionResponse,
  decidingRecord,
  decisionLines,
  parseReviewComment,
  ratedPlanFinding,
  reviewedHead,
} from "../../../src/plan/reviews";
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

// Edits after a plan pass (contract, Phases and review comments): the advice lines of `plan edit`.
const PLAN_PASS = "### Plan review round 1\n\nPlan-review: pass\n\nNone.";
const passResponse = (round: number, item = 1): string =>
  `#### Manager response to round ${round}\n\nPlan pass: item ${item}, round ${round}`;
const FIX_PARSER_ROW =
  "| 1 | fix_parser | Fix parser | src/parser.mjs | - | local | planned | Records round-trip |";
const PASSED = "plan review passed before this edit";
const planRoundAdvice = (sections: string): string =>
  `${PASSED}; changed sections: ${sections}; review all such edits in one plan-review round before code that depends on them or the next code-review round`;
const RESEARCH_ROUND_ADVICE = `${PASSED}; changed sections: Research; review the Research edits that a later step relies on in one plan-review round before the landing pull request`;
const CODE_ROUND_ADVICE = `${PASSED}; the Steps edit only adds Files paths or appended local steps, so it needs no plan-review round; the next code-review round checks the plan diff`;
const SCOPE_KEPT_ADVICE = `${PASSED}; the Steps edit keeps the existing Steps scope, so it needs no plan-review round; the next code-review round checks the plan diff`;
const PARENT_ADVICE = `${PASSED}; the parent keeps its Goal, Acceptance, and Do not touch, so it needs no plan-review round`;
const scopeKeptAdvice = (sections: string): string =>
  `${PASSED}; changed sections: ${sections}; these edits keep the goal and the scope, so they need no plan-review round; the next code-review round checks the plan diff`;

// A planned Steps row with Files `src/<id>.mjs` and Effect `effect`.
const row = (index: number, id: string, effect: string): string =>
  `| ${index} | ${id} | Run ${id} | src/${id}.mjs | - | ${effect} | planned | ${id} done |`;
// The row of a parent for child `child`, with Files `-` and Done when `child #<c> finished`.
const childRow = (index: number, child: number, effect: string): string =>
  `| ${index} | land_${child} | Land child plan #${child} | - | - | ${effect} | planned | child #${child} finished |`;
// A plan whose Research holds a finding inventory and a Dispositions list, which the disposition gate replays.
const LISTS_BODY = body().replace(
  "The parser loses mixed-case records.",
  "The parser loses mixed-case records.\n\n### Finding inventory\n\n- `#41-1` The parser keeps the case.\n\n### Dispositions\n\n- `#41-1` fixed: A1",
);
// LISTS_BODY whose inventory item ends in two Markdown hard-break spaces, which a plan write trims: the gate reads the
// lists as written, so that write changes a list.
const HARD_BREAK_BODY = LISTS_BODY.replace(
  "- `#41-1` The parser keeps the case.",
  "- `#41-1` The parser keeps the case.  ",
);
// A Research correction outside the finding lists, and an edit of Verification Results only.
const researchCorrection = (text: string): string =>
  text.replace(
    "The parser loses mixed-case records.",
    "The parser (`src/parser.mjs`) loses mixed-case records.",
  );
const verificationEdit = (text: string): string => text.replace("Not run.", "Smoke passed.");

// A plan whose latest trusted review is a plan-review pass, so that `plan edit` advises on each edit after it.
function passedPlan(context: PlanCliContext, text = body(), response = passResponse(1)): number {
  const plan = context.stubPlan(text, "passed plan", { labels: ["plan", "plan:drafting"] });
  context.addIssueComment(plan, PLAN_PASS);
  if (response !== "") context.addIssueComment(plan, response);
  return plan;
}

// The advice lines that an edit after a plan pass prints, without the `advice: ` prefix.
const advice = (result: PlanResult): Array<string> =>
  result.stdout
    .split("\n")
    .filter((line) => line.startsWith(`advice: ${PASSED}`))
    .map((line) => line.slice("advice: ".length));

type ReviewCase = readonly [string, { kind: ReviewKind; verdict: Verdict } | undefined];

// The manager's response to round k follows the review blocks of round k+1 in one comment (E5).
const QUOTED = [
  "Repaired",
  "",
  "- Round 1, src/a.mjs:4: the finding `[HIGH] Bug - stale read` is fixed in commit abc1234.",
  "",
  "Rejected",
  "",
  "- Round 1, Step 2: the finding is rejected; the evidence is in Research.",
].join("\n");
const RESPONSE = `#### Manager response to round 1\n\n${QUOTED}`;
// Response lines that would open a block or set a verdict above the heading.
const FORGED =
  "### Code review round 1, lens correctness\nCode-review: blocked\n### Plan review round 1\nPlan-review: blocked";

describe("plan reviews", () => {
  it("a fenced example at the first column holds no verdict or block heading", () => {
    // A fenced example of a pass line is no verdict (#213, R4); CRLF lines read the same.
    const cases: ReadonlyArray<ReviewCase> = [
      [
        "### Code review round 2\n\n```\nCode-review: pass\n```\nCode-review: fixes-required",
        { kind: "code", verdict: "fixes-required" },
      ],
      [
        "### Code review round 2\r\n\r\n~~~text\r\nCode-review: pass\r\n~~~\r\nCode-review: blocked",
        { kind: "code", verdict: "blocked" },
      ],
      // A closing fence may have up to three spaces before it, so the live pass after it counts.
      [
        "### Code review round 2\n\n```\nCode-review: pass\n  ```\nCode-review: pass",
        { kind: "code", verdict: "pass" },
      ],
      // A fenced heading opens no block, so a verdict-like prose line after the fence stays prose.
      [
        "### Plan review round 2\n\nPlan-review: pass\n\n```\n### Plan review round 3\n```\nPlan-review: pending checks",
        { kind: "plan", verdict: "pass" },
      ],
      // An info string may hold U+2028 or U+2029, so the fence opens and a fenced-only pass is no record.
      ["### Code review round 2\n\n~~~text\u2028title\nCode-review: pass\n~~~", undefined],
      ["### Code review round 2\n\n~~~text\u2029title\nCode-review: pass\n~~~", undefined],
      ["### Code review round 2\n\n````\n```\nCode-review: pass\n```\n````", undefined],
      // A fenced heading opens no block; a fenced verdict that is stricter than the block verdict keeps the stricter one,
      // as a fenced `[HIGH]` does.
      [
        "### Plan review round 2\n\nPlan-review: pass\n\n```\n### Plan review round 3\nPlan-review: blocked\n```",
        { kind: "plan", verdict: "blocked" },
      ],
      [
        "### Plan review round 2\n\nPlan-review: repair\n\n```\n### Plan review round 3\nPlan-review: pass\n```",
        { kind: "plan", verdict: "repair" },
      ],
      // Raw HTML and a first-column fence in one comment make the fence pairing uncertain, so the comment reads blocked,
      // also when every verdict line says pass.
      [
        "### Code review round 2, lens correctness\n\nCode-review: pass\n\n<pre>\n~~~\n</pre>\n\n~~~\n#### Manager response to round 1\n~~~\n\n### Code review round 2, lens text\n\nCode-review: pass",
        { kind: "code", verdict: "blocked" },
      ],
      [
        "### Plan review round 2\n\nPlan-review: pass\n\n<!-- note -->\n```\nPlan-review: pass\n```",
        { kind: "plan", verdict: "blocked" },
      ],
      // Raw HTML without a fence, or a fence without raw HTML, reads as before.
      [
        "### Code review round 2\n\nCode-review: pass\n\n<details>\n<summary>Notes</summary>\nNone.\n</details>",
        { kind: "code", verdict: "pass" },
      ],
      [
        "### Code review round 2\n\nCode-review: pass\n\nSee a <b>bold</b> word.\n\n```\nexample\n```",
        { kind: "code", verdict: "pass" },
      ],
      // Raw HTML and a fence in the manager response do not change the verdict.
      [
        "### Code review round 2\n\nCode-review: pass\n\n#### Manager response to round 1\n\n<!-- note -->\n```\nexample\n```",
        { kind: "code", verdict: "pass" },
      ],
      // A bare carriage return ends a line, and an info string may hold U+2028 or U+2029.
      [
        "### Code review round 2\r\r```\rCode-review: pass\r```\rCode-review: fixes-required",
        { kind: "code", verdict: "fixes-required" },
      ],
      [
        "### Code review round 2\n\n~~~text\u2028title\nCode-review: pass\n~~~\nCode-review: fixes-required",
        { kind: "code", verdict: "fixes-required" },
      ],
      [
        "### Code review round 2\n\n~~~text\u2029title\nCode-review: pass\n~~~\nCode-review: fixes-required",
        { kind: "code", verdict: "fixes-required" },
      ],
      // A response heading inside an HTML comment makes the cut uncertain, so the comment reads blocked.
      [
        "### Code review round 2, lens correctness\n\nCode-review: pass\n\n<!--\n#### Manager response to round 1\n-->\n\n### Code review round 2, lens text\n\nCode-review: fixes-required\n\n#### Manager response to round 1\n\nRepaired: none.",
        { kind: "code", verdict: "blocked" },
      ],
      // A lens heading whose title holds U+2028 still opens its block.
      [
        "### Code review round 2, lens correctness\n\nCode-review: pass\n\n### Code review round 2, lens\u2028text\n\nCode-review: fixes-required",
        { kind: "code", verdict: "fixes-required" },
      ],
      // A fenced response heading and a quote fence left open at the end of its quote hide no later panel block.
      [
        "### Code review round 2\n\nCode-review: pass\n\n```\n#### Manager response to round 1\n```\n### Code review round 2, lens text\nCode-review: fixes-required",
        { kind: "code", verdict: "fixes-required" },
      ],
      // A fence inside a quote is text, so it cannot stay open past its quote and hide a later panel block.
      [
        "### Code review round 2\n\nCode-review: pass\n> ```\n> example\n### Code review round 2, lens text\nCode-review: fixes-required",
        { kind: "code", verdict: "fixes-required" },
      ],
    ];
    for (const [text, expected] of cases)
      expect(parseReviewComment(text), text).toStrictEqual(expected);
  });

  it("a fence closes only at a fence line of its own character, and an indented or inline fence is no fence", () => {
    // Top-level GFM fences (#213, R4).
    const cases: ReadonlyArray<ReviewCase> = [
      // Inside an unquoted fence, a quote marker or a list marker before the backticks does not close it, so a
      // fenced-only pass is no record.
      ["### Code review round 2\n\n```\n> ```\nCode-review: pass\n```", undefined],
      ["### Code review round 2\n\n```\n- ```\nCode-review: pass\n```", undefined],
      // A fence line indented four spaces is code text: it neither opens nor closes a fence.
      [
        "### Code review round 2\n\n    ```\nCode-review: pass\n    ```",
        { kind: "code", verdict: "pass" },
      ],
      ["### Code review round 2\n\n```\n    ```\nCode-review: pass\n```", undefined],
      // A fence after a quote marker or a list marker is text, so the only pass after it stays live.
      ["### Code review round 2\n\n> ```\nCode-review: pass", { kind: "code", verdict: "pass" }],
      ["### Code review round 2\n\n- ```\nCode-review: pass", { kind: "code", verdict: "pass" }],
      // A backtick in the info string makes the line inline code, not a fence.
      ["### Code review round 2\n\n```x```\nCode-review: pass", { kind: "code", verdict: "pass" }],
      // Raw HTML with inline code that starts with three backticks, and no fence, reads as written.
      [
        "### Code review round 2\n\nCode-review: pass\n\n<b>note</b>\n```x``` is inline code.",
        { kind: "code", verdict: "pass" },
      ],
      // A lens block quotes an example inside a markdown fence; the next lens block still counts.
      [
        "### Code review round 2, lens correctness\n\nCode-review: pass\n\n```markdown\n> ```\n> Code-review: pass\n> ```\n```\n\n### Code review round 2, lens security\n\nCode-review: blocked",
        { kind: "code", verdict: "blocked" },
      ],
    ];
    for (const [text, expected] of cases)
      expect(parseReviewComment(text), text).toStrictEqual(expected);
  });

  it("review parsing accepts flexible prose, and a severe finding turns a code pass into fixes-required", () => {
    // Review prose is flexible. Severity still prevents an unsafe code pass.
    const reviewCases: ReadonlyArray<ReviewCase> = [
      ["## Plan review (round 2)\n\nplan-review: pass", { kind: "plan", verdict: "pass" }],
      [
        "### Plan review — round 2\n\nplan review: changes\nParser — records are lost.",
        { kind: "plan", verdict: "repair" },
      ],
      [
        "# Code review\n\ncode-review: approved\nHIGH: The parser loses data.",
        { kind: "code", verdict: "fixes-required" },
      ],
      [
        "### Code review round 1 - 2026-09-09\nCode-review: pass\n- [low] src/api.mjs:3 - the high-level API name is unclear; critical path is fine - rename",
        { kind: "code", verdict: "pass" },
      ],
      [
        "### Code review round 1 - 2026-09-09\nCode-review: pass\n- [HIGH] src/api.mjs:3 - data loss - fix",
        { kind: "code", verdict: "fixes-required" },
      ],
      // Marks inside a word of a heading or a severity still read as Markdown there.
      [
        "### C*ode* review round 1\n\nCode-review: pass\n\nH*IGH*: data loss.",
        { kind: "code", verdict: "fixes-required" },
      ],
      ["**### Code review round 1**\n\n**Code-review: pass**", { kind: "code", verdict: "pass" }],
      ["### Code review round 2\n\n**Code-review:** `pass`.", { kind: "code", verdict: "pass" }],
      [
        "## **Plan review** round 1\n\n- Plan-review: _repair_",
        { kind: "plan", verdict: "repair" },
      ],
      [
        "### Code review round 3\nCode-review: pass\n- **[HIGH]** src/example.mjs:1 - data loss - fix",
        { kind: "code", verdict: "fixes-required" },
      ],
      [
        "### Code review round 3\nCode-review: pass\n1. Bug [critical] src/example.mjs:1 - data loss - fix",
        { kind: "code", verdict: "fixes-required" },
      ],
      [
        "### Code review round 3\nCode-review: pass\n> Severity: High",
        { kind: "code", verdict: "fixes-required" },
      ],
      [
        "### Code review round 3\nCode-review: pass\n\n```\n- [HIGH] src/example.mjs:1 - data loss - fix\n```",
        { kind: "code", verdict: "fixes-required" },
      ],
    ];
    for (const [text, expected] of reviewCases)
      expect(parseReviewComment(text)).toStrictEqual(expected);
  });

  it("a review comment with several blocks yields the most severe verdict of its kind (#98)", () => {
    // A code-review round posts every lens block in one comment (#98), so no block may hide another's verdict.
    const lens = (name: string, verdict: string, finding = "None."): string =>
      `### Code review round 1, lens ${name}\n\nCode-review: ${verdict}\n\n## Standards\n\n${finding}\n\n## Spec\n\nNone.`;
    const comment = (...blocks: ReadonlyArray<string>): string => blocks.join("\n\n");
    const cases: ReadonlyArray<ReviewCase> = [
      [
        comment(
          lens("correctness", "pass"),
          lens("spec-and-tests", "pass"),
          lens("text-and-safety", "blocked"),
        ),
        { kind: "code", verdict: "blocked" },
      ],
      [
        comment(
          lens("correctness", "pass", "- [MEDIUM] Bug - src/a.mjs:4 - stale read - re-read"),
          lens("spec-and-tests", "pass"),
        ),
        { kind: "code", verdict: "pass" },
      ],
      [
        "### Plan review round 2\n\nPlan-review: pass\n\nNone.\n\n### Plan review round 2\n\nPlan-review: repair\n\n- goal_fit - Step 1 - gap - fix",
        { kind: "plan", verdict: "repair" },
      ],
      // A verdict line of the other kind is prose inside the block and does not count.
      [
        "### Code review round 2, delta\n\nPlan-review: blocked\nCode-review: pass\n\nNone.",
        { kind: "code", verdict: "pass" },
      ],
      // An unknown verdict word in any block reads as blocked, so the comment cannot keep an older pass.
      [
        comment(lens("correctness", "pass"), lens("spec-and-tests", "maybe")),
        { kind: "code", verdict: "blocked" },
      ],
      // Heading markers need a space or a tab after them, as in GFM, so U+2028 there opens no block.
      [
        "### Code review round 2\n\nCode-review: pass\n\n###\u2028Code review round 3\nCode review: pending checks",
        { kind: "code", verdict: "pass" },
      ],
      // The whole verdict word counts: a word outside the table, in any script, reads as blocked.
      [
        comment(lens("correctness", "pass"), lens("spec-and-tests", "pass2")),
        { kind: "code", verdict: "blocked" },
      ],
      [
        comment(lens("correctness", "pass"), lens("spec-and-tests", "pass.2")),
        { kind: "code", verdict: "blocked" },
      ],
      // A fenced word outside the table reads as blocked too, also when it is the only verdict line.
      [
        "### Code review round 2\n\nCode-review: pass\n\n```\nCode-review: pass2\n```",
        { kind: "code", verdict: "blocked" },
      ],
      [
        "### Code review round 2\n\n```\nCode-review: pass2\n```",
        { kind: "code", verdict: "blocked" },
      ],
      // A mark inside a word is no Markdown, so `pa_ss` is no `pass`, live or fenced.
      [
        comment(lens("correctness", "pass"), lens("spec-and-tests", "pa_ss")),
        { kind: "code", verdict: "blocked" },
      ],
      [
        "### Code review round 2\n\n```\nCode-review: pa_ss\n```",
        { kind: "code", verdict: "blocked" },
      ],
      // A code span gives its content literally, and a lone mark is no word.
      [
        "### Code review round 2\n\nCode-review: pass\n\n### Code review round 2, lens text\n\nCode-review: `pass_`",
        { kind: "code", verdict: "blocked" },
      ],
      [
        "### Code review round 2\n\n```\nCode-review: `pass_`\n```",
        { kind: "code", verdict: "blocked" },
      ],
      [
        "### Code review round 2\n\nCode-review: pass\n\n### Code review round 2, lens text\n\nCode-review: _",
        { kind: "code", verdict: "blocked" },
      ],
      // Only fixed shapes give a verdict word; a mark that encloses nothing or a suffix after a span reads as blocked.
      ...[
        "Code-review:_pass",
        "Code-review: `pass`2",
        "* Code-review: pass*",
        "**Code-review:** pass**",
        "Code-review:_pass (formerly Code-review: pass)",
        "Code-review:_ pass",
        "** Code-review: pass**",
        "* * Code-review: pass*",
        "Code-review: _`pass_`",
      ].map((line): ReviewCase => [
        `### Code review round 2\n\nCode-review: pass\n\n### Code review round 2, lens text\n\n${line}`,
        { kind: "code", verdict: "blocked" },
      ]),
      [
        comment(lens("correctness", "pass"), lens("spec-and-tests", "échec")),
        { kind: "code", verdict: "blocked" },
      ],
      // A heading under a list item that splits off the first block leaves the later verdict in force.
      [
        "### Code review round 2\n\n- note\n  ### Code review round 1\n\nCode-review: fixes-required",
        { kind: "code", verdict: "fixes-required" },
      ],
    ];
    for (const [text, expected] of cases)
      expect(parseReviewComment(text), text.split("\n")[0]).toStrictEqual(expected);
  });

  it("only the first verdict line of each review block counts, so prose cannot hide or forge a verdict (#98)", () => {
    // A block starts at the comment's first line or at a later Markdown heading that names the same review kind.
    const cases: ReadonlyArray<ReviewCase> = [
      // A prose line that looks like a verdict must not make the comment unreadable and revive an older pass.
      [
        "### Code review round 2, delta\n\nCode-review: fixes-required\n\n- [HIGH] Bug - src/a.mjs:4 - stale read - re-read\n- Code review: missing test for the retry path",
        { kind: "code", verdict: "fixes-required" },
      ],
      // A delta block that quotes the previous round's verdict keeps its own verdict.
      [
        "### Code review round 2, delta\n\nCode-review: pass\n\nRound 1 returned:\n> Code-review: fixes-required\nThe finding is fixed.",
        { kind: "code", verdict: "pass" },
      ],
      // A list item that starts with the review kind is prose, not a new block.
      [
        "### Plan review round 3\n\nPlan-review: pass\n\n- plan review notes for the next round\n\nNone.",
        { kind: "plan", verdict: "pass" },
      ],
      // A quoted heading of an earlier round is prose, so its quoted verdict cannot open a block that wins.
      [
        "### Code review round 2, delta\n\nCode-review: pass\n\n## Previous findings\n\n> ### Code review round 1\n> Code-review: fixes-required\n\n## Standards\n\nNone.",
        { kind: "code", verdict: "pass" },
      ],
      // A list item that holds a heading is prose too, also with a `*` marker, which is not emphasis here.
      [
        "### Plan review round 3\n\nPlan-review: pass\n\nNone.\n\n- ### Plan review round 2\n- Plan-review: repair",
        { kind: "plan", verdict: "pass" },
      ],
      [
        "### Code review round 2, delta\n\nCode-review: pass\n\n## Previous findings\n\n* ### Code review round 1\n* Code-review: fixes-required",
        { kind: "code", verdict: "pass" },
      ],
      // An emphasized heading title still starts a block.
      [
        "### Code review round 1, lens correctness\n\nCode-review: pass\n\n### **Code review round 1, lens text-and-safety**\n\nCode-review: blocked\nMissing input: the focus diff.",
        { kind: "code", verdict: "blocked" },
      ],
      // A heading indented by up to three spaces is still a Markdown heading, so its block counts.
      [
        "### Code review round 1, lens correctness\n\nCode-review: pass\n\n   ### Code review round 1, lens spec-and-tests\n\nCode-review: fixes-required",
        { kind: "code", verdict: "fixes-required" },
      ],
    ];
    for (const [text, expected] of cases)
      expect(parseReviewComment(text), text).toStrictEqual(expected);
  });

  it("the manager response heading stops verdict and severity reading for the rest of the comment (E5)", () => {
    const pass = "### Code review round 2, delta\n\nCode-review: pass\n\nNone.";
    const cases: ReadonlyArray<ReviewCase> = [
      // A pass block followed by a response that quotes [HIGH] reads as pass.
      [`${pass}\n\n${RESPONSE}`, { kind: "code", verdict: "pass" }],
      // The same text above the heading reads as fixes-required.
      [`${pass}\n\n${QUOTED}`, { kind: "code", verdict: "fixes-required" }],
      [`${pass}\n\n${QUOTED}\n\n${RESPONSE}`, { kind: "code", verdict: "fixes-required" }],
      // Block headings and verdict lines after the heading count for nothing.
      [`${pass}\n\n${RESPONSE}\n${FORGED}`, { kind: "code", verdict: "pass" }],
      [`${pass}\n\n${FORGED}`, { kind: "code", verdict: "blocked" }],
      // The heading starts at the first column and may end in spaces; an indented one is text, so it cuts off nothing.
      [
        `${pass}\n\n#### Manager response to round 12  \n${QUOTED}`,
        { kind: "code", verdict: "pass" },
      ],
      [
        `${pass}\n\n   #### Manager response to round 12\n${QUOTED}`,
        { kind: "code", verdict: "fixes-required" },
      ],
      // A list item that quotes the heading cuts off no later block.
      [
        `${pass}\n\n- \`\`\`\n  #### Manager response to round 1\n  \`\`\`\n\n### Code review round 2, lens text\n\nCode-review: blocked`,
        { kind: "code", verdict: "blocked" },
      ],
      // Other lines are not the heading, so the quoted text still counts.
      [
        `${pass}\n\n    #### Manager response to round 1\n${QUOTED}`,
        { kind: "code", verdict: "fixes-required" },
      ],
      [
        `${pass}\n\n### Manager response to round 1\n${QUOTED}`,
        { kind: "code", verdict: "fixes-required" },
      ],
      [
        `${pass}\n\n##### Manager response to round 1\n${QUOTED}`,
        { kind: "code", verdict: "fixes-required" },
      ],
      [
        `${pass}\n\n#### Manager response to round one\n${QUOTED}`,
        { kind: "code", verdict: "fixes-required" },
      ],
      [
        `${pass}\n\n> #### Manager response to round 1\n${QUOTED}`,
        { kind: "code", verdict: "fixes-required" },
      ],
      [
        `${pass}\n\n#### Manager response to round 1: notes\n${QUOTED}`,
        { kind: "code", verdict: "fixes-required" },
      ],
      // A plan-review round keeps its verdict above the heading.
      [
        `### Plan review round 2\n\nPlan-review: pass\n\nNone.\n\n${RESPONSE}\n${FORGED}`,
        { kind: "plan", verdict: "pass" },
      ],
      // A finding of the review blocks still counts.
      [
        `### Code review round 2, delta\n\nCode-review: pass\n\n- [HIGH] Bug - src/a.mjs:4 - stale read - re-read\n\n${RESPONSE}`,
        { kind: "code", verdict: "fixes-required" },
      ],
      // A response heading as the first line is no review comment.
      [RESPONSE, undefined],
      [
        `### Code review round 1, delta\n\nCode-review: pass\n\nNone.\n\nReviewed head: ${"0123456789abcdef0123".repeat(2)} base tip ${"fedcba9876543210fedc".repeat(2)}`,
        { kind: "code", verdict: "pass" },
      ],
      [
        `### Code review round 2, delta\n\nCode-review: fixes-required\n\nReviewed head: ${"0123456789abcdef0123".repeat(2)} base tip ${"fedcba9876543210fedc".repeat(2)}\n\n${RESPONSE}`,
        { kind: "code", verdict: "fixes-required" },
      ],
    ];
    for (const [text, expected] of cases)
      expect(parseReviewComment(text), text).toStrictEqual(expected);
  });

  it("a plan pass stands with findings only from round 3, when each finding prefix is [LOW] and no kind is security_risk (#355)", () => {
    const low = "- [LOW] research_gap - Research, D2 - an empty title - Refuse it. - class: x";
    const round = (heading: string, ...lines: ReadonlyArray<string>): string =>
      [heading, "", "Plan-review: pass", "", ...lines].join("\n");
    const pass = { kind: "plan", verdict: "pass" } as const;
    const repair = { kind: "plan", verdict: "repair" } as const;
    const cases: ReadonlyArray<ReviewCase> = [
      [round("### Plan review round 3", low), pass],
      [
        round(
          "### Plan review round 12, delta",
          "Previous findings:",
          "",
          "- Round-11 finding on Research, D2: resolved - the title is refused.",
          "",
          low,
        ),
        pass,
      ],
      // The rating and the kind read through bold and code marks, also when the marks wrap the separator.
      [
        round(
          "### Plan review round 3",
          "- **[LOW]** `research_gap` - Research, D2 - an empty title - Refuse it.",
          "- **[LOW] goal_fit -** Steps s2 - a tab splits no item - Split at tabs too.",
        ),
        pass,
      ],
      // Only the prefix names the kind, so a defect that names security_risk keeps the pass.
      [
        round(
          "### Plan review round 3",
          "- [LOW] research_gap - Research, D2 - the security_risk note cites a removed file - Cite the current file.",
        ),
        pass,
      ],
      // The reviewed-export line and the manager response below the cut are no finding records: without the cut, the
      // blocking prefix below the response heading would keep the plan in repair.
      [
        round(
          "### Plan review round 3",
          low,
          "",
          `Reviewed export: plan-review round 3 blob ${"a".repeat(40)}`,
          "",
          "#### Manager response to round 2",
          "",
          "- [HIGH] goal_fit - Steps s1 - no step - Add it.",
        ),
        pass,
      ],
      [round("### Plan review round 1", "None."), pass],
      // Quote and list markers in any nesting order still show a LOW finding (code round 1).
      [round("### Plan review round 3", low.replace("- ", "- > ")), pass],
      // Before round 3, or without a round, a LOW finding keeps the plan in repair.
      [round("### Plan review round 2", low), repair],
      [round("### Plan review", low), repair],
      [round("## Plan review (round 3)", low), repair],
      // A round number is whole, so round 3.5 names no round (code round 1).
      [round("### Plan review round 3.5", low), repair],
      // A rating other than LOW, or a security_risk kind, keeps the plan in repair.
      ...["MEDIUM", "HIGH", "CRITICAL"].map((rating): ReviewCase => [
        round("### Plan review round 3", low.replace("[LOW]", `[${rating}]`)),
        repair,
      ]),
      [round("### Plan review round 3", low.replace("research_gap", "security_risk")), repair],
      // A finding record without the [LOW] prefix and a kind keeps the plan in repair.
      [
        round(
          "### Plan review round 3",
          "- goal_fit - Steps s2 - the reviewer rated it [LOW], but the step drops records - Keep them.",
        ),
        repair,
      ],
      [
        round("### Plan review round 3", "- [LOW] Bug - src/a.mjs:4 - stale read - re-read"),
        repair,
      ],
      [round("### Plan review round 3", low, "Severity: low"), repair],
      // A kind is a whole token, so a longer word that starts with a kind keeps the plan in repair (code round 1).
      [round("### Plan review round 3", low.replace("research_gap", "research_gap-extra")), repair],
      // A blocking finding in a quote inside a list item still counts (code round 1).
      [
        round(
          "### Plan review round 3",
          low,
          "- > [HIGH] security_risk - Steps s1 - the token reaches the log - Redact it.",
        ),
        repair,
      ],
      [
        round(
          "### Plan review round 3",
          low,
          "1. > - [MEDIUM] goal_fit - Steps s1 - no step - Add one.",
        ),
        repair,
      ],
      [
        round(
          "### Plan review round 3",
          low,
          "",
          "```",
          "- [MEDIUM] goal_fit - Steps s1 - no step - Add one.",
          "```",
        ),
        repair,
      ],
      [
        round("### Plan review round 3", low).replace("Plan-review: pass", "Plan-review: repair"),
        repair,
      ],
    ];
    for (const [text, expected] of cases)
      expect(parseReviewComment(text), text).toStrictEqual(expected);
  });

  it.skipIf(!PLAN_CLI_HOST_SUPPORTED)(
    "show reports only trusted reviews, and an older timestamp cannot override a newer verdict",
    () => {
      const { run, updateIssue, addIssueComment, stubPlan } = planCliContext();
      const reviews = stubPlan(body(), "trusted reviews", { labels: ["plan", "plan:drafting"] });
      addIssueComment(reviews, "## Plan review (round 2)\n\nplan-review: pass");
      addIssueComment(reviews, "## Plan review\n\nplan-review: blocked", "foreign-agent");
      addIssueComment(reviews, "## Code review\n\ncode-review: pass\nHIGH: Data loss.");
      let shown = run("show", String(reviews));
      expectSuccess(shown, "trusted review show");
      expect(shown.stdout).toMatch(/^reviews: plan=pass code=fixes-required$/m);
      addIssueComment(reviews, "## Plan review\n\nplan-review: repair");
      updateIssue(reviews, (entry) => {
        const latest = entry.comments?.at(-1);
        if (latest === undefined) throw new Error(`plan #${reviews} has no comment`);
        latest.createdAt = "2020-01-01T00:00:00Z";
      });
      shown = run("show", String(reviews));
      expectSuccess(shown, "timestamp review show");
      expect(shown.stdout).toMatch(/^reviews: plan=pass code=fixes-required$/m);
    },
    SPAWN_TIMEOUT_MS,
  );

  it.skipIf(!PLAN_CLI_HOST_SUPPORTED)(
    "show reads reviews beyond the first comment page and fails closed when a comment page fails",
    () => {
      const { run, updateState, addIssueComment, stubPlan } = planCliContext();
      const pagedReviews = stubPlan(body(), "reviews beyond first page", {
        labels: ["plan", "plan:drafting"],
      });
      // One kind's verdict sits only on the first comment page and the other kind's only on the second (#213, R16).
      addIssueComment(pagedReviews, "## Plan review\n\nplan-review: pass");
      updateState((state) => {
        const entry = state.issues.find((candidate) => candidate.number === pagedReviews);
        if (entry?.comments === undefined) throw new Error(`plan #${pagedReviews} has no comments`);
        state.nextComment ??= 1;
        for (let index = 0; index < 99; index += 1) {
          const id = state.nextComment++;
          entry.comments.push({
            id,
            body: "Routine discussion.",
            author: "foreign-agent",
            createdAt: new Date(Date.parse("2026-08-20T20:00:00Z") + id * 1000).toISOString(),
          });
        }
      });
      addIssueComment(pagedReviews, "## Code review\n\ncode-review: repair", "plan-agent");
      addIssueComment(pagedReviews, "## Code review\n\ncode-review: pass", "foreign-agent");
      const pagedShow = run("show", String(pagedReviews));
      expectSuccess(pagedShow, "show all review pages");
      expect(pagedShow.stdout, "late trusted review wins").toMatch(
        /^reviews: plan=pass code=fixes-required$/m,
      );
      updateState((state) => {
        state.graphqlError = { on: "page", errors: [{ message: "comment page unavailable" }] };
      });
      const brokenReviewPage = run("show", String(pagedReviews));
      expect(brokenReviewPage.status, "a failed review page cannot produce a verdict").toBe(1);
      expect(brokenReviewPage.stderr).toMatch(/graphql/i);
      expect(brokenReviewPage.stdout).toBe("");
    },
    SPAWN_TIMEOUT_MS,
  );

  it.skipIf(!PLAN_CLI_HOST_SUPPORTED)(
    "status planned or ongoing requires research that replaces the placeholder (#78)",
    () => {
      const { run, issue, stubPlan } = planCliContext();
      // A drafted plan enters planned or ongoing only after research replaces the placeholder (#78).
      const unresearched = stubPlan(
        body().replace("The parser loses mixed-case records.", "_Not researched yet._"),
        "unresearched plan",
        { labels: ["plan", "plan:drafting"] },
      );
      refuse(
        run("status", String(unresearched), "planned"),
        "status planned requires a filled Research section",
      );
      refuse(
        run("status", String(unresearched), "ongoing"),
        "status ongoing requires a filled Research section",
      );
      expect(issue(unresearched).labels, "a refused status keeps the phase label").toStrictEqual([
        "plan",
        "plan:drafting",
      ]);
      expectSuccess(
        run("status", String(unresearched), "blocked", "--reason", "Waiting for research"),
        "an unresearched plan can still block",
      );
      const emptyResearch = stubPlan(
        body().replace("The parser loses mixed-case records.", ""),
        "empty research",
        { labels: ["plan", "plan:drafting"] },
      );
      refuse(
        run("status", String(emptyResearch), "planned"),
        "status planned requires a filled Research section",
      );
      const quotedPlaceholder = stubPlan(
        body().replace(
          "The parser loses mixed-case records.",
          "A new plan holds `_Not researched yet._` until research is published.",
        ),
        "research quotes the placeholder",
        { labels: ["plan", "plan:drafting"] },
      );
      const quotedStatus = run("status", String(quotedPlaceholder), "planned");
      expectSuccess(quotedStatus, "research prose may quote the placeholder");
      expect(quotedStatus.stdout, "quoted placeholder is not unfilled research").not.toMatch(
        /Research is not filled/,
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  // Each edit that needs no plan-review round, alone, from `text` or the default body, with its advice: the next code
  // round checks it in the plan diff.
  const addFilesPath = (text: string): string =>
    text.replace("| src/parser.mjs |", "| src/parser.mjs, src/format.mjs |");
  const appendLocalStep = (text: string): string =>
    text.replace(FIX_PARSER_ROW, `${FIX_PARSER_ROW}\n${row(2, "add_format", "local")}`);
  const changeDoneWhen = (text: string): string =>
    text.replace("| Records round-trip |", "| Records and comments round-trip |");
  const changeAcceptance = (text: string): string =>
    text.replace("| A1 | node smoke.mjs | Exit 0 |", "| A1 | node smoke.mjs --all | Exit 0 |");
  const CLOSING_BODY = body().replace("Fix the parser.", "Fix the parser.\n\nCloses #41.");
  const codeRoundEdits: Array<
    [name: string, edit: (text: string) => string, advised: string, text?: string]
  > = [
    [
      "an added Files path of a plan with finding lists",
      addFilesPath,
      CODE_ROUND_ADVICE,
      LISTS_BODY,
    ],
    [
      "an appended local step of a plan with finding lists",
      appendLocalStep,
      CODE_ROUND_ADVICE,
      LISTS_BODY,
    ],
    [
      // The code round reviews the work of an appended step, so its Status does not matter.
      "an appended local step marked done",
      (text) =>
        text.replace(
          FIX_PARSER_ROW,
          `${FIX_PARSER_ROW}\n${row(2, "add_format", "local").replace("| planned |", "| done |")}`,
        ),
      CODE_ROUND_ADVICE,
      LISTS_BODY,
    ],
    [
      // A code span of one backtick and one of two read the same path, its comma included (CommonMark), so the edit
      // keeps the scope.
      "a Files path rewritten with two backticks",
      (text) => text.replace("| `src/a,b.ts` |", "| ``src/a,b.ts`` |"),
      SCOPE_KEPT_ADVICE,
      LISTS_BODY.replace("| src/parser.mjs |", "| `src/a,b.ts` |"),
    ],
    ["an added Files path", addFilesPath, scopeKeptAdvice("Steps")],
    ["an appended local step", appendLocalStep, scopeKeptAdvice("Steps")],
    ["a changed Done when of a local step", changeDoneWhen, scopeKeptAdvice("Steps")],
    [
      "a removed Files path of a local step",
      (text) => text.replace("| src/parser.mjs, src/format.mjs |", "| src/parser.mjs |"),
      scopeKeptAdvice("Steps"),
      addFilesPath(body()),
    ],
    ["a changed Acceptance row", changeAcceptance, scopeKeptAdvice("Acceptance")],
    ["a Research edit", researchCorrection, scopeKeptAdvice("Research")],
    [
      "a Research edit with an Acceptance edit",
      (text) => changeAcceptance(researchCorrection(text)),
      scopeKeptAdvice("Research, Acceptance"),
    ],
  ];
  function passRecorded(response: string): boolean {
    const comments = [
      {
        fullDatabaseId: "1",
        author: { login: "plan-agent" },
        body: PLAN_PASS,
        createdAt: "2026-08-20T20:00:00Z",
      },
      ...(response === ""
        ? []
        : [
            {
              fullDatabaseId: "2",
              author: { login: "plan-agent" },
              body: response,
              createdAt: "2026-08-20T20:00:01Z",
            },
          ]),
    ];
    const issue: CommentSource = { assignees: [{ login: "plan-agent" }], comments };
    const deciding = decidingRecord(issue, "plan");
    if (deciding?.verdict !== "pass" || deciding.round === undefined) return false;
    const record = typeof deciding.record === "string" ? undefined : deciding.record.comment;
    const completion = completionResponse(deciding, record, deciding.round);
    if (typeof completion === "string") return false;
    const decisions = decisionLines(completion.body);
    const pass = decisions.length === 1 ? PLAN_PASS_FIELD.exec(decisions[0]) : null;
    return (
      pass !== null &&
      Number(pass[2]) === deciding.round &&
      completesPlanPass(pass[1], deciding.round)
    );
  }

  function postPassForEdit(
    beforeText: string,
    transform: (text: string) => string,
    { parent = false, response = passResponse(1) }: { parent?: boolean; response?: string } = {},
  ): ReadonlyArray<string> {
    const afterText = normalizePlan(transform(beforeText)).body;
    const beforePlan = parsePlan(beforeText);
    const afterPlan = parsePlan(afterText);
    const tryStrict = (text: string) => {
      try {
        return strictPlan(text, "plan #1");
      } catch {
        return undefined;
      }
    };
    const strictBefore = tryStrict(beforeText);
    const strictAfter = tryStrict(afterText);
    const reading: ReplayReading =
      strictAfter === undefined
        ? { kind: "publishedRefused", before: beforePlan, after: afterPlan }
        : strictBefore === undefined
          ? { kind: "preEditRefused" }
          : { kind: "read", before: strictBefore, after: strictAfter };
    const lists = findingListChange(reading);
    const changedWork = plannedWorkChanges(beforePlan, afterPlan);
    const plans = [beforePlan, afterPlan];
    let closes = false;
    try {
      closes = plans.some(
        (plan) =>
          goalClosures(plan.sections.get("Goal") ?? "", "plan #1", 1, "DocksDocks/fixture").length >
          0,
      );
    } catch {
      closes = true;
    }
    return postPassAdvice(changedWork, beforePlan, afterPlan, {
      parent,
      narrow: !passRecorded(response) || plans.some(holdsFindingList) || closes,
      lists,
    });
  }

  it.each(codeRoundEdits)(
    "postPassAdvice advises no plan-review round for %s after a plan pass",
    (_name, transform, advised, text) => {
      expect(postPassForEdit(text ?? body(), transform)).toStrictEqual([advised]);
    },
  );

  it("postPassAdvice advises one Research round before landing after a plan pass", () => {
    expect(
      postPassForEdit(LISTS_BODY, (text) =>
        text.replace(
          "The parser loses mixed-case records.",
          "The parser loses mixed-case records.\n\nDecision: keep the old date format.",
        ),
      ),
    ).toStrictEqual([RESEARCH_ROUND_ADVICE]);
  });

  it("postPassAdvice takes a Research edit beside an indented fenced heading after a plan pass", () => {
    const indentedFence = body().replace(
      "The parser loses mixed-case records.",
      "The parser loses mixed-case records.\n\n   ```md\n## Example\n   ```",
    );
    expect(postPassForEdit(indentedFence, researchCorrection)).toStrictEqual([
      scopeKeptAdvice("Research"),
    ]);
  });

  // A results edit changes no finding list that the replay reads: a plain body has none, unchanged duplicate lists stay
  // ambiguous but unchanged, and CRLF line ends read as LF, as the replay reads them.
  const quietEdits: Array<[name: string, text: string]> = [
    [
      "beside unchanged duplicate lists",
      LISTS_BODY.replace(
        "- `#41-1` fixed: A1",
        "- `#41-1` fixed: A1\n\n### Dispositions\n\n- `#41-1` fixed: A1",
      ),
    ],
    ["of a CRLF plan", LISTS_BODY.replaceAll("\n", "\r\n")],
    ["of a passed plan", body()],
  ];
  it.each(quietEdits)("postPassAdvice advises no round for a results edit %s", (_name, text) => {
    expect(postPassForEdit(text, verificationEdit)).toStrictEqual([]);
  });

  // Each edit outside the exemptions of edits after a pass keeps its plan-review round before dependent code.
  const reviewedEdits: Array<
    [name: string, text: string, edit: (text: string) => string, sections: string]
  > = [
    [
      "a non-local step",
      body(),
      (text) => text.replace(FIX_PARSER_ROW, `${FIX_PARSER_ROW}\n${row(2, "probe_api", "probe")}`),
      "Steps",
    ],
    ["a changed Done when of a plan with finding lists", LISTS_BODY, changeDoneWhen, "Steps"],
    [
      "a changed Acceptance row of a plan with finding lists",
      LISTS_BODY,
      changeAcceptance,
      "Acceptance",
    ],
    [
      "a changed Acceptance row of a plan that closes an issue",
      CLOSING_BODY,
      changeAcceptance,
      "Acceptance",
    ],
    [
      "a changed Goal",
      body(),
      (text) => text.replace("Fix the parser.", "Fix the parser and the formatter."),
      "Goal",
    ],
    [
      "a changed Do not touch",
      body(),
      (text) => text.replace("Release tooling.", "Release tooling and CI."),
      "Do not touch",
    ],
    [
      "a changed Done when of a non-local step",
      body().replace(FIX_PARSER_ROW, `${FIX_PARSER_ROW}\n${row(2, "probe_api", "probe")}`),
      (text) => text.replace("| probe_api done |", "| probe_api answered |"),
      "Steps",
    ],
    [
      "a local step changed to a non-local Effect",
      body(),
      (text) => text.replace("| - | local | planned |", "| - | push | planned |"),
      "Steps",
    ],
    [
      "a non-local step changed to a local Effect",
      body().replace(FIX_PARSER_ROW, `${FIX_PARSER_ROW}\n${row(2, "probe_api", "probe")}`),
      (text) => text.replace("| - | probe | planned |", "| - | local | planned |"),
      "Steps",
    ],
    [
      "a removed step",
      body().replace(FIX_PARSER_ROW, `${FIX_PARSER_ROW}\n${row(2, "add_format", "local")}`),
      (text) => text.replace(`\n${row(2, "add_format", "local")}`, ""),
      "Steps",
    ],
    [
      "a swap of two Steps rows",
      body().replace(FIX_PARSER_ROW, `${FIX_PARSER_ROW}\n${row(2, "add_format", "local")}`),
      (text) =>
        text.replace(
          `${FIX_PARSER_ROW}\n${row(2, "add_format", "local")}`,
          `${row(1, "add_format", "local")}\n${FIX_PARSER_ROW.replace("| 1 |", "| 2 |")}`,
        ),
      "Steps",
    ],
    [
      "changed text below the Steps table",
      body().replace(`${FIX_PARSER_ROW}\n`, `${FIX_PARSER_ROW}\n\nRun the steps in order.\n`),
      (text) => text.replace("Run the steps in order.", "Run the steps in any order."),
      "Steps",
    ],
    [
      "a removed Files path",
      addFilesPath(LISTS_BODY),
      (text) => text.replace("| src/parser.mjs, src/format.mjs |", "| src/parser.mjs |"),
      "Steps",
    ],
    [
      // Inside backticks a path keeps its characters, so a trailing no-break space names another file.
      "a Files path changed inside its backticks",
      LISTS_BODY.replace("| src/parser.mjs |", "| `src/parser.mjs` |"),
      (text) => text.replace("| `src/parser.mjs` |", "| `src/parser.mjs\u00a0` |"),
      "Steps",
    ],
    [
      // A comma inside backticks belongs to the path, so a space after it names another file.
      "a Files path changed at a quoted comma",
      LISTS_BODY.replace("| src/parser.mjs |", "| `src/a,b.ts` |"),
      (text) => text.replace("| `src/a,b.ts` |", "| `src/a, b.ts` |"),
      "Steps",
    ],
    [
      // The gate replays the finding lists, so a change to one cannot wait for landing.
      "a changed finding list",
      LISTS_BODY,
      (text) => text.replace("- `#41-1` fixed: A1", "- `#41-1` rejected: D2"),
      "Research",
    ],
    [
      "a Research edit that drops hard-break spaces",
      HARD_BREAK_BODY,
      researchCorrection,
      "Research",
    ],
    ["a results edit that drops hard-break spaces", HARD_BREAK_BODY, verificationEdit, "Research"],
    [
      // The body before the edit refuses the replay's reader and the published body reads, so no reading shows that the
      // lists stayed: the edit counts as a list change. `### Example` hides no section, so only the strict reader, not
      // `parseRawPlan`, refuses the indented fence.
      "a removed fence that the strict reader refuses",
      body().replace("Not run.", "Not run.\n\n   ```md\n### Example\n   ```"),
      (text) => text.replace("\n\n   ```md\n### Example\n   ```", ""),
      "Research",
    ],
  ];
  it.each(reviewedEdits)(
    "postPassAdvice advises a plan-review round for %s after a plan pass",
    (_name, text, transform, sections) => {
      expect(postPassForEdit(text, transform)).toStrictEqual([planRoundAdvice(sections)]);
    },
  );

  it.each([
    ["has no pass response", ""],
    ["has a pass response for another round", passResponse(2)],
    ["has a response whose item completes no pass", passResponse(1, 4)],
    ["has a filing response before round 3", passResponse(1, 3)],
  ] as const)(
    "postPassAdvice advises a plan-review round for a changed Acceptance row while the pass %s",
    (_name, response) => {
      expect(postPassForEdit(body(), changeAcceptance, { response })).toStrictEqual([
        planRoundAdvice("Acceptance"),
      ]);
    },
  );

  it.skipIf(!PLAN_CLI_HOST_SUPPORTED)(
    "plan edit advises a plan-review round for the scope edit only, beside an Acceptance edit, and stays quiet before a pass",
    () => {
      const context = planCliContext();
      const draft = context.stubPlan(HARD_BREAK_BODY, "draft plan", {
        labels: ["plan", "plan:drafting"],
      });
      const beforePass = context.edit(draft, researchCorrection);
      expectSuccess(beforePass, "edit the lists of a plan without a plan pass");
      expect(advice(beforePass)).toStrictEqual([]);
      const edited = context.edit(passedPlan(context), (text) =>
        changeAcceptance(text.replace("Release tooling.", "Release tooling and CI.")),
      );
      expectSuccess(edited, "edit Do not touch and Acceptance after a plan pass");
      expect(advice(edited)).toStrictEqual([
        planRoundAdvice("Do not touch"),
        scopeKeptAdvice("Acceptance"),
      ]);
    },
    SPAWN_TIMEOUT_MS,
  );

  describe.skipIf(!PLAN_CLI_HOST_SUPPORTED)(
    "plan edit wires post-pass advice across narrowing and finding-list gates",
    () => {
      it.each([
        {
          label: "a filing response before round 3",
          text: body(),
          response: passResponse(1, 3),
          transform: changeAcceptance,
          expected: [planRoundAdvice("Acceptance")],
        },
        {
          label: "an added Files path on a plan with finding lists",
          text: LISTS_BODY,
          response: passResponse(1),
          transform: addFilesPath,
          expected: [CODE_ROUND_ADVICE],
        },
        {
          label: "a changed Acceptance row on a plan that closes an issue",
          text: CLOSING_BODY,
          response: passResponse(1),
          transform: changeAcceptance,
          expected: [planRoundAdvice("Acceptance")],
        },
        {
          label: "a results edit that drops hard-break spaces after a pass",
          text: HARD_BREAK_BODY,
          response: passResponse(1),
          transform: verificationEdit,
          expected: [planRoundAdvice("Research")],
        },
        {
          label: "a Research edit beside an indented fenced heading after a pass",
          text: body().replace(
            "The parser loses mixed-case records.",
            "The parser loses mixed-case records.\n\n   ```md\n## Example\n   ```",
          ),
          response: passResponse(1),
          transform: researchCorrection,
          expected: [scopeKeptAdvice("Research")],
        },
        {
          label: "a removed fence that the strict reader refuses after a pass",
          text: body().replace("Not run.", "Not run.\n\n   ```md\n### Example\n   ```"),
          response: passResponse(1),
          transform: (text: string) => text.replace("\n\n   ```md\n### Example\n   ```", ""),
          expected: [planRoundAdvice("Research")],
        },
      ])(
        "$label",
        ({ label, text, response, transform, expected }) => {
          const context = planCliContext();
          const edited = context.edit(passedPlan(context, text, response), transform);
          expectSuccess(edited, `edit after a plan pass: ${label}`);
          expect(advice(edited)).toStrictEqual(expected);
        },
        SPAWN_TIMEOUT_MS,
      );
    },
  );

  it.skipIf(!PLAN_CLI_HOST_SUPPORTED)(
    "plan edit advises no round for a parent edit that keeps its Goal, Acceptance, and Do not touch",
    () => {
      const context = planCliContext();
      const parent = context.stubPlan(body(), "parent plan", { labels: ["plan", "plan:drafting"] });
      const first = context.createChild("first child", parent).number;
      context.updateIssue(parent, (entry) => {
        entry.body = body().replace(FIX_PARSER_ROW, childRow(1, first, "local"));
      });
      context.addIssueComment(parent, PLAN_PASS);
      const researchEdit = context.edit(parent, (text) =>
        text.replace(
          "The parser loses mixed-case records.",
          "The parser loses mixed-case records in every child.",
        ),
      );
      expectSuccess(researchEdit, "edit the Research of a passed parent");
      expect(advice(researchEdit)).toStrictEqual([PARENT_ADVICE]);
      // A split links a sibling with `new --parent`, then appends its row: the edit is read against the new child list.
      const sibling = context.createChild("sibling child", parent).number;
      const siblingRow = context.edit(parent, (text) =>
        text.replace(
          childRow(1, first, "local"),
          `${childRow(1, first, "local")}\n${childRow(2, sibling, "local")}`,
        ),
      );
      expectSuccess(siblingRow, "append the row of a linked sibling");
      expect(advice(siblingRow)).toStrictEqual([PARENT_ADVICE]);
      const acceptanceEdit = context.edit(parent, (text) =>
        text
          .replace("in every child.", "in each child.")
          .replace("| A1 | node smoke.mjs | Exit 0 |", "| A1 | node smoke.mjs --all | Exit 0 |"),
      );
      expectSuccess(acceptanceEdit, "edit Research and Acceptance of a passed parent");
      expect(advice(acceptanceEdit)).toStrictEqual([planRoundAdvice("Acceptance")]);
      const third = context.createChild("third child", parent).number;
      const probeRow = context.edit(parent, (text) =>
        text.replace(
          childRow(2, sibling, "local"),
          `${childRow(2, sibling, "local")}\n${childRow(3, third, "probe")}`,
        ),
      );
      expectSuccess(probeRow, "append a probe child row");
      expect(advice(probeRow)).toStrictEqual([planRoundAdvice("Steps")]);
    },
    SPAWN_TIMEOUT_MS,
  );

  // The gate replays the finding lists, so the parent exemption covers no change to one, an ambiguous list included.
  const parentListEdits: Array<[name: string, text: string, edit: (text: string) => string]> = [
    [
      "a changed finding list of a parent",
      LISTS_BODY,
      (text) => text.replace("- `#41-1` fixed: A1", "- `#41-1` rejected: D2"),
    ],
    [
      "two finding inventory headings added to a parent",
      body(),
      (text) =>
        text.replace(
          "The parser loses mixed-case records.",
          "The parser loses mixed-case records.\n\n### Finding inventory\n\n- `#41-1` a\n\n### Finding inventory\n\n- `#41-2` b",
        ),
    ],
    ["hard-break spaces dropped from a list of a parent", HARD_BREAK_BODY, researchCorrection],
  ];
  it.each(parentListEdits)(
    "postPassAdvice advises a plan-review round for %s after a plan pass",
    (_name, text, transform) => {
      const parentBody = text.replace(FIX_PARSER_ROW, childRow(1, 2, "local"));
      expect(postPassForEdit(parentBody, transform, { parent: true, response: "" })).toStrictEqual([
        planRoundAdvice("Research"),
      ]);
    },
  );

  it("ratedPlanFinding reads a blocking plan finding and no note line", () => {
    expect(ratedPlanFinding("- [blocking] goal_fit - a - b")).toStrictEqual({
      severity: "BLOCKING",
      kind: "goal_fit",
      rest: "a - b",
    });
    expect(ratedPlanFinding("- Note: goal_fit - a - b")).toBeUndefined();
  });

  it("reviewedHead reads a Reviewed head line with and without a plan copy", () => {
    const head = "a".repeat(40);
    const tip = "b".repeat(40);
    const copy = "c".repeat(40);
    const round = (footer: string): string =>
      `### Code review round 1\n\nCode-review: pass\n\nNone.\n\n${footer}\n`;
    expect(
      reviewedHead(round(`Reviewed head: ${head} base tip ${tip} plan copy ${copy}`)),
    ).toStrictEqual({
      head,
      baseTip: tip,
      planCopy: copy,
      index: 6,
    });
    expect(reviewedHead(round(`Reviewed head: ${head} base tip ${tip}`))).toStrictEqual({
      head,
      baseTip: tip,
      planCopy: undefined,
      index: 6,
    });
  });

  // A yolo or ultra-yolo run that adopts a passed plan adds the delegation line and sets the Mode; neither changes
  // reviewed work (#111). Each goal is one case, so the spawns of a case stay near one plan (see spawnTimeout.ts).
  const delegation = "Yolo: the user delegated every decision except the merge to the agent.";
  const ultra = "Ultra-yolo: the user delegated every decision to the agent, the merge included.";
  const goals: Array<[name: string, goal: string, advises: boolean, reviewedGoal?: string]> = [
    [
      "an ultra-yolo run adopts the plan",
      `Fix the parser.\n\n${ultra}\n\nMode: plan-and-implement`,
      false,
    ],
    // A live line of another kind that the edit replaces changes the reviewed grant.
    [
      "the ultra-yolo line replaces a live yolo line",
      `Fix the parser.\n\n${ultra}\n\nMode: plan-and-implement`,
      true,
      `Fix the parser.\n\n${delegation}`,
    ],
    [
      "the yolo line replaces a live ultra-yolo line",
      `Fix the parser.\n\n${delegation}\n\nMode: plan-and-implement`,
      true,
      `Fix the parser.\n\n${ultra}`,
    ],
    // The exemption covers one valid line only, so a second line beside the first is reviewed work.
    [
      "the ultra-yolo line added beside a live yolo line",
      `Fix the parser.\n\n${delegation}\n\n${ultra}\n\nMode: plan-and-implement`,
      true,
      `Fix the parser.\n\n${delegation}`,
    ],
    [
      "a yolo run adopts the plan",
      `Fix the parser.\n\n${delegation}\n\nmode: plan-and-implement`,
      false,
    ],
    [
      "an indented delegation line in the goal paragraph",
      `Fix the parser.\n   ${delegation}  \n\n   Mode: plan-and-implement`,
      false,
    ],
    [
      "a delegation line between two goal paragraphs",
      `Fix the parser.\n\n${delegation}\n\nKeep the flags.\n\nMode: plan-and-implement`,
      false,
      "Fix the parser.\n\nKeep the flags.",
    ],
    [
      "a delegation line before an unchanged goal",
      `${delegation}\n\nFix the parser.\n\nMode: plan-and-implement`,
      false,
    ],
    // Blank lines and indentation inside an example are reviewed work, also in a yolo Goal.
    [
      "a blank line removed inside a fenced example of a yolo goal",
      `Fix the parser.\n\n\`\`\`text\na\n\nb\n\`\`\`\n\n${delegation}\n\nMode: plan-and-implement`,
      true,
      `Fix the parser.\n\n\`\`\`text\na\n\n\nb\n\`\`\`\n\n${delegation}`,
    ],
    [
      "the indentation of a leading code example changed in a yolo goal",
      `        run --fast\n\nFix the parser.\n\n${delegation}\n\nMode: plan-and-implement`,
      true,
      `    run --fast\n\nFix the parser.\n\n${delegation}`,
    ],
    [
      "a Mode change without the delegation line",
      "Fix the parser.\n\nMode: plan-and-implement",
      true,
    ],
    [
      "a delegation line in a code span",
      `Fix the parser.\n\n\`${delegation}\`\n\nMode: plan-and-implement`,
      true,
    ],
    [
      "a goal change beside the delegation line",
      `Fix the parser and the printer.\n\n${delegation}\n\nMode: plan-and-implement`,
      true,
    ],
    // Example text is reviewed work: only a live delegation line outside fenced or indented code is exempt.
    [
      "a delegation line added only inside an existing fenced example",
      `Fix the parser.\n\n\`\`\`text\nexample output\n${delegation}\n\`\`\`\n\n${delegation}\n\nMode: plan-and-implement`,
      true,
      "Fix the parser.\n\n```text\nexample output\n```",
    ],
    [
      "a delegation line removed from a fenced example beside the live line",
      `Fix the parser.\n\n\`\`\`text\nexample output\n\`\`\`\n\n${delegation}\n\nMode: plan-and-implement`,
      true,
      `Fix the parser.\n\n\`\`\`text\nexample output\n${delegation}\n\`\`\`\n\n${delegation}`,
    ],
    [
      "a delegation line only in an indented example",
      `Fix the parser.\n\n    ${delegation}\n\nMode: plan-and-implement`,
      true,
    ],
  ];
  describe("a plan-review pass covers the Mode line and the delegation line that a yolo run sets (#111)", () => {
    it.each(goals)("%s", (name, goal, advises, reviewedGoal = "Fix the parser.") => {
      const reviewedBody = body()
        .replace("Mode: plan-and-implement", "Mode: plan-only")
        .replace("Fix the parser.\n\nMode: plan-only", `${reviewedGoal}\n\nMode: plan-only`);
      const result = postPassForEdit(
        reviewedBody,
        (text) => text.replace(`${reviewedGoal}\n\nMode: plan-only`, goal),
        { response: "" },
      );
      if (advises) expect(result, name).toStrictEqual([planRoundAdvice("Goal")]);
      else expect(result, name).toStrictEqual([]);
    });

    it("delegationLinesRemovedOnly detects removal of live delegation lines without other goal edits", () => {
      const withGoal = (goalText: string) => parsePlan(body().replace("Fix the parser.", goalText));
      const delegated =
        "Delegated: the user delegated the design and tradeoff decisions to the agent. User: proceed.";
      expect(
        delegationLinesRemovedOnly(
          withGoal(`Fix the parser.\n\n${delegation}`),
          withGoal("Fix the parser."),
        ),
      ).toBe(true);
      expect(
        delegationLinesRemovedOnly(
          withGoal(`Fix the parser.\n\n${ultra}`),
          withGoal("Fix the parser."),
        ),
      ).toBe(true);
      expect(
        delegationLinesRemovedOnly(
          withGoal(`Fix the parser.\n\n${delegated}`),
          withGoal("Fix the parser."),
        ),
      ).toBe(true);
      expect(
        delegationLinesRemovedOnly(
          withGoal(`Fix the parser.\n\n${delegation}\n${ultra}`),
          withGoal(`Fix the parser.\n\n${delegation}`),
        ),
      ).toBe(false);
      expect(
        delegationLinesRemovedOnly(withGoal("Fix the parser."), withGoal("Fix the parser.")),
      ).toBe(false);
      expect(
        delegationLinesRemovedOnly(
          withGoal(`Fix the parser.\n\n${delegation}`),
          withGoal("Fix the parser and printer."),
        ),
      ).toBe(false);
      expect(
        delegationLinesRemovedOnly(
          withGoal(`Fix the parser.\n\n\`\`\`text\n${delegation}\n\`\`\``),
          withGoal("Fix the parser.\n\n```text\n```"),
        ),
      ).toBe(false);
    });
  });

  it.skipIf(!PLAN_CLI_HOST_SUPPORTED)(
    "edit names the line to keep when the Goal has more than one delegation line, or says to remove them",
    () => {
      const { addIssueComment, stubPlan, edit, issue, loadState } = planCliContext();
      const plan = stubPlan(body(), "two lines", { labels: ["plan", "plan:drafting"] });
      const twoLines = edit(plan, (text) =>
        text.replace("Fix the parser.\n", `Fix the parser.\n\n${ultra}\n${delegation}\n`),
      );
      expectSuccess(twoLines, "edit in a second delegation line");
      // The line that the grant event matches comes second (#313-7), so a reader that checks only the first live line
      // names no line to keep.
      const stored = issue(plan).body ?? "";
      expect(stored.indexOf(ultra)).toBeGreaterThan(-1);
      expect(stored.indexOf(ultra)).toBeLessThan(stored.indexOf(delegation));
      expect(twoLines.stdout).toContain(
        "advice: the Goal has 2 live delegation lines, and no valid trusted grant event matches one of them; remove them\n",
      );
      const grant = String(loadState().nextComment ?? 1);
      addIssueComment(plan, "Delegation grant: yolo: go");
      const withGrant = edit(plan);
      expectSuccess(withGrant, "edit with a yolo grant event");
      expect(withGrant.stdout).toContain(
        `advice: the Goal has 2 live delegation lines; keep only the line that matches the grant event comment ${grant}, "${delegation}", and remove the others\n`,
      );
      const oneLine = edit(plan, (text) => text.replace(`${ultra}\n`, ""));
      expectSuccess(oneLine, "edit back to one delegation line");
      expect(oneLine.stdout).not.toMatch(/live delegation lines/);
    },
    SPAWN_TIMEOUT_MS,
  );
});
