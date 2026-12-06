/**
 * `docks-kit plan review-inputs` (contract, Review loop item 1): the inputs of a plan-review or code-review round in a
 * folder of the review folder that the SHA-256 of its record names. Plan rounds get the export, its blob and local ref,
 * and the plan diff from round k-1; code rounds get the full, focus, and delta patches of the commits that the manager
 * gives, the plan copy, and the digests of the base-instructions folder. Both get the review blocks of round k-1. It
 * fetches nothing, and every git call reads objects with lazy fetches turned off. `round-comment` checks the same
 * inputs again with the shared pieces of this file.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { Effect } from "effect";

import { argumentBytes, utf8Text, workingFolderBytes } from "./bytes";
import { planRoundReceipt } from "./dispositions";
import { DISPOSITIONS_REFUSED, GIT_ENV, gitResult, refusal, requireGit } from "./gateGit";
import { pinRepository, readPinnedIssue, type PinnedIssue, type PinnedRepository } from "./github";
import { BRANCH_NAME } from "./landing";
import { printLine, writeOut } from "./output";
import {
  contractVersion,
  parseIssueNumber,
  parseOptions,
  parseRepoTarget,
  type RepoTarget,
} from "./records";
import {
  priorReview,
  reviewedHead,
  reviewPart,
  type CommentSource,
  type ReviewKind,
} from "./reviews";
import { PlanFiles, PlanProcess, ROUND_CHILD_DEADLINE_MS } from "./services";
import { attempt, fail, type PlanFailure, type PlanRefusal } from "./types";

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
const ROUND = /^[1-9][0-9]{0,5}$/;
/** A commit or blob ID of a SHA-1 or a SHA-256 repository. */
export const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** The lenses of a panel round, in the order of their blocks (contract, Code-review rounds). */
export const LENS_ORDER = ["correctness", "spec-and-tests", "text-and-safety"] as const;
export type Lens = (typeof LENS_ORDER)[number];
/** The most bytes of pathspecs in one focus patch call. */
const PATHSPEC_BYTES = 16 * 1024;
const RECORD_VERSION = "review-inputs 1";
/** The file that holds the record of an inputs folder. */
export const RECORD_FILE = "inputs.txt";

