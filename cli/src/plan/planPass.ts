import { Effect } from "effect";

import { planRoundReceipt } from "./dispositions";
import { refusal } from "./gateGit";
import { OBJECT_ID } from "./objectId";
import { parseRawPlan, rawPreamble, ROUND_NUMBER, stepsWithoutStatus } from "./records";
import { decidingRecord, type CommentSource } from "./reviews";
import { blobPatch, roundGit, type InputFile } from "./roundGit";
import { attempt } from "./types";

export interface PlanPass {
  readonly round: number;
  readonly blob: string;
}

export function latestPlanPass(source: CommentSource): PlanPass | undefined {
  const deciding = decidingRecord(source, "plan");
  if (deciding?.verdict !== "pass" || deciding.round === undefined) return undefined;
  return { round: deciding.round, blob: planRoundReceipt(deciding.review.body, deciding.round) };
}

export const samePlanPass = (left: PlanPass | undefined, right: PlanPass | undefined): boolean =>
  left?.round === right?.round && left?.blob === right?.blob;

export const missingExport = ({ round, blob }: PlanPass): string =>
  `the export of plan-review round ${round}, blob ${blob}, is not in the object store; store it with git hash-object -w`;

export const blobStored = Effect.fn("plan.planPass.blobStored")(function* (
  prefix: string,
  oid: string,
) {
  const git = roundGit(prefix);
  if ((yield* git(["cat-file", "-e", oid], { accepted: [0, 1] })).status !== 0) return false;
  return (yield* git(["cat-file", "-t", oid])).stdout.trim() === "blob";
});

export const storedBlob = Effect.fn("plan.planPass.storedBlob")(function* (
  prefix: string,
  oid: string,
) {
  if (!(yield* blobStored(prefix, oid))) return undefined;
  const bytes = yield* roundGit(prefix)(["cat-file", "blob", oid], { encoding: "latin1" });
  return Buffer.from(bytes.stdout, "latin1");
});

const STATUS_ONLY = "Steps (Status cells only)";
const EXEMPT: ReadonlySet<string> = new Set([
  "Verification Results",
  "Open questions",
  STATUS_ONLY,
]);

interface PlanDiffSections {
  readonly names: ReadonlyArray<string>;
  readonly exemptOnly: boolean;
}

const PREAMBLE = "text before the first heading";

const planDiffSections = Effect.fn("plan.planPass.planDiffSections")(function* (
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

export const planPassLine = (pass: PlanPass | undefined): string =>
  `plan-pass ${pass === undefined ? "-" : `${pass.round} ${pass.blob}`}`;

export function recordedPlanPass(value: string): PlanPass | undefined | "invalid" {
  if (value === "-") return undefined;
  const [round, blob, ...rest] = value.split(" ");
  return ROUND_NUMBER.test(round) && blob !== undefined && OBJECT_ID.test(blob) && rest.length === 0
    ? { round: Number(round), blob }
    : "invalid";
}

export type PlanDiff =
  | { readonly kind: "noPass" }
  | { readonly kind: "same"; readonly pass: PlanPass }
  | {
      readonly kind: "patch";
      readonly pass: PlanPass;
      readonly file: InputFile & { readonly lines: number };
      readonly sections: PlanDiffSections;
    };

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
