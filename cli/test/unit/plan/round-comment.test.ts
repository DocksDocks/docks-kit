import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, join } from "node:path";

import { BunServices } from "@effect/platform-bun";
import { Clock, Effect, Layer, Schema } from "effect";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import type { PinnedIssue, PinnedRepository } from "../../../src/plan/github/pinnedRead";
import { PlanOutput } from "../../../src/plan/output";
import { checkBlock, checkResponse, roundCommentBody } from "../../../src/plan/roundBlocks";
import { roundComment as runRoundComment } from "../../../src/plan/roundComment";
import { postRoundComment } from "../../../src/plan/roundPost";
import { readInputs, recordHeader, writeInputs } from "../../../src/plan/roundRecord";
import {
  HostUptime,
  PlanFiles,
  PlanProcess,
  PlanRepository,
  PlanServicesLive,
  PlanWaits,
  withProcessScope,
  type PublicationWindow,
} from "../../../src/plan/services";
import { LateStartError, PlanRefusal, UnknownPostError } from "../../../src/plan/types";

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
  sha256,
  shellQuote,
  resultsEdit,
  storedPlanPass,
} from "../../lib/plan/harness";
import type { StubChange } from "../../fixtures/gh-stub/state.ts";
import {
  ACCESS_DENIED,
  deniedRead,
  deniedListing,
  replacedOnFirstRead,
  replacedOnListing,
} from "../../lib/plan/folderSwap";
import { SPAWN_TIMEOUT_MS } from "../../lib/spawnTimeout";

// A command that a regression leaves waiting on a named pipe would block the test worker, which no case deadline can
// stop, so its child gets a deadline of its own, well inside the case.
const BLOCKING_CHILD_DEADLINE_MS = SPAWN_TIMEOUT_MS / 2;

const REFUSED = "round-comment: refused: ";
const CHANGED = `${REFUSED}the inputs changed; build the round again`;
const CLEAN = `${REFUSED}the checkout holds an uncommitted or untracked file; commit or restore each tracked change, and commit or remove each untracked file, then post again`;
const MISSING_TIP = `${REFUSED}refs/remotes/origin/main names no commit; fetch the default branch, then post again; when the default branch is no longer main, the inputs changed; build the round again`;
const movedHead = (current: string | undefined, reviewed: string): string =>
  `${REFUSED}HEAD ${current === undefined ? "names no commit," : `${current} is`} not the reviewed head ${reviewed}; check out the reviewed head and post again`;
const movedTip = (now: string, tip: string): string =>
  `${REFUSED}the inputs changed: refs/remotes/origin/main is ${now}, not the tip ${tip} of the round; fetch the default branch, update the branch, and build the round again`;
const changedInputs = (folder: string, phase: string, number: number): string =>
  `${REFUSED}--inputs ${folder} is not an unchanged inputs folder of ${phase} round 1 of plan #${number}; run review-inputs again with the arguments of the round, and when it prints the folder that the reviewers read, post again with that folder and the same --repo; when it prints another folder, the inputs changed; build the round again`;
const unusableInstructions = (cause: string): string =>
  `${REFUSED}${cause}; build the base-instructions folder of round 1 again with the block of plan-manager phase 6, then post again`;
const PANEL = `${REFUSED}a code round takes one block with the full or delta heading, or three lens blocks in the order correctness, spec-and-tests, text-and-safety`;

const planBlock = (round: number, verdict = "pass", extra = ""): string =>
  `### Plan review round ${round}\n\nplan-review: ${verdict}\n${extra}`;
const lensBlock = (round: number, lens: string, extra = "", verdict = "pass"): string =>
  `### Code review round ${round}, lens ${lens}\n\ncode-review: ${verdict}\n${extra}`;
// The block of a full code round 1 that asks for fixes.
const CODE_BLOCK =
  "### Code review round 1\n\ncode-review: fixes-required\n\n- [HIGH] Bug - src/a.ts:1 - b drops a record\n";
const response = (round: number, text = "Noted the findings.\n"): string =>
  `#### Manager response to round ${round}\n\n${text}`;

// Block the calling thread for `milliseconds`.
const pause = (milliseconds: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
};

// The clocks of a case: the monotonic clock in nanoseconds, the wall clock in milliseconds, and the uptime of the host
// in seconds.
interface Clocks {
  readonly monotonicNs: bigint;
  readonly wallMs: number;
  readonly uptimeS: number;
}

// Run `effect` on the fixed `clocks`: the Effect clock and the uptime of the host.
const onClocks =
  (clocks: Clocks) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> => {
    const monotonic = clocks.monotonicNs;
    const wall = BigInt(clocks.wallMs) * 1_000_000n;
    const clock: Clock.Clock = {
      currentTimeMillisUnsafe: () => clocks.wallMs,
      currentTimeMillis: Effect.succeed(clocks.wallMs),
      currentTimeNanosUnsafe: () => wall,
      currentTimeNanos: Effect.succeed(wall),
      monotonicTimeNanosUnsafe: () => monotonic,
      monotonicTimeNanos: Effect.succeed(monotonic),
      sleep: () => Effect.void,
    };
    return effect.pipe(
      Effect.provideService(Clock.Clock, clock),
      Effect.provideService(HostUptime, { secondsUnsafe: () => clocks.uptimeS }),
    );
  };

// A publication window of 15 s that opened at zero on every clock, and clocks inside it: the uptime counts two seconds
// more than it reads, its allowance for readings of whole seconds.
const WINDOW: PublicationWindow = {
  start: { monotonic: 0n, wall: 0, uptime: 0 },
  milliseconds: 15_000,
};
const INSIDE: Clocks = { monotonicNs: 14_999_000_000n, wallMs: 14_999, uptimeS: 12 };

// The start of `touch`, which writes `marker`, through `runStartingBy` in `WINDOW` on `clocks`.
const startOnClocks = (marker: string, clocks: Clocks) =>
  Effect.gen(function* () {
    const processes = yield* PlanProcess;
    return yield* processes.runStartingBy(WINDOW, "touch", [marker]);
  }).pipe(Effect.provide(PlanProcess.layer), onClocks(clocks));

interface RoundOptions {
  readonly response?: string | Uint8Array;
  readonly instructions?: string;
  readonly repo?: string;
  /** Variables of the command environment, such as the deadline test hook. */
  readonly env?: NodeJS.ProcessEnv;
  /** The deadline of the command child, for a case whose regression would block on a named pipe. */
  readonly deadlineMs?: number;
}

interface DamagedInputs {
  readonly folder: string;
  readonly result: PlanResult;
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
    { env: options.env, deadlineMs: options.deadlineMs },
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

// Post `text` on plan `number` as `author`, dated a second after its latest comment, as a later post on GitHub: the
// fake gh dates its own posts by its clock and the harness dates its comments by their IDs.
function postLater(
  context: PlanCliContext,
  number: number,
  text: string,
  author = "plan-agent",
): void {
  context.addIssueComment(number, text, author);
  context.updateIssue(number, (entry) => {
    const all = entry.comments ?? [];
    const latest = Math.max(
      ...all.flatMap((comment) =>
        comment.createdAt === undefined ? [] : [Date.parse(comment.createdAt)],
      ),
    );
    const added = all.at(-1);
    if (added) added.createdAt = new Date(latest + 1000).toISOString();
  });
}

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

// A code round 1 of plan `number`: the candidate, its inputs folder, the base-instructions folder that built it, and a
// rebuilt base-instructions folder.
function codeRound(context: PlanCliContext, number: number) {
  const { base, head } = codeCandidate(
    context,
    { "src/a.ts": "a\n" },
    { "src/a.ts": "b\n", "docs/a.md": "doc\n" },
  );
  const instructions = baseInstructions(context, number, 1);
  const build = (): PlanResult =>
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
    );
  const folder = inputsFolder(build());
  const rebuilt = baseInstructions(context, number, 1, undefined, "Re8uiL");
  return { base, head, folder, rebuilt, build };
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
      `    calls=$(($(cat ${shellQuote(count)} 2>/dev/null || echo 0) + 1))`,
      `    echo "$calls" > ${shellQuote(count)}`,
      `    if [ "$calls" -eq ${call} ]; then ${action}; fi ;;`,
      "esac",
      `exec ${shellQuote(real)} "$@"`,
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
  return onGitStatus(context, 2, `bun ${shellQuote(hook)} || exit 1`);
}

