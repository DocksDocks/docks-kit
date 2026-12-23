import { Effect } from "effect";

import {
  isFlagProblem,
  NO_VALUE,
  parseIssueNumber,
  readFlags,
  ROUND_NUMBER,
  valuesAt,
  type FlagRules,
  type FlagValues,
} from "./args";
import { argumentBytes } from "./bytes";
import { checkCheckout } from "./checkoutProof";
import { DISPOSITIONS_REFUSED, dispositionsRefusal, escapeControls, gitBlobId } from "./core";
import {
  checkCodeRecord,
  checkPlanRecord,
  checkReopened,
  dispositionList,
  findingInventory,
  mappedRows,
  readResults,
} from "./dispositionRecords";
import { parseJson } from "./ghClient";
import { requireGit, runGit } from "./git";
import { currentRepository, readSnapshot } from "./github/snapshots";
import { readGrantState } from "./grantRead";
import { OBJECT_ID } from "./objectId";
import { printLine, refuse } from "./output";
import { delegationLinesRemovedOnly, keepsFindingLists, reviewedWorkChanges } from "./planChanges";
import { contractVersion } from "./records";
import { PlanFiles } from "./services";
import { acceptanceRows, CHECKOUT_LAUNCHER, gateClosures, strictPlan } from "./strictPlan";
import { attempt, field } from "./types";

export {
  checkCodeRoundComment,
  checkPlanReceipt,
  completesPlanPass,
  passRecord,
  planRoundReceipt,
  verifiedReceipts,
  type PassExport,
} from "./dispositionRecords";
export { goalClosures, strictPlan } from "./strictPlan";

const USAGE =
  "dispositions requires an issue, --export, --head, --export-blob, --round, and --list or --results";
export const DISPOSITIONS_FLAGS: FlagRules = {
  "--export": { required: true },
  "--head": { format: OBJECT_ID, required: true },
  "--export-blob": { format: OBJECT_ID, required: true },
  "--round": { format: ROUND_NUMBER, required: true },
  "--results": {},
  "--list": { takesNoValue: true },
};

const RUN_INSTRUCTION =
  "run these rows with the Bash tool and write the results file: the header line, then one <row> <status> line per row";

const EXPORT_LIMIT = 262_144;
const RESULTS_LIMIT = 65_536;

const GIT_OVERRIDES = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_CONFIG",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_PARAMETERS",
];

export interface GateArguments {
  readonly issue: string;
  readonly exportFile: string;
  readonly head: string;
  readonly blob: string;
  readonly round: number;
  readonly resultsFile: string | undefined;
}

function gateArguments(issue: string, { values }: FlagValues): GateArguments {
  return {
    issue,
    exportFile: values.get("--export") ?? "",
    head: values.get("--head") ?? "",
    blob: values.get("--export-blob") ?? "",
    round: Number(values.get("--round")),
    resultsFile: values.get("--results"),
  };
}

export const readBoundedPlanFile = Effect.fn("plan.dispositions.readBoundedPlanFile")(function* (
  file: string,
  bytes: string,
  limit: number,
) {
  const read = yield* (yield* PlanFiles)
    .readBounded(Buffer.from(bytes, "latin1"), limit)
    .pipe(
      Effect.catchTag("FileError", (error) =>
        Effect.fail(dispositionsRefusal(`cannot read ${file}: ${error.message}`)),
      ),
    );
  if (read.kind === "not-file") return yield* dispositionsRefusal(`${file} is not a regular file`);
  if (read.kind === "too-large")
    return yield* dispositionsRefusal(
      read.size === undefined
        ? `${file} holds more than the ${limit} bytes that the gate reads`
        : `${file} holds ${read.size} bytes, more than the ${limit} that the gate reads`,
    );
  return read.bytes;
});

export function readBoundedFile(file: string, bytes: string, limit: number): Buffer {
  const outcome = Effect.runSync(
    Effect.result(
      readBoundedPlanFile(file, bytes, limit).pipe(
        Effect.provideService(PlanFiles, PlanFiles.direct),
      ),
    ),
  );
  if (outcome._tag === "Failure") throw outcome.failure;
  return outcome.success;
}

