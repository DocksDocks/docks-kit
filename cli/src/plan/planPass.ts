/**
 * The latest plan pass of a plan and its reviewed export: the round and the `Reviewed export:` blob of the latest trusted
 * plan review when it passes, the bytes of that blob in the local object store, where `review-inputs --kind plan`
 * stores each export, and the sections that the plan diff of a code round changes. `record` and the code rounds of
 * `review-inputs` and `round-comment` read them.
 */
import { Effect } from "effect";

import { planRoundReceipt } from "./dispositions";
import { refusal } from "./gateGit";
import { OBJECT_ID } from "./objectId";
import { parseRawPlan, rawPreamble, ROUND_NUMBER, stepsWithoutStatus } from "./records";
import { decidingRecord, type CommentSource } from "./reviews";
import { blobPatch, roundGit, type InputFile } from "./roundGit";
import { attempt } from "./types";

/** A plan pass: its round and the blob of the export that it reviewed. */
export interface PlanPass {
  readonly round: number;
  readonly blob: string;
}

/**
 * The latest trusted plan review when it passes, with the blob of its `Reviewed export:` line; undefined when the latest
 * plan review does not pass or names no round. A malformed receipt of a passing review throws its gate refusal.
 */
export function latestPlanPass(source: CommentSource): PlanPass | undefined {
  const deciding = decidingRecord(source, "plan");
  if (deciding?.verdict !== "pass" || deciding.round === undefined) return undefined;
  return { round: deciding.round, blob: planRoundReceipt(deciding.review.body, deciding.round) };
}

/** Whether two plan passes, or the absence of one, are the same. */
export const samePlanPass = (left: PlanPass | undefined, right: PlanPass | undefined): boolean =>
  left?.round === right?.round && left?.blob === right?.blob;

/** The refusal reason for a plan pass whose export the object store does not hold. */
export const missingExport = ({ round, blob }: PlanPass): string =>
  `the export of plan-review round ${round}, blob ${blob}, is not in the object store; store it with git hash-object -w`;

/** Whether the local object store holds `oid` as a blob, read without a lazy fetch. */
export const blobStored = Effect.fn("plan.planPass.blobStored")(function* (
  prefix: string,
  oid: string,
) {
  const git = roundGit(prefix);
  if ((yield* git(["cat-file", "-e", oid], { accepted: [0, 1] })).status !== 0) return false;
  return (yield* git(["cat-file", "-t", oid])).stdout.trim() === "blob";
});

/** The bytes of the blob `oid` in the local object store; undefined when it holds no such blob. */
export const storedBlob = Effect.fn("plan.planPass.storedBlob")(function* (
  prefix: string,
  oid: string,
) {
  if (!(yield* blobStored(prefix, oid))) return undefined;
  const bytes = yield* roundGit(prefix)(["cat-file", "blob", oid], { encoding: "latin1" });
  return Buffer.from(bytes.stdout, "latin1");
});

// The parts of a plan that the landing currency check exempts (contract, Phases and review comments).
const STATUS_ONLY = "Steps (Status cells only)";
const EXEMPT: ReadonlySet<string> = new Set([
  "Verification Results",
  "Open questions",
  STATUS_ONLY,
]);

/** The sections that a plan diff changes, in plan order, and whether only exempt parts changed. */
export interface PlanDiffSections {
  readonly names: ReadonlyArray<string>;
  readonly exemptOnly: boolean;
}

// The name of the text before the first heading in the sections line; no exempt part covers it.
const PREAMBLE = "text before the first heading";

/**
 * The parts of either body whose text, read as written (`parseRawPlan`), differs from `before` to `after`: first the
 * text before the first heading (`rawPreamble`), which a direct body edit can change, then each section, where `Steps`
 * reads `Steps (Status cells only)` when only its Status cells changed. Only Verification Results, Open questions, and
 * Status cells are exempt. A body that the reader refuses gives `unreadable`, never exempt.
 */
export const planDiffSections = Effect.fn("plan.planPass.planDiffSections")(function* (
  before: string,
  after: string,
) {
  const read = yield* Effect.result(
    attempt(() => [parseRawPlan(before), parseRawPlan(after)] as const),
  );
  if (read._tag === "Failure") {
    const unreadable: PlanDiffSections = { names: ["unreadable"], exemptOnly: false };
    return unreadable;
  }
  const [old, now] = read.success;
  const changed = [...new Set([...old.sections.keys(), ...now.sections.keys()])].flatMap((name) => {
    if (old.sections.get(name) === now.sections.get(name)) return [];
    return name === "Steps" && stepsWithoutStatus(old) === stepsWithoutStatus(now)
      ? [STATUS_ONLY]
      : [name];
  });
  const names = rawPreamble(before) === rawPreamble(after) ? changed : [PREAMBLE, ...changed];
  const sections: PlanDiffSections = {
    names,
    exemptOnly: names.length > 0 && names.every((name) => EXEMPT.has(name)),
  };
  return sections;
});

/** The `plan-pass` line of the record of a code round: the plan pass that its plan diff starts at, or `-`. */
export const planPassLine = (pass: PlanPass | undefined): string =>
  `plan-pass ${pass === undefined ? "-" : `${pass.round} ${pass.blob}`}`;

/** The plan pass of a recorded `plan-pass` value: undefined for `-`, `invalid` for any other form. */
export function recordedPlanPass(value: string): PlanPass | undefined | "invalid" {
  if (value === "-") return undefined;
  const [round, blob, ...rest] = value.split(" ");
  return ROUND_NUMBER.test(round) && blob !== undefined && OBJECT_ID.test(blob) && rest.length === 0
    ? { round: Number(round), blob }
    : "invalid";
}

/** The plan diff of a code round: no plan pass, a plan copy that is the export of the pass, or the patch from it. */
export type PlanDiff =
  | { readonly kind: "noPass" }
  | { readonly kind: "same"; readonly pass: PlanPass }
  | {
      readonly kind: "patch";
      readonly pass: PlanPass;
      readonly file: InputFile & { readonly lines: number };
      readonly sections: PlanDiffSections;
    };

/**
 * The plan diff of a code round (contract, Code-review rounds): the patch `plan.diff` from the stored export of the
 * latest plan pass `pass` to the plan copy `copy`, which it stores (`hash-object --no-filters -w`), with the sections
 * that it changes. A pass whose export the object store does not hold refuses.
 */
export const codePlanDiff = Effect.fn("plan.planPass.codePlanDiff")(function* (
  prefix: string,
  pass: PlanPass | undefined,
  copy: Buffer,
) {
  const stored = yield* roundGit(prefix)(["hash-object", "--no-filters", "-w", "--stdin"], {
    input: copy,
  });
  if (pass === undefined) {
    const noPass: PlanDiff = { kind: "noPass" };
    return noPass;
  }
  const exported = yield* storedBlob(prefix, pass.blob);
  if (exported === undefined) return yield* refusal(missingExport(pass), prefix);
  const patch = yield* blobPatch(prefix, pass.blob, stored.stdout.trim());
  if (patch === undefined) {
    const same: PlanDiff = { kind: "same", pass };
    return same;
  }
  const sections = yield* planDiffSections(exported.toString("utf8"), copy.toString("utf8"));
  const changed: PlanDiff = {
    kind: "patch",
    pass,
    file: { name: "plan.diff", ...patch },
    sections,
  };
  return changed;
});
