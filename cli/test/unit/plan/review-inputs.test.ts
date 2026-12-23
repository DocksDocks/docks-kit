import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BunServices } from "@effect/platform-bun";
import { Deferred, Effect, Fiber, Layer } from "effect";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { printPlanInputs } from "../../../src/plan/roundInputs";
import { instructionFiles, writeInputs } from "../../../src/plan/roundRecord";
import { PlanFiles, PlanProcess } from "../../../src/plan/services";
import { FileError } from "../../../src/fileOperation";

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
  expectSuccess,
  inputsFolder,
  planCliContext,
  refuse,
  reviewFolder,
  reviewInputs,
  sha256,
  shellQuote,
  resultsEdit,
  storedPlanPass,
} from "../../lib/plan/harness";
import {
  ACCESS_DENIED,
  deniedRead,
  deniedListing,
  identityOf,
  replacedOnFirstRead,
  replacedOnListing,
} from "../../lib/plan/folderSwap";
import { SPAWN_TIMEOUT_MS } from "../../lib/spawnTimeout";

const REFUSED = "review-inputs: refused: ";
const MISSING = "0123456789abcdef0123456789abcdef01234567";

// A command that a regression leaves waiting on a named pipe would block the test worker, which no case deadline can
// stop, so the rerun child gets a deadline of its own, well inside the case.
const BLOCKING_CHILD_DEADLINE_MS = SPAWN_TIMEOUT_MS / 2;