const checkoutRoot = Effect.fn("plan.dispositions.checkoutRoot")(function* () {
  return Buffer.from(
    (yield* runGit(["rev-parse", "--show-toplevel"], {
      prefix: DISPOSITIONS_REFUSED,
      encoding: "latin1",
    })).replace(/\n$/, ""),
    "latin1",
  );
});

const isKitCheckout = Effect.fn("plan.dispositions.isKitCheckout")(function* (root: Buffer) {
  const inRoot = (name: string): Buffer => Buffer.concat([root, Buffer.from(`/${name}`)]);
  const files = yield* PlanFiles;
  const manifestBytes = yield* files
    .readBytes(inRoot("package.json"))
    .pipe(Effect.orElseSucceed(() => undefined));
  if (manifestBytes === undefined) return false;
  const manifest = yield* parseJson(manifestBytes.toString("utf8"), "package.json").pipe(
    Effect.orElseSucceed(() => undefined),
  );
  if (field(manifest, "name") !== "docks-kit") return false;
  const launcher = yield* files
    .lstat(inRoot("docks-kit"))
    .pipe(Effect.orElseSucceed(() => undefined));
  return launcher?.isFile === true;
});

export const reviewedExport = Effect.fn("plan.dispositions.reviewedExport")(function* (
  file: string,
  bytes: string,
  blob: string,
) {
  const exportBytes = yield* readBoundedPlanFile(file, bytes, EXPORT_LIMIT);
  const exportBlob = gitBlobId(exportBytes, blob.length === 40 ? "sha1" : "sha256");
  if (exportBlob !== blob)
    return yield* dispositionsRefusal(`${file} has blob ${exportBlob}, not ${blob}`);
  return exportBytes.toString("utf8");
});

type DispositionOutcome =
  | { readonly id: string; readonly kind: "rejected"; readonly evidence: string }
  | { readonly id: string; readonly kind: "fixed" | "open"; readonly rows: ReadonlyArray<string> };

export const replayDispositions = Effect.fn("plan.replayDispositions")(function* (
  gate: GateArguments,
  paths: GateArguments,
) {
  const override = GIT_OVERRIDES.find((name) => process.env[name] !== undefined);
  if (override !== undefined)
    return yield* dispositionsRefusal(
      `the environment sets ${override}; run the gate without it, in the reviewed checkout`,
    );

  yield* requireGit(45, "the disposition gate", DISPOSITIONS_REFUSED);

  const exportedText = yield* reviewedExport(gate.exportFile, paths.exportFile, gate.blob);
  const exported = yield* attempt(() => strictPlan(exportedText, "the reviewed export"));

  const number = yield* attempt(() => parseIssueNumber(gate.issue)).pipe(
    Effect.mapError((error) => dispositionsRefusal(error.message)),
  );
  const { issue } = yield* readSnapshot(number, { comments: true, parent: true }).pipe(
    Effect.catchTags({
      GhError: (error) => Effect.fail(dispositionsRefusal(error.message)),
      GraphqlError: (error) => Effect.fail(dispositionsRefusal(error.message)),
    }),
  );
  if (!contractVersion(issue.body))
    return yield* dispositionsRefusal(`unreadable plan contract: #${issue.number}`);
  const { nameWithOwner } = yield* currentRepository();
  const live = yield* attempt(() => strictPlan(issue.body, `plan #${issue.number}`));

  const acceptance = acceptanceRows(exported, issue.number);
  const { closures, launcher } = yield* attempt(() =>
    gateClosures(exported, acceptance, issue.number, nameWithOwner),
  );
  let sharedTop: Buffer | undefined;
  if (launcher === CHECKOUT_LAUNCHER) {
    sharedTop = yield* checkoutRoot();
    if (!(yield* isKitCheckout(sharedTop)))
      return yield* dispositionsRefusal(
        `the gate row calls ${CHECKOUT_LAUNCHER}, which only the checkout of docks-kit holds; call the installed docks-kit`,
      );
  }

  let changes = reviewedWorkChanges(exported, live, false);
  if (changes.includes("Goal") && delegationLinesRemovedOnly(exported, live)) {
    const grant = yield* readGrantState(issue, exported.sections.get("Goal") ?? "");
    if (grant.line.startsWith("grant: ended by parent "))
      changes = reviewedWorkChanges(exported, live, true);
  }
  if (changes.includes("Research") && keepsFindingLists(exported, live))
    changes = changes.filter((name) => name !== "Research");
  if (changes.length > 0)
    return yield* dispositionsRefusal(
      `the plan changed after its reviewed export in ${changes.join(", ")}; review those edits first`,
    );

  yield* attempt(() => checkPlanRecord(issue, gate.blob));
  const codeRecord = yield* attempt(() => checkCodeRecord(issue, gate.round, gate.head, gate.blob));

  yield* checkCheckout(gate.head, sharedTop);

  const { entries, rows } = yield* attempt(() => {
    const research = exported.sections.get("Research") ?? "";
    const inventory = findingInventory(research, closures, nameWithOwner);
    const list = dispositionList(research, inventory, closures, nameWithOwner);
    const mapped = mappedRows(exported, acceptance, list);
    checkReopened(codeRecord, list);
    return { entries: list, rows: mapped };
  });
  const values = `plan #${issue.number} head ${gate.head} export ${gate.blob} code round ${gate.round}`;
  const header = `results for ${values}`;
  if (gate.resultsFile === undefined || paths.resultsFile === undefined)
    return { values, header, closures, rows, results: undefined };
  const { resultsFile } = gate;
  const resultsBytes = paths.resultsFile;
  const resultsText = (yield* readBoundedPlanFile(
    resultsFile,
    resultsBytes,
    RESULTS_LIMIT,
  )).toString("utf8");
  const statuses = yield* attempt(() => readResults(resultsText, header, rows));
  const statusOf = new Map(statuses.map(({ id, status }) => [id, status]));
  const outcomes: ReadonlyArray<DispositionOutcome> = entries.map((entry) => {
    if (entry.kind === "rejected") return entry;
    const failed = entry.rows.filter((row) => statusOf.get(row) !== 0);
    return failed.length > 0
      ? { id: entry.id, kind: "open", rows: failed }
      : { id: entry.id, kind: "fixed", rows: entry.rows };
  });
  return { values, header, closures, rows, results: { statuses, outcomes } };
});

