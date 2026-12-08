/**
 * `docks-kit plan round-comment` (contract, Review loop item 2): the one issue comment of a review round. It checks the
 * inputs folder of `review-inputs` again, the blocks, and the manager response, joins their exact bytes with the
 * evidence line, reads the result with the grammar of the disposition gate, runs the comment check on the last read of
 * the plan, and posts once. It prints refused (exit 1), posted (exit 0), or unknown (exit 3).
 */
import { Effect } from "effect";

import { argumentBytes } from "./bytes";
import { refusal, requireGit } from "./gateGit";
import { pinRepository } from "./github";
import { BRANCH_NAME } from "./landing";
import { printLine } from "./output";
import {
  parseIssueNumber,
  parseOptions,
  parseRepoTarget,
  ROUND_NUMBER,
  type RepoTarget,
} from "./records";
import {
  parseReviewComment,
  priorReview,
  responseRound,
  trustedComments,
  type ReviewKind,
} from "./reviews";
import {
  checkBlock,
  checkResponse,
  readText,
  roundCommentBody,
  type RoundEvidence,
} from "./roundBlocks";
import {
  asRoundRefusal,
  codePatches,
  LENS_ORDER,
  localStateMatches,
  publicationStateMatches,
  roundGit,
  type CodeRound,
} from "./roundGit";
import { OBJECT_ID } from "./objectId";
import {
  codePlanDiff,
  latestPlanPass,
  recordedPlanPass,
  samePlanPass,
  type PlanPass,
} from "./planPass";
import {
  commentSource,
  postedComment,
  postRoundComment,
  readAuthorizingRoundIssue,
} from "./roundPost";
import {
  fileLine,
  instructionFiles,
  instructionLines,
  readInputs,
  type InputsRecord,
} from "./roundRecord";
import {
  PlanProcess,
  roundChildDeadline,
  roundPublicationWindow,
  type PublicationWindow,
} from "./services";
import { attempt, fail, UnknownPostError } from "./types";

const PREFIX = "round-comment: refused: ";
const USAGE = "round-comment requires an issue, --repo, --kind, --round, --inputs, and --block";
const CHANGED = "the inputs changed; build the round again";
const expired = (window: number) =>
  `the checks after the authorizing read passed the publication window of ${window} ms; nothing was posted`;
const OPTIONS: ReadonlySet<string> = new Set([
  "--repo",
  "--kind",
  "--round",
  "--inputs",
  "--block",
  "--response",
  "--instructions",
]);

const refused = (reason: string) => refusal(reason, PREFIX);

/** The parsed arguments of `round-comment`; the file options are bytes, one character per byte. */
interface CommentArguments {
  readonly number: number;
  readonly target: RepoTarget;
  readonly kind: ReviewKind;
  readonly round: number;
  readonly inputs: string;
  readonly blocks: ReadonlyArray<string>;
  readonly response: string | undefined;
  readonly instructions: { readonly bytes: string; readonly shown: string } | undefined;
}

function commentArguments(
  args: ReadonlyArray<string>,
  bytes: ReadonlyArray<string>,
): CommentArguments {
  const [issue, ...flags] = args;
  const number = parseIssueNumber(issue);
  const repeatable = new Set(["--block"]);
  const { values } = parseOptions(flags, OPTIONS, repeatable);
  const raw = parseOptions(bytes.slice(1), OPTIONS, repeatable);
  const repo = values.get("--repo");
  const kind = values.get("--kind");
  const round = values.get("--round");
  const inputs = raw.values.get("--inputs");
  const blocks = raw.lists.get("--block") ?? [];
  if (
    repo === undefined ||
    kind === undefined ||
    round === undefined ||
    inputs === undefined ||
    blocks.length === 0
  )
    return fail(USAGE);
  if (kind !== "plan" && kind !== "code") return fail(`invalid --kind: ${kind} (use plan or code)`);
  if (!ROUND_NUMBER.test(round)) return fail(`invalid --round: ${round}`);
  const shown = values.get("--instructions");
  return {
    number,
    target: parseRepoTarget(repo),
    kind,
    round: Number(round),
    inputs,
    blocks,
    response: raw.values.get("--response"),
    instructions:
      shown === undefined ? undefined : { shown, bytes: raw.values.get("--instructions") ?? "" },
  };
}

