/**
 * `docks-kit plan round-comment` (contract, Review loop item 2): the one issue comment of a review round. It checks the
 * inputs folder of `review-inputs` again, the blocks, and the manager response, joins their exact bytes with the
 * evidence line, reads the result with the grammar of the disposition gate, runs the comment check on the last read of
 * the plan, and posts once. It prints refused (exit 1), posted (exit 0), or unknown (exit 3).
 */
import fs from "node:fs";
import path from "node:path";

import { Effect } from "effect";

import { argumentBytes, workingFolderBytes } from "./bytes";
import { checkCodeRoundComment, planRoundReceipt } from "./dispositions";
import { refusal, requireGit } from "./gateGit";
import { parseJson, pinRepository, type PinnedIssue, type PinnedRepository } from "./github";
import { BRANCH_NAME } from "./landing";
import { printLine } from "./output";
import { parseIssueNumber, parseOptions, parseRepoTarget, type RepoTarget } from "./records";
import {
  isField,
  isManagerResponseHeading,
  filingOrArchiveLine,
  lineBreakCharacter,
  managerOwnedLine,
  parseReviewComment,
  priorReview,
  receiptIndex,
  reviewedHead,
  reviewGrammarLine,
  reviewPart,
  reviewRound,
  trustedComments,
  unsafeMarkup,
  VERDICT_SEVERITY,
  type ReviewKind,
  type Verdict,
} from "./reviews";
import {
  asRoundRefusal,
  checkoutClean,
  checkRoundCommits,
  codePatches,
  commentSource,
  fileLine,
  instructionFiles,
  instructionLines,
  LENS_ORDER,
  OBJECT_ID,
  pathText,
  readRoundIssue,
  RECORD_FILE,
  roundGit,
  sha256,
} from "./roundInputs";
import { PlanFiles, PlanProcess, ROUND_CHILD_DEADLINE_MS } from "./services";
import { attempt, fail, field, UnknownPostError, type PlanRefusal } from "./types";

const PREFIX = "round-comment: refused: ";
const USAGE = "round-comment requires an issue, --repo, --kind, --round, --inputs, and --block";
const CHANGED = "the inputs changed; build the round again";
const OPTIONS: ReadonlySet<string> = new Set([
  "--repo",
  "--kind",
  "--round",
  "--inputs",
  "--block",
  "--response",
  "--instructions",
]);
const ROUND = /^[1-9][0-9]{0,5}$/;
const ADD_COMMENT =
  "mutation($id:ID!,$body:String!){addComment(input:{subjectId:$id,body:$body}){commentEdge{node{fullDatabaseId body author{login}}}}}";
const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const refused = (reason: string): PlanRefusal => refusal(reason, PREFIX);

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
  if (!ROUND.test(round)) return fail(`invalid --round: ${round}`);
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

/** The text of a file given as bytes, or the refusal that `label` words. */
const readText = Effect.fn("plan.roundComment.readText")(function* (file: string, label: string) {
  const bytes = yield* (yield* PlanFiles).readBytes(Buffer.from(file, "latin1"));
  if (bytes === undefined) return yield* refused(`${label} ${pathText(file)} does not exist`);
  const text = yield* attempt(() => STRICT_UTF8.decode(bytes)).pipe(
    Effect.mapError(() => refused(`${label} is not UTF-8`)),
  );
  return text;
});

/** The checks of one block (T5.1), with its round suffix. */
function checkBlock(text: string, index: number, kind: ReviewKind, round: number): string {
  const label = `block ${index}`;
  const breaks = lineBreakCharacter(text);
  if (breaks !== undefined)
    fail(`${label} holds a line break other than LF or CRLF: line ${breaks}`);
  const markup = unsafeMarkup(text);
  if (markup !== undefined) fail(`${label} holds markup that can hide an example: line ${markup}`);
  if (parseReviewComment(text)?.kind !== kind) fail(`${label} is no ${kind} review block`);
  const named = reviewRound(text, kind);
  if (named?.round !== round) return fail(`${label} names no ${kind} review round ${round}`);
  const owned = managerOwnedLine(text);
  if (owned !== undefined)
    fail(`${label} holds a line that only the manager writes: line ${owned}`);
  const record = filingOrArchiveLine(text);
  if (record !== undefined) fail(`${label} holds a filing or archive record line: line ${record}`);
  return named.suffix.trimEnd();
}

