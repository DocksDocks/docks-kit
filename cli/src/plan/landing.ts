import { Effect } from "effect";

import { parseIssueNumber, valuesAt, type FlagRules, type Flags } from "./args";
import { argumentBytes } from "./bytes";
import { escapeControls } from "./core";
import {
  recordLines,
  removeLandingFiles,
  writeLandingFile,
  type LandingPath,
} from "./landingRecord";
import { checksGate } from "./landing/checksGate";
import {
  branchGate,
  checklistGate,
  dispositionsGate,
  grantGate,
  ruleGate,
  rulesetGate,
  targetGate,
} from "./landing/gates";
import {
  ASK,
  BLOCK,
  COUNT,
  ENDED,
  landingFlags,
  NEITHER,
  reasonOf,
  stop,
  type Action,
  type GateStop,
  type LandCheckArguments,
  type Target,
} from "./landing/shared";
import { OBJECT_ID } from "./objectId";
import { printErrorLine, printLine, refuse } from "./output";
import { landingDirectory } from "./repository";
import { LANDING_READ_DEADLINE_MS, PlanFiles, PlanProcess } from "./services";
import type { PlanFailure } from "./types";

export { LAND_CONFIRM_FLAGS, landConfirm, MERGED_EVENT_QUERY } from "./landing/confirm";
export { BRANCH_GATE_QUERY, TARGET_GATE_QUERY } from "./landing/gates";

const GATE_NAMES = [
  "branch",
  "checks",
  "checklist",
  "rule",
  "ruleset",
  "dispositions",
  "target",
  "grant",
] as const;

const BINDING = /^[1-9][0-9]{0,19}:[0-9a-f]{64}$/;
const WORKFLOW_PATH = /^\.github\/workflows\/[A-Za-z0-9._-]+\.ya?ml$/;

export const LAND_CHECK_FLAGS: FlagRules = {
  "--pr": { format: COUNT, required: true },
  "--run": { format: COUNT, required: true },
  "--attempt": { format: COUNT, required: true },
  "--head": { format: OBJECT_ID, required: true },
  "--base": { format: OBJECT_ID, required: true },
  "--workflow": { format: WORKFLOW_PATH, required: true },
  "--checklist": { required: true },
  "--grant": { format: BINDING, required: true },
  "--export": { required: true },
  "--export-blob": { format: OBJECT_ID, required: true },
  "--parent-grant": { format: BINDING },
  "--round": { format: COUNT },
  "--results": {},
};

const runGate = <A, R, R2>(
  number: number,
  fallback: Action,
  body: Effect.Effect<A, GateStop | PlanFailure, R>,
  ok: (value: A) => string,
  discard: Effect.Effect<void, never, R2>,
) =>
  body.pipe(
    Effect.catch((error: GateStop | PlanFailure) => {
      const action =
        error._tag === "GateStop" && error.action !== undefined ? error.action : fallback;
      const refusal = refuse(
        `land-check: gate ${number} ${GATE_NAMES[number - 1]} failed: ${escapeControls(reasonOf(error))}; ${action}`,
      );
      return action === ASK ? Effect.fail(refusal) : Effect.andThen(discard, Effect.fail(refusal));
    }),
    Effect.tap((value) => printLine(`gate ${number} ${GATE_NAMES[number - 1]}: ok ${ok(value)}`)),
  );

const binding = (value: string): { readonly id: string; readonly hash: string } => {
  const [id, hash] = value.split(":");
  return { id, hash };
};

