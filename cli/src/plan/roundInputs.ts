/**
 * `docks-kit plan review-inputs` (contract, Review loop item 1): the inputs of a plan-review or code-review round in a
 * folder of the review folder that the SHA-256 of its record names. Plan rounds get the export, its blob and local ref,
 * and the plan diff from round k-1; code rounds get the full, focus, and delta patches of the commits that the manager
 * gives, the plan copy, the plan diff from the export of the latest plan pass, and the digests of the base-instructions
 * folder. Both get the review blocks of round k-1. It
 * fetches nothing, and every git call reads objects with lazy fetches turned off.
 */
import { Effect } from "effect";

import { argumentBytes } from "./bytes";
import { gatedBodyRefusal, goalClosures, planRoundReceipt, strictPlan } from "./dispositions";
import { refusal, requireGit } from "./gateGit";
import { pinRepository, type PinnedIssue } from "./github";
import { printLine, writeOut } from "./output";
import {
  contractVersion,
  parseIssueNumber,
  parseOptions,
  parsePlan,
  parseRepoTarget,
  ROUND_NUMBER,
  type RepoTarget,
} from "./records";
import { priorReview, reviewedHead, reviewPart, type ReviewKind } from "./reviews";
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
import { attempt, fail } from "./types";

const PREFIX = "review-inputs: refused: ";
const USAGE = "review-inputs requires an issue, --repo, --kind, and --round";
const OPTIONS: ReadonlySet<string> = new Set([
  "--repo",
  "--kind",
  "--round",
  "--head",
  "--base",
  "--prev",
  "--instructions",
]);

/** Print a line that holds a path as one character per byte with the bytes of that path, as `export` does. */
const printBytes = (line: string): Effect.Effect<void> =>
  writeOut(Buffer.from(`${line}\n`, "latin1"));

/** The parsed arguments of `review-inputs`, with the file option as bytes. */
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
  const { values } = parseOptions(flags, OPTIONS);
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
      : { shown, bytes: parseOptions(bytes.slice(1), OPTIONS).values.get("--instructions") ?? "" };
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

/**
 * The output of a plan round: the inputs folder `folder` (one character per byte), its export with the blob and the
 * local ref, its delta patch, and its previous review blocks. Each path keeps its bytes.
 */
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

/** The plan round: the export, its blob and local ref, and the plan diff from round k-1. */
const planInputs = Effect.fn("plan.roundInputs.planInputs")(function* (
  options: InputsArguments,
  read: PinnedIssue,
  header: ReadonlyArray<string>,
) {
  const git = roundGit(PREFIX);
  const { number, round } = options;
  // A gated body that the disposition gate refuses gets no round: the round would pass a body that `record` and
  // `dispositions` refuse later (#460). A body whose sections or closing references cannot be read names no closure
  // that the gate could read, so it keeps its round.
  const strict = yield* Effect.result(
    attempt(() => strictPlan(read.facts.body, `plan #${number}`)),
  );
  if (strict._tag === "Failure") {
    const { owner, name } = options.target;
    const closures = yield* Effect.result(
      attempt(() =>
        goalClosures(
          parsePlan(read.facts.body).sections.get("Goal") ?? "",
          number,
          `${owner}/${name}`,
        ),
      ),
    );
    if (closures._tag === "Success" && closures.success.length > 0)
      return yield* refusal(gatedBodyRefusal(strict.failure.message), PREFIX);
  }
  const exported = Buffer.from(read.facts.body, "utf8");
  const oid = (yield* git(["hash-object", "--no-filters", "-w", "--stdin"], {
    input: exported,
  })).stdout.trim();
  if (!OBJECT_ID.test(oid)) return yield* refusal("git hash-object printed no blob ID", PREFIX);
  // The local ref keeps the blob from garbage collection; no rule reads it.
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
});

