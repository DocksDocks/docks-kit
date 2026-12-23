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
import { reviewPart } from "./commentDoc";
import { refusal } from "./core";
import { planRoundReceipt } from "./dispositionRecords";
import { gitBatchCheck, requireGit } from "./git";
import { pinRepository, type PinnedIssue } from "./github/pinnedRead";
import { printLine, writeOut } from "./output";
import { contractVersion } from "./records";
import { loopsLine, planRecords } from "./reviewLoops";
import type { ReviewKind } from "./reviewVerdict";
import {
  decidingRecord,
  highestReviewRound,
  priorReview,
  reviewedHead,
  trustedComments,
  type CommentSource,
} from "./reviews";
import { gatedBodyReason } from "./strictPlan";
import {
  asRoundRefusal,
  blobPatch,
  checkDefaultBranch,
  checkoutClean,
  checkRoundCommits,
  codePatches,
  LENS_ORDER,
  roundGit,
  type InputFile,
} from "./roundGit";
import { OBJECT_ID } from "./objectId";
import { blobStored, codePlanDiff, latestPlanPass, planPassLine, type PlanDiff } from "./planPass";
import { commentSource, readRoundIssue } from "./roundPost";
import { instructionFiles, recordHeader, reviewFolder, writeInputs } from "./roundRecord";
import { PlanProcess, roundChildDeadline } from "./services";
import { attempt, fail, type IssueComment } from "./types";

const PREFIX = "review-inputs: refused: ";
const USAGE = "review-inputs requires an issue, --repo, --kind, and --round";
export const INPUTS_FLAGS: FlagRules = {
  "--repo": {},
  "--kind": {},
  "--round": {},
  "--head": {},
  "--base": {},
  "--prev": {},
  "--instructions": {},
};

const printBytes = (line: string): Effect.Effect<void> =>
  writeOut(Buffer.from(`${line}\n`, "latin1"));

interface InputsArguments {
  readonly number: number;
  readonly target: RepoTarget;
  readonly repo: string;
  readonly kind: ReviewKind;
  readonly round: number;
  readonly head: string | undefined;
  readonly base: string | undefined;
  readonly prev: string | undefined;
  readonly instructions: { readonly bytes: string; readonly shown: string } | undefined;
}

function inputsArguments(
  args: ReadonlyArray<string>,
  bytes: ReadonlyArray<string>,
): InputsArguments {
  const [issue, ...flags] = args;
  const number = parseIssueNumber(issue);
  const options = parseOptions(flags, INPUTS_FLAGS);
  const { values } = options;
  const repo = values.get("--repo");
  const kind = values.get("--kind");
  const round = values.get("--round");
  if (repo === undefined || kind === undefined || round === undefined) return fail(USAGE);
  if (kind !== "plan" && kind !== "code") return fail(`invalid --kind: ${kind} (use plan or code)`);
  if (!ROUND_NUMBER.test(round)) return fail(`invalid --round: ${round}`);
  const commit = (flag: string): string | undefined => {
    const value = values.get(flag);
    if (value !== undefined && !OBJECT_ID.test(value)) fail(`invalid ${flag}: ${value}`);
    return value;
  };
  const head = commit("--head");
  const base = commit("--base");
  const prev = commit("--prev");
  const shown = values.get("--instructions");
  if (kind === "plan" && [head, base, prev, shown].some((value) => value !== undefined))
    return fail("--kind plan takes no --head, --base, --prev, or --instructions");
  if (kind === "code" && (head === undefined || base === undefined || shown === undefined))
    return fail("--kind code requires --head, --base, and --instructions");
  const instructions =
    shown === undefined
      ? undefined
      : { shown, bytes: valuesAt(options, bytes.slice(1)).values.get("--instructions") ?? "" };
  return {
    number,
    target: parseRepoTarget(repo),
    repo,
    kind,
    round: Number(round),
    head,
    base,
    prev,
    instructions,
  };
}

export const printPlanInputs = Effect.fn("plan.roundInputs.printPlanInputs")(function* (
  folder: string,
  exported: { readonly blob: string; readonly ref: string },
  deltaLines: number | undefined,
  previous: boolean,
) {
  yield* printBytes(`inputs ${folder}`);
  yield* printBytes(`export ${folder}/export.md (blob ${exported.blob}, ref ${exported.ref})`);
  yield* printBytes(
    deltaLines === undefined
      ? "delta: none (full round)"
      : `delta ${folder}/delta.diff (${deltaLines} lines)`,
  );
  yield* printBytes(previous ? `previous ${folder}/previous.md` : "previous: none");
});

