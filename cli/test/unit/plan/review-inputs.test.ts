import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BunServices } from "@effect/platform-bun";
import { Effect, Layer } from "effect";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { printPlanInputs } from "../../../src/plan/roundInputs";
import { writeInputs } from "../../../src/plan/roundRecord";
import { PlanFiles } from "../../../src/plan/services";
import { FileError } from "../../../src/plan/types";

import {
  PLAN_CLI_HOST_SUPPORTED,
  REVIEW_TARGET,
  type PlanCliContext,
  type PlanResult,
  baseInstructions,
  blobId,
  body,
  codeCandidate,
  commitFiles,
  inputsFolder,
  planCliContext,
  refuse,
  reviewFolder,
  reviewInputs,
  sha256,
} from "../../lib/plan/harness";
import { SPAWN_TIMEOUT_MS } from "../../lib/spawnTimeout";

const REFUSED = "review-inputs: refused: ";
const MISSING = "0123456789abcdef0123456789abcdef01234567";

// A code round of plan `number` on the candidate `commits`, with the base-instructions folder `instructions`.
function codeInputs(
  context: PlanCliContext,
  number: number,
  round: number,
  commits: { readonly head: string; readonly base: string; readonly prev?: string },
  instructions: string,
): PlanResult {
  return reviewInputs(
    context,
    number,
    "code",
    round,
    "--head",
    commits.head,
    "--base",
    commits.base,
    ...(commits.prev === undefined ? [] : ["--prev", commits.prev]),
    "--instructions",
    instructions,
  );
}

// The patch that `git diff` writes between two commits with the options of a review patch, for an expected file.
function patch(context: PlanCliContext, from: string, to: string, ...paths: Array<string>): string {
  const result = spawnSync(
    "git",
    [
      "diff",
      "--binary",
      "--no-ext-diff",
      "--no-textconv",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      from,
      to,
      ...(paths.length ? ["--", ...paths] : []),
    ],
    { cwd: context.scratch, env: context.env, encoding: "utf8" },
  );
  expect(result.status, result.stderr).toBe(0);
  return result.stdout;
}

