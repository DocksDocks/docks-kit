import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  LENSES,
  PLAN_CLI_HOST_SUPPORTED,
  REVIEW_TARGET,
  type PlanCliContext,
  type PlanResult,
  baseInstructions,
  blobId,
  body,
  codeCandidate,
  commitFiles,
  expectSuccess,
  inputsFolder,
  planCliContext,
  refuse,
  reviewInputs,
} from "../../lib/plan/harness";
import { SPAWN_TIMEOUT_MS } from "../../lib/spawnTimeout";

const REFUSED = "round-comment: refused: ";
const CHANGED = `${REFUSED}the inputs changed; build the round again`;
const PANEL = `${REFUSED}a code round takes one block with the full or delta heading, or three lens blocks in the order correctness, spec-and-tests, text-and-safety`;

const planBlock = (round: number, verdict = "pass", extra = ""): string =>
  `### Plan review round ${round}\n\nplan-review: ${verdict}\n${extra}`;
const lensBlock = (round: number, lens: string, extra = "", verdict = "pass"): string =>
  `### Code review round ${round}, lens ${lens}\n\ncode-review: ${verdict}\n${extra}`;
const response = (round: number, text = "Noted the findings.\n"): string =>
  `#### Manager response to round ${round}\n\n${text}`;

interface RoundOptions {
  readonly response?: string | Uint8Array;
  readonly instructions?: string;
  readonly repo?: string;
  /** Variables of the command environment, such as the deadline test hook. */
  readonly env?: NodeJS.ProcessEnv;
}

// Write a round file outside the checkout, so that it changes no stop check.
function roundFile(context: PlanCliContext, name: string, text: string | Uint8Array): string {
  const file = join(context.scratch, ".git", name);
  writeFileSync(file, text);
  return file;
}

function roundComment(
  context: PlanCliContext,
  number: number,
  kind: "plan" | "code",
  round: number,
  folder: string,
  blocks: ReadonlyArray<string | Uint8Array>,
  options: RoundOptions = {},
): PlanResult {
  const files = blocks.map((block, index) => roundFile(context, `block-${index + 1}.md`, block));
  return context.runWithEnv(
    { env: options.env },
    "round-comment",
    String(number),
    "--repo",
    options.repo ?? REVIEW_TARGET,
    "--kind",
    kind,
    "--round",
    String(round),
    "--inputs",
    folder,
    ...files.flatMap((file) => ["--block", file]),
    ...(options.response === undefined
      ? []
      : ["--response", roundFile(context, "response.md", options.response)]),
    ...(options.instructions === undefined ? [] : ["--instructions", options.instructions]),
  );
}

// The comments of plan `number` as the fake gh stores them.
const comments = (context: PlanCliContext, number: number) => context.issue(number).comments ?? [];

// Expect a posted round, and return the body of the comment that it posted.
function expectPosted(
  result: PlanResult,
  context: PlanCliContext,
  number: number,
  phase: string,
  round: number,
  verdict: string,
): string {
  expectSuccess(result, "round-comment");
  const comment = comments(context, number).at(-1);
  expect(result.stdout).toBe(
    `round-comment: posted ${phase} round ${round} of plan #${number} as comment ${comment?.id}; it reads ${verdict}\n`,
  );
  return comment?.body ?? "";
}

// The `--input` mutation requests of the fake gh, in call order.
const postCalls = (context: PlanCliContext): Array<Array<string>> =>
  context.loadState().calls.filter((call) => call.includes("--input"));

// The GraphQL calls after the last `--input` call.
function readsAfterPost(context: PlanCliContext): number {
  const { calls } = context.loadState();
  const after = calls.slice(calls.map((call) => call.includes("--input")).lastIndexOf(true) + 1);
  return after.filter(([group, command]) => group === "api" && command === "graphql").length;
}

// A code round 1 of plan `number`: the candidate, its inputs folder, and a rebuilt base-instructions folder.
function codeRound(context: PlanCliContext, number: number) {
  const { base, head } = codeCandidate(
    context,
    { "src/a.ts": "a\n" },
    { "src/a.ts": "b\n", "docs/a.md": "doc\n" },
  );
  const instructions = baseInstructions(context, number, 1);
  const folder = inputsFolder(
    reviewInputs(
      context,
      number,
      "code",
      1,
      "--head",
      head,
      "--base",
      base,
      "--instructions",
      instructions,
    ),
  );
  const rebuilt = baseInstructions(context, number, 1, undefined, "Re8uiL");
  return { base, head, folder, rebuilt };
}

// Post comments until the comments of plan `number` take two pages of the read.
function fillPages(context: PlanCliContext, number: number): void {
  for (let index = 0; index < 101; index += 1)
    context.addIssueComment(number, `note ${index}`, "someone-else");
}

/**
 * The environment of a command with a git first on PATH that passes every call to the real git and runs `action`, a
 * shell command, before the `call`-th `git status` of the command. In a code round, the first status call checks the
 * inputs, the second is the local check after the comments pages and before the final read, and the third is the
 * first check of the publication window after that read.
 */
