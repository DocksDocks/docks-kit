import { createHash } from "node:crypto";

import { Effect } from "effect";

import { ROUND_NUMBER } from "./args";
import { planRoundReceipt } from "./dispositions";
import { refusal } from "./gateGit";
import { OBJECT_ID } from "./objectId";
import { parseRawPlan, rawPreamble, stepsWithoutStatus } from "./records";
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
  const checked = yield* roundGit(prefix)(["cat-file", "--batch-check=%(objecttype)"], {
    input: Buffer.from(`${oid}\n`, "utf8"),
  });
  return checked.stdout.trim() === "blob";
});

export const storedBlob = Effect.fn("plan.planPass.storedBlob")(function* (
  prefix: string,
  oid: string,
) {
  const output = (yield* roundGit(prefix)(["cat-file", "--batch"], {
    encoding: "latin1",
    input: Buffer.from(`${oid}\n`, "utf8"),
  })).stdout;
  const newline = output.indexOf("\n");
  if (newline < 0) return undefined;
  const parts = output.slice(0, newline).split(" ");
  if (parts.length !== 3 || parts[1] !== "blob") return undefined;
  const size = Number(parts[2]);
  if (!Number.isSafeInteger(size) || size < 0 || output.length < newline + 1 + size)
    return undefined;
  return Buffer.from(output.slice(newline + 1, newline + 1 + size), "latin1");
});

const STATUS_ONLY = "Steps (Status cells only)";

const PREAMBLE = "text before the first heading";

const planDiffSections = Effect.fn("plan.planPass.planDiffSections")(function* (
  before: string,
  after: string,
) {
  const read = yield* Effect.result(
    attempt(() => [parseRawPlan(before), parseRawPlan(after)] as const),
  );
  if (read._tag === "Failure") return ["unreadable"];
  const [old, now] = read.success;
  const changed = [...new Set([...old.sections.keys(), ...now.sections.keys()])].flatMap((name) => {
    if (old.sections.get(name) === now.sections.get(name)) return [];
    return name === "Steps" && stepsWithoutStatus(old) === stepsWithoutStatus(now)
      ? [STATUS_ONLY]
      : [name];
  });
  return rawPreamble(before) === rawPreamble(after) ? changed : [PREAMBLE, ...changed];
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
      readonly sections: ReadonlyArray<string>;
    };

export interface CodePlanDiffOptions {
  readonly oid?: string;
  readonly includeSections?: boolean;
}

const blobOid = (copy: Buffer, hexLength: number): string | undefined => {
  const algorithm = hexLength === 64 ? "sha256" : hexLength === 40 ? "sha1" : undefined;
  if (algorithm === undefined) return undefined;
  return createHash(algorithm).update(`blob ${copy.length}\0`).update(copy).digest("hex");
};

export const codePlanDiff = Effect.fn("plan.planPass.codePlanDiff")(function* (
  prefix: string,
  pass: PlanPass | undefined,
  copy: Buffer,
  options: CodePlanDiffOptions = {},
) {
  if (pass === undefined) {
    const noPass: PlanDiff = { kind: "noPass" };
    return noPass;
  }
  const copyOid = options.oid ?? blobOid(copy, pass.blob.length);
  if (copyOid !== undefined && copyOid === pass.blob) {
    const same: PlanDiff = { kind: "same", pass };
    return same;
  }
  const includeSections = options.includeSections !== false;
  let exported: Buffer | undefined;
  if (includeSections) {
    exported = yield* storedBlob(prefix, pass.blob);
    if (exported === undefined) return yield* refusal(missingExport(pass), prefix);
  } else {
    if (!(yield* blobStored(prefix, pass.blob))) return yield* refusal(missingExport(pass), prefix);
  }
  const stored = yield* roundGit(prefix)(["hash-object", "--no-filters", "-w", "--stdin"], {
    input: copy,
  });
  const patch = yield* blobPatch(prefix, pass.blob, stored.stdout.trim());
  if (patch === undefined) {
    const same: PlanDiff = { kind: "same", pass };
    return same;
  }
  const sections =
    exported === undefined
      ? []
      : yield* planDiffSections(exported.toString("utf8"), copy.toString("utf8"));
  const changed: PlanDiff = {
    kind: "patch",
    pass,
    file: { name: "plan.diff", ...patch },
    sections,
  };
  return changed;
});
