/**
 * `docks-kit plan dispositions` (contract, Disposition gate). It checks the reviewed export against the issue, the
 * deciding plan pass and code pass records, the head, and a clean checkout, then lists the Acceptance rows that the
 * `### Dispositions` list maps (`--list`), or maps the exit statuses of those rows to the findings of each issue that
 * the Goal closes (`--results`). It starts no row command: the manager runs each row with the Bash tool.
 */
import { createHash } from "node:crypto";

import { Effect } from "effect";

import { readGrantState } from "./grant";
import { currentRepository } from "./github";
import { printLine, refuse } from "./output";
import { readPlanIssue } from "./planRead";
import {
  blankFencedRegions,
  closingReferences,
  delegationLinesRemovedOnly,
  parsePlan,
  reviewedWorkChanges,
  token,
  unquoteCode,
  type ParsedPlan,
} from "./records";
import {
  completionResponse,
  decidingRecord,
  decisionLines,
  evidenceLines,
  LANDING_FIELD,
  PLAN_PASS_FIELD,
  RECEIPT_FIELD,
  receiptIndex,
  REOPENED_FIELD,
  REVIEWED_PLAN_FIELD,
  unsafeMarkup,
  type Decision,
  type DecidingRecord,
} from "./reviews";
import { PlanFiles, PlanProcess } from "./services";
import { attempt, fail, type IssueComment, type PlanIssue } from "./types";

const USAGE =
  "dispositions requires an issue, --export, --head, --export-sha256, --round, and --list or --results";
const VALUE_FLAGS: ReadonlySet<string> = new Set([
  "--export",
  "--head",
  "--export-sha256",
  "--round",
  "--results",
]);
const FLAG_FORMATS: Readonly<Record<string, RegExp>> = {
  "--head": /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/,
  "--export-sha256": /^[0-9a-f]{64}$/,
  "--round": /^[1-9][0-9]{0,5}$/,
};
// The Plan pass items that complete a plan pass, and the Code pass items that land.
const COMPLETING_PLAN_ITEMS: ReadonlySet<number> = new Set([1, 3]);
const LANDING_CODE_ITEMS: ReadonlySet<number> = new Set([1, 4, 5]);
const RUN_INSTRUCTION =
  "run these rows with the Bash tool and write the results file: the header line, then one <row> <status> line per row";

// A list item line in GFM: a bullet or an ordered marker, then white space or the line end, at any indent.
const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])(?:\s|$)/;
const INVENTORY_ITEM = /^- `([^`]+)` \S/;
const ISSUE = String.raw`(?:([A-Za-z0-9-]+/[A-Za-z0-9._-]+))?#(\d+)`;
const FINDING_ID = new RegExp(String.raw`^${ISSUE}-[A-Za-z0-9._/-]+$`);
const REJECTED_PART = new RegExp(String.raw`^${ISSUE}/[A-Za-z0-9._-]+$`);
const ROW = "[A-Za-z0-9_.-]+";
const DISPOSITION = new RegExp(
  String.raw`^- \x60([^\x60]+)\x60 (?:fixed: (${ROW}(?:, ${ROW})*)|rejected: (\S.*))$`,
);
// A heading of level 1 to 3 ends a Research subsection.
const SUBSECTION_END = /^ {0,3}#{1,3}(?:[ \t]|$)/;
const RESULT_LINE = /^(\S+) (0|[1-9][0-9]{0,2})$/;

const refused = (reason: string): never => fail(`dispositions: refused: ${reason}`);

interface GateArguments {
  readonly issue: string;
  readonly exportFile: string;
  readonly head: string;
  readonly digest: string;
  readonly round: number;
  /** The results file, or undefined for `--list`. */
  readonly resultsFile: string | undefined;
}