/** The checks of the manager response to round `round - 1` (T5.3, D7). */
function checkResponse(text: string, round: number): void {
  const breaks = lineBreakCharacter(text);
  if (breaks !== undefined)
    fail(`the response holds a line break other than LF or CRLF: line ${breaks}`);
  const markup = unsafeMarkup(text);
  if (markup !== undefined)
    fail(`the response holds markup that can hide an example: line ${markup}`);
  const lines = text.split(/\r?\n/);
  const heading = `#### Manager response to round ${round - 1}`;
  if (lines[0] !== heading) fail(`the response does not start with the line ${heading}`);
  lines.forEach((line, index) => {
    if (index === 0) return;
    if (isManagerResponseHeading(line))
      fail(`the response holds another manager response heading: line ${index + 1}`);
    if (isField(line)) fail(`the response holds a record field line: line ${index + 1}`);
    if (reviewGrammarLine(line))
      fail(`the response holds a line that the review grammar reads: line ${index + 1}`);
  });
  const record = filingOrArchiveLine(text);
  if (record !== undefined)
    fail(`the response holds a filing or archive record line: line ${record}`);
}

/** The record of an inputs folder: its lines by key, its `file` lines, and its `instruction` lines. */
interface InputsRecord {
  readonly fields: ReadonlyMap<string, string>;
  readonly files: ReadonlyArray<string>;
  readonly instructions: ReadonlyArray<string>;
}

/**
 * The checks of the inputs folder (T5.2) that need no commit: its name is the SHA-256 of its record, the record names
 * the target, the issue, the kind, and the round, and the folder holds exactly the recorded files with their digests.
 * Returns the record, the names of its files, and the bytes of the dispatched export (`export.md` of a plan round,
 * `plan.md` of a code round); no other file is kept after its digest. Undefined when anything differs.
 */
const readInputs = Effect.fn("plan.roundComment.readInputs")(function* (
  options: CommentArguments,
  phase: string,
) {
  const files = yield* PlanFiles;
  const working = yield* workingFolderBytes();
  if (!working.ok) return yield* refused(working.cause);
  const folder = path.resolve(working.value, options.inputs);
  const named = new RegExp(
    `^${phase}-${options.number}-round-${options.round}-inputs-([0-9a-f]{64})$`,
  ).exec(path.basename(folder));
  const record = yield* files.readBytes(Buffer.from(path.join(folder, RECORD_FILE), "latin1"));
  if (named === null || record === undefined || sha256(record) !== named[1]) return undefined;
  const lines = record.toString("utf8").replace(/\n$/, "").split("\n");
  const { host, owner, name } = options.target;
  const expected = [
    "review-inputs 1",
    `target ${host} ${owner}/${name}`,
    `issue ${options.number}`,
    `kind ${options.kind}`,
    `round ${options.round}`,
  ];
  if (lines.slice(0, 5).join("\n").toLowerCase() !== expected.join("\n").toLowerCase())
    return undefined;
  const exportName = options.kind === "plan" ? "export.md" : "plan.md";
  const fields = new Map<string, string>();
  const fileLines: Array<string> = [];
  const instructions: Array<string> = [];
  const names = new Set<string>();
  let exported: Buffer | undefined;
  for (const line of lines.slice(5)) {
    const [key, ...rest] = line.split(" ");
    if (key === "instruction") instructions.push(line);
    else if (key === "file") {
      const [digest, file] = rest;
      const bytes = yield* files.readBytes(Buffer.from(path.join(folder, file ?? ""), "latin1"));
      if (file === undefined || bytes === undefined || sha256(bytes) !== digest) return undefined;
      fileLines.push(line);
      names.add(file);
      if (file === exportName) exported = bytes;
    } else fields.set(key, rest.join(" "));
  }
  const held = yield* attempt(() =>
    fs.readdirSync(Buffer.from(folder, "latin1"), { encoding: "buffer" }).map(String),
  );
  if (held.length !== names.size + 1) return undefined;
  const read: InputsRecord = { fields, files: fileLines, instructions };
  return { record: read, names, exported };
});