export const sha256 = (bytes: Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex");

/** A path held as one character per byte, as text for output: its UTF-8 reading. */
export const pathText = (bytes: string): string => Buffer.from(bytes, "latin1").toString("utf8");

/** Print a line that holds a path as one character per byte with the bytes of that path, as `export` does. */
const printBytes = (line: string): Effect.Effect<void> =>
  writeOut(Buffer.from(`${line}\n`, "latin1"));

/**
 * A failure of a round command as its refusal: `prefix` and the reason, with control characters escaped. A refusal
 * that already has the prefix stays, a gate refusal keeps only its reason, and an unknown post stays as it is.
 */
export const asRoundRefusal =
  (prefix: string) =>
  (error: PlanFailure): PlanFailure => {
    if (error._tag === "UnknownPostError" || error._tag === "UnknownCreateError") return error;
    if (error._tag === "PlanRefusal" && error.message.startsWith(prefix)) return error;
    const reason = error.message.startsWith(DISPOSITIONS_REFUSED)
      ? error.message.slice(DISPOSITIONS_REFUSED.length)
      : error.message;
    return refusal(reason, prefix);
  };

/** The git call of a round command: `gitResult` with the command's refusal prefix. */
export const roundGit =
  (prefix: string) =>
  (
    args: ReadonlyArray<string>,
    options: {
      readonly encoding?: "utf8" | "latin1";
      readonly accepted?: ReadonlyArray<number>;
      readonly input?: Uint8Array;
    } = {},
  ) =>
    gitResult(args, options.encoding ?? "utf8", options.accepted ?? [0], GIT_ENV, {
      prefix,
      input: options.input,
    });

/**
 * The plan as the trust rule reads it from a pinned read: every comment, and the sole assignee only when the read
 * counts one assigned actor and lists one, so that a read whose count and list disagree trusts no comment.
 */
export const commentSource = (read: PinnedIssue): CommentSource => ({
  assignees:
    read.facts.actorCount === 1 && read.facts.actors.length === 1
      ? read.facts.actors.map((login) => ({ login }))
      : [],
  comments: read.comments,
});

/**
 * The checks of the commits of a code round (D3), with no fetch: HEAD is `head`, the merge base of that commit and
 * `origin/<default>` is `base`, and that tip is an ancestor of it. Each check after the first reads the commit IDs
 * that the earlier reads resolved, not the names, which can move meanwhile. Returns the tip, or the reason of a
 * difference.
 */
export const checkRoundCommits = Effect.fn("plan.roundInputs.checkRoundCommits")(function* (
  prefix: string,
  commits: { readonly head: string; readonly base: string },
  defaultBranch: string,
) {
  const git = roundGit(prefix);
  const current = (yield* git(["rev-parse", "--verify", "HEAD"])).stdout.trim();
  if (current !== commits.head)
    return { ok: false as const, reason: `HEAD is ${current}, not ${commits.head}` };
  const remote = `origin/${defaultBranch}`;
  const tip = (yield* git([
    "rev-parse",
    "--verify",
    "--end-of-options",
    `refs/remotes/${remote}^{commit}`,
  ])).stdout.trim();
  const merge = yield* git(["merge-base", current, tip], { accepted: [0, 1] });
  const base = merge.status === 0 ? merge.stdout.trim() : "none";
  if (base !== commits.base)
    return {
      ok: false as const,
      reason: `the merge base of HEAD and ${remote} is ${base}, not ${commits.base}`,
    };
  const ancestor = yield* git(["merge-base", "--is-ancestor", tip, current], {
    accepted: [0, 1],
  });
  if (ancestor.status !== 0)
    return { ok: false as const, reason: `${remote} ${tip} is not an ancestor of HEAD` };
  return { ok: true as const, tip };
});

/** Whether the stop checks of a code round pass: the checkout holds no uncommitted and no untracked file. */
export const checkoutClean = Effect.fn("plan.roundInputs.checkoutClean")(function* (
  prefix: string,
) {
  const git = roundGit(prefix);
  const status = yield* git(["status", "--porcelain", "--untracked-files=all"], {
    encoding: "latin1",
  });
  const others = yield* git(["ls-files", "--others", "--exclude-standard"], {
    encoding: "latin1",
  });
  return status.stdout === "" && others.stdout === "";
});

/** The lenses whose focus patch holds `changed` (contract, Code-review rounds, the path table). */
function pathLenses(changed: string): ReadonlySet<Lens> {
  const parts = changed.split("/");
  const name = parts.at(-1) ?? "";
  const extension = path.posix.extname(name).toLowerCase();
  const lenses = new Set<Lens>();
  if (
    parts
      .slice(0, -1)
      .some((part) => ["test", "tests", "spec", "__tests__", "fixtures"].includes(part)) ||
    name.includes(".test.") ||
    name.includes(".spec.")
  )
    lenses.add("spec-and-tests");
  if ([".md", ".txt", ".rst"].includes(extension)) lenses.add("text-and-safety");
  if ([".json", ".yml", ".yaml", ".toml"].includes(extension)) {
    lenses.add("correctness");
    lenses.add("spec-and-tests");
  }
  if (lenses.size === 0) lenses.add("correctness");
  return lenses;
}

/** A patch file of a code round, with its line count when the record names one. */
export interface InputFile {
  readonly name: string;
  readonly bytes: Buffer;
  readonly lines?: number;
}

/** What the output of a code round prints about its patches. */
export interface CodePatches {
  readonly fullLines: number;
  /** The changed paths of each lens, or `full` for a lens that gets the full patch. */
  readonly focus: ReadonlyMap<Lens, number | "full">;
  readonly deltaLines: number | undefined;
}

/**
 * The full, focus, and delta patches of the commits (contract, Code-review rounds) and their line counts, after the
 * tree and path checks (D2): no gitlink in the base, head, or previous tree, and no changed path that is not UTF-8 or
 * that lies under another changed path. Every patch and line count runs one diff policy with no external diff and no
 * text conversion. Each patch goes to `take` as soon as it is built, so a caller that keeps only its digest holds no
 * patch bytes.
 */
export const codePatches = Effect.fn("plan.roundInputs.codePatches")(function* (
  prefix: string,
  commits: { readonly head: string; readonly base: string; readonly prev: string | undefined },
  take: (file: InputFile) => void,
) {
  const git = roundGit(prefix);
  const { head, base, prev } = commits;
  const trees: Array<readonly [string, string]> = [
    ["base", base],
    ["head", head],
  ];
  if (prev !== undefined) trees.push(["previous", prev]);
  for (const [label, commit] of trees) {
    const listing = (yield* git(["ls-tree", "-r", "-z", "--full-tree", commit], {
      encoding: "latin1",
    })).stdout;
    for (const entry of listing.split("\0")) {
      const tab = entry.indexOf("\t");
      if (tab >= 0 && entry.startsWith("160000 "))
        return yield* refusal(
          `the ${label} tree holds a gitlink: ${pathText(entry.slice(tab + 1))}`,
          prefix,
        );
    }
  }
  const names = Effect.fn("plan.roundInputs.names")(function* (from: string) {
    const listed = (yield* git(
      [
        "-c",
        "diff.ignoreSubmodules=none",
        "diff",
        "--name-only",
        "--no-renames",
        "-z",
        "--ignore-submodules=none",
        from,
        head,
      ],
      { encoding: "latin1" },
    )).stdout;
    return listed.split("\0").filter((name) => name !== "");
  });
  const changed = yield* names(base);
  const all = new Set([...changed, ...(prev === undefined ? [] : yield* names(prev))]);
  for (const name of all)
    if (utf8Text(name) === undefined)
      return yield* refusal(`the changed path ${name} is not UTF-8`, prefix);
  for (const name of all)
    for (let slash = name.indexOf("/"); slash > 0; slash = name.indexOf("/", slash + 1))
      if (all.has(name.slice(0, slash)))
        return yield* refusal(
          `the changed path ${pathText(name)} lies under the changed path ${pathText(name.slice(0, slash))}`,
          prefix,
        );
  // The comparison options of every patch and line count; a patch adds `--binary` and a count `--numstat`, as
  // `--binary` implies `--patch` and would add the whole patch to the count output.
  const policy = [
    `--attr-source=${head}`,
    "-c",
    "diff.mnemonicPrefix=false",
    "-c",
    "diff.noprefix=false",
    "-c",
    "diff.ignoreSubmodules=none",
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--ignore-submodules=none",
    "--src-prefix=a/",
    "--dst-prefix=b/",
  ];
  const patch = Effect.fn("plan.roundInputs.patch")(function* (
    from: string,
    pathspecs: ReadonlyArray<string> = [],
  ) {
    const args = [
      ...policy,
      "--binary",
      from,
      head,
      ...(pathspecs.length ? ["--", ...pathspecs] : []),
    ];
    return Buffer.from((yield* git(args, { encoding: "latin1" })).stdout, "latin1");
  });
  const lineCount = Effect.fn("plan.roundInputs.lineCount")(function* (from: string) {
    const numstat = (yield* git([...policy, "--numstat", from, head])).stdout;
    // A binary entry reads `-` and `-` and adds nothing.
    return numstat
      .split("\n")
      .map((line) => /^(\d+)\t(\d+)\t/.exec(line))
      .reduce((sum, match) => sum + (match ? Number(match[1]) + Number(match[2]) : 0), 0);
  });
  const fullLines = yield* lineCount(base);
  const focus = new Map<Lens, number | "full">();
  // The full patch and the focus patches; the full patch is held only until the last lens that reuses it.
  const fullAndFocus = Effect.fn("plan.roundInputs.fullAndFocus")(function* () {
    const full = yield* patch(base);
    take({ name: "full.diff", bytes: full, lines: fullLines });
    for (const lens of LENS_ORDER) {
      const paths = changed.filter((name) => pathLenses(pathText(name)).has(lens));
      if (paths.length === 0) {
        focus.set(lens, "full");
        take({ name: `${lens}.diff`, bytes: full });
        continue;
      }
      // Pathspecs in path order, in calls of at most PATHSPEC_BYTES; a longer path gets a call of its own.
      const parts: Array<Buffer> = [];
      let chunk: Array<string> = [];
      let size = 0;
      for (const name of paths) {
        const spec = `:(literal)${pathText(name)}`;
        const bytes = Buffer.byteLength(spec) + 1;
        if (chunk.length > 0 && size + bytes > PATHSPEC_BYTES) {
          parts.push(yield* patch(base, chunk));
          chunk = [];
          size = 0;
        }
        chunk.push(spec);
        size += bytes;
      }
      parts.push(yield* patch(base, chunk));
      focus.set(lens, paths.length);
      take({ name: `${lens}.diff`, bytes: Buffer.concat(parts) });
    }
  });
  yield* fullAndFocus();
  let deltaLines: number | undefined;
  if (prev !== undefined) {
    deltaLines = yield* lineCount(prev);
    take({ name: "delta.diff", bytes: yield* patch(prev), lines: deltaLines });
  }
  const patches: CodePatches = { fullLines, focus, deltaLines };
  return patches;
});

/** A base-instructions file: its path in the folder as bytes and the SHA-256 of its bytes. */
export interface InstructionFile {
  readonly path: Buffer;
  readonly digest: string;
}

/**
 * The review folder, `git rev-parse --git-path docks-review` resolved from the working folder, as one character per
 * byte, read through `gitResult` as every git call of a round command (D17).
 */
const reviewFolder = Effect.fn("plan.roundInputs.reviewFolder")(function* (prefix: string) {
  const printed = (yield* roundGit(prefix)(["rev-parse", "--git-path", "docks-review"], {
    encoding: "latin1",
  })).stdout.replace(/^[\t\n\v\f\r ]+|[\t\n\v\f\r ]+$/g, "");
  const working = yield* workingFolderBytes();
  if (!working.ok) return yield* refusal(working.cause, prefix);
  return { reviews: path.resolve(working.value, printed), working: working.value };
});

/**
 * The files of the base-instructions folder `folder` (bytes, one character per byte; `shown` as given) of round
 * `round` of plan `number`, in byte order of their paths: a real folder `code-review-<n>-round-<k>-base-instructions.XXXXXX`
 * of the review folder that holds `MANIFEST` and only regular files and folders.
 */
export const instructionFiles = Effect.fn("plan.roundInputs.instructionFiles")(function* (
  prefix: string,
  folder: string,
  shown: string,
  number: number,
  round: number,
) {
  const { reviews, working } = yield* reviewFolder(prefix);
  const absolute = path.resolve(working, folder);
  const pattern = new RegExp(
    `^code-review-${number}-round-${round}-base-instructions\\.[A-Za-z0-9]{6}$`,
  );
  const notFolder = `--instructions ${shown} is not a base-instructions folder of round ${round} in the review folder`;
  const top = Buffer.from(absolute, "latin1");
  if (path.dirname(absolute) !== path.resolve(reviews) || !pattern.test(path.basename(absolute)))
    return yield* refusal(notFolder, prefix);
  const walked = yield* attempt(() => {
    const stats = fs.lstatSync(top, { throwIfNoEntry: false });
    if (stats === undefined || !stats.isDirectory()) return notFolder;
    const found: Array<InstructionFile> = [];
    const walk = (relative: Buffer): string | undefined => {
      const at = relative.length === 0 ? top : Buffer.concat([top, Buffer.from("/"), relative]);
      // Bun returns plain names for a byte listing, so each entry gets its own lstat.
      for (const name of fs.readdirSync(at, { encoding: "buffer" })) {
        const inner =
          relative.length === 0 ? name : Buffer.concat([relative, Buffer.from("/"), name]);
        const full = Buffer.concat([top, Buffer.from("/"), inner]);
        const entry = fs.lstatSync(full);
        if (entry.isDirectory()) {
          const failure = walk(inner);
          if (failure !== undefined) return failure;
        } else if (entry.isFile()) {
          found.push({ path: inner, digest: sha256(fs.readFileSync(full)) });
        } else
          return `--instructions ${shown} holds ${inner.toString("utf8")}, which is not a regular file or a folder`;
      }
      return undefined;
    };
    const failure = walk(Buffer.alloc(0));
    if (failure !== undefined) return failure;
    if (!found.some((file) => file.path.equals(Buffer.from("MANIFEST"))))
      return `--instructions ${shown} holds no MANIFEST`;
    return found.sort((left, right) => Buffer.compare(left.path, right.path));
  });
  if (typeof walked === "string") return yield* refusal(walked, prefix);
  return walked;
});

/** The `instruction` lines of a record. */
export const instructionLines = (files: ReadonlyArray<InstructionFile>): Array<string> =>
  files.map((file) => `instruction ${file.digest} ${file.path.toString("hex")}`);

/** The `file` line of a record for an input file. */
export const fileLine = (file: InputFile): string =>
  `file ${sha256(file.bytes)} ${file.name}${file.lines === undefined ? "" : ` ${file.lines} lines`}`;

/**
 * Write the inputs folder `<phase>-<n>-round-<k>-inputs-<sha256>` of the review folder (D8), named by the SHA-256 of its
 * record: an identical folder stays as it is; otherwise the folder is written again through a `.part` folder, which a
 * failed write or rename removes, keeping the failure. Returns the folder, as one character per byte.
 */
const writeInputs = Effect.fn("plan.roundInputs.writeInputs")(function* (
  phase: string,
  number: number,
  round: number,
  header: ReadonlyArray<string>,
  inputs: ReadonlyArray<InputFile>,
  instructions: ReadonlyArray<InstructionFile>,
) {
  const files = yield* PlanFiles;
  const { reviews } = yield* reviewFolder(PREFIX);
  yield* files.ensurePrivateDirectory(Buffer.from(reviews, "latin1"));
  const record = Buffer.from(
    `${[...header, ...inputs.map(fileLine), ...instructionLines(instructions)].join("\n")}\n`,
    "utf8",
  );
  const folder = path.join(reviews, `${phase}-${number}-round-${round}-inputs-${sha256(record)}`);
  const all: ReadonlyArray<InputFile> = [...inputs, { name: RECORD_FILE, bytes: record }];
  const at = (base: string, name: string): Buffer => Buffer.from(path.join(base, name), "latin1");
  const held = yield* attempt(() => {
    try {
      return fs.readdirSync(Buffer.from(folder, "latin1"), { encoding: "buffer" }).map(String);
    } catch {
      return undefined;
    }
  });
  let same = held !== undefined && held.length === all.length;
  for (const file of all) {
    if (!same) break;
    const bytes = yield* files.readBytes(at(folder, file.name));
    same = bytes !== undefined && bytes.equals(file.bytes);
  }
  if (same) return folder;
  const part = Buffer.from(`${folder}.part`, "latin1");
  yield* files.removeFolder(part);
  yield* Effect.gen(function* () {
    yield* files.ensurePrivateDirectory(part);
    for (const file of all)
      yield* files.writeBytes(at(`${folder}.part`, file.name), file.bytes, 0o600);
    yield* files.removeFolder(Buffer.from(folder, "latin1"));
    yield* files.rename(part, Buffer.from(folder, "latin1"));
  }).pipe(Effect.tapError(() => files.removeFolder(part).pipe(Effect.ignore)));
  return folder;
});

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
  if (!ROUND.test(round)) return fail(`invalid --round: ${round}`);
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

/** The plan round: the export, its blob and local ref, and the plan diff from round k-1. */
const planInputs = Effect.fn("plan.roundInputs.planInputs")(function* (
  options: InputsArguments,
  read: PinnedIssue,
  header: ReadonlyArray<string>,
) {
  const git = roundGit(PREFIX);
  const { number, round } = options;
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
  let delta: InputFile | undefined;
  if (
    old !== undefined &&
    (yield* git(["cat-file", "-e", old], { accepted: [0, 1] })).status === 0
  ) {
    const type = (yield* git(["cat-file", "-t", old])).stdout.trim();
    const diff = [
      "--no-replace-objects",
      "-c",
      "diff.relative=false",
      "diff",
      "--no-relative",
      "--no-ext-diff",
      "--no-textconv",
      "--exit-code",
    ];
    const changed =
      type === "blob"
        ? yield* git([...diff, old, oid], { encoding: "latin1", accepted: [0, 1] })
        : undefined;
    if (changed?.status === 1) {
      const numstat = (yield* git([...diff, "--numstat", old, oid], { accepted: [1] })).stdout;
      const lines = /^(\d+)\t(\d+)\t/.exec(numstat);
      delta = {
        name: "delta.diff",
        bytes: Buffer.from(changed.stdout, "latin1"),
        lines: lines ? Number(lines[1]) + Number(lines[2]) : 0,
      };
    }
  }
  const previous =
    prior !== undefined && old !== undefined
      ? { name: "previous.md", bytes: Buffer.from(reviewPart(prior.body), "utf8") }
      : undefined;
  const inputs = [
    { name: "export.md", bytes: exported },
    ...(delta === undefined ? [] : [delta]),
    ...(previous === undefined ? [] : [previous]),
  ];
  const folder = yield* writeInputs(
    "plan-review",
    number,
    round,
    [...header, `blob ${oid}`, `delta-base ${old ?? "-"}`],
    inputs,
    [],
  );
  yield* printBytes(`inputs ${folder}`);
  yield* printBytes(`export ${folder}/export.md (blob ${oid}, ref ${ref})`);
  yield* printBytes(
    delta === undefined
      ? "delta: none (full round)"
      : `delta ${folder}/delta.diff (${delta.lines} lines)`,
  );
  yield* printBytes(previous === undefined ? "previous: none" : `previous ${folder}/previous.md`);
});

/** The default branch of a code round, which names a ref only after the name checks (D13). */
export const checkDefaultBranch = Effect.fn("plan.roundInputs.checkDefaultBranch")(function* (
  prefix: string,
  name: string | undefined,
) {
  const branch = name ?? "";
  if (!BRANCH_NAME.test(branch))
    return yield* refusal(`the default branch ${branch} is outside [A-Za-z0-9._/-]`, prefix);
  yield* roundGit(prefix)(["check-ref-format", "--branch", branch]);
  return branch;
});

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
  const previous =
    prior !== undefined && reviewed !== undefined
      ? { name: "previous.md", bytes: Buffer.from(reviewPart(prior.body), "utf8") }
      : undefined;
  const inputs = [
    ...files,
    { name: "plan.md", bytes: Buffer.from(read.facts.body, "utf8") },
    ...(previous === undefined ? [] : [previous]),
  ];
  const folder = yield* writeInputs(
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
    ],
    inputs,
    instructions,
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
  yield* printBytes(previous === undefined ? "previous: none" : `previous ${folder}/previous.md`);
  if (patches.deltaLines !== undefined && reviewed !== undefined)
    yield* printLine(
      `delta facts: half ${patches.deltaLines * 2 <= patches.fullLines ? "yes" : "no"}, base tip ${reviewed.baseTip === commits.tip ? "same" : "changed"}`,
    );
});

