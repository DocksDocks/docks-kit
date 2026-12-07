/**
 * The Git side of the round commands (`review-inputs`, `round-comment`) and `record`: the git call with the command's
 * refusal prefix, the checks of the commits and the checkout of a code round, and the full, focus, delta, and plan
 * patches. Every git call reads objects with lazy fetches turned off and fetches nothing.
 */
import path from "node:path";

import { Effect } from "effect";

import { utf8Text } from "./bytes";
import { DISPOSITIONS_REFUSED, GIT_ENV, gitResult, refusal } from "./gateGit";
import { BRANCH_NAME } from "./landing";
import type { PlanFailure } from "./types";

/** The lenses of a panel round, in the order of their blocks (contract, Code-review rounds). */
export const LENS_ORDER = ["correctness", "spec-and-tests", "text-and-safety"] as const;
export type Lens = (typeof LENS_ORDER)[number];
/** The most bytes of pathspecs in one focus patch call. */
const PATHSPEC_BYTES = 16 * 1024;

/** A path held as one character per byte, as text for output: its UTF-8 reading. */
export const pathText = (bytes: string): string => Buffer.from(bytes, "latin1").toString("utf8");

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

/** The commit that HEAD names, or undefined when HEAD names no commit, as on an unborn branch. */
const headCommit = Effect.fn("plan.roundGit.headCommit")(function* (prefix: string) {
  const head = yield* roundGit(prefix)(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], {
    accepted: [0, 1],
  });
  return head.status === 0 ? head.stdout.trim() : undefined;
});

/** The commit that the tracking ref of the default branch names, or undefined when that ref names no commit. */
const trackingTip = Effect.fn("plan.roundGit.trackingTip")(function* (
  prefix: string,
  defaultBranch: string,
) {
  const tip = yield* roundGit(prefix)(
    [
      "rev-parse",
      "--verify",
      "--quiet",
      "--end-of-options",
      `refs/remotes/origin/${defaultBranch}^{commit}`,
    ],
    { accepted: [0, 1] },
  );
  return tip.status === 0 ? tip.stdout.trim() : undefined;
});

/**
 * The checks of the commits of a code round (D3), with no fetch: HEAD is `head`, the merge base of that commit and
 * `origin/<default>` is `base`, and that tip is an ancestor of it. Each check after the first reads the commit IDs
 * that the earlier reads resolved, not the names, which can move meanwhile. Returns the tip, or the reason of a
 * difference; a HEAD or a tracking ref that names no commit, such as an unborn branch or a ref that a fetch pruned, is
 * a difference.
 */