/** The commits and the default branch that the record of a code round names. */
interface CodeRound {
  readonly head: string;
  readonly base: string;
  readonly tip: string;
  readonly prev: string | undefined;
  readonly defaultBranch: string;
}

/**
 * Whether the local state still matches a code round, with no fetch: both stop checks pass, HEAD is the head, the
 * merge base with `origin/<default>` is the base, and that ref names the recorded tip, an ancestor of HEAD.
 */
const localStateMatches = Effect.fn("plan.roundComment.localStateMatches")(function* (
  round: CodeRound,
) {
  if (!(yield* checkoutClean(PREFIX))) return false;
  const commits = yield* checkRoundCommits(PREFIX, round, round.defaultBranch);
  return commits.ok && commits.tip === round.tip;
});

/**
 * The checks of a code round against its commits (T5.2): the local state (`localStateMatches`), the patches built
 * again, each released once it is hashed, and the rebuilt base-instructions folder. Returns the round, or undefined
 * when anything differs.
 */
const checkCodeInputs = Effect.fn("plan.roundComment.checkCodeInputs")(function* (
  options: CommentArguments,
  record: InputsRecord,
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
  const round: CodeRound = { head, base, tip, prev, defaultBranch };
  if (!(yield* localStateMatches(round))) return undefined;
  // Only the record line of each rebuilt patch is kept, so no patch outlives its digest.
  const rebuilt: Array<string> = [];
  yield* codePatches(PREFIX, { head, base, prev }, (file) => {
    rebuilt.push(fileLine(file));
  });
  const recorded = new Set(record.files);
  if (!rebuilt.every((line) => recorded.has(line))) return undefined;
  const given = options.instructions ?? { bytes: "", shown: "" };
  const instructions = yield* instructionFiles(
    PREFIX,
    given.bytes,
    given.shown,
    options.number,
    options.round,
  );
  if (instructionLines(instructions).join("\n") !== record.instructions.join("\n"))
    return undefined;
  return round;
});

/** The round comment of the blocks, the evidence line, and the response (T5.4), with the line of each part. */
function assemble(
  blocks: ReadonlyArray<string>,
  evidence: string,
  response: string | undefined,
): { readonly body: string; readonly evidenceLine: number; readonly reviewLength: number } {
  // Each block keeps its bytes; a separator after it ends its last line and leaves one blank line.
  const blocksText = blocks
    .map((block) => `${block}${/\r?\n$/.test(block) ? "\n" : "\n\n"}`)
    .join("");
  const evidenceLine = blocksText.split(/\r\n|\r|\n/).length - 1;
  const review = `${blocksText}${evidence}\n`;
  return {
    body: response === undefined ? review : `${review}\n${response}`,
    evidenceLine,
    reviewLength: review.length + (response === undefined ? 0 : 1),
  };
}

/** The most severe verdict of `verdicts`. */
const strictest = (verdicts: ReadonlyArray<Verdict>): Verdict =>
  verdicts.reduce((worst, next) =>
    VERDICT_SEVERITY[next] > VERDICT_SEVERITY[worst] ? next : worst,
  );

