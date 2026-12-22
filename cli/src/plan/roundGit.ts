import path from "node:path";

import { Effect } from "effect";

import { utf8Text } from "./bytes";
import { GIT_ENV, gateReason, gitResult, refusal } from "./gateGit";
import { BRANCH_NAME } from "./landing";
import { OBJECT_ID } from "./objectId";
import type { PlanFailure } from "./types";

export const LENS_ORDER = ["correctness", "spec-and-tests", "text-and-safety"] as const;
export type Lens = (typeof LENS_ORDER)[number];

const PATHSPEC_BYTES = 16 * 1024;

export const pathText = (bytes: string): string => Buffer.from(bytes, "latin1").toString("utf8");

export const asRoundRefusal =
  (prefix: string) =>
  (error: PlanFailure): PlanFailure => {
    if (error._tag === "UnknownPostError" || error._tag === "UnknownCreateError") return error;
    if (error._tag === "PlanRefusal" && error.message.startsWith(prefix)) return error;
    return refusal(gateReason(error.message), prefix);
  };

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

const resolveHeadAndTip = Effect.fn("plan.roundGit.resolveHeadAndTip")(function* (
  prefix: string,
  defaultBranch: string,
) {
  const input = Buffer.from(
    `HEAD^{commit}\nrefs/remotes/origin/${defaultBranch}^{commit}\n`,
    "utf8",
  );
  const lines = (yield* roundGit(prefix)(["cat-file", "--batch-check=%(objectname)"], {
    input,
  })).stdout.split("\n");
  const head = (lines[0] ?? "").trim();
  const tip = (lines[1] ?? "").trim();
  return {
    head: OBJECT_ID.test(head) ? head : undefined,
    tip: OBJECT_ID.test(tip) ? tip : undefined,
  };
});

export type LocalMismatch =
  | { readonly kind: "dirty" }
  | { readonly kind: "head"; readonly head: string | undefined }
  | { readonly kind: "missing-tip"; readonly branch: string }
  | { readonly kind: "tip"; readonly condition: string };

const DIRTY: LocalMismatch = { kind: "dirty" };
const headMismatch = (head: string | undefined): LocalMismatch => ({ kind: "head", head });
const missingTip = (branch: string): LocalMismatch => ({ kind: "missing-tip", branch });
const tipMismatch = (condition: string): LocalMismatch => ({ kind: "tip", condition });
const movedTip = (ref: string, now: string, tip: string): string =>
  `${ref} is ${now}, not the tip ${tip} of the round`;

const failed = (reason: string, mismatch: LocalMismatch) => ({
  ok: false as const,
  reason,
  mismatch,
});

export const checkRoundCommits = Effect.fn("plan.roundGit.checkRoundCommits")(function* (
  prefix: string,
  commits: { readonly head: string; readonly base: string; readonly tip?: string },
  defaultBranch: string,
) {
  const git = roundGit(prefix);
  const { head: current, tip } = yield* resolveHeadAndTip(prefix, defaultBranch);
  if (current === undefined) return failed("HEAD names no commit", headMismatch(undefined));
  if (current !== commits.head)
    return failed(`HEAD is ${current}, not ${commits.head}`, headMismatch(current));
  const remote = `origin/${defaultBranch}`;
  const ref = `refs/remotes/${remote}`;
  if (tip === undefined) return failed(`${ref} names no commit`, missingTip(defaultBranch));
  if (commits.tip !== undefined && tip !== commits.tip) {
    const moved = movedTip(ref, tip, commits.tip);
    return failed(moved, tipMismatch(moved));
  }
  const merge = yield* git(["merge-base", current, tip], { accepted: [0, 1] });
  const base = merge.status === 0 ? merge.stdout.trim() : "none";
  if (base !== commits.base) {
    const reason = `the merge base of HEAD and ${remote} is ${base}, not ${commits.base}`;
    return failed(reason, tipMismatch(reason));
  }
  if (base !== tip) {
    const reason = `${remote} ${tip} is not an ancestor of HEAD`;
    return failed(reason, tipMismatch(reason));
  }
  return { ok: true as const, tip };
});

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

export interface CodeRound {
  readonly head: string;
  readonly base: string;
  readonly tip: string;
  readonly prev: string | undefined;
  readonly defaultBranch: string;
}

export const localStateMismatch = Effect.fn("plan.roundGit.localStateMismatch")(function* (
  prefix: string,
  round: CodeRound,
) {
  if (!(yield* checkoutClean(prefix))) return DIRTY;
  const commits = yield* checkRoundCommits(prefix, round, round.defaultBranch);
  return commits.ok ? undefined : commits.mismatch;
});

export const publicationStateMismatch = Effect.fn("plan.roundGit.publicationStateMismatch")(
  function* (prefix: string, round: CodeRound) {
    if (!(yield* checkoutClean(prefix))) return DIRTY;
    const { head, tip } = yield* resolveHeadAndTip(prefix, round.defaultBranch);
    if (head !== round.head) return headMismatch(head);
    const ref = `refs/remotes/origin/${round.defaultBranch}`;
    if (tip === undefined) return missingTip(round.defaultBranch);
    return tip === round.tip ? undefined : tipMismatch(movedTip(ref, tip, round.tip));
  },
);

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

export interface InputFile {
  readonly name: string;
  readonly bytes: Buffer;
  readonly lines?: number;
}

interface CodePatches {
  readonly fullLines: number;

  readonly focus: ReadonlyMap<Lens, number | "full">;
  readonly deltaLines: number | undefined;
}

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

function unifiedDiffLines(patch: string): number {
  let inHunk = false;
  let lines = 0;
  for (const line of patch.split("\n")) {
    if (line.startsWith("@@ ")) {
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith("+") || line.startsWith("-")) lines += 1;
  }
  return lines;
}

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
  let lines: number;
  if (changed.stdout.includes("\u001b")) {
    const numstat = (yield* git([...BLOB_DIFF, "--numstat", old, now], { accepted: [1] })).stdout;
    const counts = /^(\d+)\t(\d+)\t/.exec(numstat);
    lines = counts ? Number(counts[1]) + Number(counts[2]) : 0;
  } else {
    lines = unifiedDiffLines(changed.stdout);
  }
  return {
    bytes: Buffer.from(changed.stdout, "latin1"),
    lines,
  };
});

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

    return numstat
      .split("\n")
      .map((line) => /^(\d+)\t(\d+)\t/.exec(line))
      .reduce((sum, match) => sum + (match ? Number(match[1]) + Number(match[2]) : 0), 0);
  });
  const fullLines = yield* lineCount(base);
  const focus = new Map<Lens, number | "full">();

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