/** The pinned read of a round command, with its refusals after `prefix`. */
export const readRoundIssue = Effect.fn("plan.roundInputs.readRoundIssue")(function* (
  pinned: PinnedRepository,
  number: number,
  prefix: string,
  defaultBranch: boolean,
) {
  return yield* readPinnedIssue(pinned, number, {
    refuse: (reason: string): PlanRefusal => refusal(reason, prefix),
    nodeId: true,
    defaultBranch,
  });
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
    yield* (yield* PlanProcess).setDeadline(ROUND_CHILD_DEADLINE_MS);
    const recovered = yield* argumentBytes(args);
    if (!recovered.ok) return yield* refusal(recovered.cause, PREFIX);
    const options = yield* attempt(() => inputsArguments(args, recovered.value));
    yield* requireGit(45, "review-inputs", PREFIX);
    const pinned = yield* pinRepository(options.target, (reason) => refusal(reason, PREFIX));
    const read = yield* readRoundIssue(pinned, options.number, PREFIX, options.kind === "code");
    if (!contractVersion(read.facts.body))
      return yield* refusal(`unreadable plan contract: #${options.number}`, PREFIX);
    const { host, owner, name } = options.target;
    const header = [
      RECORD_VERSION,
      `target ${host} ${owner}/${name}`,
      `issue ${options.number}`,
      `kind ${options.kind}`,
      `round ${options.round}`,
    ];
    if (options.kind === "plan") yield* planInputs(options, read, header);
    else yield* codeInputs(options, read, header);
  });
  return yield* run.pipe(Effect.mapError(asRoundRefusal(PREFIX)));
});