export const checkRoundCommits = Effect.fn("plan.roundGit.checkRoundCommits")(function* (
  prefix: string,
  commits: { readonly head: string; readonly base: string },
  defaultBranch: string,
) {
  const git = roundGit(prefix);
  const current = yield* headCommit(prefix);
  if (current === undefined) return { ok: false as const, reason: "HEAD names no commit" };
  if (current !== commits.head)
    return { ok: false as const, reason: `HEAD is ${current}, not ${commits.head}` };
  const remote = `origin/${defaultBranch}`;
  const tip = yield* trackingTip(prefix, defaultBranch);
  if (tip === undefined)
    return { ok: false as const, reason: `refs/remotes/${remote} names no commit` };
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
export const checkoutClean = Effect.fn("plan.roundGit.checkoutClean")(function* (prefix: string) {
  const git = roundGit(prefix);
  const status = yield* git(["status", "--porcelain", "--untracked-files=all"], {
    encoding: "latin1",
  });
  const others = yield* git(["ls-files", "--others", "--exclude-standard"], {
    encoding: "latin1",
  });
  return status.stdout === "" && others.stdout === "";
});

/** The commits and the default branch that the record of a code round names. */
export interface CodeRound {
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
export const localStateMatches = Effect.fn("plan.roundGit.localStateMatches")(function* (
  prefix: string,
  round: CodeRound,
) {
  if (!(yield* checkoutClean(prefix))) return false;
  const commits = yield* checkRoundCommits(prefix, round, round.defaultBranch);
  return commits.ok && commits.tip === round.tip;
});

/**
 * Whether the checkout and the refs still match a code round in its publication window, after the read that authorizes
 * the post: both stop checks pass, and HEAD and the tracking ref of the default branch name the recorded head and tip.
 * Four local git calls, with no merge-base walk.
 */
export const publicationStateMatches = Effect.fn("plan.roundGit.publicationStateMatches")(
  function* (prefix: string, round: CodeRound) {
    if (!(yield* checkoutClean(prefix))) return false;
    if ((yield* headCommit(prefix)) !== round.head) return false;
    return (yield* trackingTip(prefix, round.defaultBranch)) === round.tip;
  },
);

/** The default branch of a code round, which names a ref only after the name checks (D13). */
export const checkDefaultBranch = Effect.fn("plan.roundGit.checkDefaultBranch")(function* (
  prefix: string,
  name: string | undefined,
) {
  const branch = name ?? "";
  if (!BRANCH_NAME.test(branch))
    return yield* refusal(`the default branch ${branch} is outside [A-Za-z0-9._/-]`, prefix);
  yield* roundGit(prefix)(["check-ref-format", "--branch", branch]);
  return branch;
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

/** A file of an inputs folder, with its line count when the record names one. */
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

// The diff of two plan blobs (contract, Plan pass): no replace objects, no relative paths, no external diff, and no text
// conversion, with the exit status that tells a change.
const BLOB_DIFF = [
  "--no-replace-objects",
  "-c",
  "diff.relative=false",
  "diff",
  "--no-relative",
  "--no-ext-diff",
  "--no-textconv",
  "--exit-code",
];

/**
 * The patch from the stored blob `old` to the stored blob `now` with its numstat line count, the plan delta of a plan
 * round and the plan diff of a code round; undefined when the blobs read the same. A diff that reports a change with an
 * empty patch did not run to its end, so it refuses.
 */
export const blobPatch = Effect.fn("plan.roundGit.blobPatch")(function* (
  prefix: string,
  old: string,
  now: string,
) {
  const git = roundGit(prefix);
  const changed = yield* git([...BLOB_DIFF, old, now], { encoding: "latin1", accepted: [0, 1] });
  if (changed.status === 0) return undefined;
  if (changed.stdout === "")
    return yield* refusal(
      `git diff of blobs ${old} and ${now} reported a change with an empty patch`,
      prefix,
    );
  const numstat = (yield* git([...BLOB_DIFF, "--numstat", old, now], { accepted: [1] })).stdout;
  const counts = /^(\d+)\t(\d+)\t/.exec(numstat);
  return {
    bytes: Buffer.from(changed.stdout, "latin1"),
    lines: counts ? Number(counts[1]) + Number(counts[2]) : 0,
  };
});

/**
 * The full, focus, and delta patches of the commits (contract, Code-review rounds) and their line counts, after the
 * tree and path checks (D2): no gitlink in the base, head, or previous tree, and no changed path that is not UTF-8 or
 * that lies under another changed path. Every patch and line count runs one diff policy with no external diff and no
 * text conversion. Each patch goes to `take` as soon as it is built, so a caller that keeps only its digest holds no
 * patch bytes.
 */
export const codePatches = Effect.fn("plan.roundGit.codePatches")(function* (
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
  const names = Effect.fn("plan.roundGit.names")(function* (from: string) {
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
  const patch = Effect.fn("plan.roundGit.patch")(function* (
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
  const lineCount = Effect.fn("plan.roundGit.lineCount")(function* (from: string) {
    const numstat = (yield* git([...policy, "--numstat", from, head])).stdout;
    // A binary entry reads `-` and `-` and adds nothing.
    return numstat
      .split("\n")
      .map((line) => /^(\d+)\t(\d+)\t/.exec(line))
      .reduce((sum, match) => sum + (match ? Number(match[1]) + Number(match[2]) : 0), 0);
  });
  const fullLines = yield* lineCount(base);
  const focus = new Map<Lens, number | "full">();
  // Each changed path is read and classified once, into the pathspec calls of each lens whose focus patch holds it:
  // literal pathspecs in path order, in calls of at most PATHSPEC_BYTES, where a longer path gets a call of its own.
  const focusCalls = new Map<
    Lens,
    { readonly chunks: Array<Array<string>>; size: number; paths: number }
  >();
  for (const name of changed) {
    const text = pathText(name);
    const spec = `:(literal)${text}`;
    const bytes = Buffer.byteLength(spec) + 1;
    for (const lens of pathLenses(text)) {
      let calls = focusCalls.get(lens);
      if (calls === undefined) {
        calls = { chunks: [], size: 0, paths: 0 };
        focusCalls.set(lens, calls);
      }
      const chunk = calls.chunks.at(-1);
      if (chunk === undefined || calls.size + bytes > PATHSPEC_BYTES) {
        calls.chunks.push([spec]);
        calls.size = bytes;
      } else {
        chunk.push(spec);
        calls.size += bytes;
      }
      calls.paths += 1;
    }
  }
  // The full patch and the focus patches; the full patch is held only until the last lens that reuses it.
  const fullAndFocus = Effect.fn("plan.roundGit.fullAndFocus")(function* () {
    const full = yield* patch(base);
    take({ name: "full.diff", bytes: full, lines: fullLines });
    for (const lens of LENS_ORDER) {
      const calls = focusCalls.get(lens);
      if (calls === undefined) {
        focus.set(lens, "full");
        take({ name: `${lens}.diff`, bytes: full });
        continue;
      }
      const parts: Array<Buffer> = [];
      for (const chunk of calls.chunks) parts.push(yield* patch(base, chunk));
      focus.set(lens, calls.paths);
      // A focus patch of one call is that call's buffer, with no copy.
      take({ name: `${lens}.diff`, bytes: parts.length === 1 ? parts[0] : Buffer.concat(parts) });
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