function onGitStatus(context: PlanCliContext, call: number, action: string): NodeJS.ProcessEnv {
  const real = spawnSync("sh", ["-c", "command -v git"], {
    env: context.env,
    encoding: "utf8",
  }).stdout.trim();
  const folder = join(context.scratch, ".git", "git-wrapper");
  mkdirSync(folder, { recursive: true });
  const count = join(folder, "status-calls");
  writeFileSync(
    join(folder, "git"),
    [
      "#!/bin/sh",
      'case " $* " in',
      '  *" status --porcelain "*)',
      `    calls=$(($(cat '${count}' 2>/dev/null || echo 0) + 1))`,
      `    echo "$calls" > '${count}'`,
      `    if [ "$calls" -eq ${call} ]; then ${action}; fi ;;`,
      "esac",
      `exec '${real}' "$@"`,
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  return { PATH: `${folder}${delimiter}${context.env["PATH"] ?? ""}` };
}

/**
 * The environment of a command that runs `script` with bun once, during the local check after the comments pages of
 * the last read and before its final read. The script changes `state`, the fake gh state, which is then saved.
 */
function duringRecheck(context: PlanCliContext, script: string): NodeJS.ProcessEnv {
  const hook = join(context.scratch, ".git", "recheck-hook.mjs");
  writeFileSync(
    hook,
    [
      'import { readFileSync, writeFileSync } from "node:fs";',
      "const file = process.env.GH_STUB_STATE;",
      'const state = JSON.parse(readFileSync(file, "utf8"));',
      script,
      "writeFileSync(file, `${JSON.stringify(state, null, 2)}\\n`);",
      "",
    ].join("\n"),
  );
  return onGitStatus(context, 2, `bun '${hook}' || exit 1`);
}

// A code round of plan `number` with its three lens blocks, run with `options` beside the rebuilt instructions.
function runCodeRound(
  context: PlanCliContext,
  number: number,
  round: { readonly folder: string; readonly rebuilt: string },
  options: RoundOptions = {},
): PlanResult {
  return roundComment(
    context,
    number,
    "code",
    1,
    round.folder,
    LENSES.map((lens) => lensBlock(1, lens)),
    { instructions: round.rebuilt, ...options },
  );
}

// A plan round 1 of plan `number` with the one block `block`, on inputs built for it.
const planRound = (context: PlanCliContext, number: number, block: string): PlanResult =>
  roundComment(context, number, "plan", 1, inputsFolder(reviewInputs(context, number, "plan", 1)), [
    block,
  ]);

describe.skipIf(!PLAN_CLI_HOST_SUPPORTED)("plan round-comment", () => {
  it(
    "posts a plan round with its receipt and response through stdin",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      // An opaque node ID, so that only the ID of the pinned read can name the issue.
      const nodeId = "I_kwDOAbCdEf8AAAAB";
      context.updateIssue(number, (entry) => {
        entry.nodeId = nodeId;
      });
      const blob = blobId(context, body());
      const first = planBlock(
        1,
        "repair",
        "\n- [MEDIUM] goal_fit - Goal - the goal names no owner\n",
      );
      const folder = inputsFolder(reviewInputs(context, number, "plan", 1));
      expect(
        expectPosted(
          roundComment(context, number, "plan", 1, folder, [first]),
          context,
          number,
          "plan-review",
          1,
          "repair",
        ),
      ).toBe(`${first}\nReviewed export: plan-review round 1 blob ${blob}\n`);
      const second = planBlock(2);
      const answer = response(1, "Repaired the goal.\n");
      const secondFolder = inputsFolder(reviewInputs(context, number, "plan", 2));
      const posted = expectPosted(
        roundComment(context, number, "plan", 2, secondFolder, [second], { response: answer }),
        context,
        number,
        "plan-review",
        2,
        "pass",
      );
      expect(posted).toBe(
        `${second}\nReviewed export: plan-review round 2 blob ${blob}\n\n${answer}`,
      );
      const state = context.loadState();
      expect(postCalls(context).at(-1)).toEqual([
        "api",
        "graphql",
        "--hostname",
        "github.com",
        "--input",
        "-",
      ]);
      const request = JSON.parse(state.inputs?.at(-1) ?? "{}") as {
        query?: string;
        variables?: { id?: string; body?: string };
      };
      expect(request.query?.startsWith("mutation")).toBe(true);
      expect(request.variables).toEqual({ id: nodeId, body: posted });
      expect(state.calls.flat().some((argument) => argument.includes("Reviewed export"))).toBe(
        false,
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  it.each([
    {
      // A later lens is stricter, so the comment reads the strictest block verdict, not the first one.
      label: "panel round in lens order",
      blocks: LENSES.map((lens, index) =>
        lensBlock(1, lens, "", index === LENSES.length - 1 ? "fixes-required" : "pass"),
      ),
    },
    {
      label: "full round",
      blocks: [
        "### Code review round 1\n\ncode-review: fixes-required\n\n- [HIGH] Bug - src/a.ts:1 - b drops a record\n",
      ],
    },
  ])(
    "posts a code round with its Reviewed head line: $label",
    ({ blocks }) => {
      const context = planCliContext();
      const number = context.stubPlan();
      const { base, head, folder, rebuilt } = codeRound(context, number);
      const posted = expectPosted(
        roundComment(context, number, "code", 1, folder, blocks, { instructions: rebuilt }),
        context,
        number,
        "code-review",
        1,
        "fixes-required",
      );
      expect(posted).toBe(
        `${blocks.map((block) => `${block}\n`).join("")}Reviewed head: ${head} base tip ${base}\n`,
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "keeps the block and response bytes, CRLF included",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      const blob = blobId(context, body());
      const first = "### Plan review round 1\r\n\r\nplan-review: pass\r\n\r\nÜber alles.\r\n";
      const folder = inputsFolder(reviewInputs(context, number, "plan", 1));
      expect(
        expectPosted(
          roundComment(context, number, "plan", 1, folder, [first]),
          context,
          number,
          "plan-review",
          1,
          "pass",
        ),
      ).toBe(`${first}\nReviewed export: plan-review round 1 blob ${blob}\n`);
      const second = "### Plan review round 2\r\n\r\nplan-review: pass";
      const answer = "#### Manager response to round 1\r\n\r\nNo finding to answer.\r\n";
      const secondFolder = inputsFolder(reviewInputs(context, number, "plan", 2));
      expect(
        expectPosted(
          roundComment(context, number, "plan", 2, secondFolder, [second], { response: answer }),
          context,
          number,
          "plan-review",
          2,
          "pass",
        ),
      ).toBe(`${second}\n\nReviewed export: plan-review round 2 blob ${blob}\n\n${answer}`);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses a single lens block and a panel out of order",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      const { folder, rebuilt } = codeRound(context, number);
      const run = (blocks: ReadonlyArray<string>): PlanResult =>
        roundComment(context, number, "code", 1, folder, blocks, { instructions: rebuilt });
      refuse(run([lensBlock(1, "correctness")]), PANEL);
      refuse(
        run([
          lensBlock(1, "spec-and-tests"),
          lensBlock(1, "correctness"),
          lensBlock(1, "text-and-safety"),
        ]),
        PANEL,
      );
      refuse(run(LENSES.slice(0, 2).map((lens) => lensBlock(1, lens))), PANEL);
      refuse(
        run(["### Code review round 1, delta\n\ncode-review: pass\n"]),
        `${REFUSED}a delta block needs a delta patch in the inputs`,
      );
      refuse(
        run([
          lensBlock(2, "correctness"),
          lensBlock(2, "spec-and-tests"),
          lensBlock(2, "text-and-safety"),
        ]),
        `${REFUSED}block 1 names no code review round 1`,
      );
      expect(postCalls(context)).toEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it.each([
    {
      label: "a Reviewed export line",
      run: (context: PlanCliContext, number: number): PlanResult =>
        planRound(
          context,
          number,
          planBlock(
            1,
            "pass",
            `\nReviewed export: plan-review round 1 blob ${blobId(context, body())}\n`,
          ),
        ),
      line: "block 1 holds a line that only the manager writes: line 5",
    },
    {
      label: "a manager response heading",
      run: (context: PlanCliContext, number: number): PlanResult =>
        planRound(context, number, planBlock(1, "pass", "\n#### Manager response to round 1\n")),
      line: "block 1 holds a line that only the manager writes: line 5",
    },
    {
      label: "a Plan pass line",
      run: (context: PlanCliContext, number: number): PlanResult =>
        planRound(context, number, planBlock(1, "pass", "Plan pass: item 1, round 1\n")),
      line: "block 1 holds a line that only the manager writes: line 4",
    },
    {
      label: "a second plan review heading",
      run: (context: PlanCliContext, number: number): PlanResult =>
        planRound(
          context,
          number,
          planBlock(1, "pass", "\n### Plan review round 1\n\nplan-review: pass\n"),
        ),
      line: "block 1 holds a line that only the manager writes: line 5",
    },
    {
      label: "a Reviewed head line in a lens block",
      run: (context: PlanCliContext, number: number): PlanResult => {
        const round = codeRound(context, number);
        return roundComment(
          context,
          number,
          "code",
          1,
          round.folder,
          [
            lensBlock(1, "correctness"),
            lensBlock(
              1,
              "spec-and-tests",
              `\nReviewed head: ${round.head} base tip ${round.base}\n`,
            ),
            lensBlock(1, "text-and-safety"),
          ],
          { instructions: round.rebuilt },
        );
      },
      line: "block 2 holds a line that only the manager writes: line 5",
    },
  ])(
    "refuses a block that claims a manager-owned line: $label",
    ({ run, line }) => {
      const context = planCliContext();
      const number = context.stubPlan();
      refuse(run(context, number), `${REFUSED}${line}`);
      expect(postCalls(context)).toEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it.each([
    // The contract has reviewers quote an earlier heading in a first-column fence, which opens no block.
    {
      label: "an earlier heading in a fence",
      block: planBlock(1, "repair", "\n```text\n### Plan review round 1\nplan-review: pass\n```\n"),
      verdict: "repair",
    },
    // The first nonblank line is the heading of the block, as the review parser reads it.
    { label: "a blank first line", block: `\n${planBlock(1)}`, verdict: "pass" },
  ])(
    "posts a block with $label",
    ({ block, verdict }) => {
      const context = planCliContext();
      const number = context.stubPlan();
      expectPosted(planRound(context, number, block), context, number, "plan-review", 1, verdict);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses a response line that the review grammar reads",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      const folder = inputsFolder(reviewInputs(context, number, "plan", 2));
      const run = (answer: string): PlanResult =>
        roundComment(context, number, "plan", 2, folder, [planBlock(2)], { response: answer });
      const grammar = `${REFUSED}the response holds a line that the review grammar reads: line 3`;
      refuse(run(response(1, "plan-review: pass\n")), grammar);
      refuse(run(response(1, "- [HIGH] goal_fit - Goal - the goal names no owner\n")), grammar);
      refuse(run(response(1, "### Code review round 2\n")), grammar);
      refuse(run(response(1, "> **Code-review:** blocked\n")), grammar);
      refuse(
        run(response(1, "Plan pass: item 1, round 1\n")),
        `${REFUSED}the response holds a record field line: line 3`,
      );
      refuse(
        run(response(1, "#### Manager response to round 1\n")),
        `${REFUSED}the response holds another manager response heading: line 3`,
      );
      refuse(
        run(response(2)),
        `${REFUSED}the response does not start with the line #### Manager response to round 1`,
      );
      expect(postCalls(context)).toEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses a filing or archive record line in a block or the response",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      const first = inputsFolder(reviewInputs(context, number, "plan", 1));
      refuse(
        roundComment(context, number, "plan", 1, first, [
          planBlock(1, "pass", "\nFollow-up issue: pending\n"),
        ]),
        `${REFUSED}block 1 holds a filing or archive record line: line 5`,
      );
      refuse(
        roundComment(context, number, "plan", 1, first, [
          planBlock(1, "pass", "\n  Archived as parent: children #4, #5\n"),
        ]),
        `${REFUSED}block 1 holds a filing or archive record line: line 5`,
      );
      const second = inputsFolder(reviewInputs(context, number, "plan", 2));
      refuse(
        roundComment(context, number, "plan", 2, second, [planBlock(2)], {
          response: response(1, "```text\nArchived with landing pull request #5\n```\n"),
        }),
        `${REFUSED}the response holds a filing or archive record line: line 4`,
      );
      refuse(
        roundComment(context, number, "plan", 2, second, [planBlock(2)], {
          response: response(
            1,
            "Follow-up issue: https://github.com/DocksDocks/fixture/issues/9\n",
          ),
        }),
        `${REFUSED}the response holds a record field line: line 3`,
      );
      expect(postCalls(context)).toEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it.each([
    {
      label: "the export file",
      run: (context: PlanCliContext, number: number): PlanResult => {
        const folder = inputsFolder(reviewInputs(context, number, "plan", 1));
        writeFileSync(join(folder, "export.md"), `${body()}\nOne more line.\n`);
        return roundComment(context, number, "plan", 1, folder, [planBlock(1)]);
      },
    },
    {
      label: "a rebuilt instruction file",
      run: (context: PlanCliContext, number: number): PlanResult => {
        const round = codeRound(context, number);
        const rebuilt = baseInstructions(
          context,
          number,
          1,
          { MANIFEST: "AGENTS.md\n", "AGENTS.md": "# Other\n" },
          "Ch4ng3",
        );
        return runCodeRound(context, number, { ...round, rebuilt });
      },
    },
    {
      label: "an extra rebuilt instruction file",
      run: (context: PlanCliContext, number: number): PlanResult => {
        const round = codeRound(context, number);
        const rebuilt = baseInstructions(
          context,
          number,
          1,
          { MANIFEST: "AGENTS.md\n", "AGENTS.md": "# Rules\n", "REVIEW.md": "# Review\n" },
          "Ext4aF",
        );
        return runCodeRound(context, number, { ...round, rebuilt });
      },
    },
    {
      label: "a removed focus patch",
      run: (context: PlanCliContext, number: number): PlanResult => {
        const round = codeRound(context, number);
        unlinkSync(join(round.folder, "text-and-safety.diff"));
        return runCodeRound(context, number, round);
      },
    },
    {
      // A saved file that became a folder is a changed input, not a file read failure.
      label: "a saved patch that is now a folder",
      run: (context: PlanCliContext, number: number): PlanResult => {
        const round = codeRound(context, number);
        unlinkSync(join(round.folder, "full.diff"));
        mkdirSync(join(round.folder, "full.diff"));
        return runCodeRound(context, number, round);
      },
    },
    {
      label: "a gone rebuilt instructions folder",
      run: (context: PlanCliContext, number: number): PlanResult => {
        const round = codeRound(context, number);
        rmSync(round.rebuilt, { recursive: true });
        return runCodeRound(context, number, round);
      },
    },
  ])(
    "refuses when an input file or the rebuilt folder changed: $label",
    ({ run }) => {
      const context = planCliContext();
      const number = context.stubPlan();
      refuse(run(context, number), CHANGED);
      expect(postCalls(context)).toEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  // A commit with the tree of `base` on top of `parent`.
  const sameTree = (context: PlanCliContext, base: string, parent: string): string =>
    context.git(
      "commit-tree",
      context.git("rev-parse", `${base}^{tree}`),
      "-p",
      parent,
      "-m",
      "a later commit",
    );

  it.each([
    {
      label: "HEAD moved",
      move: (context: PlanCliContext): void => {
        commitFiles(context, { "src/a.ts": "c\n" }, "after the dispatch");
      },
    },
    {
      // An unborn branch with an empty index keeps the checkout clean; only HEAD names no commit.
      label: "HEAD names no commit",
      move: (context: PlanCliContext): void => {
        context.git("symbolic-ref", "HEAD", "refs/heads/unborn");
        context.git("rm", "-r", "-f", "--quiet", ".");
      },
    },
    {
      label: "the tip moved",
      move: (context: PlanCliContext, round: { readonly base: string }): void => {
        context.git(
          "update-ref",
          "refs/remotes/origin/main",
          sameTree(context, round.base, round.base),
        );
      },
    },
    {
      // A tip that moved along HEAD changes the merge base.
      label: "the tip moved along HEAD",
      move: (context: PlanCliContext, round: { readonly head: string }): void => {
        context.git("update-ref", "refs/remotes/origin/main", round.head);
      },
    },
  ])(
    "refuses when HEAD, the merge base, or the tip moved: $label",
    ({ move }) => {
      const context = planCliContext();
      const number = context.stubPlan();
      const round = codeRound(context, number);
      move(context, round);
      refuse(runCodeRound(context, number, round), CHANGED);
      expect(postCalls(context)).toEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses when the checkout holds an untracked file",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      const round = codeRound(context, number);
      writeFileSync(join(context.scratch, "untracked.txt"), "x\n");
      refuse(runCodeRound(context, number, round), CHANGED);
      expect(postCalls(context)).toEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses when the body, the assignee, or the issue node ID changed during the pages or the final read",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      fillPages(context, number);
      const folder = inputsFolder(reviewInputs(context, number, "plan", 1));
      const run = (): PlanResult =>
        roundComment(context, number, "plan", 1, folder, [planBlock(1)]);
      const reads = (): number => context.issue(number).graphqlReads ?? 0;
      // The second page.
      context.schedule(number, { afterReads: reads() + 1, body: `${body()}\nOne more line.\n` });
      refuse(run(), `${REFUSED}plan #${number} changed during the read (body)`);
      context.updateIssue(number, (entry) => {
        entry.body = body();
      });
      // The final read after the last page.
      context.schedule(number, {
        afterReads: reads() + 2,
        assignees: ["plan-agent", "someone-else"],
      });
      refuse(run(), `${REFUSED}plan #${number} changed during the read (assigned actors)`);
      context.updateIssue(number, (entry) => {
        entry.assignees = ["plan-agent"];
      });
      context.schedule(number, { afterReads: reads() + 2, nodeId: "I_other" });
      refuse(run(), `${REFUSED}plan #${number} changed during the read (issue node ID)`);
      context.schedule(number, { afterReads: reads() + 1, nodeId: `I_${number}` });
      refuse(run(), `${REFUSED}plan #${number} changed during the read (issue node ID)`);
      expect(postCalls(context)).toEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it.each([
    {
      label: "plan round",
      run: (context: PlanCliContext, number: number): PlanResult => {
        fillPages(context, number);
        const folder = inputsFolder(reviewInputs(context, number, "plan", 1));
        context.updateIssue(number, (entry) => {
          entry.body = `${body()}\nOne more line.\n`;
        });
        return roundComment(context, number, "plan", 1, folder, [planBlock(1)]);
      },
    },
    {
      label: "code round",
      run: (context: PlanCliContext, number: number): PlanResult => {
        const round = codeRound(context, number);
        context.updateIssue(number, (entry) => {
          entry.body = `${body()}\nOne more line.\n`;
        });
        return runCodeRound(context, number, round);
      },
    },
  ])(
    "refuses when the body read after the last page differs from the export: $label",
    ({ run }) => {
      const context = planCliContext();
      const number = context.stubPlan();
      refuse(run(context, number), CHANGED);
      expect(postCalls(context)).toEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses an issue outside the --repo target",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      const folder = inputsFolder(reviewInputs(context, number, "plan", 1));
      context.updateIssue(number, (entry) => {
        entry.url = "https://github.com/Other/fixture/issues/1";
      });
      refuse(
        roundComment(context, number, "plan", 1, folder, [planBlock(1)]),
        `${REFUSED}plan #${number} reads as https://github.com/Other/fixture/issues/1, not https://${REVIEW_TARGET}/issues/${number}`,
      );
      context.updateIssue(number, (entry) => {
        entry.url = `https://${REVIEW_TARGET}/issues/${number}`;
      });
      context.updateState((state) => {
        state.repo.formerNames = ["DocksDocks/old-fixture"];
      });
      refuse(
        roundComment(context, number, "plan", 1, folder, [planBlock(1)], {
          repo: "github.com/DocksDocks/old-fixture",
        }),
        CHANGED,
      );
      expect(postCalls(context)).toEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses round 2 or later without a response",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      const second = inputsFolder(reviewInputs(context, number, "plan", 2));
      refuse(
        roundComment(context, number, "plan", 2, second, [planBlock(2)]),
        `${REFUSED}round 2 needs --response with the manager response to round 1`,
      );
      const first = inputsFolder(reviewInputs(context, number, "plan", 1));
      refuse(
        roundComment(context, number, "plan", 1, first, [planBlock(1)], { response: response(0) }),
        `${REFUSED}round 1 takes no --response`,
      );
      expect(postCalls(context)).toEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses when the acting login is not the sole assignee, also for an exact body",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      const folder = inputsFolder(reviewInputs(context, number, "plan", 1));
      const run = (): PlanResult =>
        roundComment(context, number, "plan", 1, folder, [planBlock(1)]);
      const assign = (logins: Array<string>): void =>
        context.updateIssue(number, (entry) => {
          entry.assignees = logins;
        });
      assign(["someone-else"]);
      refuse(run(), `${REFUSED}plan #${number} is owned by someone-else`);
      assign([]);
      refuse(run(), `${REFUSED}plan #${number} has no sole assignee`);
      assign(["plan-agent", "someone-else"]);
      refuse(run(), `${REFUSED}plan #${number} is owned by plan-agent, someone-else`);
      expect(postCalls(context)).toEqual([]);
      assign(["plan-agent"]);
      expectPosted(run(), context, number, "plan-review", 1, "pass");
      assign(["someone-else"]);
      refuse(run(), `${REFUSED}plan #${number} is owned by someone-else`);
      expect(postCalls(context)).toHaveLength(1);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "uses the pinned host token for every gh call",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      const folder = inputsFolder(reviewInputs(context, number, "plan", 1));
      context.updateState((state) => {
        state.authToken = "gho_round_comment";
        state.recordTokens = true;
        state.calls = [];
        state.tokens = [];
      });
      expectPosted(
        roundComment(context, number, "plan", 1, folder, [planBlock(1)]),
        context,
        number,
        "plan-review",
        1,
        "pass",
      );
      const { calls, tokens } = context.loadState();
      expect(calls[0]).toEqual(["auth", "token", "--hostname", "github.com"]);
      expect(calls.length).toBeGreaterThan(2);
      for (const call of calls.slice(1))
        expect(call.slice(0, 4)).toEqual(["api", "graphql", "--hostname", "github.com"]);
      expect(tokens?.slice(1)).toEqual(
        calls.slice(1).map(() => ["api graphql", "gho_round_comment", "gho_round_comment"]),
      );
      expect(calls.flat().some((argument) => argument.includes("gho_round_comment"))).toBe(false);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "confirms a post only by ID, author, and exact body",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      const folder = inputsFolder(reviewInputs(context, number, "plan", 1));
      const run = (): PlanResult =>
        roundComment(context, number, "plan", 1, folder, [planBlock(1)]);
      expectPosted(run(), context, number, "plan-review", 1, "pass");
      expect(readsAfterPost(context), "a confirmed mutation needs no read").toBe(0);
      for (const edge of [
        { author: "someone-else" },
        { author: null },
        { fullDatabaseId: "0" },
        { body: "another body" },
      ]) {
        context.updateIssue(number, (entry) => {
          entry.comments = [];
        });
        context.updateState((state) => {
          state.addCommentEdgeOnce = edge;
        });
        expectPosted(run(), context, number, "plan-review", 1, "pass");
        // One reconciliation read: its one comment page and its final read.
        expect(readsAfterPost(context), JSON.stringify(edge)).toBe(2);
        expect(comments(context, number), JSON.stringify(edge)).toHaveLength(1);
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "reports posted when a failed mutation left the body",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      const blob = blobId(context, body());
      const folder = inputsFolder(reviewInputs(context, number, "plan", 1));
      context.updateState((state) => {
        state.addCommentErrorAfterPostOnce = "Something went wrong while executing your query.";
      });
      const posted = expectPosted(
        roundComment(context, number, "plan", 1, folder, [planBlock(1)]),
        context,
        number,
        "plan-review",
        1,
        "pass",
      );
      expect(posted).toBe(`${planBlock(1)}\nReviewed export: plan-review round 1 blob ${blob}\n`);
      expect(readsAfterPost(context)).toBe(2);
      expect(comments(context, number)).toHaveLength(1);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "reports unknown when the post cannot be confirmed",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      const folder = inputsFolder(reviewInputs(context, number, "plan", 1));
      const unknown = `round-comment: unknown: round 1 may have posted on plan #${number}; reconcile with its comments before any retry\n`;
      context.updateState((state) => {
        state.addCommentErrorOnce = "Something went wrong while executing your query.";
      });
      const result = roundComment(context, number, "plan", 1, folder, [planBlock(1)]);
      expect(result.status, result.stderr).toBe(3);
      expect(result.stderr).toBe(unknown);
      expect(result.stdout).toBe("");
      expect(comments(context, number)).toEqual([]);
      expect(postCalls(context)).toHaveLength(1);
      expect(readsAfterPost(context), "one reconciliation read").toBe(2);
    },
    SPAWN_TIMEOUT_MS,
  );

  it.each([
    { label: "a GraphQL error and exit 1", failure: { error: "Something went wrong.", exit: 1 } },
    { label: "a GraphQL error and exit 0", failure: { error: "Something went wrong.", exit: 0 } },
    { label: "exit 1 without a GraphQL error", failure: { exit: 1 } },
  ] as const)(
    "reports unknown when a failed mutation names a comment that it did not post: $label",
    ({ failure }) => {
      const context = planCliContext();
      const number = context.stubPlan();
      const folder = inputsFolder(reviewInputs(context, number, "plan", 1));
      // The response names the comment with the viewer and the exact body, but the post did not land.
      context.updateState((state) => {
        state.addCommentFailsWithNodeOnce = failure;
      });
      const result = roundComment(context, number, "plan", 1, folder, [planBlock(1)]);
      expect(result.status, result.stderr).toBe(3);
      expect(result.stdout).toBe("");
      expect(comments(context, number)).toEqual([]);
      expect(readsAfterPost(context), "one reconciliation read").toBe(2);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "treats an identical trusted comment as posted and refuses another",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      const folder = inputsFolder(reviewInputs(context, number, "plan", 1));
      const first = roundComment(context, number, "plan", 1, folder, [planBlock(1)]);
      expectPosted(first, context, number, "plan-review", 1, "pass");
      const again = roundComment(context, number, "plan", 1, folder, [planBlock(1)]);
      expect(again.status, again.stderr).toBe(0);
      expect(again.stdout).toBe(first.stdout);
      expect(postCalls(context)).toHaveLength(1);
      const id = comments(context, number).at(-1)?.id;
      refuse(
        roundComment(context, number, "plan", 1, folder, [planBlock(1, "repair")]),
        `${REFUSED}plan #${number} already holds plan-review round 1 as comment ${id}`,
      );
      expect(postCalls(context)).toHaveLength(1);
      expect(readFileSync(join(folder, "export.md"), "utf8")).toBe(body());
    },
    SPAWN_TIMEOUT_MS,
  );

  it.each([
    {
      label: "plan block",
      run: (context: PlanCliContext, number: number): PlanResult =>
        roundComment(
          context,
          number,
          "plan",
          1,
          inputsFolder(reviewInputs(context, number, "plan", 1)),
          [planBlock(1, "pass", "\n### Code review round 1\n\ncode-review: pass\n")],
        ),
      line: "block 1 holds a line that only the manager writes: line 5",
    },
    {
      label: "code lens block",
      run: (context: PlanCliContext, number: number): PlanResult => {
        const round = codeRound(context, number);
        return roundComment(
          context,
          number,
          "code",
          1,
          round.folder,
          [
            lensBlock(1, "correctness"),
            lensBlock(1, "spec-and-tests", "\n### Plan review round 1\n\nplan-review: pass\n"),
            lensBlock(1, "text-and-safety"),
          ],
          { instructions: round.rebuilt },
        );
      },
      line: "block 2 holds a line that only the manager writes: line 5",
    },
  ])(
    "refuses a later review heading of either kind in a block: $label",
    ({ run, line }) => {
      const context = planCliContext();
      const number = context.stubPlan();
      refuse(run(context, number), `${REFUSED}${line}`);
      expect(postCalls(context)).toEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses when a diff setting changes the patch bytes of the recorded commits",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      const { folder, rebuilt } = codeRound(context, number);
      const run = (): PlanResult =>
        roundComment(
          context,
          number,
          "code",
          1,
          folder,
          LENSES.map((lens) => lensBlock(1, lens)),
          { instructions: rebuilt },
        );
      // An order file puts src/ before docs/: the saved files and the commits stay, and only the rebuilt full patch
      // differs.
      const order = join(context.scratch, ".git", "diff-order");
      writeFileSync(order, "src/*\n");
      context.git("config", "diff.orderFile", order);
      refuse(run(), CHANGED);
      expect(postCalls(context)).toEqual([]);
      context.git("config", "--unset", "diff.orderFile");
      expectPosted(run(), context, number, "code-review", 1, "pass");
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses when the default branch changed since the inputs",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      const { folder, rebuilt } = codeRound(context, number);
      const run = (): PlanResult =>
        roundComment(
          context,
          number,
          "code",
          1,
          folder,
          LENSES.map((lens) => lensBlock(1, lens)),
          { instructions: rebuilt },
        );
      const setDefault = (name: string): void =>
        context.updateState((state) => {
          state.repositoryDefaults = { "DocksDocks/fixture": name };
          state.repo.defaultBranchRef = { name };
        });
      // The ref of the recorded default branch still names the recorded tip.
      setDefault("trunk");
      refuse(run(), CHANGED);
      expect(postCalls(context)).toEqual([]);
      setDefault("main");
      expectPosted(run(), context, number, "code-review", 1, "pass");
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "checks the local refs and the checkout again right before the post",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      const { base, folder, rebuilt } = codeRound(context, number);
      const run = (): PlanResult =>
        roundComment(
          context,
          number,
          "code",
          1,
          folder,
          LENSES.map((lens) => lensBlock(1, lens)),
          { instructions: rebuilt },
        );
      // A fetch moves the default-branch ref while the command reads GitHub.
      const tree = context.git("rev-parse", `${base}^{tree}`);
      const tip = context.git("commit-tree", tree, "-p", base, "-m", "a later default branch");
      context.updateState((state) => {
        state.commandOnReadOnce = ["git", "update-ref", "refs/remotes/origin/main", tip];
      });
      refuse(run(), CHANGED);
      expect(context.git("rev-parse", "refs/remotes/origin/main")).toBe(tip);
      context.git("update-ref", "refs/remotes/origin/main", base);
      // An untracked file appears while the command reads GitHub.
      const untracked = join(context.scratch, "untracked.txt");
      context.updateState((state) => {
        state.commandOnReadOnce = ["touch", untracked];
      });
      refuse(run(), CHANGED);
      expect(postCalls(context)).toEqual([]);
      unlinkSync(untracked);
      expectPosted(run(), context, number, "code-review", 1, "pass");
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses as changed inputs when a fetch prunes the recorded tracking ref",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      const { base, folder, rebuilt } = codeRound(context, number);
      const run = (): PlanResult =>
        roundComment(
          context,
          number,
          "code",
          1,
          folder,
          LENSES.map((lens) => lensBlock(1, lens)),
          { instructions: rebuilt },
        );
      context.updateState((state) => {
        state.commandOnReadOnce = ["git", "update-ref", "-d", "refs/remotes/origin/main"];
      });
      refuse(run(), CHANGED);
      expect(postCalls(context)).toEqual([]);
      context.git("update-ref", "refs/remotes/origin/main", base);
      expectPosted(run(), context, number, "code-review", 1, "pass");
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "authorizes the post from a read after the local Git checks",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      const { folder, rebuilt } = codeRound(context, number);
      // The plan is reassigned while the local check after the comments pages runs.
      const env = duringRecheck(
        context,
        `state.issues.find((entry) => entry.number === ${number}).assignees = ["someone-else"];`,
      );
      refuse(
        roundComment(
          context,
          number,
          "code",
          1,
          folder,
          LENSES.map((lens) => lensBlock(1, lens)),
          { instructions: rebuilt, env },
        ),
        `${REFUSED}plan #${number} changed during the read (assigned actors)`,
      );
      expect(postCalls(context)).toEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it.each([
    {
      label: "an untracked file",
      change: (context: PlanCliContext) => {
        const file = join(context.scratch, "untracked.txt");
        return { argv: ["touch", file], landed: (): boolean => existsSync(file) };
      },
    },
    {
      // A commit with the tree of HEAD keeps the checkout clean, so only the HEAD comparison sees it.
      label: "HEAD",
      change: (context: PlanCliContext, round: { readonly head: string }) => {
        const commit = sameTree(context, round.head, round.head);
        return {
          argv: ["git", "update-ref", "HEAD", commit],
          landed: (): boolean => context.git("rev-parse", "HEAD") === commit,
        };
      },
    },
    {
      label: "the tracking ref",
      change: (context: PlanCliContext, round: { readonly base: string }) => {
        const tip = sameTree(context, round.base, round.base);
        return {
          argv: ["git", "update-ref", "refs/remotes/origin/main", tip],
          landed: (): boolean => context.git("rev-parse", "refs/remotes/origin/main") === tip,
        };
      },
    },
  ])(
    "checks the checkout, HEAD, and the tracking ref again after the authorizing read: $label",
    ({ change }) => {
      const context = planCliContext();
      const number = context.stubPlan();
      const round = codeRound(context, number);
      // The change lands during the final read, after the local check of the pages.
      const { argv, landed } = change(context, round);
      const env = duringRecheck(context, `state.commandOnReadOnce = ${JSON.stringify(argv)};`);
      refuse(runCodeRound(context, number, round, { env }), CHANGED);
      expect(landed()).toBe(true);
      expect(postCalls(context)).toEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses without a post when the checks after the authorizing read pass the publication window",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      const round = codeRound(context, number);
      // The first git call of the window stalls until the window ends it.
      const env = { ...onGitStatus(context, 3, "exec sleep 30"), PLAN_CLI_ROUND_WINDOW_MS: "1000" };
      refuse(
        runCodeRound(context, number, round, { env }),
        `${REFUSED}the checks after the authorizing read passed the publication window of 1000 ms; nothing was posted`,
      );
      expect(postCalls(context)).toEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  const failure = "Something went wrong while executing your query.";
  it.each([
    {
      // The post landed, and the reconciliation read names another issue node under the same URL.
      label: "another issue node",
      arrange: (context: PlanCliContext, number: number): void =>
        context.updateState((state) => {
          state.addCommentErrorAfterPostOnce = failure;
          state.afterMutationOnce = { issue: number, nodeId: "I_kwDOOtherIssue" };
        }),
    },
    {
      // The post landed, and the reconciliation read counts two assigned actors but lists only the viewer.
      label: "two assigned actors",
      arrange: (context: PlanCliContext, number: number): void =>
        context.updateState((state) => {
          state.addCommentErrorAfterPostOnce = failure;
          state.afterMutationOnce = { issue: number, assignedActorCount: 2 };
        }),
    },
    {
      // Nothing posted, and the reconciliation read answers for another viewer, the sole assignee, whose comment holds
      // the exact body.
      label: "another viewer",
      arrange: (context: PlanCliContext, number: number): void => {
        context.addIssueComment(
          number,
          `${planBlock(1)}\nReviewed export: plan-review round 1 blob ${blobId(context, body())}\n`,
          "someone-else",
        );
        context.updateState((state) => {
          state.addCommentErrorOnce = failure;
          state.afterMutationOnce = { issue: number, assignees: ["someone-else"] };
          state.viewerAfterMutationOnce = "someone-else";
        });
      },
    },
  ])(
    "reports unknown when the reconciliation read names another issue node, viewer, or assignee count: $label",
    ({ arrange }) => {
      const context = planCliContext();
      const number = context.stubPlan();
      arrange(context, number);
      const result = roundComment(
        context,
        number,
        "plan",
        1,
        inputsFolder(reviewInputs(context, number, "plan", 1)),
        [planBlock(1)],
      );
      expect(result.status, result.stderr).toBe(3);
      expect(result.stderr).toBe(
        `round-comment: unknown: round 1 may have posted on plan #${number}; reconcile with its comments before any retry\n`,
      );
      expect(postCalls(context)).toHaveLength(1);
      expect(readsAfterPost(context), "one reconciliation read").toBe(2);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses a read that passes the deadline and reconciles a post that passes it",
    () => {
      const env = { PLAN_CLI_ROUND_DEADLINE_MS: "5000" };
      const context = planCliContext();
      const number = context.stubPlan();
      const folder = inputsFolder(reviewInputs(context, number, "plan", 1));
      context.updateState((state) => {
        state.stallOnce = "read";
      });
      refuse(
        roundComment(context, number, "plan", 1, folder, [planBlock(1)], { env }),
        `${REFUSED}gh api graphql did not finish within its deadline`,
      );
      expect(postCalls(context)).toEqual([]);
      // The post lands, and its answer stalls.
      context.updateState((state) => {
        state.stallOnce = "post";
      });
      expectPosted(
        roundComment(context, number, "plan", 1, folder, [planBlock(1)], { env }),
        context,
        number,
        "plan-review",
        1,
        "pass",
      );
      expect(postCalls(context)).toHaveLength(1);
      expect(readsAfterPost(context), "one reconciliation read").toBe(2);
      expect(comments(context, number)).toHaveLength(1);
    },
    SPAWN_TIMEOUT_MS,
  );
});