/** The posted comment of a mutation response: its ID when the node names the viewer and the exact body. */
const confirmedId = (data: unknown, login: string, body: string): string | undefined => {
  const node = field(field(field(field(data, "data"), "addComment"), "commentEdge"), "node");
  const id = field(node, "fullDatabaseId");
  return typeof id === "string" &&
    /^[1-9]\d*$/.test(id) &&
    field(field(node, "author"), "login") === login &&
    field(node, "body") === body
    ? id
    : undefined;
};

/** The trusted comment of the viewer with the exact body `body`, from a pinned read. */
const postedComment = (read: PinnedIssue, body: string) =>
  trustedComments(commentSource(read)).find(
    (comment) => comment.body === body && comment.author?.login === read.facts.login,
  );

/**
 * Post `body` on the issue node of the last read with the pinned credential, as one JSON request body on stdin, and
 * confirm it by the mutation result or by one reconciliation read; otherwise the post is unknown. A mutation that
 * fails or passes the child deadline gets that read too. The read confirms the post only when it names the issue node
 * and the viewer that authorized the mutation. Returns the ID of the posted comment.
 */
const post = Effect.fn("plan.roundComment.post")(function* (
  pinned: PinnedRepository,
  read: PinnedIssue<string>,
  number: number,
  body: string,
  unknown: UnknownPostError,
) {
  const processes = yield* PlanProcess;
  const request = JSON.stringify({ query: ADD_COMMENT, variables: { id: read.facts.id, body } });
  const result = yield* processes
    .run("gh", ["api", "graphql", "--hostname", pinned.host, "--input", "-"], {
      env: pinned.env,
      input: request,
    })
    .pipe(Effect.catchTag("SpawnError", () => Effect.undefined));
  const response =
    result?.error === undefined && result?.stdout
      ? yield* parseJson(result.stdout, "gh api graphql").pipe(
          Effect.catchTag("GhError", () => Effect.undefined),
        )
      : undefined;
  const id = confirmedId(response, read.facts.login, body);
  if (id !== undefined) return id;
  const reconciled = yield* readRoundIssue(pinned, number, PREFIX, false).pipe(
    Effect.map((again) =>
      again.facts.id === read.facts.id && again.facts.login === read.facts.login
        ? postedComment(again, body)?.fullDatabaseId
        : undefined,
    ),
    Effect.orElseSucceed(() => undefined),
  );
  if (reconciled !== undefined) return reconciled;
  return yield* unknown;
});