const planInputs = Effect.fn("plan.roundInputs.planInputs")(function* (
  options: InputsArguments,
  read: PinnedIssue,
  header: ReadonlyArray<string>,
) {
  const git = roundGit(PREFIX);
  const { number, round } = options;

  const { owner, name } = options.target;
  const gated = yield* gatedBodyReason(
    read.facts.body,
    `plan #${number}`,
    number,
    `${owner}/${name}`,
  );
  if (gated !== undefined) return yield* refusal(gated, PREFIX);
  const exported = Buffer.from(read.facts.body, "utf8");
  const oid = (yield* git(["hash-object", "--no-filters", "-w", "--stdin"], {
    input: exported,
  })).stdout.trim();
  if (!OBJECT_ID.test(oid)) return yield* refusal("git hash-object printed no blob ID", PREFIX);

  const ref = `refs/docks-review/plan-${number}-plan-round-${round}`;
  const kept = yield* git(["rev-parse", "--verify", "--quiet", ref], { accepted: [0, 1] });
  if (kept.stdout.trim() !== oid) yield* git(["update-ref", ref, oid]);
  const prior = round >= 2 ? priorReview(commentSource(read), "plan", round - 1) : undefined;
  const old =
    prior === undefined
      ? undefined
      : yield* attempt(() => planRoundReceipt(prior.body, round - 1)).pipe(
          Effect.catchTag("PlanRefusal", () => Effect.undefined),
        );
  const patch =
    old !== undefined && (yield* blobStored(PREFIX, old))
      ? yield* blobPatch(PREFIX, old, oid)
      : undefined;
  const delta: InputFile | undefined =
    patch === undefined ? undefined : { name: "delta.diff", ...patch };
  const previous =
    prior !== undefined && old !== undefined
      ? { name: "previous.md", bytes: Buffer.from(reviewPart(prior.body), "utf8") }
      : undefined;
  const inputs = [
    { name: "export.md", bytes: exported },
    ...(delta === undefined ? [] : [delta]),
    ...(previous === undefined ? [] : [previous]),
  ];
  const reviews = yield* reviewFolder(PREFIX);
  const folder = yield* writeInputs(
    reviews,
    "plan-review",
    number,
    round,
    [...header, `blob ${oid}`, `delta-base ${old ?? "-"}`],
    inputs,
    [],
  );
  yield* printPlanInputs(folder, { blob: oid, ref }, delta?.lines, previous !== undefined);
  yield* printLine(loopsLine(trustedComments(commentSource(read))));
  return undefined;
});

function hasNewerPlanPass(
  source: CommentSource,
  trusted: ReadonlyArray<IssueComment>,
  prior: IssueComment,
): boolean {
  const priorIndex = trusted.indexOf(prior);
  if (priorIndex < 0) return false;
  if (
    planRecords(trusted).decisions.some(
      (decision) => decision.kind === "plan" && decision.position > priorIndex,
    )
  )
    return true;
  const deciding = decidingRecord(source, "plan");
  return deciding?.verdict === "pass" && trusted.indexOf(deciding.review) > priorIndex;
}

function planDiffLines(folder: string, planDiff: PlanDiff): Array<string> {
  if (planDiff.kind === "noPass") return ["plan diff: none (no plan pass)"];
  if (planDiff.kind === "same")
    return [
      `plan diff: none (the plan copy is the export of plan-review round ${planDiff.pass.round})`,
    ];
  const { pass, file, sections } = planDiff;
  const names = sections.length === 0 ? "none" : sections.join(", ");
  return [
    `plan diff ${folder}/plan.diff (${file.lines} lines, from plan-review round ${pass.round} blob ${pass.blob})`,
    `plan diff sections: ${names}`,
  ];
}