function landCheckFlags(
  args: ReadonlyArray<string>,
): { readonly number: number; readonly flags: Flags } | string {
  const [operand, ...rest] = args;
  if (operand === undefined || operand.startsWith("--")) return "the plan issue is missing";
  let number: number;
  try {
    number = parseIssueNumber(operand);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  const flags = landingFlags(rest, LAND_CHECK_FLAGS);
  return typeof flags === "string" ? flags : { number, flags };
}

function landCheckArguments(
  number: number,
  flags: ReadonlyMap<string, string>,
): LandCheckArguments {
  const value = (flag: string): string => flags.get(flag) ?? "";
  const parent = flags.get("--parent-grant");
  return {
    number,
    pr: value("--pr"),
    run: value("--run"),
    attempt: value("--attempt"),
    head: value("--head"),
    base: value("--base"),
    workflow: value("--workflow"),
    checklist: value("--checklist"),
    grant: binding(value("--grant")),
    parentGrant: parent === undefined ? undefined : binding(parent),
    exportFile: value("--export"),
    blob: value("--export-blob"),
    round: flags.get("--round"),
    results: flags.get("--results"),
  };
}

const refusedArguments = (reason: string) =>
  refuse(`land-check: refused: ${escapeControls(reason)}; ${ASK}`);

export const landCheck = Effect.fn("plan.landCheck")(function* (args: ReadonlyArray<string>) {
  yield* (yield* PlanProcess).setDeadline(LANDING_READ_DEADLINE_MS);
  const read = landCheckFlags(args);
  if (typeof read === "string") return yield* refusedArguments(read);
  const options = landCheckArguments(read.number, read.flags.values);

  const recovered = yield* argumentBytes(args);
  if (!recovered.ok) return yield* refusedArguments(recovered.cause);
  const byteOptions = landCheckArguments(
    read.number,
    valuesAt(read.flags, recovered.value.slice(1)).values,
  );

  const files = yield* PlanFiles;
  const directory = yield* Effect.gen(function* () {
    const folder = yield* landingDirectory();
    yield* files.ensurePrivateDirectory(Buffer.from(folder, "latin1"));
    return folder;
  }).pipe(Effect.mapError((error) => refusedArguments(error.message)));

  const writeRecord = (target: Target, defaultBranch: string, landingPath: LandingPath) =>
    writeLandingFile(
      directory,
      options.pr,
      "record",
      recordLines({
        ...target,
        defaultBranch,
        pr: options.pr,
        head: options.head,
        base: options.base,
        path: landingPath,
      }),
    );
  const discard = removeLandingFiles(directory, options.pr).pipe(
    Effect.catch((error) =>
      printErrorLine(`land-check: cannot remove the record: ${escapeControls(error.message)}`),
    ),
  );
  const clear = removeLandingFiles(directory, options.pr).pipe(
    Effect.mapError((error) => stop(`cannot remove the landing files: ${error.message}`, ASK)),
  );
  const branch = yield* runGate(
    1,
    BLOCK,
    branchGate(options, clear).pipe(
      Effect.tap((value) =>
        writeRecord(value.target, value.defaultBranch, "question").pipe(
          Effect.mapError((error) => stop(`cannot write the record: ${error.message}`, ASK)),
        ),
      ),
    ),
    (value) =>
      `${value.branch} pull request ${options.pr} head ${options.head} base ${options.base}`,
    Effect.void,
  );
  const { target, defaultBranch, url } = branch;
  const checks = yield* runGate(
    2,
    ASK,
    checksGate(options, target, defaultBranch, url),
    (value) =>
      `run ${options.run} attempt ${options.attempt} ${value.required.context} test merge ${value.testMerge} mergeStateStatus CLEAN`,
    discard,
  );
  const { required } = checks;
  yield* runGate(
    3,
    ASK,
    checklistGate(options, byteOptions.checklist, url, branch.body),
    (count) => `${count} items ticked`,
    discard,
  );
  yield* runGate(
    4,
    ASK,
    ruleGate(target, defaultBranch, required),
    () => `${required.context} strict in ruleset ${String(required.ruleset)}`,
    discard,
  );
  yield* runGate(
    5,
    ASK,
    rulesetGate(target, required.ruleset),
    () => `${String(required.ruleset)} active, bypass never`,
    discard,
  );
  const dispositionsResult = yield* runGate(
    6,
    NEITHER,
    dispositionsGate(
      options,
      { exportFile: byteOptions.exportFile, results: byteOptions.results },
      target,
    ),
    (value) => value.line,
    discard,
  );
  yield* runGate(
    7,
    ASK,
    targetGate(options, defaultBranch),
    () => `head ${options.head} base ${options.base} on ${defaultBranch}`,
    discard,
  );
  yield* runGate(8, ENDED, grantGate(options, dispositionsResult.digest), (line) => line, discard);

  yield* writeRecord(target, defaultBranch, "unattended").pipe(
    Effect.mapError((error) =>
      refuse(`land-check: cannot write the record: ${escapeControls(error.message)}; ${ASK}`),
    ),
  );
  yield* printLine(
    `land-check: all gates hold; send the REST merge with sha=${options.head}, then run land-confirm --pr ${options.pr} --merge <merge-sha> --base ${options.base} --head ${options.head}`,
  );
  return undefined;
});