/** A code round as its inputs record it, with the plan pass that its plan diff starts at. */
interface ReviewedCodeRound extends CodeRound {
  readonly planPass: PlanPass | undefined;
}

// The record line of a plan diff file.
const PLAN_DIFF_LINE = /^file [0-9a-f]{64} plan\.diff /;

/**
 * The checks of a code round against its commits (T5.2): the local state (`localStateMatches`), the patches built
 * again, each released once it is hashed, the plan diff built again from the recorded plan pass to the plan copy
 * `copy`, and the rebuilt base-instructions folder. Returns the round, or undefined when anything differs.
 */
const checkCodeInputs = Effect.fn("plan.roundComment.checkCodeInputs")(function* (
  options: CommentArguments,
  record: InputsRecord,
  copy: Buffer,
) {
  const head = record.fields.get("head") ?? "";
  const base = record.fields.get("base") ?? "";
  const tip = record.fields.get("tip") ?? "";
  const prevField = record.fields.get("prev") ?? "";
  const prev = prevField === "-" ? undefined : prevField;
  const defaultBranch = record.fields.get("default") ?? "";
  if (
    ![head, base, tip].every((value) => OBJECT_ID.test(value)) ||
    (prev !== undefined && !OBJECT_ID.test(prev)) ||
    !BRANCH_NAME.test(defaultBranch)
  )
    return undefined;
  const planPass = recordedPlanPass(record.fields.get("plan-pass") ?? "");
  if (planPass === "invalid") return undefined;
  const round: ReviewedCodeRound = { head, base, tip, prev, defaultBranch, planPass };
  if (!(yield* localStateMatches(PREFIX, round))) return undefined;
  // Only the record line of each rebuilt patch is kept, so no patch outlives its digest.
  const rebuilt: Array<string> = [];
  yield* codePatches(PREFIX, { head, base, prev }, (file) => {
    rebuilt.push(fileLine(file));
  });
  const recorded = new Set(record.files);
  if (!rebuilt.every((line) => recorded.has(line))) return undefined;
  const planDiff = yield* codePlanDiff(PREFIX, planPass, copy);
  const planDiffKept =
    planDiff.kind === "patch"
      ? recorded.has(fileLine(planDiff.file))
      : !record.files.some((line) => PLAN_DIFF_LINE.test(line));
  if (!planDiffKept) return undefined;
  const given = options.instructions ?? { bytes: "", shown: "" };
  const instructions = yield* instructionFiles(
    PREFIX,
    given.bytes,
    given.shown,
    options.number,
    options.round,
  );
  if (!instructions.ok) return undefined;
  if (instructionLines(instructions.value).join("\n") !== record.instructions.join("\n"))
    return undefined;
  return round;
});

/**
 * `round-comment <n> --repo <host>/<owner>/<repo> --kind <plan|code> --round <k> --inputs <folder> --block <file>...
 * [--response <file>] [--instructions <folder>]`: check the blocks, the inputs, and the response, join them with the
 * evidence line, read the result with the review grammar, read the plan with the pinned credential, run the comment
 * check on the last read, and post. Prints `round-comment: posted ...`, a refusal, or exits 3 with `round-comment:
 * unknown: ...`.
 */