const codeInputs = Effect.fn("plan.roundInputs.codeInputs")(function* (
  options: InputsArguments,
  read: PinnedIssue,
  header: ReadonlyArray<string>,
) {
  const { number, round, prev } = options;
  const head = options.head ?? "";
  const base = options.base ?? "";
  const defaultBranch = yield* checkDefaultBranch(PREFIX, read.facts.defaultBranch);
  const commitsToCheck = [head, base, ...(prev === undefined ? [] : [prev])];
  const commitTypes = yield* gitBatchCheck("%(objecttype)", commitsToCheck, { prefix: PREFIX });
  for (const [index, commit] of commitsToCheck.entries()) {
    if (commitTypes[index]?.trim() !== "commit")
      return yield* refusal(`commit ${commit} is not readable`, PREFIX);
  }
  const commits = yield* checkRoundCommits(PREFIX, { head, base }, defaultBranch);
  if (!commits.ok) return yield* refusal(commits.reason, PREFIX);
  if (!(yield* checkoutClean(PREFIX)))
    return yield* refusal("the checkout holds an uncommitted or untracked file", PREFIX);
  const source = commentSource(read);
  const trusted = trustedComments(source);
  const prior = priorReview(source, "code", round - 1);
  const reviewed = prior === undefined ? undefined : reviewedHead(prior.body);
  if (prev !== undefined && reviewed?.head !== prev)
    return yield* refusal(
      `no trusted code review round ${round - 1} comment establishes the previous head ${prev}`,
      PREFIX,
    );
  const files: Array<InputFile> = [];
  const patches = yield* codePatches(PREFIX, { head, base, prev }, (file) => {
    files.push(file);
  });
  const given = options.instructions ?? { bytes: "", shown: "" };
  const instructions = yield* instructionFiles(PREFIX, given.bytes, given.shown, number, round);
  if (!instructions.ok) return yield* refusal(instructions.cause, PREFIX);
  const previous =
    prior !== undefined && reviewed !== undefined
      ? { name: "previous.md", bytes: Buffer.from(reviewPart(prior.body), "utf8") }
      : undefined;

  const copy = Buffer.from(read.facts.body, "utf8");
  const pass = yield* attempt(() => latestPlanPass(source));
  const planDiff = yield* codePlanDiff(PREFIX, pass, copy);
  const inputs = [
    ...files,
    { name: "plan.md", bytes: copy },
    ...(planDiff.kind === "patch" ? [planDiff.file] : []),
    ...(previous === undefined ? [] : [previous]),
  ];
  const reviews = yield* reviewFolder(PREFIX);
  const folder = yield* writeInputs(
    reviews,
    "code-review",
    number,
    round,
    [
      ...header,
      `head ${head}`,
      `base ${base}`,
      `tip ${commits.tip}`,
      `prev ${prev ?? "-"}`,
      `default ${defaultBranch}`,
      planPassLine(pass),
    ],
    inputs,
    instructions.value,
  );
  yield* printBytes(`inputs ${folder}`);
  yield* printBytes(`full ${folder}/full.diff (${patches.fullLines} lines)`);
  for (const lens of LENS_ORDER) {
    const paths = patches.focus.get(lens);
    yield* printBytes(
      `focus ${lens} ${folder}/${lens}.diff (${paths === "full" ? "full patch" : `${paths} paths`})`,
    );
  }
  yield* printBytes(
    patches.deltaLines === undefined
      ? "delta: none"
      : `delta ${folder}/delta.diff (${patches.deltaLines} lines)`,
  );
  yield* printBytes(`plan ${folder}/plan.md`);
  for (const line of planDiffLines(folder, planDiff)) yield* printBytes(line);
  yield* printBytes(previous === undefined ? "previous: none" : `previous ${folder}/previous.md`);
  if (patches.deltaLines !== undefined && reviewed !== undefined && prior !== undefined)
    yield* printLine(
      `delta facts: half ${patches.deltaLines * 2 <= patches.fullLines ? "yes" : "no"}, base tip ${reviewed.baseTip === commits.tip ? "same" : "changed"}, plan pass newer ${hasNewerPlanPass(source, trusted, prior) ? "yes" : "no"}`,
    );
  yield* printLine(loopsLine(trusted));
  return undefined;
});

export const reviewInputs = Effect.fn("plan.review-inputs")(function* (
  args: ReadonlyArray<string>,
) {
  const run = Effect.gen(function* () {
    yield* (yield* PlanProcess).setDeadline(yield* roundChildDeadline);
    const recovered = yield* argumentBytes(args);
    if (!recovered.ok) return yield* refusal(recovered.cause, PREFIX);
    const options = yield* attempt(() => inputsArguments(args, recovered.value));
    yield* requireGit(45, "review-inputs", PREFIX);
    const pinned = yield* pinRepository(options.target, (reason) => refusal(reason, PREFIX));
    const read = yield* readRoundIssue(pinned, options.number, PREFIX, options.kind === "code");
    if (!contractVersion(read.facts.body))
      return yield* refusal(`unreadable plan contract: #${options.number}`, PREFIX);
    const source = commentSource(read);
    const highest = highestReviewRound(source, options.kind);
    if (highest !== undefined && highest.round >= options.round)
      return yield* refusal(
        `plan #${options.number} already holds ${options.kind}-review round ${highest.round} as comment ${highest.comment.fullDatabaseId}; use round ${highest.round + 1}`,
        PREFIX,
      );
    const header = recordHeader(options);
    if (options.kind === "plan") return yield* planInputs(options, read, header);
    return yield* codeInputs(options, read, header);
  });
  return yield* run.pipe(Effect.mapError(asRoundRefusal(PREFIX)));
});