// The `diff --git` paths of a patch file, in order.
const patchPaths = (file: string): Array<string> =>
  [...readFileSync(file, "utf8").matchAll(/^diff --git a\/(\S+) b\//gm)].map((match) => match[1]);

// The inputs folders of the review folder.
const inputsFolders = (context: PlanCliContext): Array<string> =>
  existsSync(reviewFolder(context))
    ? readdirSync(reviewFolder(context)).filter((name) => name.includes("-inputs-"))
    : [];

// A trusted code-review round comment of round `round` that names `head` and `tip` as its reviewed head and base tip.
const codeRoundComment = (round: number, head: string, tip: string, extra = ""): string =>
  `### Code review round ${round}\n\ncode-review: fixes-required\n\n- [HIGH] Bug - src/parser.ts:1 - the parser drops a record\n\nReviewed head: ${head} base tip ${tip}\n${extra}`;

// A trusted plan-review round comment of round `round` with the receipt of `blob`.
const planRoundComment = (round: number, blob: string, extra = ""): string =>
  `### Plan review round ${round}\n\nplan-review: repair\n\n- [MEDIUM] goal_fit - Goal - the goal names no owner\n\nReviewed export: plan-review round ${round} blob ${blob}\n${extra}`;

// The plan round output lines of `review-inputs`.
const planOutput = (folder: string, blob: string, number: number, round: number): string =>
  `inputs ${folder}\nexport ${folder}/export.md (blob ${blob}, ref refs/docks-review/plan-${number}-plan-round-${round})\n`;

describe.skipIf(!PLAN_CLI_HOST_SUPPORTED)("plan review-inputs", () => {
  it(
    "writes the patches, the plan copy, and the previous blocks of a code round",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      const { base, head: prev } = codeCandidate(
        context,
        { "src/parser.ts": "one\n" },
        { "src/parser.ts": "two\n" },
      );
      const head = commitFiles(context, { "src/parser.ts": "three\n" }, "repair");
      const review = codeRoundComment(2, prev, base);
      context.addIssueComment(
        number,
        `${review}\n#### Manager response to round 1\n\nRepaired the parser.\n`,
      );
      const instructions = baseInstructions(context, number, 3);
      const result = codeInputs(context, number, 3, { head, base, prev }, instructions);
      const folder = inputsFolder(result);
      expect(
        folder.startsWith(`${reviewFolder(context)}/code-review-${number}-round-3-inputs-`),
      ).toBe(true);
      const full = patch(context, base, head);
      expect(readFileSync(join(folder, "full.diff"), "utf8")).toBe(full);
      expect(readFileSync(join(folder, "delta.diff"), "utf8")).toBe(patch(context, prev, head));
      expect(readFileSync(join(folder, "plan.md"), "utf8")).toBe(body());
      expect(readFileSync(join(folder, "previous.md"), "utf8")).toBe(`${review}\n`);
      expect(readFileSync(join(folder, "correctness.diff"), "utf8")).toBe(full);
      expect(result.stdout).toBe(
        [
          `inputs ${folder}`,
          `full ${folder}/full.diff (2 lines)`,
          `focus correctness ${folder}/correctness.diff (1 paths)`,
          `focus spec-and-tests ${folder}/spec-and-tests.diff (full patch)`,
          `focus text-and-safety ${folder}/text-and-safety.diff (full patch)`,
          `delta ${folder}/delta.diff (2 lines)`,
          `plan ${folder}/plan.md`,
          `previous ${folder}/previous.md`,
          "delta facts: half no, base tip same",
          "",
        ].join("\n"),
      );
      for (const name of readdirSync(folder))
        expect(statSync(join(folder, name)).mode & 0o777, name).toBe(0o600);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "puts each changed path into the focus patches of its rows",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      const { base, head } = codeCandidate(
        context,
        { "src/parser.ts": "one\n" },
        {
          "src/parser.ts": "two\n",
          "test/parser.test.ts": "test\n",
          "lib/x.spec.ts": "spec\n",
          "docs/guide.md": "guide\n",
          "config/app.json": "{}\n",
          "fixtures/notes.txt": "notes\n",
        },
      );
      const folder = inputsFolder(
        codeInputs(context, number, 1, { head, base }, baseInstructions(context, number, 1)),
      );
      expect(patchPaths(join(folder, "correctness.diff"))).toEqual([
        "config/app.json",
        "src/parser.ts",
      ]);
      expect(patchPaths(join(folder, "spec-and-tests.diff"))).toEqual([
        "config/app.json",
        "fixtures/notes.txt",
        "lib/x.spec.ts",
        "test/parser.test.ts",
      ]);
      expect(patchPaths(join(folder, "text-and-safety.diff"))).toEqual([
        "docs/guide.md",
        "fixtures/notes.txt",
      ]);
      expect(readFileSync(join(folder, "correctness.diff"), "utf8")).toBe(
        patch(context, base, head, "config/app.json", "src/parser.ts"),
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "gives a lens without a changed path the full patch",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      const { base, head } = codeCandidate(
        context,
        { "src/parser.ts": "one\n" },
        { "src/parser.ts": "two\n", "src/lexer.ts": "lex\n" },
      );
      const result = codeInputs(
        context,
        number,
        1,
        { head, base },
        baseInstructions(context, number, 1),
      );
      const folder = inputsFolder(result);
      const full = readFileSync(join(folder, "full.diff"), "utf8");
      expect(result.stdout).toContain(
        `focus correctness ${folder}/correctness.diff (2 paths)\nfocus spec-and-tests ${folder}/spec-and-tests.diff (full patch)\nfocus text-and-safety ${folder}/text-and-safety.diff (full patch)\n`,
      );
      for (const lens of ["correctness", "spec-and-tests", "text-and-safety"])
        expect(readFileSync(join(folder, `${lens}.diff`), "utf8"), lens).toBe(full);
      expect(result.stdout).toContain("delta: none\n");
      expect(result.stdout).toContain("previous: none\n");
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "records the SHA-256 of each base-instructions file",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      const { base, head } = codeCandidate(
        context,
        { "src/parser.ts": "one\n" },
        { "src/parser.ts": "two\n" },
      );
      const files = {
        MANIFEST: "AGENTS.md\nsub/AGENTS.md\n",
        "AGENTS.md": "# Rules\n",
        "sub/AGENTS.md": "# Sub rules\n",
      };
      const instructions = baseInstructions(context, number, 1, files);
      const folder = inputsFolder(codeInputs(context, number, 1, { head, base }, instructions));
      const record = readFileSync(join(folder, "inputs.txt"), "utf8").split("\n");
      expect(record.filter((line) => line.startsWith("instruction "))).toEqual(
        ["AGENTS.md", "MANIFEST", "sub/AGENTS.md"].map(
          (name) =>
            `instruction ${sha256(files[name as keyof typeof files])} ${Buffer.from(name).toString("hex")}`,
        ),
      );
      // A folder outside the rules refuses before any input exists.
      const linked = baseInstructions(context, number, 1, files, "Zz99Yy");
      symlinkSync("AGENTS.md", join(linked, "link.md"));
      refuse(
        codeInputs(context, number, 1, { head, base }, linked),
        `${REFUSED}--instructions ${linked} holds link.md, which is not a regular file or a folder`,
      );
      const other = baseInstructions(context, number, 2, files, "Qq11Ww");
      refuse(
        codeInputs(context, number, 1, { head, base }, other),
        `${REFUSED}--instructions ${other} is not a base-instructions folder of round 1 in the review folder`,
      );
      expect(inputsFolders(context)).toHaveLength(1);
    },
    SPAWN_TIMEOUT_MS,
  );

  it.each([
    {
      label: "not UTF-8",
      // The head adds `bad<0xff>.txt` through the index alone, so that no file with that name exists on disk (APFS
      // refuses such a name); skip-worktree keeps the missing file out of the stop checks.
      candidate: (context: PlanCliContext): { readonly base: string; readonly head: string } => {
        const { base, head } = codeCandidate(
          context,
          { "src/parser.ts": "one\n" },
          { "src/parser.ts": "two\n" },
        );
        // The index steps take the raw name on stdin; the commit steps run through the fixture's own git.
        const git = (args: ReadonlyArray<string>, input: string | Buffer): string => {
          const result = spawnSync("git", args, { cwd: context.scratch, env: context.env, input });
          expect(result.status, result.stderr.toString("utf8")).toBe(0);
          return result.stdout.toString("utf8").trim();
        };
        const name = Buffer.concat([Buffer.from("bad"), Buffer.from([0xff]), Buffer.from(".txt")]);
        const blob = git(["hash-object", "-w", "--stdin"], "x\n");
        git(
          ["update-index", "--add", "--index-info"],
          Buffer.concat([Buffer.from(`100644 ${blob}\t`), name, Buffer.from("\n")]),
        );
        git(
          ["update-index", "--skip-worktree", "--stdin"],
          Buffer.concat([name, Buffer.from("\n")]),
        );
        const tree = context.git("write-tree");
        const named = context.git("commit-tree", tree, "-p", head, "-m", "binary name");
        context.git("update-ref", "HEAD", named);
        return { base, head: named };
      },
      reason: "the changed path bad\u00ff.txt is not UTF-8",
    },
    {
      label: "under another changed path",
      candidate: (context: PlanCliContext): { readonly base: string; readonly head: string } =>
        codeCandidate(context, { docs: "a file\n" }, { docs: null, "docs/guide.md": "a folder\n" }),
      reason: "the changed path docs/guide.md lies under the changed path docs",
    },
  ])(
    "refuses a path that is not UTF-8 or lies under another changed path: $label",
    ({ candidate, reason }) => {
      const context = planCliContext();
      const number = context.stubPlan();
      const commits = candidate(context);
      refuse(
        codeInputs(context, number, 1, commits, baseInstructions(context, number, 1)),
        `${REFUSED}${reason}`,
      );
      expect(inputsFolders(context)).toEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses a gitlink in the base, head, or previous tree",
    () => {
      // A commit whose tree holds the gitlink `vendor/lib`; its empty folder keeps the checkout clean.
      const gitlink = (context: PlanCliContext, commit: string, message: string): string => {
        mkdirSync(join(context.scratch, "vendor", "lib"), { recursive: true });
        context.git("update-index", "--add", "--cacheinfo", `160000,${commit},vendor/lib`);
        context.git("commit", "--quiet", "-m", message);
        return context.git("rev-parse", "HEAD");
      };
      // The head tree.
      const inHead = planCliContext();
      const headPlan = inHead.stubPlan();
      const headCommits = codeCandidate(inHead, { "src/a.ts": "a\n" }, { "src/a.ts": "b\n" });
      const linkedHead = gitlink(inHead, headCommits.base, "gitlink");
      refuse(
        codeInputs(
          inHead,
          headPlan,
          1,
          { head: linkedHead, base: headCommits.base },
          baseInstructions(inHead, headPlan, 1),
        ),
        `${REFUSED}the head tree holds a gitlink: vendor/lib`,
      );
      // The base tree.
      const inBase = planCliContext();
      const basePlan = inBase.stubPlan();
      const first = commitFiles(inBase, { "src/a.ts": "a\n" }, "first");
      const linkedBase = gitlink(inBase, first, "base with a gitlink");
      inBase.git("update-ref", "refs/remotes/origin/main", linkedBase);
      inBase.git("checkout", "--quiet", "-b", "work");
      inBase.git("rm", "--quiet", "--cached", "vendor/lib");
      const unlinked = commitFiles(inBase, { "src/a.ts": "b\n" }, "candidate");
      refuse(
        codeInputs(
          inBase,
          basePlan,
          1,
          { head: unlinked, base: linkedBase },
          baseInstructions(inBase, basePlan, 1),
        ),
        `${REFUSED}the base tree holds a gitlink: vendor/lib`,
      );
      // The previous tree.
      const inPrev = planCliContext();
      const prevPlan = inPrev.stubPlan();
      const prevCommits = codeCandidate(inPrev, { "src/a.ts": "a\n" }, { "src/a.ts": "b\n" });
      const prev = gitlink(inPrev, prevCommits.base, "gitlink");
      inPrev.git("rm", "--quiet", "--cached", "vendor/lib");
      const head = commitFiles(inPrev, { "src/a.ts": "c\n" }, "repair");
      inPrev.addIssueComment(prevPlan, codeRoundComment(1, prev, prevCommits.base));
      refuse(
        codeInputs(
          inPrev,
          prevPlan,
          2,
          { head, base: prevCommits.base, prev },
          baseInstructions(inPrev, prevPlan, 2),
        ),
        `${REFUSED}the previous tree holds a gitlink: vendor/lib`,
      );
      for (const context of [inHead, inBase, inPrev]) expect(inputsFolders(context)).toEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "runs no text conversion and keeps binary entries out of the line total",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      const textconv = join(context.scratch, ".git", "textconv-ran");
      const external = join(context.scratch, ".git", "external-ran");
      context.git("config", "diff.shout.textconv", `touch '${textconv}'; tr a-z A-Z <`);
      context.git("config", "diff.external", `touch '${external}'; true`);
      const { base, head } = codeCandidate(
        context,
        { "notes.txt": "one\n", "data.bin": Buffer.from([0, 1, 2]) },
        {
          ".gitattributes": "*.txt diff=shout\n",
          "notes.txt": "two\n",
          "data.bin": Buffer.from([0, 1, 3, 4]),
        },
      );
      const result = codeInputs(
        context,
        number,
        1,
        { head, base },
        baseInstructions(context, number, 1),
      );
      const folder = inputsFolder(result);
      const full = readFileSync(join(folder, "full.diff"), "utf8");
      expect(full).toContain("+two\n");
      expect(full).not.toContain("TWO");
      expect(full).toContain("GIT binary patch");
      expect(result.stdout).toContain(`full ${folder}/full.diff (3 lines)\n`);
      expect(existsSync(textconv), "no text conversion runs").toBe(false);
      expect(existsSync(external), "no external diff runs").toBe(false);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses an uncommitted or untracked file",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      const { base, head } = codeCandidate(context, { "src/a.ts": "a\n" }, { "src/a.ts": "b\n" });
      const instructions = baseInstructions(context, number, 1);
      writeFileSync(join(context.scratch, "untracked.txt"), "new\n");
      refuse(
        codeInputs(context, number, 1, { head, base }, instructions),
        `${REFUSED}the checkout holds an uncommitted or untracked file`,
      );
      unlinkSync(join(context.scratch, "untracked.txt"));
      writeFileSync(join(context.scratch, "src", "a.ts"), "changed\n");
      refuse(
        codeInputs(context, number, 1, { head, base }, instructions),
        `${REFUSED}the checkout holds an uncommitted or untracked file`,
      );
      expect(inputsFolders(context)).toEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses when HEAD, the merge base, or the tip ancestry differs",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      const { base, head } = codeCandidate(context, { "src/a.ts": "a\n" }, { "src/a.ts": "b\n" });
      const instructions = baseInstructions(context, number, 1);
      refuse(
        codeInputs(context, number, 1, { head: base, base }, instructions),
        `${REFUSED}HEAD is ${head}, not ${base}`,
      );
      refuse(
        codeInputs(context, number, 1, { head, base: head }, instructions),
        `${REFUSED}the merge base of HEAD and origin/main is ${base}, not ${head}`,
      );
      const tree = context.git("rev-parse", `${base}^{tree}`);
      const tip = context.git("commit-tree", tree, "-p", base, "-m", "a later default branch");
      context.git("update-ref", "refs/remotes/origin/main", tip);
      refuse(
        codeInputs(context, number, 1, { head, base }, instructions),
        `${REFUSED}origin/main ${tip} is not an ancestor of HEAD`,
      );
      expect(inputsFolders(context)).toEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses a given commit that is not readable",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      const { base, head } = codeCandidate(context, { "src/a.ts": "a\n" }, { "src/a.ts": "b\n" });
      const instructions = baseInstructions(context, number, 2);
      refuse(
        codeInputs(context, number, 2, { head, base, prev: MISSING }, instructions),
        `${REFUSED}commit ${MISSING} is not readable`,
      );
      const blob = context.git("rev-parse", `${head}:src/a.ts`);
      refuse(
        codeInputs(context, number, 2, { head, base: blob }, instructions),
        `${REFUSED}commit ${blob} is not readable`,
      );
      expect(inputsFolders(context)).toEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "fetches no missing object in a partial clone",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      const { base, head } = codeCandidate(context, { "src/a.ts": "a\n" }, { "src/a.ts": "b\n" });
      const missing = context.git("rev-parse", `${head}:src/a.ts`);
      unlinkSync(join(context.scratch, ".git", "objects", missing.slice(0, 2), missing.slice(2)));
      const fetched = join(context.scratch, ".git", "fetched");
      context.git(
        "config",
        "remote.origin.url",
        `ext::touch ${fetched.replaceAll("%", "%%").replaceAll(" ", "% ")}`,
      );
      context.git("config", "remote.origin.promisor", "true");
      context.git("config", "extensions.partialClone", "origin");
      context.git("config", "protocol.ext.allow", "always");
      const result = codeInputs(
        context,
        number,
        1,
        { head, base },
        baseInstructions(context, number, 1),
      );
      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr.startsWith(`${REFUSED}git `), result.stderr).toBe(true);
      expect(existsSync(fetched), "review-inputs fetches no object").toBe(false);
      expect(inputsFolders(context)).toEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses a previous head that no trusted round k-1 comment establishes",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      const { base, head: prev } = codeCandidate(
        context,
        { "src/a.ts": "a\n" },
        { "src/a.ts": "b\n" },
      );
      const head = commitFiles(context, { "src/a.ts": "c\n" }, "repair");
      const instructions = baseInstructions(context, number, 2);
      const run = (): PlanResult =>
        codeInputs(context, number, 2, { head, base, prev }, instructions);
      const refusal = `${REFUSED}no trusted code review round 1 comment establishes the previous head ${prev}`;
      refuse(run(), refusal);
      context.addIssueComment(number, codeRoundComment(1, prev, base), "someone-else");
      refuse(run(), refusal);
      context.addIssueComment(number, codeRoundComment(1, base, base));
      refuse(run(), refusal);
      context.addIssueComment(number, codeRoundComment(2, prev, base));
      refuse(run(), refusal);
      expect(inputsFolders(context)).toEqual([]);
      context.addIssueComment(number, codeRoundComment(1, prev, base));
      const result = run();
      const folder = inputsFolder(result);
      expect(result.stdout).toContain(`delta ${folder}/delta.diff (2 lines)\n`);
      expect(result.stdout).toContain("delta facts: half no, base tip same\n");
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "names the folder by the record digest",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      const { base, head } = codeCandidate(context, { "src/a.ts": "a\n" }, { "src/a.ts": "b\n" });
      const folder = inputsFolder(
        codeInputs(context, number, 1, { head, base }, baseInstructions(context, number, 1)),
      );
      const record = readFileSync(join(folder, "inputs.txt"));
      expect(folder).toBe(
        join(reviewFolder(context), `code-review-${number}-round-1-inputs-${sha256(record)}`),
      );
      const lines = record.toString("utf8").split("\n");
      expect(lines.slice(0, 10)).toEqual([
        "review-inputs 1",
        `target github.com DocksDocks/fixture`,
        `issue ${number}`,
        "kind code",
        "round 1",
        `head ${head}`,
        `base ${base}`,
        `tip ${base}`,
        "prev -",
        "default main",
      ]);
      expect(lines).toContain(
        `file ${sha256(readFileSync(join(folder, "full.diff")))} full.diff 2 lines`,
      );
      expect(lines).toContain(`file ${sha256(body())} plan.md`);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "leaves the inputs folder unchanged on an identical rerun",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      const { base, head } = codeCandidate(context, { "src/a.ts": "a\n" }, { "src/a.ts": "b\n" });
      const instructions = baseInstructions(context, number, 1);
      const first = codeInputs(context, number, 1, { head, base }, instructions);
      const folder = inputsFolder(first);
      const stats = (): Array<[string, number, number]> =>
        readdirSync(folder)
          .sort()
          .map((name) => {
            const stat = statSync(join(folder, name));
            return [name, stat.ino, stat.mtimeMs];
          });
      const before = stats();
      const again = codeInputs(context, number, 1, { head, base }, instructions);
      expect(again.stdout).toBe(first.stdout);
      expect(stats()).toEqual(before);
      // A changed file is written again with the recorded bytes.
      const full = readFileSync(join(folder, "full.diff"));
      writeFileSync(join(folder, "full.diff"), "changed\n");
      expect(codeInputs(context, number, 1, { head, base }, instructions).stdout).toBe(
        first.stdout,
      );
      expect(readFileSync(join(folder, "full.diff"))).toEqual(full);
      expect(inputsFolders(context)).toHaveLength(1);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "writes the export blob and takes the delta base from round k-1",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      const first = reviewInputs(context, number, "plan", 1);
      const firstFolder = inputsFolder(first);
      const oldBlob = blobId(context, body());
      expect(first.stdout).toBe(
        `${planOutput(firstFolder, oldBlob, number, 1)}delta: none (full round)\nprevious: none\n`,
      );
      expect(context.git("cat-file", "-p", oldBlob)).toBe(body().trimEnd());
      expect(context.git("rev-parse", `refs/docks-review/plan-${number}-plan-round-1`)).toBe(
        oldBlob,
      );
      expect(readFileSync(join(firstFolder, "export.md"), "utf8")).toBe(body());
      const review = planRoundComment(1, oldBlob);
      context.addIssueComment(number, review);
      const changed = body().replace("Fix the parser.", "Fix the parser and the lexer.");
      context.updateIssue(number, (entry) => {
        entry.body = changed;
      });
      const second = reviewInputs(context, number, "plan", 2);
      const folder = inputsFolder(second);
      const newBlob = blobId(context, changed);
      expect(second.stdout).toBe(
        `${planOutput(folder, newBlob, number, 2)}delta ${folder}/delta.diff (2 lines)\nprevious ${folder}/previous.md\n`,
      );
      const delta = spawnSync("git", ["diff", oldBlob, newBlob], {
        cwd: context.scratch,
        env: context.env,
        encoding: "utf8",
      }).stdout;
      expect(readFileSync(join(folder, "delta.diff"), "utf8")).toBe(delta);
      expect(readFileSync(join(folder, "previous.md"), "utf8")).toBe(review);
      const record = readFileSync(join(folder, "inputs.txt"), "utf8").split("\n");
      expect(record).toContain(`blob ${newBlob}`);
      expect(record).toContain(`delta-base ${oldBlob}`);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "hashes a nonempty export through stdin to its blob ID",
    () => {
      const context = planCliContext();
      const text = `${body()}Ünïcode line\r\nwith CRLF\r\n`;
      const number = context.stubPlan(text);
      // A clean filter of the repository changes no blob: the export is hashed without filters.
      writeFileSync(join(context.scratch, ".git", "info", "attributes"), "* filter=lower\n");
      context.git("config", "filter.lower.clean", "tr A-Z a-z");
      const folder = inputsFolder(reviewInputs(context, number, "plan", 1));
      const blob = blobId(context, Buffer.from(text, "utf8"));
      expect(readFileSync(join(folder, "inputs.txt"), "utf8").split("\n")).toContain(
        `blob ${blob}`,
      );
      expect(readFileSync(join(folder, "export.md"))).toEqual(Buffer.from(text, "utf8"));
      const stored = spawnSync("git", ["cat-file", "blob", blob], {
        cwd: context.scratch,
        env: context.env,
      });
      expect(stored.stdout).toEqual(Buffer.from(text, "utf8"));
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "writes no plan diff without a valid review of round k-1",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      const blob = blobId(context, body());
      const none = (label: string): void => {
        const result = reviewInputs(context, number, "plan", 2);
        const folder = inputsFolder(result);
        expect(result.stdout, label).toBe(
          `${planOutput(folder, blob, number, 2)}delta: none (full round)\nprevious: none\n`,
        );
        expect(existsSync(join(folder, "delta.diff")), label).toBe(false);
        expect(readFileSync(join(folder, "inputs.txt"), "utf8"), label).toContain(
          "\ndelta-base -\n",
        );
      };
      none("no round 1 comment");
      context.addIssueComment(number, planRoundComment(1, blob), "someone-else");
      none("an untrusted round 1 comment");
      context.addIssueComment(
        number,
        `### Plan review round 1\n\nplan-review: pass\nReviewed export: plan-review round 1 blob ${blob}\n`,
      );
      none("a receipt without a blank line before it");
      context.addIssueComment(number, planRoundComment(3, blob));
      none("a comment of another round");
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "reports delta: none when the previous blob is absent",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      const review = planRoundComment(1, MISSING);
      context.addIssueComment(number, review);
      const result = reviewInputs(context, number, "plan", 2);
      const folder = inputsFolder(result);
      expect(result.stdout).toBe(
        `${planOutput(folder, blobId(context, body()), number, 2)}delta: none (full round)\nprevious ${folder}/previous.md\n`,
      );
      expect(readFileSync(join(folder, "previous.md"), "utf8")).toBe(review);
      expect(readFileSync(join(folder, "inputs.txt"), "utf8")).toContain(
        `\ndelta-base ${MISSING}\n`,
      );
      // The same export as round 1 has no plan diff either.
      const same = planCliContext();
      const plan = same.stubPlan();
      const blob = blobId(same, body());
      inputsFolder(reviewInputs(same, plan, "plan", 1));
      same.addIssueComment(plan, planRoundComment(1, blob));
      expect(reviewInputs(same, plan, "plan", 2).stdout).toContain("delta: none (full round)\n");
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "binds the reads to the --repo target without case",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      context.updateState((state) => {
        state.repo.formerNames = ["DocksDocks/old-fixture"];
        state.authToken = "gho_inputs";
        state.recordTokens = true;
        state.calls = [];
      });
      const run = (repo: string): PlanResult =>
        context.runWithEnv(
          {},
          "review-inputs",
          String(number),
          "--repo",
          repo,
          "--kind",
          "plan",
          "--round",
          "1",
        );
      inputsFolder(run("github.com/docksdocks/FIXTURE"));
      const { calls, tokens } = context.loadState();
      expect(calls[0]).toEqual(["auth", "token", "--hostname", "github.com"]);
      for (const call of calls.slice(1))
        expect(call.slice(0, 4)).toEqual(["api", "graphql", "--hostname", "github.com"]);
      expect(
        tokens
          ?.slice(1)
          .every(([, token, enterprise]) => token === "gho_inputs" && enterprise === "gho_inputs"),
      ).toBe(true);
      refuse(
        run("github.com/DocksDocks/old-fixture"),
        `${REFUSED}github.com/DocksDocks/old-fixture resolves to DocksDocks/fixture`,
      );
      context.updateIssue(number, (entry) => {
        entry.url = "https://github.com/Other/fixture/issues/1";
      });
      refuse(
        run(REVIEW_TARGET),
        `${REFUSED}plan #${number} reads as https://github.com/Other/fixture/issues/1, not https://${REVIEW_TARGET}/issues/${number}`,
      );
      refuse(
        run("github.com/DocksDocks"),
        `${REFUSED}invalid --repo: github.com/DocksDocks (use <host>/<owner>/<repo>)`,
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "reads no default branch for a plan round",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      const reads = (): Array<string> =>
        context
          .loadState()
          .calls.filter(([group, command]) => group === "api" && command === "graphql")
          .map((call) => call.join(" "));
      context.updateState((state) => {
        state.calls = [];
      });
      inputsFolder(reviewInputs(context, number, "plan", 1));
      expect(reads().length).toBeGreaterThan(0);
      expect(reads().some((call) => call.includes("defaultBranchRef"))).toBe(false);
      const { base, head } = codeCandidate(context, { "src/a.ts": "a\n" }, { "src/a.ts": "b\n" });
      context.updateState((state) => {
        state.calls = [];
      });
      inputsFolder(
        codeInputs(context, number, 1, { head, base }, baseInstructions(context, number, 1)),
      );
      expect(reads().every((call) => call.includes("defaultBranchRef"))).toBe(true);
      // A default branch outside the name rule names no ref.
      context.updateState((state) => {
        state.repositoryDefaults = { "DocksDocks/fixture": "main;rm" };
        state.repo.defaultBranchRef = { name: "main;rm" };
      });
      refuse(
        codeInputs(context, number, 1, { head, base }, baseInstructions(context, number, 1)),
        `${REFUSED}the default branch main;rm is outside [A-Za-z0-9._/-]`,
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  it.each([
    {
      label: "plan round",
      check: (context: PlanCliContext, number: number): void => {
        const blob = blobId(context, body());
        context.addIssueComment(number, planRoundComment(1, blob));
        // GitHub counts two assigned actors but lists only the viewer.
        context.updateIssue(number, (entry) => {
          entry.assignedActorCount = 2;
        });
        const result = reviewInputs(context, number, "plan", 2);
        const folder = inputsFolder(result);
        expect(result.stdout).toBe(
          `${planOutput(folder, blob, number, 2)}delta: none (full round)\nprevious: none\n`,
        );
      },
    },
    {
      label: "code round",
      check: (context: PlanCliContext, number: number): void => {
        const { base, head: prev } = codeCandidate(
          context,
          { "src/a.ts": "a\n" },
          { "src/a.ts": "b\n" },
        );
        const head = commitFiles(context, { "src/a.ts": "c\n" }, "repair");
        context.addIssueComment(number, codeRoundComment(1, prev, base));
        context.updateIssue(number, (entry) => {
          entry.assignedActorCount = 2;
        });
        refuse(
          codeInputs(
            context,
            number,
            2,
            { head, base, prev },
            baseInstructions(context, number, 2),
          ),
          `${REFUSED}no trusted code review round 1 comment establishes the previous head ${prev}`,
        );
      },
    },
  ])(
    "trusts no round k-1 comment when the assigned actor count and list disagree: $label",
    ({ check }) => {
      const context = planCliContext();
      check(context, context.stubPlan());
    },
    SPAWN_TIMEOUT_MS,
  );

  // The bytes of a path that is not UTF-8 reach stdout as they are: a string write would encode U+00FF as two bytes.
  it("prints the inputs folder with the bytes of a path that is not UTF-8", () => {
    const folder = `/w-\u00ff/.git/docks-review/plan-review-7-round-2-inputs-${"0".repeat(64)}`;
    const ref = "refs/docks-review/plan-7-plan-round-2";
    const blob = "b".repeat(40);
    const written: Array<Buffer> = [];
    const write = vi
      .spyOn(process.stdout, "write")
      .mockImplementation((chunk: string | Uint8Array): boolean => {
        written.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk));
        return true;
      });
    try {
      Effect.runSync(printPlanInputs(folder, { blob, ref }, 3, true));
    } finally {
      write.mockRestore();
    }
    expect(Buffer.concat(written)).toStrictEqual(
      Buffer.from(
        `inputs ${folder}\nexport ${folder}/export.md (blob ${blob}, ref ${ref})\ndelta ${folder}/delta.diff (3 lines)\nprevious ${folder}/previous.md\n`,
        "latin1",
      ),
    );
  });

  it("removes the staging folder when the inputs cannot be replaced", async () => {
    const reviews = realpathSync(mkdtempSync(join(tmpdir(), "plan-review-folder-")));
    onTestFinished(() => rmSync(reviews, { recursive: true, force: true }));
    const live = PlanFiles.layer.pipe(Layer.provide(BunServices.layer));
    // The file service of the command, with a rename that fails as a replacement that the system refuses.
    const refusedRename = Layer.effect(
      PlanFiles,
      Effect.gen(function* () {
        const files = yield* PlanFiles;
        return PlanFiles.of({
          ...files,
          rename: () => Effect.fail(new FileError({ message: "rename refused", code: "EACCES" })),
        });
      }),
    ).pipe(Layer.provide(live));
    const write = writeInputs(
      reviews,
      "plan-review",
      7,
      1,
      ["review-inputs 1"],
      [{ name: "export.md", bytes: Buffer.from(body()) }],
      [],
    );
    const folder = await Effect.runPromise(write.pipe(Effect.provide(live)));
    // A file that the record does not name makes the folder differ, so the next write replaces it.
    writeFileSync(join(folder, "extra"), "x\n");
    const error = await Effect.runPromise(write.pipe(Effect.flip, Effect.provide(refusedRename)));
    expect(error).toMatchObject({ _tag: "FileError", message: "rename refused" });
    expect(existsSync(`${folder}.part`), "no staged review input").toBe(false);
  });

  it(
    "refuses a GitHub read that passes the deadline",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      context.updateState((state) => {
        state.stallOnce = "read";
      });
      refuse(
        context.runWithEnv(
          { env: { PLAN_CLI_ROUND_DEADLINE_MS: "5000" } },
          "review-inputs",
          String(number),
          "--repo",
          REVIEW_TARGET,
          "--kind",
          "plan",
          "--round",
          "1",
        ),
        `${REFUSED}gh api graphql did not finish within its deadline`,
      );
      expect(inputsFolders(context)).toEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );
});