/** The output lines of the plan diff of a code round in the inputs folder `folder` (one character per byte). */
function planDiffLines(folder: string, planDiff: PlanDiff): Array<string> {
  switch (planDiff.kind) {
    case "noPass":
      return ["plan diff: none (no plan pass)"];
    case "same":
      return [
        `plan diff: none (the plan copy is the export of plan-review round ${planDiff.pass.round})`,
      ];
    case "patch": {
      const { pass, file, sections } = planDiff;
      const names = sections.names.length === 0 ? "none" : sections.names.join(", ");
      return [
        `plan diff ${folder}/plan.diff (${file.lines} lines, from plan-review round ${pass.round} blob ${pass.blob})`,
        `plan diff sections: ${names}; exempt only: ${sections.exemptOnly ? "yes" : "no"}`,
      ];
    }
  }
}

/** The code round: the checks of the commits, the checkout, and the trees, then the patches and the folder digests. */
const codeInputs = Effect.fn("plan.roundInputs.codeInputs")(function* (
  options: InputsArguments,
  read: PinnedIssue,
  header: ReadonlyArray<string>,
) {
  const git = roundGit(PREFIX);
  const { number, round, prev } = options;
  const head = options.head ?? "";
  const base = options.base ?? "";
  const defaultBranch = yield* checkDefaultBranch(PREFIX, read.facts.defaultBranch);
  for (const commit of [head, base, ...(prev === undefined ? [] : [prev])]) {
    const exists = yield* git(["cat-file", "-e", commit], { accepted: [0, 1] });
    if (exists.status !== 0 || (yield* git(["cat-file", "-t", commit])).stdout.trim() !== "commit")
      return yield* refusal(`commit ${commit} is not readable`, PREFIX);
  }
  const commits = yield* checkRoundCommits(PREFIX, { head, base }, defaultBranch);
  if (!commits.ok) return yield* refusal(commits.reason, PREFIX);
  if (!(yield* checkoutClean(PREFIX)))
    return yield* refusal("the checkout holds an uncommitted or untracked file", PREFIX);
  const prior = priorReview(commentSource(read), "code", round - 1);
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
  // The plan diff from the export of the latest plan pass to the plan copy (contract, Code-review rounds).
  const copy = Buffer.from(read.facts.body, "utf8");
  const pass = yield* attempt(() => latestPlanPass(commentSource(read)));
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
  if (patches.deltaLines !== undefined && reviewed !== undefined)
    yield* printLine(
      `delta facts: half ${patches.deltaLines * 2 <= patches.fullLines ? "yes" : "no"}, base tip ${reviewed.baseTip === commits.tip ? "same" : "changed"}`,
    );
});

/**
 * `review-inputs <n> --repo <host>/<owner>/<repo> --kind plan --round <k>` and `review-inputs <n> --repo
 * <host>/<owner>/<repo> --kind code --round <k> --head <sha> --base <sha> [--prev <sha>] --instructions <folder>`.
 * Prints the inputs folder and its files; a refusal prints `review-inputs: refused: <reason>` and creates no review
 * input.
 */
export const reviewInputs = Effect.fn("plan.review-inputs")(function* (
  args: ReadonlyArray<string>,
) {
  const run = Effect.gen(function* () {
    // Every child, each GitHub read included, ends at the deadline; a read that times out refuses.
    yield* (yield* PlanProcess).setDeadline(yield* roundChildDeadline);
    const recovered = yield* argumentBytes(args);
    if (!recovered.ok) return yield* refusal(recovered.cause, PREFIX);
    const options = yield* attempt(() => inputsArguments(args, recovered.value));
    yield* requireGit(45, "review-inputs", PREFIX);
    const pinned = yield* pinRepository(options.target, (reason) => refusal(reason, PREFIX));
    const read = yield* readRoundIssue(pinned, options.number, PREFIX, options.kind === "code");
    if (!contractVersion(read.facts.body))
      return yield* refusal(`unreadable plan contract: #${options.number}`, PREFIX);
    const header = recordHeader(options);
    if (options.kind === "plan") yield* planInputs(options, read, header);
    else yield* codeInputs(options, read, header);
  });
  return yield* run.pipe(Effect.mapError(asRoundRefusal(PREFIX)));
});