export const roundComment = Effect.fn("plan.round-comment")(function* (
  args: ReadonlyArray<string>,
) {
  const run = Effect.gen(function* () {
    // Every child, each GitHub read and the post included, ends at the deadline: a read that times out refuses, and
    // a post that times out gets one reconciliation read.
    yield* (yield* PlanProcess).setDeadline(yield* roundChildDeadline);
    const recovered = yield* argumentBytes(args);
    if (!recovered.ok) return yield* refused(recovered.cause);
    const options = yield* attempt(() => commentArguments(args, recovered.value));
    const { number, kind, round } = options;
    const phase = `${kind}-review`;
    yield* requireGit(45, "round-comment", PREFIX);
    // 1. The blocks (D5, D6).
    if (kind === "plan" && options.blocks.length !== 1)
      return yield* refused("a plan round takes one --block");
    const blocks: Array<string> = [];
    for (const [index, file] of options.blocks.entries())
      blocks.push(yield* readText(PREFIX, file, `block ${index + 1}`));
    const suffixes = yield* attempt(() =>
      blocks.map((text, index) => checkBlock(text, index + 1, kind, round)),
    );
    const single = suffixes.length === 1 && ["", ", full", ", delta"].includes(suffixes[0]);
    const panel =
      suffixes.length === LENS_ORDER.length &&
      suffixes.every((suffix, index) => suffix === `, lens ${LENS_ORDER[index]}`);
    if (kind === "code" && !single && !panel)
      return yield* refused(
        `a code round takes one block with the full or delta heading, or three lens blocks in the order ${LENS_ORDER.join(", ")}`,
      );
    // 2. The inputs, checked again.
    if (kind === "code" && options.instructions === undefined)
      return yield* refused("--kind code requires --instructions");
    const inputs = yield* readInputs(PREFIX, options, options.inputs, phase);
    if (inputs === undefined) return yield* refused(CHANGED);
    if (suffixes[0] === ", delta" && !inputs.names.has("delta.diff"))
      return yield* refused("a delta block needs a delta patch in the inputs");
    const exported = inputs.exported;
    if (exported === undefined) return yield* refused(CHANGED);
    // The blob of the plan copy: a plan round's reviewed export, or the plan copy of a code round (`plan copy` in its
    // footer), which the comment check compares with the issue body.
    const blob = (yield* roundGit(PREFIX)(["hash-object", "--no-filters", "--stdin"], {
      input: exported,
    })).stdout.trim();
    let evidence: RoundEvidence;
    let reviewed: ReviewedCodeRound | undefined;
    if (kind === "plan") {
      const recordedBlob = inputs.record.fields.get("blob");
      if (recordedBlob === undefined) return yield* refused(CHANGED);
      if (blob !== recordedBlob) return yield* refused(CHANGED);
      evidence = { kind, blob };
    } else {
      reviewed = yield* checkCodeInputs(options, inputs.record, exported);
      if (reviewed === undefined) return yield* refused(CHANGED);
      evidence = { kind, head: reviewed.head, tip: reviewed.tip, planCopy: blob };
    }
    // 3. The manager response (D7). From round 2, whether the round takes one depends on the final read (step 5).
    if (round === 1 && options.response !== undefined)
      return yield* refused("round 1 takes no --response");
    const response =
      options.response === undefined
        ? undefined
        : yield* readText(PREFIX, options.response, "the response");
    if (response !== undefined) yield* attempt(() => checkResponse(response, round));
    // 4. The comment, read as the disposition gate reads it (D12).
    const { body, verdict } = yield* roundCommentBody(PREFIX, round, blocks, response, evidence);
    // 5. The last read with the pinned credential, and the comment check on it (D4, D9, D11). A code round checks its
    // local state again after the comments pages, as a fetch can move a ref during the reads, so that the final read,
    // which authorizes the post, comes after the slow checks; that read names the current default branch too, which
    // must still be the recorded one.
    const recheck =
      reviewed === undefined
        ? undefined
        : localStateMatches(PREFIX, reviewed).pipe(
            Effect.flatMap((matches) => (matches ? Effect.void : Effect.fail(refused(CHANGED)))),
          );
    const pinned = yield* pinRepository(options.target, refused);
    const { read, ended } = yield* readAuthorizingRoundIssue(
      pinned,
      number,
      PREFIX,
      reviewed !== undefined,
      recheck,
    );
    // The publication window opens at the end of the final read (D19), on the clocks read in the step of its gh call:
    // the checks below and the start of the mutation fit in it, or the command refuses and posts nothing, as the read
    // cannot be made atomic with the post.
    const window: PublicationWindow = { start: ended, milliseconds: yield* roundPublicationWindow };
    const closed = refused(expired(window.milliseconds));
    const processes = yield* PlanProcess;
    // A refusal after the read stands only while the window is open; once it has closed, the expiry comes first, so a
    // difference never asks for a rebuild that would not make a late post valid.
    const refusedInWindow = (reason: string) =>
      Effect.flatMap(processes.windowClosed(window), (closedNow) =>
        Effect.fail(closedNow ? closed : refused(reason)),
      );
    const { login, actors, actorCount } = read.facts;
    if (actorCount !== 1 || actors.length !== 1 || actors[0] !== login)
      return yield* refusedInWindow(
        actors.length === 0
          ? `plan #${number} has no sole assignee`
          : `plan #${number} is owned by ${actors.join(", ")}`,
      );
    if (!Buffer.from(read.facts.body, "utf8").equals(exported))
      return yield* refusedInWindow(CHANGED);
    if (reviewed !== undefined && read.facts.defaultBranch !== reviewed.defaultBranch)
      return yield* refusedInWindow(CHANGED);
    // The plan diff starts at the latest plan pass of the inputs; a later plan pass makes it stale.
    if (
      reviewed !== undefined &&
      !samePlanPass(yield* attempt(() => latestPlanPass(commentSource(read))), reviewed.planPass)
    )
      return yield* refusedInWindow(CHANGED);
    // The response to the previous round sits in this comment, or in a trusted comment of its own in the window of that
    // round, up to the next review of either kind, such as a pending or a pass response, never in both, so that no round
    // gets two responses. A response of the other kind with the same round number lies outside that window.
    if (round >= 2) {
      const trusted = trustedComments(commentSource(read));
      const previous = priorReview(commentSource(read), kind, round - 1);
      const after = previous === undefined ? [] : trusted.slice(trusted.indexOf(previous) + 1);
      const next = after.findIndex((comment) => parseReviewComment(comment.body) !== undefined);
      const answered = (next < 0 ? after : after.slice(0, next)).find(
        (comment) => responseRound(comment.body) === String(round - 1),
      );
      if (answered !== undefined && options.response !== undefined)
        return yield* refusedInWindow(
          `plan #${number} already holds the manager response to round ${round - 1} as comment ${answered.fullDatabaseId}; post round ${round} without --response`,
        );
      if (answered === undefined && options.response === undefined)
        return yield* refusedInWindow(
          `round ${round} needs --response with the manager response to round ${round - 1}`,
        );
    }
    const posted = (id: string) =>
      printLine(
        `round-comment: posted ${phase} round ${round} of plan #${number} as comment ${id}; it reads ${verdict}`,
      );
    const existing = postedComment(read, body);
    if (existing !== undefined) return yield* posted(existing.fullDatabaseId);
    const other = priorReview(commentSource(read), kind, round);
    if (other !== undefined)
      return yield* refusedInWindow(
        `plan #${number} already holds ${phase} round ${round} as comment ${other.fullDatabaseId}`,
      );
    // 6. In the window, a code round runs both stop checks and compares HEAD and the tracking ref again; every git
    // child gets the time that the window has left. Once it has closed, or a git child ran out of it, the result of
    // the checks, a mismatch or a failure, is the expiry.
    if (reviewed !== undefined) {
      yield* processes.setWindow(window);
      const matches = yield* publicationStateMatches(PREFIX, reviewed).pipe(
        Effect.catch((error) =>
          Effect.flatMap(processes.windowClosed(window), (closedNow) =>
            Effect.fail(closedNow ? closed : error),
          ),
        ),
      );
      if (yield* processes.windowClosed(window)) return yield* closed;
      if (!matches) return yield* refusedInWindow(CHANGED);
      yield* processes.setWindow(undefined);
    }
    // 7. The post, confirmed or reconciled once (D9): the mutation starts while the window is open, checked in the
    // step of its spawn, and then runs to the child deadline.
    const unknown = new UnknownPostError({
      message: `round-comment: unknown: round ${round} may have posted on plan #${number}; reconcile with its comments before any retry`,
    });
    yield* posted(
      yield* postRoundComment(PREFIX, pinned, read, number, body, window, closed, unknown),
    );
  });
  return yield* run.pipe(Effect.mapError(asRoundRefusal(PREFIX)));
});