export const dispositions = Effect.fn("plan.dispositions")(function* (args: ReadonlyArray<string>) {
  const [issue, ...rest] = args;
  const flags = readFlags(rest, DISPOSITIONS_FLAGS);
  if (issue === undefined || issue.startsWith("--")) return yield* refuse(USAGE);
  if (isFlagProblem(flags) && flags.kind === "no value")
    return yield* refuse(`dispositions: ${flags.flag} ${NO_VALUE}`);
  if (
    isFlagProblem(flags) ||
    flags.missing.length > 0 ||
    flags.switches.has("--list") === flags.values.has("--results")
  )
    return yield* refuse(USAGE);
  if (flags.firstMalformed !== undefined)
    return yield* refuse(`dispositions: ${flags.firstMalformed} is malformed`);
  const gate = gateArguments(issue, flags);

  const recovered = yield* argumentBytes(args);
  if (!recovered.ok) return yield* dispositionsRefusal(recovered.cause);
  const paths = gateArguments(recovered.value[0], valuesAt(flags, recovered.value.slice(1)));
  const { values, header, closures, rows, results } = yield* replayDispositions(gate, paths);
  yield* printLine(`dispositions: ${values}`);
  yield* printLine(`closes: ${closures.join(", ")}`);
  if (results === undefined) {
    for (const row of rows) yield* printLine(`row ${row.id}: ${row.command}`);
    yield* printLine(RUN_INSTRUCTION);
    yield* printLine(header);
    return undefined;
  }
  for (const { id, status } of results.statuses)
    yield* printLine(`row ${id}: ${status === 0 ? "pass" : `fail (status ${status})`}`);
  for (const outcome of results.outcomes)
    yield* printLine(
      outcome.kind === "rejected"
        ? `${outcome.id} rejected: ${escapeControls(outcome.evidence)}`
        : `${outcome.id} ${outcome.kind}: ${outcome.rows.join(", ")}`,
    );
  const { outcomes } = results;
  const open = outcomes.filter((outcome) => outcome.kind === "open").length;
  if (open > 0)
    return yield* refuse(`dispositions: ${open} of ${outcomes.length} IDs and parts open`);
  yield* printLine(
    `dispositions: ${outcomes.length} of ${outcomes.length} IDs and parts fixed or rejected`,
  );
  return undefined;
});