/** A reason why the assembled round comment does not read as its blocks. */
const misread = (reason: string): PlanRefusal =>
  refused(`the round comment does not read as its blocks: ${reason}`);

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
    yield* (yield* PlanProcess).setDeadline(ROUND_CHILD_DEADLINE_MS);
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
      blocks.push(yield* readText(file, `block ${index + 1}`));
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
    const inputs = yield* readInputs(options, phase);
    if (inputs === undefined) return yield* refused(CHANGED);
    if (suffixes[0] === ", delta" && !inputs.names.has("delta.diff"))
      return yield* refused("a delta block needs a delta patch in the inputs");
    const exported = inputs.exported;
    if (exported === undefined) return yield* refused(CHANGED);
    let evidence: string;
    let reviewed: CodeRound | undefined;
    let blob = "";
    if (kind === "plan") {
      const recordedBlob = inputs.record.fields.get("blob");
      if (recordedBlob === undefined) return yield* refused(CHANGED);
      blob = (yield* roundGit(PREFIX)(["hash-object", "--no-filters", "--stdin"], {
        input: exported,
      })).stdout.trim();
      if (blob !== recordedBlob) return yield* refused(CHANGED);
      evidence = `Reviewed export: plan-review round ${round} blob ${blob}`;
    } else {
      reviewed = yield* checkCodeInputs(options, inputs.record);
      if (reviewed === undefined) return yield* refused(CHANGED);
      evidence = `Reviewed head: ${reviewed.head} base tip ${reviewed.tip}`;
    }
    // 3. The manager response (D7).
    if (round === 1 && options.response !== undefined)
      return yield* refused("round 1 takes no --response");
    if (round >= 2 && options.response === undefined)
      return yield* refused(
        `round ${round} needs --response with the manager response to round ${round - 1}`,
      );
    const response =
      options.response === undefined
        ? undefined
        : yield* readText(options.response, "the response");
    if (response !== undefined) yield* attempt(() => checkResponse(response, round));
    // 4. The comment, read as the disposition gate reads it (D12).
    const { body, evidenceLine, reviewLength } = assemble(blocks, evidence, response);
    const parsed = parseReviewComment(body);
    const verdict = strictest(
      blocks.map((block) => parseReviewComment(block)?.verdict ?? "blocked"),
    );
    if (parsed?.kind !== kind || parsed.verdict !== verdict)
      return yield* misread(
        `it reads ${parsed === undefined ? "as no review" : `${parsed.kind} ${parsed.verdict}`}, not ${kind} ${verdict}`,
      );
    if (reviewPart(body).length !== reviewLength)
      return yield* misread("the response heading is not the inserted one");
    const asMisread = (error: PlanRefusal): PlanRefusal =>
      misread(error.message.replace(/^[a-z-]+: refused: /, ""));
    if (reviewed === undefined) {
      yield* attempt(() => planRoundReceipt(body, round, blob)).pipe(Effect.mapError(asMisread));
      if (receiptIndex(body, round) !== evidenceLine)
        return yield* misread("the Reviewed export line is not the inserted one");
    } else {
      const head = reviewed.head;
      yield* attempt(() => checkCodeRoundComment(body, round, head)).pipe(
        Effect.mapError(asMisread),
      );
      const record = reviewedHead(body);
      if (record?.index !== evidenceLine || record.baseTip !== reviewed.tip)
        return yield* misread("the Reviewed head line is not the inserted one");
    }
    // 5. The last read with the pinned credential, and the comment check on it (D4, D9, D11); a code round reads the
    // current default branch too, which must still be the recorded one.
    const pinned = yield* pinRepository(options.target, refused);
    const read = yield* readRoundIssue(pinned, number, PREFIX, reviewed !== undefined);
    const { login, actors, actorCount } = read.facts;
    if (actorCount !== 1 || actors.length !== 1 || actors[0] !== login)
      return yield* refused(
        actors.length === 0
          ? `plan #${number} has no sole assignee`
          : `plan #${number} is owned by ${actors.join(", ")}`,
      );
    if (!Buffer.from(read.facts.body, "utf8").equals(exported)) return yield* refused(CHANGED);
    if (reviewed !== undefined && read.facts.defaultBranch !== reviewed.defaultBranch)
      return yield* refused(CHANGED);
    const posted = (id: string) =>
      printLine(
        `round-comment: posted ${phase} round ${round} of plan #${number} as comment ${id}; it reads ${verdict}`,
      );
    const existing = postedComment(read, body);
    if (existing !== undefined) return yield* posted(existing.fullDatabaseId);
    const other = priorReview(commentSource(read), kind, round);
    if (other !== undefined)
      return yield* refused(
        `plan #${number} already holds ${phase} round ${round} as comment ${other.fullDatabaseId}`,
      );
    // 6. The local state checked again right before the post, as a fetch can move a ref during the reads.
    if (reviewed !== undefined && !(yield* localStateMatches(reviewed)))
      return yield* refused(CHANGED);
    // 7. The post, confirmed or reconciled once (D9).
    const unknown = new UnknownPostError({
      message: `round-comment: unknown: round ${round} may have posted on plan #${number}; reconcile with its comments before any retry`,
    });
    yield* posted(yield* post(pinned, read, number, body, unknown));
  });
  return yield* run.pipe(Effect.mapError(asRoundRefusal(PREFIX)));
});
