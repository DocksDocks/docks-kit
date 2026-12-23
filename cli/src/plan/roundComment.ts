import { Effect } from "effect";

import {
  parseIssueNumber,
  parseOptions,
  parseRepoTarget,
  ROUND_NUMBER,
  valuesAt,
  type FlagRules,
  type RepoTarget,
} from "./args";
import { argumentBytes } from "./bytes";
import { BRANCH_NAME, refusal } from "./core";
import { requireGit } from "./git";
import { pinRepository } from "./github/pinnedRead";
import { printLine } from "./output";
import { parseReviewComment, type ReviewKind } from "./reviewVerdict";
import { highestReviewRound, priorReview, responseRound, trustedComments } from "./reviews";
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
  localStateMismatch,
  pathText,
  publicationStateMismatch,
  roundGit,
  type CodeRound,
  type LocalMismatch,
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
export const COMMENT_FLAGS: FlagRules = {
  "--repo": {},
  "--kind": {},
  "--round": {},
  "--inputs": {},
  "--block": { repeatable: true },
  "--response": {},
  "--instructions": {},
};

const refused = (reason: string) => refusal(reason, PREFIX);

const localRefusal = (mismatch: LocalMismatch, reviewedHead: string): string => {
  if (mismatch.kind === "dirty")
    return "the checkout holds an uncommitted or untracked file; commit or restore each tracked change, and commit or remove each untracked file, then post again";
  if (mismatch.kind === "head")
    return `HEAD ${mismatch.head === undefined ? "names no commit," : `${mismatch.head} is`} not the reviewed head ${reviewedHead}; check out the reviewed head and post again`;
  if (mismatch.kind === "missing-tip")
    return `refs/remotes/origin/${mismatch.branch} names no commit; fetch the default branch, then post again; when the default branch is no longer ${mismatch.branch}, the inputs changed; build the round again`;
  return `the inputs changed: ${mismatch.condition}; fetch the default branch, update the branch, and build the round again`;
};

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
  const options = parseOptions(flags, COMMENT_FLAGS);
  const { values } = options;
  const raw = valuesAt(options, bytes.slice(1));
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

interface ReviewedCodeRound extends CodeRound {
  readonly planPass: PlanPass | undefined;
}

const PLAN_DIFF_LINE = /^file [0-9a-f]{64} plan\.diff /;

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
    return yield* refused(CHANGED);
  const planPass = recordedPlanPass(record.fields.get("plan-pass") ?? "");
  if (planPass === "invalid") return yield* refused(CHANGED);
  const round: ReviewedCodeRound = { head, base, tip, prev, defaultBranch, planPass };
  const mismatch = yield* localStateMismatch(PREFIX, round);
  if (mismatch !== undefined) return yield* refused(localRefusal(mismatch, head));

  const rebuilt: Array<string> = [];
  yield* codePatches(PREFIX, { head, base, prev }, (file) => {
    rebuilt.push(fileLine(file));
  });
  const recorded = new Set(record.files);
  if (!rebuilt.every((line) => recorded.has(line))) return yield* refused(CHANGED);
  const planDiff = yield* codePlanDiff(PREFIX, planPass, copy, {
    includeSections: false,
  });
  const planDiffKept =
    planDiff.kind === "patch"
      ? recorded.has(fileLine(planDiff.file))
      : !record.files.some((line) => PLAN_DIFF_LINE.test(line));
  if (!planDiffKept) return yield* refused(CHANGED);
  const given = options.instructions ?? { bytes: "", shown: "" };
  const instructions = yield* instructionFiles(
    PREFIX,
    given.bytes,
    given.shown,
    options.number,
    options.round,
  );
  if (!instructions.ok)
    return yield* refused(
      `${instructions.cause}; build the base-instructions folder of round ${options.round} again with the block of plan-manager phase 6, then post again`,
    );
  if (instructionLines(instructions.value).join("\n") !== record.instructions.join("\n"))
    return yield* refused(CHANGED);
  return round;
});