// A code round of plan `number` with `blocks`, three passing lens blocks by default, run with `options` beside the
// rebuilt instructions.
function runCodeRound(
  context: PlanCliContext,
  number: number,
  round: { readonly folder: string; readonly rebuilt: string },
  options: RoundOptions = {},
  blocks: ReadonlyArray<string> = LENSES.map((lens) => lensBlock(1, lens)),
): PlanResult {
  return roundComment(context, number, "code", 1, round.folder, blocks, {
    instructions: round.rebuilt,
    ...options,
  });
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
      const request: unknown = JSON.parse(state.inputs?.at(-1) ?? "{}");
      Schema.asserts(
        Schema.Struct({
          query: Schema.optionalKey(Schema.NullOr(Schema.String)),
          variables: Schema.optionalKey(Schema.Unknown),
        }),
        request,
      );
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
      blocks: [CODE_BLOCK],
    },
  ])(
    "posts a code round with its Reviewed head and plan copy line: $label",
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
      // The plan copy is the round's `plan.md`, which `round-comment` checked against the issue body.
      const copy = blobId(context, readFileSync(join(folder, "plan.md")));
      expect(posted).toBe(
        `${blocks.map((block) => `${block}\n`).join("")}Reviewed head: ${head} base tip ${base} plan copy ${copy}\n`,
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  // A plan pass of round 1 on the stored export `body()`, then a Verification Results edit of the live body, so that
  // a code round gets a plan diff.
  const passedPlan = (context: PlanCliContext, number: number): string =>
    storedPlanPass(context, number, resultsEdit(body()));

  it(
    "posts a code round with a plan diff",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      passedPlan(context, number);
      const { folder, rebuilt } = codeRound(context, number);
      expect(existsSync(join(folder, "plan.diff"))).toBe(true);
      expectPosted(
        roundComment(context, number, "code", 1, folder, [CODE_BLOCK], { instructions: rebuilt }),
        context,
        number,
        "code-review",
        1,
        "fixes-required",
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses a code round after a new plan pass",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      passedPlan(context, number);
      const { folder, rebuilt } = codeRound(context, number);
      // A plan pass of the plan copy after the inputs: their plan diff no longer starts at the latest plan pass.
      const copy = blobId(context, readFileSync(join(folder, "plan.md")));
      context.addIssueComment(
        number,
        `### Plan review round 2\n\nplan-review: pass\n\nReviewed export: plan-review round 2 blob ${copy}\n\n#### Manager response to round 1\n\nNo finding to answer.\n`,
      );
      refuse(
        roundComment(context, number, "code", 1, folder, [CODE_BLOCK], { instructions: rebuilt }),
        CHANGED,
      );
      expect(comments(context, number)).toHaveLength(2);
      expect(postCalls(context)).toEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses as changed inputs when only the rebuilt plan diff differs",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      passedPlan(context, number);
      const { folder, rebuilt } = codeRound(context, number);
      context.git("config", "diff.noprefix", "true");
      refuse(
        roundComment(context, number, "code", 1, folder, [CODE_BLOCK], { instructions: rebuilt }),
        CHANGED,
      );
      expect(postCalls(context)).toEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses inputs without a plan-pass line",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      // No plan pass, so the inputs hold no plan diff and only the missing `plan-pass` line can change the outcome.
      const { folder, rebuilt } = codeRound(context, number);
      // The record without its `plan-pass -` line, in a folder named by the digest of that record, as a folder of an
      // older docks-kit is: every other check of the inputs passes.
      const record = readFileSync(join(folder, "inputs.txt"), "utf8")
        .split("\n")
        .filter((line) => !line.startsWith("plan-pass "))
        .join("\n");
      writeFileSync(join(folder, "inputs.txt"), record);
      const renamed = folder.replace(/[0-9a-f]{64}$/, sha256(record));
      renameSync(folder, renamed);
      refuse(
        roundComment(context, number, "code", 1, renamed, [CODE_BLOCK], { instructions: rebuilt }),
        CHANGED,
      );
      expect(postCalls(context)).toEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses a plan diff with an empty patch",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      const blob = passedPlan(context, number);
      const { folder, rebuilt } = codeRound(context, number);
      const copy = blobId(context, readFileSync(join(folder, "plan.md")));
      // A git that reports a change of a blob diff with no patch, as a diff cut short would; every other call runs the
      // real git.
      const real = spawnSync("sh", ["-c", "command -v git"], {
        env: context.env,
        encoding: "utf8",
      });
      expect(real.status, real.stderr).toBe(0);
      const bin = join(context.scratch, ".git", "short-git");
      mkdirSync(bin);
      writeFileSync(
        join(bin, "git"),
        `#!/bin/sh\nfor a in "$@"; do\n  if [ "$a" = --exit-code ]; then\n    for b in "$@"; do [ "$b" = --numstat ] && exec ${shellQuote(real.stdout.trim())} "$@"; done\n    exit 1\n  fi\ndone\nexec ${shellQuote(real.stdout.trim())} "$@"\n`,
        { mode: 0o755 },
      );
      refuse(
        roundComment(context, number, "code", 1, folder, [CODE_BLOCK], {
          instructions: rebuilt,
          env: { PATH: `${bin}${delimiter}${context.env["PATH"] ?? ""}` },
        }),
        `${REFUSED}git diff of blobs ${blob} and ${copy} reported a change with an empty patch`,
      );
      expect(postCalls(context)).toEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it.each([
    {
      label: "a CRLF block",
      round: 1,
      block: "### Plan review round 1\r\n\r\nplan-review: pass\r\n\r\nÜber alles.\r\n",
      answer: undefined,
      expected: (block: string, blob: string): string =>
        `${block}\nReviewed export: plan-review round 1 blob ${blob}\n`,
    },
    {
      label: "a bare block end and a CRLF response",
      round: 2,
      block: "### Plan review round 2\r\n\r\nplan-review: pass",
      answer: "#### Manager response to round 1\r\n\r\nNo finding to answer.\r\n",
      expected: (block: string, blob: string): string =>
        `${block}\n\nReviewed export: plan-review round 2 blob ${blob}\n\n#### Manager response to round 1\r\n\r\nNo finding to answer.\r\n`,
    },
  ])(
    "keeps the block and response bytes, CRLF included: $label",
    ({ round, block, answer, expected }) => {
      const context = planCliContext();
      const number = context.stubPlan();
      const folder = inputsFolder(reviewInputs(context, number, "plan", round));
      expect(
        expectPosted(
          roundComment(
            context,
            number,
            "plan",
            round,
            folder,
            [block],
            answer === undefined ? {} : { response: answer },
          ),
          context,
          number,
          "plan-review",
          round,
          "pass",
        ),
      ).toBe(expected(block, blobId(context, body())));
    },
    SPAWN_TIMEOUT_MS,
  );

  const expectRefusalMessage = (thunk: () => unknown, message: string): void => {
    let thrown: unknown;
    try {
      thunk();
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(PlanRefusal);
    expect(thrown instanceof PlanRefusal ? thrown.message : thrown).toBe(message);
  };

  it("checkBlock returns heading suffixes for code blocks and refuses round mismatches", () => {
    expect(checkBlock(lensBlock(1, "correctness"), 1, "code", 1)).toBe(", lens correctness");
    expect(
      [
        lensBlock(1, "spec-and-tests"),
        lensBlock(1, "correctness"),
        lensBlock(1, "text-and-safety"),
      ].map((block, index) => checkBlock(block, index + 1, "code", 1)),
    ).toStrictEqual([", lens spec-and-tests", ", lens correctness", ", lens text-and-safety"]);
    expect(
      LENSES.slice(0, 2).map((lens, index) => checkBlock(lensBlock(1, lens), index + 1, "code", 1)),
    ).toStrictEqual([", lens correctness", ", lens spec-and-tests"]);
    expect(checkBlock("### Code review round 1, delta\n\ncode-review: pass\n", 1, "code", 1)).toBe(
      ", delta",
    );
    expectRefusalMessage(
      () => checkBlock(lensBlock(2, "correctness"), 1, "code", 1),
      "block 1 names no code review round 1",
    );
  });

  it.each([
    { label: "a single lens block", blocks: [lensBlock(1, "correctness")], message: PANEL },
    {
      label: "lens blocks out of order",
      blocks: [
        lensBlock(1, "spec-and-tests"),
        lensBlock(1, "correctness"),
        lensBlock(1, "text-and-safety"),
      ],
      message: PANEL,
    },
    {
      label: "two lens blocks",
      blocks: LENSES.slice(0, 2).map((lens) => lensBlock(1, lens)),
      message: PANEL,
    },
    {
      label: "a delta block without a delta patch",
      blocks: ["### Code review round 1, delta\n\ncode-review: pass\n"],
      message: `${REFUSED}a delta block needs a delta patch in the inputs`,
    },
  ])(
    "refuses code blocks of another shape or round: $label",
    ({ blocks, message }) => {
      const context = planCliContext();
      const number = context.stubPlan();
      const { folder, rebuilt } = codeRound(context, number);
      refuse(
        roundComment(context, number, "code", 1, folder, blocks, { instructions: rebuilt }),
        message,
      );
      expect(postCalls(context)).toEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it.each([
    {
      label: "a fence closed in the next lens block",
      kind: "code" as const,
      block: lensBlock(1, "correctness", "\n```text\n"),
    },
    {
      label: "a plan block before the evidence",
      kind: "plan" as const,
      block: planBlock(1, "pass", "\n~~~\nan example\n"),
    },
  ])("checkBlock refuses a block that leaves a fence open: $label", ({ kind, block }) => {
    expectRefusalMessage(
      () => checkBlock(block, 1, kind, 1),
      "block 1 leaves the fence of line 5 open",
    );
  });

  it.each([
    {
      label: "a Reviewed export line",
      kind: "plan" as const,
      index: 1,
      block: planBlock(
        1,
        "pass",
        `\nReviewed export: plan-review round 1 blob ${"a".repeat(40)}\n`,
      ),
      line: "block 1 holds a line that only the manager writes: line 5",
    },
    {
      label: "a manager response heading",
      kind: "plan" as const,
      index: 1,
      block: planBlock(1, "pass", "\n#### Manager response to round 1\n"),
      line: "block 1 holds a line that only the manager writes: line 5",
    },
    {
      label: "a Plan pass line",
      kind: "plan" as const,
      index: 1,
      block: planBlock(1, "pass", "Plan pass: item 1, round 1\n"),
      line: "block 1 holds a line that only the manager writes: line 4",
    },
    {
      label: "a second plan review heading",
      kind: "plan" as const,
      index: 1,
      block: planBlock(1, "pass", "\n### Plan review round 1\n\nplan-review: pass\n"),
      line: "block 1 holds a line that only the manager writes: line 5",
    },
    {
      label: "a Reviewed head line in a lens block",
      kind: "code" as const,
      index: 2,
      block: lensBlock(
        1,
        "spec-and-tests",
        `\nReviewed head: ${"a".repeat(40)} base tip ${"b".repeat(40)}\n`,
      ),
      line: "block 2 holds a line that only the manager writes: line 5",
    },
  ])(
    "checkBlock refuses a block that claims a manager-owned line: $label",
    ({ kind, index, block, line }) => {
      expectRefusalMessage(() => checkBlock(block, index, kind, 1), line);
    },
  );

  it.each([
    {
      label: "an earlier heading in a fence",
      block: planBlock(1, "repair", "\n```text\n### Plan review round 1\nplan-review: pass\n```\n"),
      verdict: "repair",
    },
    { label: "a blank first line", block: `\n${planBlock(1)}`, verdict: "pass" },
  ])("checkBlock and roundCommentBody accept a block with $label", async ({ block, verdict }) => {
    expect(checkBlock(block, 1, "plan", 1)).toBe("");
    const built = await Effect.runPromise(
      roundCommentBody(REFUSED, 1, [block], undefined, { kind: "plan", blob: "a".repeat(40) }),
    );
    expect(built.verdict).toBe(verdict);
  });

  const grammar = "the response holds a line that the review grammar reads: line 3";
  it.each([
    { label: "a verdict line", answer: response(1, "plan-review: pass\n"), message: grammar },
    {
      label: "a finding line",
      answer: response(1, "- [HIGH] goal_fit - Goal - the goal names no owner\n"),
      message: grammar,
    },
    {
      label: "a review heading",
      answer: response(1, "### Code review round 2\n"),
      message: grammar,
    },
    {
      label: "a quoted verdict",
      answer: response(1, "> **Code-review:** blocked\n"),
      message: grammar,
    },
    {
      label: "a record field line",
      answer: response(1, "Plan pass: item 1, round 1\n"),
      message: "the response holds a record field line: line 3",
    },
    {
      label: "another response heading",
      answer: response(1, "#### Manager response to round 1\n"),
      message: "the response holds another manager response heading: line 3",
    },
    {
      label: "the heading of another round",
      answer: response(2),
      message: "the response does not start with the line #### Manager response to round 1",
    },
  ])(
    "checkResponse refuses a response that the round comment cannot hold: $label",
    ({ answer, message }) => {
      expectRefusalMessage(() => checkResponse(answer, 2), message);
    },
  );

  it.each([
    {
      label: "a filing line in a block",
      check: () => checkBlock(planBlock(1, "pass", "\nFollow-up issue: pending\n"), 1, "plan", 1),
      message: "block 1 holds a filing or archive record line: line 5",
    },
    {
      label: "an indented archive line in a block",
      check: () =>
        checkBlock(planBlock(1, "pass", "\n  Archived as parent: children #4, #5\n"), 1, "plan", 1),
      message: "block 1 holds a filing or archive record line: line 5",
    },
    {
      label: "a fenced archive line in the response",
      check: () =>
        checkResponse(response(1, "```text\nArchived with landing pull request #5\n```\n"), 2),
      message: "the response holds a filing or archive record line: line 4",
    },
    {
      label: "a follow-up issue URL in the response",
      check: () =>
        checkResponse(
          response(1, "Follow-up issue: https://github.com/DocksDocks/fixture/issues/9\n"),
          2,
        ),
      message: "the response holds a record field line: line 3",
    },
  ])(
    "refuses a filing or archive record line in a block or the response: $label",
    ({ check, message }) => {
      expectRefusalMessage(check, message);
    },
  );

  it(
    "round-comment refuses an invalid block or response without posting",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      refuse(
        planRound(context, number, planBlock(1, "pass", "\n~~~\nan example\n")),
        `${REFUSED}block 1 leaves the fence of line 5 open`,
      );
      const folder = inputsFolder(reviewInputs(context, number, "plan", 2));
      refuse(
        roundComment(context, number, "plan", 2, folder, [planBlock(2)], {
          response: response(1, "plan-review: pass\n"),
        }),
        `${REFUSED}${grammar}`,
      );
      expect(postCalls(context)).toEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it.each([
    {
      label: "the export file",
      phase: "plan-review",
      run: (context: PlanCliContext, number: number): DamagedInputs => {
        const folder = inputsFolder(reviewInputs(context, number, "plan", 1));
        writeFileSync(join(folder, "export.md"), `${body()}\nOne more line.\n`);
        return { folder, result: roundComment(context, number, "plan", 1, folder, [planBlock(1)]) };
      },
    },
    {
      label: "a removed focus patch",
      phase: "code-review",
      run: (context: PlanCliContext, number: number): DamagedInputs => {
        const round = codeRound(context, number);
        unlinkSync(join(round.folder, "text-and-safety.diff"));
        return { folder: round.folder, result: runCodeRound(context, number, round) };
      },
    },
    {
      // A saved file that became a folder is a changed input, not a file read failure.
      label: "a saved patch that is now a folder",
      phase: "code-review",
      run: (context: PlanCliContext, number: number): DamagedInputs => {
        const round = codeRound(context, number);
        unlinkSync(join(round.folder, "full.diff"));
        mkdirSync(join(round.folder, "full.diff"));
        return { folder: round.folder, result: runCodeRound(context, number, round) };
      },
    },
    {
      // The link reaches the recorded bytes, but an artifact is a regular file.
      label: "a link to the same patch bytes",
      phase: "code-review",
      run: (context: PlanCliContext, number: number): DamagedInputs => {
        const round = codeRound(context, number);
        const saved = join(round.folder, "full.diff");
        const moved = join(context.scratch, ".git", "full.diff");
        renameSync(saved, moved);
        symlinkSync(moved, saved);
        return { folder: round.folder, result: runCodeRound(context, number, round) };
      },
    },
    {
      // A read of a pipe without a writer would wait for one.
      label: "a named pipe in place of a patch",
      phase: "code-review",
      run: (context: PlanCliContext, number: number): DamagedInputs => {
        const round = codeRound(context, number);
        const saved = join(round.folder, "full.diff");
        unlinkSync(saved);
        expect(spawnSync("mkfifo", [saved]).status).toBe(0);
        const result = runCodeRound(context, number, round, {
          deadlineMs: BLOCKING_CHILD_DEADLINE_MS,
        });
        return { folder: round.folder, result };
      },
    },
    {
      label: "an inputs folder reached by a link",
      phase: "code-review",
      run: (context: PlanCliContext, number: number): DamagedInputs => {
        const round = codeRound(context, number);
        const elsewhere = join(context.scratch, ".git", "elsewhere");
        mkdirSync(elsewhere);
        const folder = join(elsewhere, basename(round.folder));
        symlinkSync(round.folder, folder);
        return { folder, result: runCodeRound(context, number, { ...round, folder }) };
      },
    },
  ])(
    "names an inputs folder that is gone or changed and posts nothing: $label",
    ({ phase, run }) => {
      const context = planCliContext();
      const number = context.stubPlan();
      const { folder, result } = run(context, number);
      refuse(result, changedInputs(folder, phase, number));
      expect(postCalls(context)).toEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it.each<{ label: string; files: Readonly<Record<string, string>>; suffix: string }>([
    {
      label: "a rebuilt instruction file",
      files: { MANIFEST: "AGENTS.md\n", "AGENTS.md": "# Other\n" },
      suffix: "Ch4ng3",
    },
    {
      label: "an extra rebuilt instruction file",
      files: { MANIFEST: "AGENTS.md\n", "AGENTS.md": "# Rules\n", "REVIEW.md": "# Review\n" },
      suffix: "Ext4aF",
    },
  ])(
    "refuses as changed inputs when the rebuilt instruction files differ: $label",
    ({ files, suffix }) => {
      const context = planCliContext();
      const number = context.stubPlan();
      const round = codeRound(context, number);
      const rebuilt = baseInstructions(context, number, 1, files, suffix);
      refuse(runCodeRound(context, number, { ...round, rebuilt }), CHANGED);
      expect(postCalls(context)).toEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  const notFolder = (folder: string): string =>
    `--instructions ${folder} is not a base-instructions folder of round 1 in the review folder`;

  it.each([
    {
      label: "a gone folder",
      unusable: (_context: PlanCliContext, _number: number, rebuilt: string): string => {
        rmSync(rebuilt, { recursive: true });
        return rebuilt;
      },
      cause: notFolder,
    },
    {
      label: "a folder of another round",
      unusable: (context: PlanCliContext, number: number): string =>
        baseInstructions(context, number, 2, undefined, "R0und2"),
      cause: notFolder,
    },
    {
      label: "a folder without MANIFEST",
      unusable: (context: PlanCliContext, number: number): string =>
        baseInstructions(context, number, 1, { "AGENTS.md": "# Rules\n" }, "NoMan1"),
      cause: (folder: string): string => `--instructions ${folder} holds no MANIFEST`,
    },
  ])(
    "names an unusable rebuilt instructions folder with its recovery, posts nothing, and posts after the folder is built again: $label",
    ({ unusable, cause }) => {
      const context = planCliContext();
      const number = context.stubPlan();
      const round = codeRound(context, number);
      const folder = unusable(context, number, round.rebuilt);
      refuse(
        runCodeRound(context, number, { ...round, rebuilt: folder }),
        unusableInstructions(cause(folder)),
      );
      expect(postCalls(context)).toEqual([]);
      const rebuilt = baseInstructions(context, number, 1, undefined, "Bu1lt2");
      expectPosted(
        runCodeRound(context, number, { ...round, rebuilt }),
        context,
        number,
        "code-review",
        1,
        "pass",
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "posts after a rerun replaces a saved patch that is now a folder",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      const round = codeRound(context, number);
      const saved = join(round.folder, "full.diff");
      const bytes = readFileSync(saved);
      unlinkSync(saved);
      mkdirSync(saved);
      refuse(
        runCodeRound(context, number, round),
        changedInputs(round.folder, "code-review", number),
      );
      // The rebuild that the refusal asks for: the same review-inputs call on the same commits.
      expect(inputsFolder(round.build())).toBe(round.folder);
      expect(lstatSync(saved).isFile()).toBe(true);
      expect(readFileSync(saved)).toEqual(bytes);
      expectPosted(runCodeRound(context, number, round), context, number, "code-review", 1, "pass");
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

  const detachAtHead = (context: PlanCliContext, round: { readonly head: string }): void => {
    context.git("checkout", "--quiet", "--detach", round.head);
  };

  it.each([
    {
      label: "HEAD moved",
      change: (context: PlanCliContext, round: { readonly head: string }): string => {
        commitFiles(context, { "src/a.ts": "c\n" }, "after the dispatch");
        return movedHead(context.git("rev-parse", "HEAD"), round.head);
      },
      recover: detachAtHead,
    },
    {
      // An unborn branch with an empty index keeps the checkout clean; only HEAD names no commit.
      label: "HEAD names no commit",
      change: (context: PlanCliContext, round: { readonly head: string }): string => {
        context.git("symbolic-ref", "HEAD", "refs/heads/unborn");
        context.git("rm", "-r", "-f", "--quiet", ".");
        return movedHead(undefined, round.head);
      },
      recover: detachAtHead,
    },
    {
      label: "an untracked file",
      change: (context: PlanCliContext): string => {
        writeFileSync(join(context.scratch, "untracked.txt"), "x\n");
        return CLEAN;
      },
      recover: (context: PlanCliContext): void => {
        unlinkSync(join(context.scratch, "untracked.txt"));
      },
    },
    {
      label: "a changed tracked file",
      change: (context: PlanCliContext): string => {
        writeFileSync(join(context.scratch, "src", "a.ts"), "c\n");
        return CLEAN;
      },
      recover: (context: PlanCliContext): void => {
        context.git("checkout", "--quiet", "--", "src/a.ts");
      },
    },
  ])(
    "names the failed local condition with its recovery, posts nothing, and posts after that recovery: $label",
    ({ change, recover }) => {
      const context = planCliContext();
      const number = context.stubPlan();
      const round = codeRound(context, number);
      const refusal = change(context, round);
      refuse(runCodeRound(context, number, round), refusal);
      expect(postCalls(context)).toEqual([]);
      recover(context, round);
      expectPosted(runCodeRound(context, number, round), context, number, "code-review", 1, "pass");
    },
    SPAWN_TIMEOUT_MS,
  );

  it.each([
    {
      label: "the tip moved",
      move: (context: PlanCliContext, round: { readonly base: string }): string => {
        const tip = sameTree(context, round.base, round.base);
        context.git("update-ref", "refs/remotes/origin/main", tip);
        return tip;
      },
    },
    {
      // A tip that moved along HEAD changes the merge base.
      label: "the tip moved along HEAD",
      move: (context: PlanCliContext, round: { readonly head: string }): string => {
        context.git("update-ref", "refs/remotes/origin/main", round.head);
        return round.head;
      },
    },
  ])(
    "refuses as changed inputs when the tip or the merge base moved: $label",
    ({ move }) => {
      const context = planCliContext();
      const number = context.stubPlan();
      const round = codeRound(context, number);
      const tip = context.git("rev-parse", "refs/remotes/origin/main");
      const now = move(context, round);
      refuse(runCodeRound(context, number, round), movedTip(now, tip));
      expect(postCalls(context)).toEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  // `after` counts the reads of the command: 1 is its second comments page, 2 its final read after the last page.
  it.each([
    {
      label: "the body on the second page",
      change: { afterReads: 1, body: `${body()}\nOne more line.\n` },
      reason: "body",
    },
    {
      label: "the assignees in the final read",
      change: { afterReads: 2, assignees: ["plan-agent", "someone-else"] },
      reason: "assigned actors",
    },
    {
      label: "the node ID in the final read",
      change: { afterReads: 2, nodeId: "I_other" },
      reason: "issue node ID",
    },
    {
      label: "the node ID on the second page",
      change: { afterReads: 1, nodeId: "I_other" },
      reason: "issue node ID",
    },
  ])(
    "refuses when the body, the assignee, or the issue node ID changed during the pages or the final read: $label",
    ({ change, reason }: { change: StubChange & { afterReads: number }; reason: string }) => {
      const context = planCliContext();
      const number = context.stubPlan();
      fillPages(context, number);
      const folder = inputsFolder(reviewInputs(context, number, "plan", 1));
      const reads = context.issue(number).graphqlReads ?? 0;
      context.schedule(number, { ...change, afterReads: reads + change.afterReads });
      refuse(
        roundComment(context, number, "plan", 1, folder, [planBlock(1)]),
        `${REFUSED}plan #${number} changed during the read (${reason})`,
      );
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

  it.each([
    {
      label: "an issue URL of another repository",
      arrange: (context: PlanCliContext, number: number): RoundOptions => {
        context.updateIssue(number, (entry) => {
          entry.url = "https://github.com/Other/fixture/issues/1";
        });
        return {};
      },
      message: (number: number): string =>
        `${REFUSED}plan #${number} reads as https://github.com/Other/fixture/issues/1, not https://${REVIEW_TARGET}/issues/${number}`,
    },
    {
      // A former name resolves to the repository, but the inputs record the current target.
      label: "a former name of the repository",
      arrange: (context: PlanCliContext): RoundOptions => {
        context.updateState((state) => {
          state.repo.formerNames = ["DocksDocks/old-fixture"];
        });
        return { repo: "github.com/DocksDocks/old-fixture" };
      },
      message: (number: number, folder: string): string =>
        changedInputs(folder, "plan-review", number),
    },
  ])(
    "refuses an issue outside the --repo target: $label",
    ({ arrange, message }) => {
      const context = planCliContext();
      const number = context.stubPlan();
      const folder = inputsFolder(reviewInputs(context, number, "plan", 1));
      refuse(
        roundComment(context, number, "plan", 1, folder, [planBlock(1)], arrange(context, number)),
        message(number, folder),
      );
      expect(postCalls(context)).toEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  // A plan round 1 that asks for a repair, posted by the viewer.
  const repairRound = (context: PlanCliContext, number: number): void =>
    expectSuccess(
      planRound(
        context,
        number,
        planBlock(1, "repair", "\n- [MEDIUM] goal_fit - Goal - the goal names no owner\n"),
      ),
      "plan round 1",
    );

  it.each([
    {
      label: "round 2 without a response",
      round: 2,
      answer: undefined,
      message: `${REFUSED}round 2 needs --response with the manager response to round 1`,
    },
    {
      label: "round 1 with a response",
      round: 1,
      answer: response(0),
      message: `${REFUSED}round 1 takes no --response`,
    },
    {
      // Only a response of the sole assignee stands for the response of round 2.
      label: "round 2 after a foreign response",
      round: 2,
      answer: undefined,
      before: (context: PlanCliContext, number: number): void => {
        repairRound(context, number);
        postLater(context, number, response(1), "someone-else");
      },
      message: `${REFUSED}round 2 needs --response with the manager response to round 1`,
    },
    {
      // A posted response counts only for the round that its heading names.
      label: "round 2 after a round 2 response",
      round: 2,
      answer: undefined,
      before: (context: PlanCliContext, number: number): void => {
        repairRound(context, number);
        postLater(context, number, response(2));
      },
      message: `${REFUSED}round 2 needs --response with the manager response to round 1`,
    },
    {
      label: "round 2 after a quoted response",
      round: 2,
      answer: undefined,
      before: (context: PlanCliContext, number: number): void => {
        repairRound(context, number);
        postLater(context, number, `> ${response(1)}`);
      },
      message: `${REFUSED}round 2 needs --response with the manager response to round 1`,
    },
    {
      label: "round 2 after a heading below line 1",
      round: 2,
      answer: undefined,
      before: (context: PlanCliContext, number: number): void => {
        repairRound(context, number);
        postLater(context, number, `Repaired the goal.\n\n${response(1)}`);
      },
      message: `${REFUSED}round 2 needs --response with the manager response to round 1`,
    },
    {
      // The posted response to round 1 answers round 1 only: round 3 needs the response to round 2.
      label: "round 3 after a response to round 1",
      round: 3,
      answer: undefined,
      before: (context: PlanCliContext, number: number): void => {
        repairRound(context, number);
        postLater(context, number, response(1, "Repaired the goal.\n"));
        expectSuccess(
          roundComment(
            context,
            number,
            "plan",
            2,
            inputsFolder(reviewInputs(context, number, "plan", 2)),
            [planBlock(2, "repair", "\n- [MEDIUM] goal_fit - Goal - the goal names no owner\n")],
          ),
          "plan round 2",
        );
      },
      message: `${REFUSED}round 3 needs --response with the manager response to round 2`,
    },
  ])(
    "refuses a missing or extra manager response: $label",
    ({ round, answer, before, message }) => {
      const context = planCliContext();
      const number = context.stubPlan();
      before?.(context, number);
      const posts = postCalls(context).length;
      const folder = inputsFolder(reviewInputs(context, number, "plan", round));
      refuse(
        roundComment(
          context,
          number,
          "plan",
          round,
          folder,
          [planBlock(round)],
          answer === undefined ? {} : { response: answer },
        ),
        message,
      );
      expect(postCalls(context)).toHaveLength(posts);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "posts round 2 after a posted response",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      const blob = blobId(context, body());
      repairRound(context, number);
      postLater(context, number, response(1, "Repaired the goal.\n"));
      const folder = inputsFolder(reviewInputs(context, number, "plan", 2));
      // The round comment ends at its receipt, so the thread holds one response to round 1.
      expect(
        expectPosted(
          roundComment(context, number, "plan", 2, folder, [planBlock(2)]),
          context,
          number,
          "plan-review",
          2,
          "pass",
        ),
      ).toBe(`${planBlock(2)}\nReviewed export: plan-review round 2 blob ${blob}\n`);
    },
    SPAWN_TIMEOUT_MS,
  );

  // Code round 2 of the case of #443 after code round 1 `first`: the default branch moved, so the round reviews the head
  // that merges the new base tip.
  function movedCodeRound(
    context: PlanCliContext,
    number: number,
    first: { readonly base: string },
  ): { readonly folder: string; readonly head: string; readonly base: string } {
    context.git("checkout", "--quiet", "--detach", first.base);
    const base = commitFiles(context, { "src/b.ts": "b\n" }, "base 2");
    context.git("update-ref", "refs/remotes/origin/main", base);
    context.git("checkout", "--quiet", "work");
    context.git("merge", "--quiet", "--no-edit", base);
    const head = context.git("rev-parse", "HEAD");
    const folder = inputsFolder(
      reviewInputs(
        context,
        number,
        "code",
        2,
        "--head",
        head,
        "--base",
        base,
        "--instructions",
        baseInstructions(context, number, 2),
      ),
    );
    return { folder, head, base };
  }
  const CODE_ROUND_2 = "### Code review round 2\n\ncode-review: pass\n";
  const codeRound2 = (context: PlanCliContext, number: number, folder: string): PlanResult =>
    roundComment(context, number, "code", 2, folder, [CODE_ROUND_2], {
      instructions: baseInstructions(context, number, 2, undefined, "Re8uiL"),
    });

  it(
    "posts code round 2 after a posted pass response",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      const first = codeRound(context, number);
      expectSuccess(runCodeRound(context, number, first), "code round 1");
      postLater(
        context,
        number,
        response(1, `Landing: Code pass item 1, reviewed head ${first.head}\n`),
      );
      const { folder, head, base } = movedCodeRound(context, number, first);
      const posted = expectPosted(
        codeRound2(context, number, folder),
        context,
        number,
        "code-review",
        2,
        "pass",
      );
      const copy = blobId(context, readFileSync(join(folder, "plan.md")));
      expect(posted).toBe(
        `${CODE_ROUND_2}\nReviewed head: ${head} base tip ${base} plan copy ${copy}\n`,
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  // The window of code round 1 ends at the next review of either kind: a plan response with the same round number
  // after a plan review is no response to code round 1.
  it(
    "refuses code round 2 after a plan response between the code rounds",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      const first = codeRound(context, number);
      expectSuccess(runCodeRound(context, number, first), "code round 1");
      postLater(
        context,
        number,
        planBlock(1, "repair", "\n- [MEDIUM] goal_fit - Goal - the goal names no owner\n"),
      );
      postLater(context, number, response(1, "Repaired the goal.\n"));
      const { folder } = movedCodeRound(context, number, first);
      const posts = postCalls(context).length;
      refuse(
        codeRound2(context, number, folder),
        `${REFUSED}round 2 needs --response with the manager response to round 1`,
      );
      expect(postCalls(context)).toHaveLength(posts);
    },
    SPAWN_TIMEOUT_MS,
  );

  // The path of #455: a post-pass plan round after the posted pass response of round 1.
  it(
    "posts a post-pass plan round 2 after a posted pass response",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      expectSuccess(planRound(context, number, planBlock(1)), "plan round 1");
      postLater(context, number, response(1, "Plan pass: item 1, round 1\n"));
      const folder = inputsFolder(reviewInputs(context, number, "plan", 2));
      expectPosted(
        roundComment(context, number, "plan", 2, folder, [planBlock(2)]),
        context,
        number,
        "plan-review",
        2,
        "pass",
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses --response after a posted response",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      repairRound(context, number);
      postLater(context, number, response(1, "Repaired the goal.\n"));
      const posted = comments(context, number).at(-1)?.id;
      const folder = inputsFolder(reviewInputs(context, number, "plan", 2));
      refuse(
        roundComment(context, number, "plan", 2, folder, [planBlock(2)], {
          response: response(1, "Repaired the goal.\n"),
        }),
        `${REFUSED}plan #${number} already holds the manager response to round 1 as comment ${posted}; post round 2 without --response`,
      );
      expect(postCalls(context)).toHaveLength(1);
    },
    SPAWN_TIMEOUT_MS,
  );

  it.each([
    {
      label: "another assignee",
      logins: ["someone-else"],
      reason: "is owned by someone-else",
    },
    { label: "no assignee", logins: [], reason: "has no sole assignee" },
    {
      label: "a second assignee",
      logins: ["plan-agent", "someone-else"],
      reason: "is owned by plan-agent, someone-else",
    },
  ])(
    "refuses when the acting login is not the sole assignee: $label",
    ({ logins, reason }: { logins: Array<string>; reason: string }) => {
      const context = planCliContext();
      const number = context.stubPlan();
      const folder = inputsFolder(reviewInputs(context, number, "plan", 1));
      context.updateIssue(number, (entry) => {
        entry.assignees = logins;
      });
      refuse(
        roundComment(context, number, "plan", 1, folder, [planBlock(1)]),
        `${REFUSED}plan #${number} ${reason}`,
      );
      expect(postCalls(context)).toEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses another assignee also for the exact body that it posted",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      const folder = inputsFolder(reviewInputs(context, number, "plan", 1));
      const run = (): PlanResult =>
        roundComment(context, number, "plan", 1, folder, [planBlock(1)]);
      expectPosted(run(), context, number, "plan-review", 1, "pass");
      context.updateIssue(number, (entry) => {
        entry.assignees = ["someone-else"];
      });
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
    "confirms a post by the mutation result with no read",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      const folder = inputsFolder(reviewInputs(context, number, "plan", 1));
      expectPosted(
        roundComment(context, number, "plan", 1, folder, [planBlock(1)]),
        context,
        number,
        "plan-review",
        1,
        "pass",
      );
      expect(readsAfterPost(context)).toBe(0);
    },
    SPAWN_TIMEOUT_MS,
  );

  it.each([
    { label: "another author", edge: { author: "someone-else" } },
    { label: "no author", edge: { author: null } },
    { label: "a database ID of zero", edge: { fullDatabaseId: "0" } },
    { label: "another body", edge: { body: "another body" } },
  ])(
    "confirms a post only by ID, author, and exact body: $label",
    ({ edge }) => {
      const context = planCliContext();
      const number = context.stubPlan();
      const folder = inputsFolder(reviewInputs(context, number, "plan", 1));
      context.updateState((state) => {
        state.addCommentEdgeOnce = edge;
      });
      expectPosted(
        roundComment(context, number, "plan", 1, folder, [planBlock(1)]),
        context,
        number,
        "plan-review",
        1,
        "pass",
      );
      // One reconciliation read: its one comment page and its final read.
      expect(readsAfterPost(context)).toBe(2);
      expect(comments(context, number)).toHaveLength(1);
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
    "treats an identical trusted comment as posted",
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
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "treats an identical trusted round 1 comment as posted even after round 2 is posted",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      const folder = inputsFolder(reviewInputs(context, number, "plan", 1));
      const first = roundComment(context, number, "plan", 1, folder, [planBlock(1)]);
      expectPosted(first, context, number, "plan-review", 1, "pass");
      context.addIssueComment(
        number,
        `${planBlock(2)}\nReviewed export: plan-review round 2 blob ${blobId(context, body())}\n`,
      );
      const again = roundComment(context, number, "plan", 1, folder, [planBlock(1)]);
      expect(again.status, again.stderr).toBe(0);
      expect(again.stdout).toBe(first.stdout);
      expect(postCalls(context)).toHaveLength(1);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses another round comment once one is posted",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      const folder = inputsFolder(reviewInputs(context, number, "plan", 1));
      expectPosted(
        roundComment(context, number, "plan", 1, folder, [planBlock(1)]),
        context,
        number,
        "plan-review",
        1,
        "pass",
      );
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
      label: "plan round",
      phase: "plan-review",
      run: (
        context: PlanCliContext,
        number: number,
      ): { readonly result: PlanResult; readonly id: number | undefined } => {
        const folder = inputsFolder(reviewInputs(context, number, "plan", 2));
        context.addIssueComment(
          number,
          `${planBlock(5)}\nReviewed export: plan-review round 5 blob ${blobId(context, body())}\n`,
        );
        const id = comments(context, number).at(-1)?.id;
        return {
          id,
          result: roundComment(context, number, "plan", 2, folder, [planBlock(2)], {
            response: response(1, "Repaired the goal.\n"),
          }),
        };
      },
    },
    {
      label: "code round",
      phase: "code-review",
      run: (
        context: PlanCliContext,
        number: number,
      ): { readonly result: PlanResult; readonly id: number | undefined } => {
        const { base, head } = codeCandidate(context, { "src/a.ts": "a\n" }, { "src/a.ts": "b\n" });
        const instructions = baseInstructions(context, number, 2);
        const folder = inputsFolder(
          reviewInputs(
            context,
            number,
            "code",
            2,
            "--head",
            head,
            "--base",
            base,
            "--instructions",
            instructions,
          ),
        );
        context.addIssueComment(
          number,
          `### Code review round 5\n\ncode-review: fixes-required\n\nReviewed head: ${head} base tip ${base}\n`,
        );
        const id = comments(context, number).at(-1)?.id;
        return {
          id,
          result: roundComment(context, number, "code", 2, folder, [CODE_ROUND_2], {
            response: response(1, "Fixed the bug.\n"),
            instructions: baseInstructions(context, number, 2, undefined, "Re8uiL"),
          }),
        };
      },
    },
  ])(
    "refuses posting a regressed round without posting: $label",
    ({ phase, run }) => {
      const context = planCliContext();
      const number = context.stubPlan();
      const { result, id } = run(context, number);
      refuse(
        result,
        `${REFUSED}plan #${number} already holds ${phase} round 5 as comment ${id}; use round 6`,
      );
      expect(postCalls(context)).toEqual([]);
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

  it.each([
    {
      label: "a fetch that moves the tracking ref",
      change: (context: PlanCliContext, round: { readonly base: string }) => {
        const tip = sameTree(context, round.base, round.base);
        return {
          argv: ["git", "update-ref", "refs/remotes/origin/main", tip],
          landed: (): boolean => context.git("rev-parse", "refs/remotes/origin/main") === tip,
          refusal: movedTip(tip, round.base),
        };
      },
    },
    {
      label: "an untracked file",
      change: (context: PlanCliContext) => {
        const file = join(context.scratch, "untracked.txt");
        return { argv: ["touch", file], landed: (): boolean => existsSync(file), refusal: CLEAN };
      },
    },
  ])(
    "checks the local refs and the checkout again right before the post: $label",
    ({ change }) => {
      const context = planCliContext();
      const number = context.stubPlan();
      const round = codeRound(context, number);
      // The change lands while the command reads GitHub.
      const { argv, landed, refusal } = change(context, round);
      context.updateState((state) => {
        state.commandOnReadOnce = argv;
      });
      refuse(runCodeRound(context, number, round), refusal);
      expect(landed()).toBe(true);
      expect(postCalls(context)).toEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "names a pruned tracking ref, posts nothing, and posts after the ref is restored",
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
      refuse(run(), MISSING_TIP);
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
        return { argv: ["touch", file], landed: (): boolean => existsSync(file), refusal: CLEAN };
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
          refusal: movedHead(commit, round.head),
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
          refusal: movedTip(tip, round.base),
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
      const { argv, landed, refusal } = change(context, round);
      const env = duringRecheck(context, `state.commandOnReadOnce = ${JSON.stringify(argv)};`);
      refuse(runCodeRound(context, number, round, { env }), refusal);
      expect(landed()).toBe(true);
      expect(postCalls(context)).toEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses as changed inputs when the merge base moved under the same HEAD and tip",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      const round = codeRound(context, number);
      writeFileSync(join(context.scratch, ".git", "shallow"), `${round.head}\n`);
      refuse(
        runCodeRound(context, number, round),
        `${REFUSED}the inputs changed: the merge base of HEAD and origin/main is none, not ${round.base}; fetch the default branch, update the branch, and build the round again`,
      );
      expect(postCalls(context)).toEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "names a tracking ref pruned after the authorizing read, posts nothing, and posts after the ref is restored",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      const round = codeRound(context, number);
      const argv = ["git", "update-ref", "-d", "refs/remotes/origin/main"];
      const env = duringRecheck(context, `state.commandOnReadOnce = ${JSON.stringify(argv)};`);
      refuse(runCodeRound(context, number, round, { env }), MISSING_TIP);
      expect(context.git("for-each-ref", "refs/remotes/origin/main")).toBe("");
      expect(postCalls(context)).toEqual([]);
      context.git("update-ref", "refs/remotes/origin/main", round.base);
      expectPosted(runCodeRound(context, number, round), context, number, "code-review", 1, "pass");
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses without a post when the checks after the authorizing read pass the publication window",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      const round = codeRound(context, number);
      // The first git call of the window starts, writes a start marker, and stalls past the window before it writes a
      // completion marker, unless the window ends it first. The window leaves the call time to start beside the uptime
      // allowance of 2 s. Its sleep holds no pipe of the call, so the end of the call does not wait for the sleep.
      const windowMs = 5_000;
      const stallSeconds = 6;
      const started = join(context.scratch, ".git", "stalled-call-started");
      const finished = join(context.scratch, ".git", "stalled-call-finished");
      const env = {
        ...onGitStatus(
          context,
          3,
          `touch ${shellQuote(started)}; sleep ${stallSeconds} </dev/null >/dev/null 2>&1; touch ${shellQuote(finished)}`,
        ),
        PLAN_CLI_ROUND_WINDOW_MS: String(windowMs),
      };
      refuse(
        runCodeRound(context, number, round, { env }),
        `${REFUSED}the checks after the authorizing read passed the publication window of ${windowMs} ms; nothing was posted`,
      );
      expect(postCalls(context)).toEqual([]);
      expect(existsSync(started), "the stalled call started").toBe(true);
      // The stalled call started at most one window before the command ended, so it would have written the completion
      // marker by now had the window not ended it.
      pause(stallSeconds * 1000);
      expect(existsSync(finished), "the window ended the stalled call").toBe(false);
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
    "refuses a read that passes the deadline",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      const folder = inputsFolder(reviewInputs(context, number, "plan", 1));
      context.updateState((state) => {
        state.stallOnce = "read";
      });
      refuse(
        roundComment(context, number, "plan", 1, folder, [planBlock(1)], {
          env: { PLAN_CLI_ROUND_DEADLINE_MS: "5000" },
        }),
        `${REFUSED}gh api graphql did not finish within its deadline`,
      );
      expect(postCalls(context)).toEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "reconciles a post that passes the deadline",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      const folder = inputsFolder(reviewInputs(context, number, "plan", 1));
      // The post lands, and its answer stalls.
      context.updateState((state) => {
        state.stallOnce = "post";
      });
      expectPosted(
        roundComment(context, number, "plan", 1, folder, [planBlock(1)], {
          env: { PLAN_CLI_ROUND_DEADLINE_MS: "5000" },
        }),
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

  // The mutation-start guard in process, on fixed clocks: the expiry at the start of the mutation, apart from the
  // expiry during the git checks of the window that the end-to-end witness above reaches.
  it.each([
    {
      label: "the monotonic clock at its end",
      clocks: { monotonicNs: 15_000_000_000n, wallMs: 0, uptimeS: 0 },
    },
    // A remainder below one millisecond rounds down to none, as a timeout of zero would mean no timeout.
    {
      label: "half a millisecond left",
      clocks: { monotonicNs: 14_999_500_000n, wallMs: 0, uptimeS: 0 },
    },
    // The wall clock counts a suspended host, which the monotonic clock of Linux leaves out.
    { label: "the wall clock at its end", clocks: { monotonicNs: 0n, wallMs: 15_000, uptimeS: 0 } },
    // The uptime counts a suspended host after the wall clock was set back.
    { label: "the uptime at its end", clocks: { monotonicNs: 0n, wallMs: 0, uptimeS: 13 } },
  ])("refuses a mutation start after the window: $label", async ({ clocks }) => {
    const folder = mkdtempSync(join(tmpdir(), "plan-start-bound-"));
    onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
    const marker = join(folder, "started");
    const error = await Effect.runPromise(startOnClocks(marker, clocks).pipe(Effect.flip));
    expect(error).toBeInstanceOf(LateStartError);
    expect(existsSync(marker), "no child started").toBe(false);
  });

  it("starts a mutation inside the window", async () => {
    const folder = mkdtempSync(join(tmpdir(), "plan-start-bound-"));
    onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
    const marker = join(folder, "started");
    const result = await Effect.runPromise(startOnClocks(marker, INSIDE));
    expect(result.status).toBe(0);
    expect(existsSync(marker)).toBe(true);
  });

  // The post of a plan round on the fake gh, in process, in `WINDOW` on `clocks`.
  const postOnClocks = (
    context: PlanCliContext,
    number: number,
    clocks: Clocks,
    expired: PlanRefusal,
  ) => {
    const pinned: PinnedRepository = {
      host: "github.com",
      owner: "DocksDocks",
      name: "fixture",
      env: context.env,
    };
    const read: PinnedIssue<string> = {
      facts: {
        login: "plan-agent",
        body: body(),
        actorCount: 1,
        actors: ["plan-agent"],
        id: `I_${number}`,
        defaultBranch: undefined,
      },
      comments: [],
      comment: undefined,
    };
    const unknown = new UnknownPostError({ message: "unknown" });
    return postRoundComment(
      REFUSED,
      pinned,
      read,
      number,
      planBlock(1),
      WINDOW,
      expired,
      unknown,
    ).pipe(
      Effect.provide(PlanServicesLive.pipe(Layer.provide(BunServices.layer))),
      onClocks(clocks),
    );
  };

  it(
    "refuses a post after its window with no mutation and no read",
    async () => {
      const context = planCliContext();
      const number = context.stubPlan();
      context.updateState((state) => {
        state.calls = [];
      });
      const expired = new PlanRefusal({ message: `${REFUSED}the window closed` });
      const error = await Effect.runPromise(
        postOnClocks(
          context,
          number,
          { monotonicNs: 15_000_000_000n, wallMs: 0, uptimeS: 0 },
          expired,
        ).pipe(Effect.flip),
      );
      expect(error).toBe(expired);
      expect(context.loadState().calls, "no mutation and no reconciliation read").toEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "posts in process while its window is open",
    async () => {
      const context = planCliContext();
      const number = context.stubPlan();
      const expired = new PlanRefusal({ message: `${REFUSED}the window closed` });
      const id = await Effect.runPromise(postOnClocks(context, number, INSIDE, expired));
      const saved = comments(context, number);
      expect(saved).toHaveLength(1);
      expect(id).toBe(String(saved[0]?.id));
      expect(saved[0]?.body).toBe(planBlock(1));
    },
    SPAWN_TIMEOUT_MS,
  );

  // `readInputs` in process, as `round-comment` checks its inputs, on the file service `files`.
  const readPlanInputs = (number: number, folder: string, files: Layer.Layer<PlanFiles>) =>
    readInputs(
      REFUSED,
      {
        target: { host: "github.com", owner: "DocksDocks", name: "fixture" },
        number,
        kind: "plan",
        round: 1,
      },
      folder,
      "plan-review",
    ).pipe(Effect.provide(Layer.merge(PlanProcess.layer, files)));

  const writePlanInputs = async (number = 7): Promise<string> => {
    const reviews = realpathSync(mkdtempSync(join(tmpdir(), "plan-review-folder-")));
    onTestFinished(() => rmSync(reviews, { recursive: true, force: true }));
    const live = PlanFiles.layer.pipe(Layer.provide(BunServices.layer));
    return Effect.runPromise(
      writeInputs(
        reviews,
        "plan-review",
        number,
        1,
        recordHeader({
          target: { host: "github.com", owner: "DocksDocks", name: "fixture" },
          number,
          kind: "plan",
          round: 1,
        }),
        [{ name: "export.md", bytes: Buffer.from(body(), "utf8") }],
        [],
      ).pipe(Effect.provide(live)),
    );
  };

  it("reads an unchanged inputs folder in process", async () => {
    const number = 7;
    const folder = await writePlanInputs(number);
    const live = PlanFiles.layer.pipe(Layer.provide(BunServices.layer));
    const inputs = await Effect.runPromise(readPlanInputs(number, folder, live));
    expect(inputs?.exported).toEqual(Buffer.from(body(), "utf8"));
  });

  it("refuses as changed an inputs folder replaced during the reads", async () => {
    const number = 7;
    const folder = await writePlanInputs(number);
    // A real copy with the same files takes the name of the folder at the first file read.
    const swap = replacedOnFirstRead(folder);
    const inputs = await Effect.runPromise(readPlanInputs(number, folder, swap.layer));
    expect(swap.copy(), "the folder was replaced").toBeDefined();
    expect(inputs, "a changed input, which round-comment refuses").toBeUndefined();
  });

  it("refuses as changed an inputs folder that a link replaced during its listing", async () => {
    const number = 7;
    const folder = await writePlanInputs(number);
    // The final listing replaces the folder with a link to a folder that it may not list.
    const inputs = await Effect.runPromise(
      readPlanInputs(number, folder, deniedListing(folder, true)),
    );
    expect(lstatSync(folder).isSymbolicLink(), "a link replaced the folder").toBe(true);
    expect(inputs, "a changed input, not the listing error").toBeUndefined();
  });

  it("keeps the listing error of an unchanged inputs folder", async () => {
    const number = 7;
    const folder = await writePlanInputs(number);
    const error = await Effect.runPromise(
      readPlanInputs(number, folder, deniedListing(folder, false)).pipe(Effect.flip),
    );
    expect(error).toBe(ACCESS_DENIED);
  });

  it.each([{ label: "inputs.txt" }, { label: "export.md" }])(
    "refuses a folder that a link replaced at a failed read: $label",
    async ({ label }) => {
      const number = 7;
      const folder = await writePlanInputs(number);
      // The read of the file replaces the folder with a link to a folder that it may not read, and fails.
      const inputs = await Effect.runPromise(
        readPlanInputs(number, folder, deniedRead(folder, label, true)),
      );
      expect(lstatSync(folder).isSymbolicLink(), "a link replaced the folder").toBe(true);
      expect(inputs, "a changed input, not the read error").toBeUndefined();
    },
  );

  it.each([{ label: "inputs.txt" }, { label: "export.md" }])(
    "keeps the read error of an unchanged folder: $label",
    async ({ label }) => {
      const number = 7;
      const folder = await writePlanInputs(number);
      const error = await Effect.runPromise(
        readPlanInputs(number, folder, deniedRead(folder, label, false)).pipe(Effect.flip),
      );
      expect(error).toBe(ACCESS_DENIED);
    },
  );

  it("refuses as changed an inputs folder replaced during a successful listing", async () => {
    const number = 7;
    const folder = await writePlanInputs(number);
    // The final listing replaces the folder with a real copy and counts the files of the copy, the same count.
    const swap = replacedOnListing(folder);
    const inputs = await Effect.runPromise(readPlanInputs(number, folder, swap.layer));
    expect(swap.copy(), "the folder was replaced").toBeDefined();
    expect(inputs, "a changed input").toBeUndefined();
  });

  it(
    "ends a git child when the uptime leaves the window less time",
    async () => {
      const folder = mkdtempSync(join(tmpdir(), "plan-child-bound-"));
      onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
      const started = join(folder, "started");
      const finished = join(folder, "finished");
      // On these clocks the uptime leaves 3 s of the window, 10 s counted with its allowance of 2 s, while the
      // monotonic and the wall clock leave all 15 s. The child would finish after 5 s, between the two.
      const clocks: Clocks = { monotonicNs: 0n, wallMs: 0, uptimeS: 10 };
      const outcome = await Effect.runPromise(
        Effect.gen(function* () {
          const processes = yield* PlanProcess;
          yield* processes.setWindow(WINDOW);
          const result = yield* processes.run("sh", [
            "-c",
            'touch "$1"; sleep 5 </dev/null >/dev/null 2>&1; touch "$2"',
            "sh",
            started,
            finished,
          ]);
          return { result, closed: yield* processes.windowClosed(WINDOW) };
        }).pipe(Effect.provide(PlanProcess.layer), onClocks(clocks)),
      );
      expect(existsSync(started), "the child started").toBe(true);
      expect(outcome.result.error?.code).toBe("ETIMEDOUT");
      expect(outcome.closed, "the window reports the expiry").toBe(true);
      // Past the 5 s at which the child would have written its completion marker had it run on.
      pause(3_000);
      expect(existsSync(finished), "the window ended the child").toBe(false);
    },
    SPAWN_TIMEOUT_MS,
  );

  it("confirms postRoundComment on empty errors array and rejects non-empty or non-array errors", async () => {
    const pinned: PinnedRepository = {
      host: "github.com",
      owner: "DocksDocks",
      name: "fixture",
      env: {},
    };
    const read: PinnedIssue<string> = {
      facts: {
        login: "plan-agent",
        body: body(),
        actorCount: 1,
        actors: ["plan-agent"],
        id: "I_7",
        defaultBranch: undefined,
      },
      comments: [],
      comment: undefined,
    };
    const text = planBlock(1);
    const expired = new PlanRefusal({ message: `${REFUSED}the window closed` });
    const unknown = new UnknownPostError({ message: "unknown" });
    const validData = {
      addComment: {
        commentEdge: {
          node: { fullDatabaseId: "42", body: text, author: { login: "plan-agent" } },
        },
      },
    };
    const runWith = (payload: Record<string, unknown>) => {
      let calls = 0;
      const processes = Layer.succeed(
        PlanProcess,
        PlanProcess.of({
          run: () => {
            calls += 1;
            return Effect.succeed({ status: 1, stdout: "", stderr: "fail", error: undefined });
          },
          runAsync: () => Effect.die(new Error("unused")),
          runTimed: () => Effect.die(new Error("unused")),
          runStartingBy: () => {
            calls += 1;
            return Effect.succeed({
              status: 0,
              stdout: JSON.stringify(payload),
              stderr: "",
              error: undefined,
            });
          },
          setDeadline: () => Effect.void,
          setWindow: () => Effect.void,
          windowClosed: () => Effect.succeed(false),
        }),
      );
      return Effect.runPromise(
        Effect.result(
          postRoundComment(REFUSED, pinned, read, 7, text, WINDOW, expired, unknown).pipe(
            Effect.provide(Layer.merge(processes, PlanRepository.layer)),
          ),
        ),
      ).then((outcome) => ({ outcome, calls }));
    };

    const accepted = await runWith({ data: validData, errors: [] });
    expect(accepted.outcome._tag).toBe("Success");
    if (accepted.outcome._tag === "Success") expect(accepted.outcome.success).toBe("42");
    expect(accepted.calls).toBe(1);

    for (const errors of [[{ message: "partial" }], "bad", null, { message: "bad" }]) {
      const rejected = await runWith({ data: validData, errors });
      expect(rejected.outcome._tag).toBe("Failure");
      if (rejected.outcome._tag === "Failure") expect(rejected.outcome.failure).toBe(unknown);
      expect(rejected.calls).toBeGreaterThan(1);
    }
  });

  it(
    "clears the publication window when roundComment exits early inside publicationStateMismatch",
    async () => {
      const context = planCliContext();
      const number = context.stubPlan();
      const { base, head } = codeCandidate(
        context,
        { "src/parser.ts": "one\n" },
        { "src/parser.ts": "two\n" },
      );
      const instructions = baseInstructions(context, number, 1, {
        MANIFEST: "AGENTS.md\n",
        "AGENTS.md": "# Rules\n",
      });
      const inputsResult = reviewInputs(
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
      );
      const folder = inputsFolder(inputsResult);
      const blockDir = mkdtempSync(join(tmpdir(), "plan-round-block-"));
      onTestFinished(() => rmSync(blockDir, { recursive: true, force: true }));
      const blockFile = join(blockDir, "code-block.md");
      writeFileSync(blockFile, CODE_BLOCK);
      vi.stubEnv("PATH", context.env["PATH"] ?? "");
      vi.stubEnv("GH_STUB_STATE", context.env["GH_STUB_STATE"] ?? "");
      onTestFinished(() => {
        vi.unstubAllEnvs();
      });

      const windowCalls: Array<PublicationWindow | undefined> = [];
      let activeWindow: PublicationWindow | undefined;
      const liveProcess = PlanProcess.layer;
      const wrappedProcess = Layer.effect(
        PlanProcess,
        Effect.gen(function* () {
          const inner = yield* PlanProcess;
          const withRepo = (options?: Parameters<typeof inner.run>[2]) => ({
            ...options,
            cwd: options?.cwd ?? context.scratch,
            env: { ...context.env, ...options?.env },
          });
          return PlanProcess.of({
            ...inner,
            setWindow: (window) =>
              Effect.tap(inner.setWindow(window), () =>
                Effect.sync(() => {
                  windowCalls.push(window);
                  activeWindow = window;
                }),
              ),
            run: (command, args, options) => {
              if (activeWindow !== undefined && command === "git" && args.includes("status"))
                return Effect.succeed({
                  status: 0,
                  stdout: " M src/parser.ts\0",
                  stderr: "",
                  error: undefined,
                });
              return inner.run(command, args, withRepo(options));
            },
            runAsync: (command, args, options) => inner.runAsync(command, args, withRepo(options)),
            runTimed: (command, args, options) => inner.runTimed(command, args, withRepo(options)),
            runStartingBy: (window, command, args, options) =>
              inner.runStartingBy(window, command, args, withRepo(options)),
          });
        }),
      ).pipe(Layer.provide(liveProcess));
      const wrappedFiles = Layer.succeed(
        PlanFiles,
        PlanFiles.of({
          ...PlanFiles.direct,
          linkTarget: (target) => {
            const key = Buffer.isBuffer(target) ? target.toString("latin1") : target;
            if (key.endsWith("/self/cwd"))
              return Effect.succeed(Buffer.from(context.scratch, "latin1"));
            return PlanFiles.direct.linkTarget(target);
          },
        }),
      );
      const layer = Layer.mergeAll(
        wrappedProcess,
        wrappedFiles,
        PlanWaits.layer,
        PlanRepository.layer,
      );
      const error = await Effect.runPromise(
        withProcessScope(
          runRoundComment([
            String(number),
            "--repo",
            REVIEW_TARGET,
            "--kind",
            "code",
            "--round",
            "1",
            "--inputs",
            folder,
            "--block",
            blockFile,
            "--instructions",
            instructions,
          ]),
        ).pipe(
          Effect.flip,
          Effect.provide(layer),
          Effect.provideService(PlanOutput, {
            writeOut: () => {},
            writeError: () => {},
          }),
        ),
      );
      expect(error.message).toBe(CLEAN);
      expect(windowCalls).toHaveLength(2);
      expect(windowCalls[0]).toBeDefined();
      expect(windowCalls[1]).toBeUndefined();
    },
    SPAWN_TIMEOUT_MS,
  );
});