function parseArguments(args: ReadonlyArray<string>): GateArguments {
  const [issue, ...flags] = args;
  const values = new Map<string, string>();
  let list = false;
  for (let index = 0; index < flags.length; index += 1) {
    const flag = flags[index];
    if (flag === "--list" && !list) list = true;
    else if (VALUE_FLAGS.has(flag) && !values.has(flag) && flags[index + 1] !== undefined) {
      values.set(flag, flags[index + 1]);
      index += 1;
    } else fail(USAGE);
  }
  const exportFile = values.get("--export");
  const head = values.get("--head");
  const digest = values.get("--export-sha256");
  const round = values.get("--round");
  const resultsFile = values.get("--results");
  if (
    issue === undefined ||
    issue.startsWith("--") ||
    exportFile === undefined ||
    head === undefined ||
    digest === undefined ||
    round === undefined ||
    list === (resultsFile !== undefined)
  )
    return fail(USAGE);
  for (const [flag, format] of Object.entries(FLAG_FORMATS))
    if (!format.test(values.get(flag) ?? "")) fail(`dispositions: ${flag} is malformed`);
  return { issue, exportFile, head, digest, round: Number(round), resultsFile };
}

/** A code span of a table cell: its text, with one surrounding space stripped as GFM strips it, and its bounds. */
interface CodeSpan {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

function codeSpans(cell: string): Array<CodeSpan> {
  const runs = [...cell.matchAll(/`+/g)];
  const spans: Array<CodeSpan> = [];
  for (let index = 0; index < runs.length; index += 1) {
    const open = runs[index];
    const close = runs.findIndex(
      (run, position) => position > index && run[0].length === open[0].length,
    );
    if (close < 0) continue;
    let text = cell.slice(open.index + open[0].length, runs[close].index);
    if (text.length > 2 && text.startsWith(" ") && text.endsWith(" ") && text.trim() !== "")
      text = text.slice(1, -1);
    spans.push({ start: open.index, end: runs[close].index + runs[close][0].length, text });
    index = close;
  }
  return spans;
}

/** The text of a cell that is one code span, or undefined. */
function singleCodeSpan(cell: string): string | undefined {
  const spans = codeSpans(cell);
  return spans.length === 1 && spans[0].start === 0 && spans[0].end === cell.length
    ? spans[0].text
    : undefined;
}

const issueIdentity = (owner: string | undefined, number: string, nameWithOwner: string): string =>
  `${(owner ?? nameWithOwner).toLowerCase()}#${number}`;

/** The closure set of the reviewed Goal, without the plan itself; the gate row must be the only one. */
function gateClosures(exported: ParsedPlan, number: number, nameWithOwner: string): Array<string> {
  const self = issueIdentity(undefined, String(number), nameWithOwner);
  const closures = [
    ...closingReferences(blankFencedRegions(exported.sections.get("Goal") ?? ""), nameWithOwner),
  ].filter((identity) => identity !== self);
  if (closures.length === 0)
    refused(`plan #${number} closes no other issue in its Goal, so it has no disposition gate`);
  const gateRows = exported.acceptance.filter((row) => isGateRow(row, number));
  if (gateRows.length !== 1) refused(`the reviewed export has ${gateRows.length} gate rows`);
  return closures;
}

const isGateRow = (row: ReadonlyArray<string>, number: number): boolean =>
  codeSpans(row[1] ?? "").some((span) =>
    span.text.includes(`docks-kit plan dispositions ${number} `),
  );

/** The one record comment of a deciding round, or a refusal with `missing`. */
function singleRecord(
  deciding: DecidingRecord,
  missing: string,
): { readonly comment: IssueComment; readonly lines: ReadonlyArray<string> } {
  return typeof deciding.record === "string" ? refused(missing) : deciding.record;
}

/** The one line of `field` in the record lines, as its match. */
function oneField(lines: ReadonlyArray<string>, field: RegExp, name: string): RegExpExecArray {
  const matches = lines
    .map((line) => field.exec(line))
    .filter((match): match is RegExpExecArray => match !== null);
  if (matches.length !== 1) refused(`the record holds ${matches.length} ${name} lines`);
  return matches[0];
}

/** The completion response must hold the record's decision line as its only decision evidence line. */
function checkResponse(
  deciding: DecidingRecord,
  record: IssueComment,
  round: number,
  decision: Decision,
  line: string,
  label: string,
): void {
  const response = completionResponse(deciding, record, round, decision);
  if (typeof response === "string")
    return refused(`${label} round ${round} has no single completion response before its record`);
  const disagree = `the pass response to ${label.replace(" review", "")} round ${round} does not agree with its record`;
  if (unsafeMarkup(response.body) !== undefined) refused(disagree);
  const lines = decisionLines(response.body, decision);
  if (lines.length !== 1 || lines[0] !== line) refused(disagree);
}

/** The plan record (contract, Disposition gate): the passing plan review of round k reviewed export `digest`. */
function checkPlanRecord(issue: PlanIssue, digest: string): void {
  const deciding = decidingRecord(issue, "plan", "Plan pass");
  if (deciding?.verdict !== "pass")
    return refused(`plan review reads ${deciding?.verdict ?? "none"}, not pass`);
  const round = deciding.round ?? refused("the latest plan review names no round");
  const body = deciding.review.body;
  const markup = unsafeMarkup(body);
  if (markup !== undefined)
    refused(`plan review round ${round} holds markup that can hide an example: line ${markup}`);
  const receipts = evidenceLines(body).filter((entry) => RECEIPT_FIELD.test(entry.line));
  if (receipts.length !== 1)
    refused(`plan review round ${round} holds ${receipts.length} Reviewed export lines`);
  if (receiptIndex(body, round) !== receipts[0].index)
    refused(`plan review round ${round} holds its Reviewed export line at another position`);
  const [, reviewed, sha] = RECEIPT_FIELD.exec(receipts[0].line) ?? [];
  if (Number(reviewed) !== round || sha !== digest)
    refused(
      `plan review round ${round} reviewed round ${reviewed} sha256 ${sha}, not round ${round} sha256 ${digest}`,
    );
  const record = singleRecord(
    deciding,
    `plan review round ${round} has no single record comment with a Plan pass line`,
  );
  const pass = oneField(record.lines, PLAN_PASS_FIELD, "Plan pass");
  if (!COMPLETING_PLAN_ITEMS.has(Number(pass[1])) || Number(pass[2]) !== round)
    refused(`the Plan pass line reads item ${pass[1]}, round ${pass[2]}`);
  checkResponse(deciding, record.comment, round, "Plan pass", pass[0], "plan review");
}

/** The code record: the passing code review of round `round` landed `head` on the reviewed plan `digest`. */
function checkCodeRecord(
  issue: PlanIssue,
  round: number,
  head: string,
  digest: string,
): ReadonlyArray<string> {
  const deciding = decidingRecord(issue, "code", "Landing");
  if (deciding?.verdict !== "pass")
    return refused(`code review reads ${deciding?.verdict ?? "none"}, not pass`);
  const latest = deciding.round ?? refused("the latest code review names no round");
  if (latest !== round) refused(`the latest code review is round ${latest}, not ${round}`);
  const record = singleRecord(
    deciding,
    `code review round ${round} has no single record comment with a Landing line`,
  );
  const landing = oneField(record.lines, LANDING_FIELD, "Landing");
  const reviewedPlan = oneField(record.lines, REVIEWED_PLAN_FIELD, "Reviewed plan");
  if (!LANDING_CODE_ITEMS.has(Number(landing[1])))
    refused(`the Landing line reads item ${landing[1]}, which does not land`);
  if (landing[2] !== head) refused(`the Landing line names ${landing[2]}, not ${head}`);
  if (reviewedPlan[1] !== digest)
    refused(`code round ${round} evaluated reviewed plan ${reviewedPlan[1]}, not ${digest}`);
  checkResponse(deciding, record.comment, round, "Landing", landing[0], "code review");
  return record.lines;
}

/** The lines of a Research subsection under `heading`, to the next heading of level 1 to 3. */
function subsection(research: string, heading: string): Array<string> {
  const raw = research.split("\n");
  const scan = blankFencedRegions(research).split("\n");
  const starts = scan.flatMap((line, index) => (line.trimEnd() === heading ? [index] : []));
  if (starts.length === 0) refused(`the reviewed export has no ${heading}`);
  if (starts.length > 1) refused(`the reviewed export has ${starts.length} ${heading} headings`);
  const first = starts[0] + 1;
  const end = scan.findIndex((line, index) => index >= first && SUBSECTION_END.test(line));
  const lines = raw.slice(first, end < 0 ? undefined : end);
  lines.forEach((line, index) => {
    if (line.trim() !== "" && scan[first + index].trim() === "")
      refused(`the reviewed export holds a fence in ${heading}: line ${index + 1}`);
  });
  return lines;
}

/** The finding IDs of the inventory, in list order. */
function findingInventory(
  research: string,
  closures: ReadonlyArray<string>,
  nameWithOwner: string,
): Array<string> {
  const ids: Array<string> = [];
  subsection(research, "### Finding inventory").forEach((line, index) => {
    if (line.trim() === "" || (ids.length === 0 && !LIST_ITEM.test(line))) return;
    const id = INVENTORY_ITEM.exec(line)?.[1];
    const finding = id === undefined ? null : FINDING_ID.exec(id);
    if (id === undefined || finding === null)
      return refused(`inventory line ${index + 1} is not a finding item: ${line}`);
    if (ids.includes(id)) refused(`ID ${id} appears twice`);
    if (!closures.includes(issueIdentity(finding[1], finding[2], nameWithOwner)))
      refused(`ID ${id} names an issue that the Goal does not close`);
    ids.push(id);
  });
  for (const closure of closures)
    if (
      !ids.some((id) => {
        const finding = FINDING_ID.exec(id);
        return finding !== null && issueIdentity(finding[1], finding[2], nameWithOwner) === closure;
      })
    )
      refused(`closure ${closure} has no inventory ID`);
  return ids;
}

type Disposition =
  | { readonly id: string; readonly kind: "fixed"; readonly rows: ReadonlyArray<string> }
  | { readonly id: string; readonly kind: "rejected"; readonly evidence: string };

/** The Dispositions list: one line per inventory ID, then the rejected parts, in list order. */
function dispositionList(
  research: string,
  inventory: ReadonlyArray<string>,
  closures: ReadonlyArray<string>,
  nameWithOwner: string,
): Array<Disposition> {
  const entries: Array<Disposition> = [];
  subsection(research, "### Dispositions").forEach((line, index) => {
    if (!line.startsWith("- ")) return;
    const match = DISPOSITION.exec(line);
    if (match === null)
      return refused(`Dispositions line ${index + 1} is not a disposition: ${line}`);
    const [, id, rows, evidence] = match;
    const part = REJECTED_PART.exec(id);
    const known =
      inventory.includes(id) ||
      (evidence !== undefined &&
        part !== null &&
        closures.includes(issueIdentity(part[1], part[2], nameWithOwner)));
    if (!known) refused(`ID ${id} is not in the inventory`);
    if (entries.some((entry) => entry.id === id)) refused(`ID ${id} appears twice`);
    entries.push(
      evidence === undefined
        ? { id, kind: "fixed", rows: rows.split(", ") }
        : { id, kind: "rejected", evidence },
    );
  });
  for (const id of inventory)
    if (!entries.some((entry) => entry.id === id)) refused(`inventory ID ${id} has no disposition`);
  return entries;
}

/** The mapped rows in Acceptance order, each with its command. */
function mappedRows(
  exported: ParsedPlan,
  entries: ReadonlyArray<Disposition>,
  number: number,
): Array<{ readonly id: string; readonly command: string }> {
  const named = new Set(entries.flatMap((entry) => (entry.kind === "fixed" ? entry.rows : [])));
  const rowId = (row: ReadonlyArray<string>): string => unquoteCode((row[0] ?? "").trim());
  for (const id of named) {
    const rows = exported.acceptance.filter((row) => rowId(row) === id);
    if (rows.length !== 1) refused(`row ${id} appears ${rows.length} times in Acceptance`);
    if (isGateRow(rows[0], number) || singleCodeSpan(rows[0][1] ?? "") === undefined)
      refused(`row ${id} holds no single code span`);
    const steps = exported.steps.filter((step) =>
      codeSpans(step.doneWhen).some((span) => span.text === id),
    );
    if (steps.length === 0) refused(`row ${id} is named by no step`);
    for (const step of steps)
      if (token(step.effect) !== "local")
        refused(`row ${id} belongs to step ${step.id} with effect ${token(step.effect)}`);
  }
  return exported.acceptance.flatMap((row) =>
    named.has(rowId(row))
      ? [
          {
            id: rowId(row),
            command: (singleCodeSpan(row[1] ?? "") ?? "").replaceAll("\\|", "|"),
          },
        ]
      : [],
  );
}

/** The `Reopened: none (<id>)` lines of the code record name exactly the rejected IDs and parts, each once. */
function checkReopened(
  recordLines: ReadonlyArray<string>,
  entries: ReadonlyArray<Disposition>,
): void {
  const reopened = recordLines.flatMap((line) => REOPENED_FIELD.exec(line)?.[1] ?? []);
  const rejected = entries.flatMap((entry) => (entry.kind === "rejected" ? [entry.id] : []));
  for (const id of rejected) {
    const count = reopened.filter((entry) => entry === id).length;
    if (count !== 1) refused(`the code record has ${count} lines Reopened: none (${id})`);
  }
  for (const id of reopened)
    if (!rejected.includes(id))
      refused(`the code record reopens nothing for ${id}, which the map does not reject`);
}

/** The exit status of each mapped row from the results file. */
function readResults(
  text: string,
  header: string,
  rows: ReadonlyArray<{ readonly id: string }>,
): Map<string, number> {
  const lines = text.split("\n");
  if (lines[0] !== header) refused(`the results file is for ${lines[0]}, not ${header}`);
  const statuses = new Map<string, number>();
  lines.forEach((line, index) => {
    if (index === 0 || line.trim() === "") return;
    const match = RESULT_LINE.exec(line);
    if (match === null || Number(match[2]) > 255)
      return refused(`results line ${index + 1} is not <row> <status>: ${line}`);
    const [, row, status] = match;
    if (!rows.some((entry) => entry.id === row))
      refused(`results name row ${row}, which the map lacks`);
    if (statuses.has(row)) refused(`results name row ${row} twice`);
    statuses.set(row, Number(status));
  });
  for (const { id } of rows) if (!statuses.has(id)) refused(`results miss row ${id}`);
  return statuses;
}

const readFile = Effect.fn("plan.dispositions.readFile")(function* (file: string) {
  const files = yield* PlanFiles;
  const bytes = yield* files
    .readBytes(file)
    .pipe(
      Effect.catchTag("FileError", (error) =>
        Effect.fail(refuse(`dispositions: refused: cannot read ${file}: ${error.message}`)),
      ),
    );
  if (bytes === undefined)
    return yield* refuse(`dispositions: refused: cannot read ${file}: the file does not exist`);
  return bytes;
});

const runGit = Effect.fn("plan.dispositions.runGit")(function* (args: ReadonlyArray<string>) {
  const processes = yield* PlanProcess;
  const result = yield* processes.run("git", args);
  if (result.error !== undefined || result.status !== 0) {
    const detail =
      result.error?.message ??
      result.stderr
        .split("\n")
        .filter((line) => line.trim() !== "")
        .at(-1) ??
      `exit ${result.status}`;
    return yield* refuse(`dispositions: refused: git ${args.join(" ")} failed: ${detail.trim()}`);
  }
  return result.stdout;
});

/** The reviewed head is HEAD, and the checkout has no change, an untracked file included. */
const checkCheckout = Effect.fn("plan.dispositions.checkCheckout")(function* (head: string) {
  const current = (yield* runGit(["rev-parse", "HEAD"])).trim();
  if (current !== head) return yield* attempt(() => refused(`HEAD is ${current}, not ${head}`));
  const status = yield* runGit(["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  const fields = status.split("\0").filter((entry) => entry !== "");
  const paths: Array<string> = [];
  for (let index = 0; index < fields.length; index += 1) {
    paths.push(fields[index].slice(3));
    // A rename or a copy names its source path in the next field.
    if (/^[RC]|^.[RC]/.test(fields[index])) index += 1;
  }
  if (paths.length > 0)
    yield* attempt(() =>
      refused(
        `the checkout has changes: ${paths[0]}${paths.length > 1 ? ` and ${paths.length - 1} more` : ""}`,
      ),
    );
});

export const dispositions = Effect.fn("plan.dispositions")(function* (args: ReadonlyArray<string>) {
  const gate = yield* attempt(() => parseArguments(args));
  // a. The reviewed export.
  const exportBytes = yield* readFile(gate.exportFile);
  const exportDigest = createHash("sha256").update(exportBytes).digest("hex");
  if (exportDigest !== gate.digest)
    yield* attempt(() =>
      refused(`${gate.exportFile} has sha256 ${exportDigest}, not ${gate.digest}`),
    );
  const exported = yield* attempt(() => parsePlan(exportBytes.toString("utf8")));
  // b. The plan and its repository.
  const { issue, parsed } = yield* readPlanIssue(gate.issue, { comments: true, parent: true });
  const { nameWithOwner } = yield* currentRepository();
  // c. The gate rule.
  const closures = yield* attempt(() => gateClosures(exported, issue.number, nameWithOwner));
  // d. No edit of reviewed work after the reviewed export, except a delegation line removal after a parent event ended
  // the grant.
  let changes = reviewedWorkChanges(exported, parsed, false);
  if (changes.includes("Goal") && delegationLinesRemovedOnly(exported, parsed)) {
    const grant = yield* readGrantState(issue, exported.sections.get("Goal") ?? "");
    if (grant.line.startsWith("grant: ended by parent "))
      changes = reviewedWorkChanges(exported, parsed, true);
  }
  if (changes.length > 0)
    yield* attempt(() =>
      refused(
        `the plan changed after its reviewed export in ${changes.join(", ")}; review those edits first`,
      ),
    );
  // e, f. The plan record and the code record.
  yield* attempt(() => checkPlanRecord(issue, gate.digest));
  const codeRecord = yield* attempt(() =>
    checkCodeRecord(issue, gate.round, gate.head, gate.digest),
  );
  // g. The checkout.
  yield* checkCheckout(gate.head);
  // h, i, j. The finding inventory, the Dispositions list, the mapped rows, and the reopened rejections.
  const { entries, rows } = yield* attempt(() => {
    const research = exported.sections.get("Research") ?? "";
    const inventory = findingInventory(research, closures, nameWithOwner);
    const list = dispositionList(research, inventory, closures, nameWithOwner);
    const mapped = mappedRows(exported, list, issue.number);
    checkReopened(codeRecord, list);
    return { entries: list, rows: mapped };
  });
  const values = `plan #${issue.number} head ${gate.head} export ${gate.digest} code round ${gate.round}`;
  const header = `results for ${values}`;
  if (gate.resultsFile === undefined) {
    yield* printLine(`dispositions: ${values}`);
    yield* printLine(`closes: ${closures.join(", ")}`);
    for (const row of rows) yield* printLine(`row ${row.id}: ${row.command}`);
    yield* printLine(RUN_INSTRUCTION);
    yield* printLine(header);
    return;
  }
  const resultsText = (yield* readFile(gate.resultsFile)).toString("utf8");
  const statuses = yield* attempt(() => readResults(resultsText, header, rows));
  yield* printLine(`dispositions: ${values}`);
  yield* printLine(`closes: ${closures.join(", ")}`);
  for (const row of rows) {
    const status = statuses.get(row.id) ?? 0;
    yield* printLine(`row ${row.id}: ${status === 0 ? "pass" : `fail (status ${status})`}`);
  }
  let open = 0;
  for (const entry of entries) {
    if (entry.kind === "rejected") {
      yield* printLine(`${entry.id} rejected: ${entry.evidence}`);
      continue;
    }
    const failed = entry.rows.filter((row) => statuses.get(row) !== 0);
    if (failed.length > 0) open += 1;
    yield* printLine(
      failed.length > 0
        ? `${entry.id} open: ${failed.join(", ")}`
        : `${entry.id} fixed: ${entry.rows.join(", ")}`,
    );
  }
  if (open > 0)
    return yield* refuse(`dispositions: ${open} of ${entries.length} IDs and parts open`);
  yield* printLine(
    `dispositions: ${entries.length} of ${entries.length} IDs and parts fixed or rejected`,
  );
});