// A code round of plan `number` on the candidate `commits`, with the base-instructions folder `instructions`, its
// child ended at `deadlineMs` when given.
function codeInputs(
  context: PlanCliContext,
  number: number,
  round: number,
  commits: { readonly head: string; readonly base: string; readonly prev?: string },
  instructions: string,
  deadlineMs?: number,
): PlanResult {
  return context.runWithEnv(
    { deadlineMs },
    "review-inputs",
    String(number),
    "--repo",
    REVIEW_TARGET,
    "--kind",
    "code",
    "--round",
    String(round),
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

// A plan round 1 of `review-inputs` for plan `number` with the --repo target `repo`.
const planInputsFor = (context: PlanCliContext, number: number, repo: string): PlanResult =>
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

// The GraphQL calls of the fake gh since its calls were last cleared, each as one line.
const graphqlCalls = (context: PlanCliContext): Array<string> =>
  context
    .loadState()
    .calls.filter(([group, command]) => group === "api" && command === "graphql")
    .map((call) => call.join(" "));

// The base and head commits of a candidate.
interface Candidate {
  readonly base: string;
  readonly head: string;
}

// The base commit and the previous head of a round 2 candidate.
interface Commits {
  readonly base: string;
  readonly prev: string;
}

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
          "plan diff: none (no plan pass)",
          `previous ${folder}/previous.md`,
          "delta facts: half no, base tip same, plan pass newer no",
          "loops: plan none; code round 1 of 6 in loop 1",
          "",
        ].join("\n"),
      );
      for (const name of readdirSync(folder))
        expect(statSync(join(folder, name)).mode & 0o777, name).toBe(0o600);
    },
    SPAWN_TIMEOUT_MS,
  );

  // A code round 1 of plan `number` on a new candidate.
  function codeRoundOne(context: PlanCliContext, number: number): PlanResult {
    const { base, head } = codeCandidate(context, { "src/a.ts": "a\n" }, { "src/a.ts": "b\n" });
    return codeInputs(context, number, 1, { head, base }, baseInstructions(context, number, 1));
  }

  const STATUS_EDIT = (text: string): string =>
    text.replace("| local | planned |", "| local | in-flight |");

  it.each([
    {
      label: "a plan diff of Status cells and results",
      edited: STATUS_EDIT(resultsEdit(body())),
      lines: 4,
      sections: "Steps (Status cells only), Verification Results",
    },
    {
      label: "a plan diff with a Research edit",
      edited: body().replace("loses mixed-case records", "loses records"),
      lines: 2,
      sections: "Research",
    },
    {
      label: "a plan diff with a Steps edit",
      edited: body().replace("| Fix parser |", "| Fix the parser |"),
      lines: 2,
      sections: "Steps",
    },
    {
      label: "an Open questions plan diff",
      edited: body().replace("None.", "Ask the owner."),
      lines: 2,
      sections: "Open questions",
    },
    {
      label: "a plan diff of an unreadable body",
      edited: `${body()}\n## Notes\n\nA note.\n`,
      lines: 4,
      sections: "unreadable",
    },
    {
      label: "a plan diff before the first heading",
      edited: resultsEdit(body()).replace(
        "<!-- plan-contract: v5 -->\n",
        "<!-- plan-contract: v5 -->\nDraft.\n",
      ),
      lines: 3,
      sections: "text before the first heading, Verification Results",
    },
  ])(
    "writes $label",
    ({ edited, lines, sections }) => {
      const context = planCliContext();
      const number = context.stubPlan();
      const blob = storedPlanPass(context, number, edited);
      const result = codeRoundOne(context, number);
      const folder = inputsFolder(result);
      const written = readFileSync(join(folder, "plan.diff"), "utf8");
      // The patch from the export of the plan pass to the plan copy, as git writes it between the two blobs.
      const expected = spawnSync("git", ["diff", blob, blobId(context, edited)], {
        cwd: context.scratch,
        env: context.env,
        encoding: "utf8",
      });
      expect(expected.status, expected.stderr).toBe(0);
      expect(written).toBe(expected.stdout);
      expect(result.stdout).toContain(
        `plan ${folder}/plan.md\nplan diff ${folder}/plan.diff (${lines} lines, from plan-review round 1 blob ${blob})\nplan diff sections: ${sections}\n`,
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "writes no plan diff for the reviewed export",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      storedPlanPass(context, number, body());
      const result = codeRoundOne(context, number);
      const folder = inputsFolder(result);
      expect(result.stdout).toContain(
        `plan ${folder}/plan.md\nplan diff: none (the plan copy is the export of plan-review round 1)\n`,
      );
      expect(existsSync(join(folder, "plan.diff"))).toBe(false);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses a plan diff without its export",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      const blob = storedPlanPass(context, number, resultsEdit(body()), false);
      refuse(
        codeRoundOne(context, number),
        `${REFUSED}the export of plan-review round 1, blob ${blob}, is not in the object store; store it with git hash-object -w`,
      );
      expect(inputsFolders(context)).toEqual([]);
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

  // The instruction files of a round, as the phase 6 block writes them.
  const instructionFilesOfRound = {
    MANIFEST: "AGENTS.md\nsub/AGENTS.md\n",
    "AGENTS.md": "# Rules\n",
    "sub/AGENTS.md": "# Sub rules\n",
  };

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
      const files = instructionFilesOfRound;
      const instructions = baseInstructions(context, number, 1, files);
      const folder = inputsFolder(codeInputs(context, number, 1, { head, base }, instructions));
      const record = readFileSync(join(folder, "inputs.txt"), "utf8").split("\n");
      expect(record.filter((line) => line.startsWith("instruction "))).toEqual(
        (["AGENTS.md", "MANIFEST", "sub/AGENTS.md"] as const).map(
          (name) => `instruction ${sha256(files[name])} ${Buffer.from(name).toString("hex")}`,
        ),
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  // A folder outside the rules refuses before any input exists.
  it.each([
    {
      label: "a link in the folder",
      arrange: (context: PlanCliContext, number: number) => {
        const linked = baseInstructions(context, number, 1, instructionFilesOfRound, "Zz99Yy");
        symlinkSync("AGENTS.md", join(linked, "link.md"));
        return {
          folder: linked,
          message: `${REFUSED}--instructions ${linked} holds link.md, which is not a regular file or a folder`,
        };
      },
    },
    {
      label: "a folder of another round",
      arrange: (context: PlanCliContext, number: number) => {
        const other = baseInstructions(context, number, 2, instructionFilesOfRound, "Qq11Ww");
        return {
          folder: other,
          message: `${REFUSED}--instructions ${other} is not a base-instructions folder of round 1 in the review folder`,
        };
      },
    },
  ])(
    "refuses a base-instructions folder outside the rules: $label",
    ({ arrange }) => {
      const context = planCliContext();
      const number = context.stubPlan();
      const { base, head } = codeCandidate(
        context,
        { "src/parser.ts": "one\n" },
        { "src/parser.ts": "two\n" },
      );
      const { folder, message } = arrange(context, number);
      refuse(codeInputs(context, number, 1, { head, base }, folder), message);
      expect(inputsFolders(context)).toEqual([]);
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

  // A commit whose tree holds the gitlink `vendor/lib`; its empty folder keeps the checkout clean.
  const gitlink = (context: PlanCliContext, commit: string, message: string): string => {
    mkdirSync(join(context.scratch, "vendor", "lib"), { recursive: true });
    context.git("update-index", "--add", "--cacheinfo", `160000,${commit},vendor/lib`);
    context.git("commit", "--quiet", "-m", message);
    return context.git("rev-parse", "HEAD");
  };

  it.each([
    {
      label: "head",
      arrange: (context: PlanCliContext) => {
        const { base } = codeCandidate(context, { "src/a.ts": "a\n" }, { "src/a.ts": "b\n" });
        return { round: 1, commits: { head: gitlink(context, base, "gitlink"), base } };
      },
    },
    {
      label: "base",
      arrange: (context: PlanCliContext) => {
        const first = commitFiles(context, { "src/a.ts": "a\n" }, "first");
        const base = gitlink(context, first, "base with a gitlink");
        context.git("update-ref", "refs/remotes/origin/main", base);
        context.git("checkout", "--quiet", "-b", "work");
        context.git("rm", "--quiet", "--cached", "vendor/lib");
        const head = commitFiles(context, { "src/a.ts": "b\n" }, "candidate");
        return { round: 1, commits: { head, base } };
      },
    },
    {
      label: "previous",
      arrange: (context: PlanCliContext, number: number) => {
        const { base } = codeCandidate(context, { "src/a.ts": "a\n" }, { "src/a.ts": "b\n" });
        const prev = gitlink(context, base, "gitlink");
        context.git("rm", "--quiet", "--cached", "vendor/lib");
        const head = commitFiles(context, { "src/a.ts": "c\n" }, "repair");
        context.addIssueComment(number, codeRoundComment(1, prev, base));
        return { round: 2, commits: { head, base, prev } };
      },
    },
  ])(
    "refuses a gitlink in the base, head, or previous tree: $label tree",
    ({ label, arrange }) => {
      const context = planCliContext();
      const number = context.stubPlan();
      const { round, commits } = arrange(context, number);
      refuse(
        codeInputs(context, number, round, commits, baseInstructions(context, number, round)),
        `${REFUSED}the ${label} tree holds a gitlink: vendor/lib`,
      );
      expect(inputsFolders(context)).toEqual([]);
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
      context.git("config", "diff.shout.textconv", `touch ${shellQuote(textconv)}; tr a-z A-Z <`);
      context.git("config", "diff.external", `touch ${shellQuote(external)}; true`);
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

  it.each([
    {
      label: "an untracked file",
      change: (context: PlanCliContext): void => {
        writeFileSync(join(context.scratch, "untracked.txt"), "new\n");
      },
    },
    {
      label: "an uncommitted change",
      change: (context: PlanCliContext): void => {
        writeFileSync(join(context.scratch, "src", "a.ts"), "changed\n");
      },
    },
  ])(
    "refuses an uncommitted or untracked file: $label",
    ({ change }) => {
      const context = planCliContext();
      const number = context.stubPlan();
      const { base, head } = codeCandidate(context, { "src/a.ts": "a\n" }, { "src/a.ts": "b\n" });
      const instructions = baseInstructions(context, number, 1);
      change(context);
      refuse(
        codeInputs(context, number, 1, { head, base }, instructions),
        `${REFUSED}the checkout holds an uncommitted or untracked file`,
      );
      expect(inputsFolders(context)).toEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it.each([
    {
      label: "HEAD",
      arrange: (_context: PlanCliContext, { base, head }: Candidate) => ({
        given: { head: base, base },
        message: `${REFUSED}HEAD is ${head}, not ${base}`,
      }),
    },
    {
      label: "the merge base",
      arrange: (_context: PlanCliContext, { base, head }: Candidate) => ({
        given: { head, base: head },
        message: `${REFUSED}the merge base of HEAD and origin/main is ${base}, not ${head}`,
      }),
    },
    {
      label: "the tip ancestry",
      arrange: (context: PlanCliContext, { base, head }: Candidate) => {
        const tree = context.git("rev-parse", `${base}^{tree}`);
        const tip = context.git("commit-tree", tree, "-p", base, "-m", "a later default branch");
        context.git("update-ref", "refs/remotes/origin/main", tip);
        return {
          given: { head, base },
          message: `${REFUSED}origin/main ${tip} is not an ancestor of HEAD`,
        };
      },
    },
  ])(
    "refuses when HEAD, the merge base, or the tip ancestry differs: $label",
    ({ arrange }) => {
      const context = planCliContext();
      const number = context.stubPlan();
      const candidate = codeCandidate(context, { "src/a.ts": "a\n" }, { "src/a.ts": "b\n" });
      const instructions = baseInstructions(context, number, 1);
      const { given, message } = arrange(context, candidate);
      refuse(codeInputs(context, number, 1, given, instructions), message);
      expect(inputsFolders(context)).toEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it.each([
    {
      label: "a missing previous head",
      arrange: (_context: PlanCliContext, { base, head }: Candidate) => ({
        given: { head, base, prev: MISSING },
        unreadable: MISSING,
      }),
    },
    {
      label: "a blob as the base",
      arrange: (context: PlanCliContext, { head }: Candidate) => {
        const blob = context.git("rev-parse", `${head}:src/a.ts`);
        return { given: { head, base: blob }, unreadable: blob };
      },
    },
  ])(
    "refuses a given commit that is not readable: $label",
    ({ arrange }) => {
      const context = planCliContext();
      const number = context.stubPlan();
      const candidate = codeCandidate(context, { "src/a.ts": "a\n" }, { "src/a.ts": "b\n" });
      const { given, unreadable } = arrange(context, candidate);
      refuse(
        codeInputs(context, number, 2, given, baseInstructions(context, number, 2)),
        `${REFUSED}commit ${unreadable} is not readable`,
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

  it.each([
    { label: "no round 1 comment", round: 2, arrange: (): void => {} },
    {
      label: "an untrusted round 1 comment",
      round: 2,
      arrange: (context: PlanCliContext, number: number, { base, prev }: Commits): void =>
        context.addIssueComment(number, codeRoundComment(1, prev, base), "someone-else"),
    },
    {
      label: "a round 1 comment on another head",
      round: 2,
      arrange: (context: PlanCliContext, number: number, { base }: Commits): void =>
        context.addIssueComment(number, codeRoundComment(1, base, base)),
    },
    {
      label: "a comment of another round",
      round: 3,
      arrange: (context: PlanCliContext, number: number, { base, prev }: Commits): void =>
        context.addIssueComment(number, codeRoundComment(1, prev, base)),
    },
  ])(
    "refuses a previous head that no trusted round k-1 comment establishes: $label",
    ({ round, arrange }) => {
      const context = planCliContext();
      const number = context.stubPlan();
      const { base, head: prev } = codeCandidate(
        context,
        { "src/a.ts": "a\n" },
        { "src/a.ts": "b\n" },
      );
      const head = commitFiles(context, { "src/a.ts": "c\n" }, "repair");
      arrange(context, number, { base, prev });
      refuse(
        codeInputs(
          context,
          number,
          round,
          { head, base, prev },
          baseInstructions(context, number, round),
        ),
        `${REFUSED}no trusted code review round ${round - 1} comment establishes the previous head ${prev}`,
      );
      expect(inputsFolders(context)).toEqual([]);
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
    },
    SPAWN_TIMEOUT_MS,
  );

  // The rerun takes the kind rule of round-comment: a saved file is a regular file with the recorded bytes.
  it.each([
    {
      label: "changed bytes",
      change: (_context: PlanCliContext, file: string): void => {
        writeFileSync(file, "changed\n");
      },
    },
    {
      label: "a folder in place of the file",
      change: (_context: PlanCliContext, file: string): void => {
        unlinkSync(file);
        mkdirSync(file);
      },
    },
    {
      label: "a link to the same bytes",
      change: (context: PlanCliContext, file: string): void => {
        const moved = join(context.scratch, ".git", "full.diff");
        renameSync(file, moved);
        symlinkSync(moved, file);
      },
    },
    {
      // A read of a pipe without a writer would wait for one.
      label: "a named pipe in place of the file",
      change: (_context: PlanCliContext, file: string): void => {
        unlinkSync(file);
        expect(spawnSync("mkfifo", [file]).status).toBe(0);
      },
    },
  ])(
    "replaces a changed saved file on an identical rerun: $label",
    ({ change }) => {
      const context = planCliContext();
      const number = context.stubPlan();
      const { base, head } = codeCandidate(context, { "src/a.ts": "a\n" }, { "src/a.ts": "b\n" });
      const instructions = baseInstructions(context, number, 1);
      const first = codeInputs(context, number, 1, { head, base }, instructions);
      const file = join(inputsFolder(first), "full.diff");
      const recorded = readFileSync(file);
      change(context, file);
      expect(
        codeInputs(context, number, 1, { head, base }, instructions, BLOCKING_CHILD_DEADLINE_MS)
          .stdout,
      ).toBe(first.stdout);
      expect(lstatSync(file).isFile()).toBe(true);
      expect(readFileSync(file)).toEqual(recorded);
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
        `${planOutput(firstFolder, oldBlob, number, 1)}delta: none (full round)\nprevious: none\nloops: plan none; code none\n`,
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
        `${planOutput(folder, newBlob, number, 2)}delta ${folder}/delta.diff (2 lines)\nprevious ${folder}/previous.md\nloops: plan round 1 of 8 in loop 1; code none\n`,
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

  it.each([
    {
      label: "no round 1 comment",
      round: 2,
      loops: "loops: plan none; code none",
      arrange: (): void => {},
    },
    {
      label: "an untrusted round 1 comment",
      round: 2,
      loops: "loops: plan none; code none",
      arrange: (context: PlanCliContext, number: number, blob: string): void =>
        context.addIssueComment(number, planRoundComment(1, blob), "someone-else"),
    },
    {
      label: "a receipt without a blank line",
      round: 2,
      loops: "loops: plan round 1 of 8 in loop 1; code none",
      arrange: (context: PlanCliContext, number: number, blob: string): void =>
        context.addIssueComment(
          number,
          `### Plan review round 1\n\nplan-review: pass\nReviewed export: plan-review round 1 blob ${blob}\n`,
        ),
    },
    {
      label: "a comment of another round",
      round: 3,
      loops: "loops: plan round 1 of 8 in loop 1; code none",
      arrange: (context: PlanCliContext, number: number, blob: string): void =>
        context.addIssueComment(number, planRoundComment(1, blob)),
    },
  ])(
    "writes no plan diff without a valid review of round k-1: $label",
    ({ round, loops, arrange }) => {
      const context = planCliContext();
      const number = context.stubPlan();
      const blob = blobId(context, body());
      arrange(context, number, blob);
      const result = reviewInputs(context, number, "plan", round);
      const folder = inputsFolder(result);
      expect(result.stdout).toBe(
        `${planOutput(folder, blob, number, round)}delta: none (full round)\nprevious: none\n${loops}\n`,
      );
      expect(existsSync(join(folder, "delta.diff"))).toBe(false);
      expect(readFileSync(join(folder, "inputs.txt"), "utf8")).toContain("\ndelta-base -\n");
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
        `${planOutput(folder, blobId(context, body()), number, 2)}delta: none (full round)\nprevious ${folder}/previous.md\nloops: plan round 1 of 8 in loop 1; code none\n`,
      );
      expect(readFileSync(join(folder, "previous.md"), "utf8")).toBe(review);
      expect(readFileSync(join(folder, "inputs.txt"), "utf8")).toContain(
        `\ndelta-base ${MISSING}\n`,
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "reports delta: none when the export equals the previous blob",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      const blob = blobId(context, body());
      inputsFolder(reviewInputs(context, number, "plan", 1));
      context.addIssueComment(number, planRoundComment(1, blob));
      expect(reviewInputs(context, number, "plan", 2).stdout).toContain(
        "delta: none (full round)\n",
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "binds the reads to the --repo target without case",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      context.updateState((state) => {
        state.authToken = "gho_inputs";
        state.recordTokens = true;
        state.calls = [];
      });
      inputsFolder(planInputsFor(context, number, "github.com/docksdocks/FIXTURE"));
      const { calls, tokens } = context.loadState();
      expect(calls[0]).toEqual(["auth", "token", "--hostname", "github.com"]);
      for (const call of calls.slice(1))
        expect(call.slice(0, 4)).toEqual(["api", "graphql", "--hostname", "github.com"]);
      expect(
        tokens
          ?.slice(1)
          .every(([, token, enterprise]) => token === "gho_inputs" && enterprise === "gho_inputs"),
      ).toBe(true);
    },
    SPAWN_TIMEOUT_MS,
  );

  it.each([
    {
      label: "a former name of the repository",
      arrange: (context: PlanCliContext): string => {
        context.updateState((state) => {
          state.repo.formerNames = ["DocksDocks/old-fixture"];
        });
        return "github.com/DocksDocks/old-fixture";
      },
      message: (): string =>
        `${REFUSED}github.com/DocksDocks/old-fixture resolves to DocksDocks/fixture`,
    },
    {
      label: "an issue URL of another repository",
      arrange: (context: PlanCliContext, number: number): string => {
        context.updateIssue(number, (entry) => {
          entry.url = "https://github.com/Other/fixture/issues/1";
        });
        return REVIEW_TARGET;
      },
      message: (number: number): string =>
        `${REFUSED}plan #${number} reads as https://github.com/Other/fixture/issues/1, not https://${REVIEW_TARGET}/issues/${number}`,
    },
    {
      label: "a target without a repository name",
      arrange: (): string => "github.com/DocksDocks",
      message: (): string =>
        `${REFUSED}invalid --repo: github.com/DocksDocks (use <host>/<owner>/<repo>)`,
    },
  ])(
    "refuses a --repo target that does not hold the plan: $label",
    ({ arrange, message }) => {
      const context = planCliContext();
      const number = context.stubPlan();
      refuse(planInputsFor(context, number, arrange(context, number)), message(number));
      expect(inputsFolders(context)).toEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  // A gated plan whose body the disposition gate refuses gets no plan round: the round would pass a body that `record`
  // and `dispositions` refuse later (#460).
  for (const { label, closing } of [
    { label: "that the gate refuses", closing: "Closes #42" },
    {
      label: "whose closing reference sits on its Mode line",
      closing: "Mode: this plan also closes #42",
    },
  ])
    it(
      `refuses a plan round of a gated body ${label}`,
      () => {
        const context = planCliContext();
        const number = context.stubPlan(
          body()
            .replace("Fix the parser.", `Fix the parser.\n\n${closing}`)
            .replace("| Records round-trip |", "| Records round-trip `1 1 0 0 1` |"),
        );
        refuse(
          planInputsFor(context, number, REVIEW_TARGET),
          `${REFUSED}the disposition gate refuses this body: plan #${number} holds Steps row 1, whose Done when holds a code span that is no row ID: \`1 1 0 0 1\``,
        );
        expect(inputsFolders(context)).toEqual([]);
        expect(context.git("for-each-ref", "refs/docks-review"), "no round ref").toBe("");
      },
      SPAWN_TIMEOUT_MS,
    );

  // The gate meets only a gated body. An ungated body that the strict reader refuses, and a published body whose
  // sections cannot be read, keep their plan round, as before the gate check (#460).
  it.each([
    {
      label: "an ungated body that the gate refuses",
      text: body().replace("| Records round-trip |", "| Records round-trip `npm test` |"),
    },
    {
      label: "a body with an unknown section heading",
      text: `${body()}\n## Notes\n\nSide notes.\n`,
    },
    {
      label: "a body with an indented Goal heading",
      text: body()
        .replace("\n## Goal\n", "\n ## Goal\n")
        .replace("Fix the parser.", "Fix the parser.\n\nCloses #42"),
    },
  ])(
    "keeps a plan round of $label",
    ({ text }) => {
      const context = planCliContext();
      const number = context.stubPlan(text);
      const folder = inputsFolder(planInputsFor(context, number, REVIEW_TARGET));
      expect(readFileSync(join(folder, "export.md"), "utf8")).toBe(text);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "reads no default branch for a plan round",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      context.updateState((state) => {
        state.calls = [];
      });
      inputsFolder(reviewInputs(context, number, "plan", 1));
      expect(graphqlCalls(context).length).toBeGreaterThan(0);
      expect(graphqlCalls(context).some((call) => call.includes("defaultBranchRef"))).toBe(false);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "reads the default branch in every read of a code round",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      const { base, head } = codeCandidate(context, { "src/a.ts": "a\n" }, { "src/a.ts": "b\n" });
      const instructions = baseInstructions(context, number, 1);
      context.updateState((state) => {
        state.calls = [];
      });
      inputsFolder(codeInputs(context, number, 1, { head, base }, instructions));
      expect(graphqlCalls(context).length).toBeGreaterThan(0);
      expect(graphqlCalls(context).every((call) => call.includes("defaultBranchRef"))).toBe(true);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses a default branch outside the name rule",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      const { base, head } = codeCandidate(context, { "src/a.ts": "a\n" }, { "src/a.ts": "b\n" });
      // A default branch outside the name rule names no ref.
      context.updateState((state) => {
        state.repositoryDefaults = { "DocksDocks/fixture": "main;rm" };
        state.repo.defaultBranchRef = { name: "main;rm" };
      });
      refuse(
        codeInputs(context, number, 1, { head, base }, baseInstructions(context, number, 1)),
        `${REFUSED}the default branch main;rm is outside [A-Za-z0-9._/-]`,
      );
      expect(inputsFolders(context)).toEqual([]);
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
          `${planOutput(folder, blob, number, 2)}delta: none (full round)\nprevious: none\nloops: plan none; code none\n`,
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
    expect(
      readdirSync(reviews).filter((name) => name.includes(".part")),
      "no staged review input",
    ).toStrictEqual([]);
  });

  it("uses unique staging directories across writeInputs calls for identical content", async () => {
    const reviews = realpathSync(mkdtempSync(join(tmpdir(), "plan-review-folder-")));
    onTestFinished(() => rmSync(reviews, { recursive: true, force: true }));
    const live = PlanFiles.layer.pipe(Layer.provide(BunServices.layer));
    const staged: Array<string> = [];
    const tracked = Layer.effect(
      PlanFiles,
      Effect.gen(function* () {
        const files = yield* PlanFiles;
        return PlanFiles.of({
          ...files,
          ensurePrivateDirectory: (target) => {
            const name = Buffer.isBuffer(target) ? target.toString("latin1") : target;
            if (name.includes(".part")) staged.push(name);
            return files.ensurePrivateDirectory(target);
          },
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
    ).pipe(Effect.provide(tracked));
    const first = await Effect.runPromise(write);
    rmSync(first, { recursive: true, force: true });
    const second = await Effect.runPromise(write);
    expect(second).toBe(first);
    expect(staged).toHaveLength(2);
    expect(staged[0]).not.toBe(staged[1]);
    expect(staged[0]).toContain(`${first}.part-${process.pid}-`);
    expect(staged[1]).toContain(`${first}.part-${process.pid}-`);
    expect(readdirSync(reviews).filter((name) => name.includes(".part"))).toStrictEqual([]);
  });

  it("removes the staging folder when writeInputs is interrupted during staging", async () => {
    const reviews = realpathSync(mkdtempSync(join(tmpdir(), "plan-review-folder-")));
    onTestFinished(() => rmSync(reviews, { recursive: true, force: true }));
    const live = PlanFiles.layer.pipe(Layer.provide(BunServices.layer));
    const started = Deferred.makeUnsafe<void>();
    const hold = Deferred.makeUnsafe<void>();
    const pausingWrite = Layer.effect(
      PlanFiles,
      Effect.gen(function* () {
        const files = yield* PlanFiles;
        return PlanFiles.of({
          ...files,
          writeBytes: (target, data, mode) =>
            files
              .writeBytes(target, data, mode)
              .pipe(
                Effect.andThen(Deferred.succeed(started, undefined)),
                Effect.andThen(Deferred.await(hold)),
              ),
        });
      }),
    ).pipe(Layer.provide(live));
    const fiber = Effect.runFork(
      writeInputs(
        reviews,
        "plan-review",
        7,
        1,
        ["review-inputs 1"],
        [{ name: "export.md", bytes: Buffer.from(body()) }],
        [],
      ).pipe(Effect.provide(pausingWrite)),
    );
    await Effect.runPromise(Deferred.await(started));
    expect(readdirSync(reviews).filter((name) => name.includes(".part-"))).toHaveLength(1);
    await Effect.runPromise(Fiber.interrupt(fiber));
    expect(readdirSync(reviews).filter((name) => name.includes(".part"))).toStrictEqual([]);
  });

  it("reads instruction files via regularFileBytes and reports TOCTOU swaps as changed", async () => {
    const reviews = realpathSync(mkdtempSync(join(tmpdir(), "plan-instr-toctou-")));
    onTestFinished(() => rmSync(reviews, { recursive: true, force: true }));
    const folder = join(reviews, "code-review-7-round-1-base-instructions.Ab12Cd");
    mkdirSync(folder);
    writeFileSync(join(folder, "MANIFEST"), "AGENTS.md\n");
    writeFileSync(join(folder, "AGENTS.md"), "# Rules\n");
    const calls: Array<string> = [];
    const mockProcess = Layer.succeed(
      PlanProcess,
      PlanProcess.of({
        run: () =>
          Effect.succeed({ status: 0, stdout: `${reviews}\n`, stderr: "", error: undefined }),
        runAsync: () => Effect.die(new Error("unused")),
        runTimed: () => Effect.die(new Error("unused")),
        runStartingBy: () => Effect.die(new Error("unused")),
        setDeadline: () => Effect.void,
        setWindow: () => Effect.void,
        windowClosed: () => Effect.succeed(false),
      }),
    );
    const mockFiles = Layer.succeed(
      PlanFiles,
      PlanFiles.of({
        ...PlanFiles.direct,
        readBytes: (target) => {
          const name = Buffer.isBuffer(target) ? target.toString("latin1") : target;
          calls.push(`readBytes:${name}`);
          return PlanFiles.direct.readBytes(target);
        },
        regularFileBytes: (target) => {
          const name = Buffer.isBuffer(target) ? target.toString("latin1") : target;
          calls.push(`regularFileBytes:${name}`);
          if (name.endsWith("AGENTS.md")) return Effect.undefined;
          return PlanFiles.direct.regularFileBytes(target);
        },
      }),
    );
    const result = await Effect.runPromise(
      instructionFiles(REFUSED, folder, folder, 7, 1).pipe(
        Effect.provide(Layer.merge(mockProcess, mockFiles)),
      ),
    );
    expect(result).toStrictEqual({
      ok: false,
      cause: `--instructions ${folder} changed while it was read`,
    });
    expect(calls.some((entry) => entry.startsWith("readBytes:"))).toBe(false);
    expect(calls.some((entry) => entry.startsWith("regularFileBytes:"))).toBe(true);
  });

  // A plan inputs folder written in a fresh review folder, and a rerun of the same write on the file service `files`,
  // to its folder or to its error.
  async function inputsRerun() {
    const reviews = realpathSync(mkdtempSync(join(tmpdir(), "plan-review-folder-")));
    onTestFinished(() => rmSync(reviews, { recursive: true, force: true }));
    const write = (files: Layer.Layer<PlanFiles>) =>
      writeInputs(
        reviews,
        "plan-review",
        7,
        1,
        ["review-inputs 1"],
        [{ name: "export.md", bytes: Buffer.from(body()) }],
        [],
      ).pipe(Effect.provide(files));
    const folder = await Effect.runPromise(
      write(PlanFiles.layer.pipe(Layer.provide(BunServices.layer))),
    );
    return {
      folder,
      rerun: (files: Layer.Layer<PlanFiles>) => Effect.runPromise(write(files)),
      rerunError: (files: Layer.Layer<PlanFiles>) =>
        Effect.runPromise(write(files).pipe(Effect.flip)),
    };
  }

  it("rebuilds an inputs folder replaced during the reads of a rerun", async () => {
    const { folder, rerun } = await inputsRerun();
    // A real copy with the same files takes the name of the folder at the first file read of the rerun.
    const swap = replacedOnFirstRead(folder);
    expect(await rerun(swap.layer)).toBe(folder);
    expect(swap.copy(), "the folder was replaced").toBeDefined();
    expect(identityOf(folder), "the rerun wrote the folder again").not.toBe(swap.copy());
    expect(readFileSync(join(folder, "export.md"), "utf8")).toBe(body());
  });

  it("rebuilds an inputs folder that a link replaced during its listing", async () => {
    const { folder, rerun } = await inputsRerun();
    // The final listing of the rerun replaces the folder with a link to a folder that it may not list.
    expect(await rerun(deniedListing(folder, true))).toBe(folder);
    expect(lstatSync(folder).isDirectory(), "the rerun wrote a real folder again").toBe(true);
    expect(readFileSync(join(folder, "export.md"), "utf8")).toBe(body());
  });

  it.each([{ label: "inputs.txt" }, { label: "export.md" }])(
    "rebuilds a folder that a link replaced at a failed read: $label",
    async ({ label }) => {
      const { folder, rerun } = await inputsRerun();
      // The read of the file replaces the folder with a link to a folder that it may not read, and fails.
      expect(await rerun(deniedRead(folder, label, true))).toBe(folder);
      expect(lstatSync(folder).isDirectory(), "the rerun wrote a real folder again").toBe(true);
      expect(readFileSync(join(folder, "export.md"), "utf8")).toBe(body());
    },
  );

  it.each([{ label: "inputs.txt" }, { label: "export.md" }])(
    "keeps the read error of an unchanged folder: $label",
    async ({ label }) => {
      const { folder, rerunError } = await inputsRerun();
      expect(await rerunError(deniedRead(folder, label, false))).toBe(ACCESS_DENIED);
      expect(lstatSync(folder).isDirectory(), "the folder stays").toBe(true);
    },
  );

  it("rebuilds an inputs folder replaced during a successful listing", async () => {
    const { folder, rerun } = await inputsRerun();
    // The final listing of the rerun replaces the folder with a real copy and counts the files of the copy.
    const swap = replacedOnListing(folder);
    expect(await rerun(swap.layer)).toBe(folder);
    expect(swap.copy(), "the folder was replaced").toBeDefined();
    expect(identityOf(folder), "the rerun wrote the folder again").not.toBe(swap.copy());
    expect(readFileSync(join(folder, "export.md"), "utf8")).toBe(body());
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

  it(
    "persists the round-1 export blob on code review-inputs in a fresh clone so a later body edit produces plan.diff",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      const { base, head } = codeCandidate(
        context,
        { "src/parser.ts": "one\n" },
        { "src/parser.ts": "two\n" },
      );
      const exportBlob = storedPlanPass(context, number, body(), false);
      const before = spawnSync("git", ["cat-file", "-e", exportBlob], {
        cwd: context.scratch,
        env: context.env,
      });
      expect(before.status).not.toBe(0);
      const instructions = baseInstructions(context, number, 1);
      const first = codeInputs(context, number, 1, { head, base }, instructions);
      expectSuccess(first, "first code review-inputs in fresh clone");
      expect(first.stdout).toContain(
        "plan diff: none (the plan copy is the export of plan-review round 1)\n",
      );
      const stored = spawnSync("git", ["cat-file", "-t", exportBlob], {
        cwd: context.scratch,
        env: context.env,
        encoding: "utf8",
      });
      expect(stored.status, stored.stderr).toBe(0);
      expect(stored.stdout.trim()).toBe("blob");
      context.updateIssue(number, (entry) => {
        entry.body = resultsEdit(entry.body);
      });
      const second = codeInputs(context, number, 1, { head, base }, instructions);
      expectSuccess(second, "second code review-inputs after plan body edit");
      const folder = inputsFolder(second);
      expect(second.stdout).toContain(
        `plan diff ${folder}/plan.diff (2 lines, from plan-review round 1 blob ${exportBlob})\n`,
      );
      const diff = readFileSync(join(folder, "plan.diff"), "utf8");
      expect(diff).toContain("-Not run.");
      expect(diff).toContain("+Rows pass.");
    },
    SPAWN_TIMEOUT_MS,
  );

  it.each([
    { label: "plan equal round", kind: "plan" as const, posted: [2], requested: 2, highest: 2 },
    {
      label: "plan regressed round",
      kind: "plan" as const,
      posted: [1, 4],
      requested: 2,
      highest: 4,
    },
    { label: "code equal round", kind: "code" as const, posted: [2], requested: 2, highest: 2 },
    {
      label: "code regressed round",
      kind: "code" as const,
      posted: [1, 4],
      requested: 2,
      highest: 4,
    },
  ])(
    "refuses already-posted or regressed rounds without writing inputs or refs: $label",
    ({ kind, posted, requested, highest }) => {
      const context = planCliContext();
      const number = context.stubPlan();
      const blob = blobId(context, body());
      const commits =
        kind === "code"
          ? codeCandidate(context, { "src/a.ts": "a\n" }, { "src/a.ts": "b\n" })
          : undefined;
      for (const round of posted) {
        if (kind === "plan") context.addIssueComment(number, planRoundComment(round, blob));
        else if (commits !== undefined)
          context.addIssueComment(number, codeRoundComment(round, commits.head, commits.base));
      }
      const id = context.issue(number).comments?.at(-1)?.id;
      const result =
        kind === "plan"
          ? reviewInputs(context, number, "plan", requested)
          : codeInputs(
              context,
              number,
              requested,
              commits ?? { head: "", base: "" },
              baseInstructions(context, number, requested),
            );
      refuse(
        result,
        `${REFUSED}plan #${number} already holds ${kind}-review round ${highest} as comment ${id}; use round ${highest + 1}`,
      );
      expect(inputsFolders(context)).toEqual([]);
      expect(context.git("for-each-ref", "refs/docks-review")).toBe("");
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses a regressed round citing the highest posted round even when a lower round was posted later",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      const blob = blobId(context, body());
      context.addIssueComment(number, planRoundComment(9, blob));
      const highestId = context.issue(number).comments?.at(-1)?.id;
      context.addIssueComment(number, planRoundComment(2, blob));
      refuse(
        reviewInputs(context, number, "plan", 4),
        `${REFUSED}plan #${number} already holds plan-review round 9 as comment ${highestId}; use round 10`,
      );
      expect(inputsFolders(context)).toEqual([]);
      expect(context.git("for-each-ref", "refs/docks-review")).toBe("");
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "breaks ties on the highest posted round in favor of the latest trusted comment",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      const blob = blobId(context, body());
      context.addIssueComment(number, planRoundComment(4, blob));
      const firstId = context.issue(number).comments?.at(-1)?.id;
      context.addIssueComment(number, planRoundComment(4, blob));
      const latestId = context.issue(number).comments?.at(-1)?.id;
      expect(latestId).not.toBe(firstId);
      refuse(
        reviewInputs(context, number, "plan", 4),
        `${REFUSED}plan #${number} already holds plan-review round 4 as comment ${latestId}; use round 5`,
      );
      expect(inputsFolders(context)).toEqual([]);
      expect(context.git("for-each-ref", "refs/docks-review")).toBe("");
    },
    SPAWN_TIMEOUT_MS,
  );

  it.each([
    { label: "plan round with different author", kind: "plan" as const, mode: "author" as const },
    {
      label: "plan round with multiple assignees",
      kind: "plan" as const,
      mode: "assignees" as const,
    },
    { label: "code round with different author", kind: "code" as const, mode: "author" as const },
    {
      label: "code round with multiple assignees",
      kind: "code" as const,
      mode: "assignees" as const,
    },
  ])(
    "ignores untrusted comments at round >= k: $label",
    ({ kind, mode }) => {
      const context = planCliContext();
      const number = context.stubPlan();
      const author = mode === "author" ? "someone-else" : "plan-agent";
      if (mode === "assignees")
        context.updateIssue(number, (entry) => {
          entry.assignees = ["plan-agent", "someone-else"];
        });
      if (kind === "plan") {
        context.addIssueComment(number, planRoundComment(3, blobId(context, body())), author);
        const result = reviewInputs(context, number, "plan", 2);
        expectSuccess(result, "plan review-inputs");
        expect(result.stdout).toContain("loops: plan none; code none\n");
      } else {
        const { base, head } = codeCandidate(context, { "src/a.ts": "a\n" }, { "src/a.ts": "b\n" });
        context.addIssueComment(number, codeRoundComment(3, head, base), author);
        const result = codeInputs(
          context,
          number,
          2,
          { head, base },
          baseInstructions(context, number, 2),
        );
        expectSuccess(result, "code review-inputs");
        expect(result.stdout).toContain("loops: plan none; code none\n");
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "prints accurate loops lines on both plan and code runs",
    () => {
      const context = planCliContext();
      const number = context.stubPlan();
      const blob = blobId(context, body());
      const { base, head } = codeCandidate(context, { "src/a.ts": "a\n" }, { "src/a.ts": "b\n" });
      context.addIssueComment(
        number,
        `### Plan review round 1\n\nplan-review: pass\n\nReviewed export: plan-review round 1 blob ${blob}\n`,
      );
      context.addIssueComment(
        number,
        "#### Manager response to round 1\n\nPlan pass: item 1, round 1\n",
      );
      context.addIssueComment(number, codeRoundComment(1, head, base));
      const expectedLoops =
        "loops: plan complete, round 1 of 8 in loop 1; code round 1 of 6 in loop 1\n";
      const planResult = reviewInputs(context, number, "plan", 2);
      expectSuccess(planResult, "plan review-inputs");
      expect(planResult.stdout).toContain(expectedLoops);
      const codeResult = codeInputs(
        context,
        number,
        2,
        { head, base },
        baseInstructions(context, number, 2),
      );
      expectSuccess(codeResult, "code review-inputs");
      expect(codeResult.stdout).toContain(expectedLoops);
    },
    SPAWN_TIMEOUT_MS,
  );

  it.each([
    {
      label: "trusted plan pass review after prior code round",
      expected: "yes",
      arrange: (
        context: PlanCliContext,
        number: number,
        blob: string,
        prev: string,
        base: string,
      ) => {
        context.addIssueComment(number, codeRoundComment(1, prev, base));
        context.addIssueComment(
          number,
          `### Plan review round 1\n\nplan-review: pass\n\nReviewed export: plan-review round 1 blob ${blob}\n`,
        );
      },
    },
    {
      label: "trusted Plan pass decision after prior code round",
      expected: "yes",
      arrange: (
        context: PlanCliContext,
        number: number,
        blob: string,
        prev: string,
        base: string,
      ) => {
        context.addIssueComment(
          number,
          `### Plan review round 1\n\nplan-review: pass\n\nReviewed export: plan-review round 1 blob ${blob}\n`,
        );
        context.addIssueComment(number, codeRoundComment(1, prev, base));
        context.addIssueComment(
          number,
          "#### Manager response to round 1\n\nPlan pass: item 1, round 1\n",
        );
      },
    },
    {
      label: "older plan pass before prior code round",
      expected: "no",
      arrange: (
        context: PlanCliContext,
        number: number,
        blob: string,
        prev: string,
        base: string,
      ) => {
        context.addIssueComment(
          number,
          `### Plan review round 1\n\nplan-review: pass\n\nReviewed export: plan-review round 1 blob ${blob}\n`,
        );
        context.addIssueComment(
          number,
          "#### Manager response to round 1\n\nPlan pass: item 1, round 1\n",
        );
        context.addIssueComment(number, codeRoundComment(1, prev, base));
      },
    },
    {
      label: "absent plan pass",
      expected: "no",
      arrange: (
        context: PlanCliContext,
        number: number,
        _blob: string,
        prev: string,
        base: string,
      ) => {
        context.addIssueComment(number, codeRoundComment(1, prev, base));
      },
    },
    {
      label: "plan repair review after prior code round",
      expected: "no",
      arrange: (
        context: PlanCliContext,
        number: number,
        blob: string,
        prev: string,
        base: string,
      ) => {
        context.addIssueComment(
          number,
          `### Plan review round 1\n\nplan-review: pass\n\nReviewed export: plan-review round 1 blob ${blob}\n`,
        );
        context.addIssueComment(number, codeRoundComment(1, prev, base));
        context.addIssueComment(number, planRoundComment(2, blob));
      },
    },
    {
      label: "untrusted plan pass review after prior code round",
      expected: "no",
      arrange: (
        context: PlanCliContext,
        number: number,
        blob: string,
        prev: string,
        base: string,
      ) => {
        context.addIssueComment(number, codeRoundComment(1, prev, base));
        context.addIssueComment(
          number,
          `### Plan review round 1\n\nplan-review: pass\n\nReviewed export: plan-review round 1 blob ${blob}\n`,
          "someone-else",
        );
      },
    },
    {
      label: "untrusted Plan pass decision after prior code round",
      expected: "no",
      arrange: (
        context: PlanCliContext,
        number: number,
        blob: string,
        prev: string,
        base: string,
      ) => {
        context.addIssueComment(
          number,
          `### Plan review round 1\n\nplan-review: pass\n\nReviewed export: plan-review round 1 blob ${blob}\n`,
        );
        context.addIssueComment(number, codeRoundComment(1, prev, base));
        context.addIssueComment(
          number,
          "#### Manager response to round 1\n\nPlan pass: item 1, round 1\n",
          "someone-else",
        );
      },
    },
    {
      label: "trusted Landing decision after prior code round",
      expected: "no",
      arrange: (
        context: PlanCliContext,
        number: number,
        _blob: string,
        prev: string,
        base: string,
      ) => {
        context.addIssueComment(number, codeRoundComment(1, prev, base));
        context.addIssueComment(
          number,
          `#### Manager response to round 1\n\nLanding: Code pass item 1, reviewed head ${prev}\n`,
        );
      },
    },
  ])(
    "reports plan pass newer in delta facts: $label",
    ({ expected, arrange }) => {
      const context = planCliContext();
      const number = context.stubPlan();
      const blob = blobId(context, body());
      const { base, head: prev } = codeCandidate(
        context,
        { "src/parser.ts": "one\n" },
        { "src/parser.ts": "two\n" },
      );
      const head = commitFiles(context, { "src/parser.ts": "three\n" }, "repair");
      arrange(context, number, blob, prev, base);
      const result = codeInputs(
        context,
        number,
        2,
        { head, base, prev },
        baseInstructions(context, number, 2),
      );
      expectSuccess(result, "code review-inputs");
      expect(result.stdout).toContain(
        `delta facts: half no, base tip same, plan pass newer ${expected}\n`,
      );
    },
    SPAWN_TIMEOUT_MS,
  );
});