export const roundComment = Effect.fn("plan.round-comment")(function* (
  args: ReadonlyArray<string>,
) {
  const run = Effect.gen(function* () {
    yield* (yield* PlanProcess).setDeadline(yield* roundChildDeadline);
    const recovered = yield* argumentBytes(args);
    if (!recovered.ok) return yield* refused(recovered.cause);
    const options = yield* attempt(() => commentArguments(args, recovered.value));
    const { number, kind, round } = options;
    const phase = `${kind}-review`;
    yield* requireGit(45, "round-comment", PREFIX);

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

    if (kind === "code" && options.instructions === undefined)
      return yield* refused("--kind code requires --instructions");
    const inputs = yield* readInputs(PREFIX, options, options.inputs, phase);
    if (inputs === undefined)
      return yield* refused(
        `--inputs ${pathText(options.inputs)} is not an unchanged inputs folder of ${phase} round ${round} of plan #${number}; run review-inputs again with the arguments of the round, and when it prints the folder that the reviewers read, post again with that folder and the same --repo; when it prints another folder, the inputs changed; build the round again`,
      );
    if (suffixes[0] === ", delta" && !inputs.names.has("delta.diff"))
      return yield* refused("a delta block needs a delta patch in the inputs");
    const exported = inputs.exported;
    if (exported === undefined) return yield* refused(CHANGED);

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
      evidence = { kind, head: reviewed.head, tip: reviewed.tip, planCopy: blob };
    }

    if (round === 1 && options.response !== undefined)
      return yield* refused("round 1 takes no --response");
    const response =
      options.response === undefined
        ? undefined
        : yield* readText(PREFIX, options.response, "the response");
    if (response !== undefined) yield* attempt(() => checkResponse(response, round));

    const { body, verdict } = yield* roundCommentBody(PREFIX, round, blocks, response, evidence);

    const recheck =
      reviewed === undefined
        ? undefined
        : localStateMismatch(PREFIX, reviewed).pipe(
            Effect.flatMap((mismatch) =>
              mismatch === undefined
                ? Effect.void
                : Effect.fail(refused(localRefusal(mismatch, reviewed.head))),
            ),
          );
    const pinned = yield* pinRepository(options.target, refused);
    const { read, ended } = yield* readAuthorizingRoundIssue(
      pinned,
      number,
      PREFIX,
      reviewed !== undefined,
      recheck,
    );

    const window: PublicationWindow = { start: ended, milliseconds: yield* roundPublicationWindow };
    const closed = refused(expired(window.milliseconds));
    const processes = yield* PlanProcess;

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

    if (
      reviewed !== undefined &&
      !samePlanPass(yield* attempt(() => latestPlanPass(commentSource(read))), reviewed.planPass)
    )
      return yield* refusedInWindow(CHANGED);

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
    const highest = highestReviewRound(commentSource(read), kind);
    if (highest !== undefined && highest.round > round)
      return yield* refusedInWindow(
        `plan #${number} already holds ${phase} round ${highest.round} as comment ${highest.comment.fullDatabaseId}; use round ${highest.round + 1}`,
      );

    if (reviewed !== undefined) {
      yield* Effect.gen(function* () {
        yield* processes.setWindow(window);
        const mismatch = yield* publicationStateMismatch(PREFIX, reviewed).pipe(
          Effect.catch((error) =>
            Effect.flatMap(processes.windowClosed(window), (closedNow) =>
              Effect.fail(closedNow ? closed : error),
            ),
          ),
        );
        if (yield* processes.windowClosed(window)) return yield* closed;
        if (mismatch !== undefined)
          return yield* refusedInWindow(localRefusal(mismatch, reviewed.head));
        return undefined;
      }).pipe(Effect.ensuring(processes.setWindow(undefined)));
    }

    const unknown = new UnknownPostError({
      message: `round-comment: unknown: round ${round} may have posted on plan #${number}; reconcile with its comments before any retry`,
    });
    return yield* posted(
      yield* postRoundComment(PREFIX, pinned, read, number, body, window, closed, unknown),
    );
  });
  return yield* run.pipe(Effect.mapError(asRoundRefusal(PREFIX)));
});
