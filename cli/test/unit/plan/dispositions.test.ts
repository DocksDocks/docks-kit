import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { delimiter as PATH_DELIMITER, join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

import { parseOptions, readFlags, ROUND_NUMBER } from "../../../src/plan/args";
import {
  checkCodeRoundComment,
  checkPlanReceipt,
  completesPlanPass,
  passRecord,
  planRoundReceipt,
  strictPlan,
  verifiedReceipts,
  type PassExport,
} from "../../../src/plan/dispositions";
import { RECORD_FLAGS } from "../../../src/plan/recordComment";
import {
  receiptCandidate,
  type CommentSource,
  type ReceiptCandidate,
  type ReviewKind,
} from "../../../src/plan/reviews";
import { PlanRefusal, type IssueComment } from "../../../src/plan/types";
import { ULTRA_LINE, post, postUltra, withGoal } from "../../lib/plan/grantFixtures";
import {
  GH_STUB_DIR,
  PLAN_CLI_HOST_SUPPORTED,
  REVIEW_TARGET,
  type PlanCliContext,
  type PlanResult,
  planCliContext,
  refuse,
} from "../../lib/plan/harness";
import { SPAWN_TIMEOUT_MS } from "../../lib/spawnTimeout";

// `docks-kit plan dispositions` (contract, Disposition gate). Each case runs the CLI on a scratch repository, the
// fake gh state, a reviewed export, and a results file. The helper starts no row command, so no case does either.

const GOAL = "Fix the parser, and close #41.";
const INVENTORY = [
  "### Finding inventory",
  "",
  "Run `git status` to see the findings of #41.",
  "",
  "- `#41-1` The parser keeps the case of a record.",
  "- `#41-2` The parser keeps the order of the records.",
  "- `#41-3` The parser keeps the comments.",
];
const DISPOSITIONS = [
  "### Dispositions",
  "",
  "- `#41-1` fixed: pass_a",
  "- `#41-2` fixed: pass_a, pass_b",
  "- `#41-3` rejected: D2",
  "- `#41/extra` rejected: D3",
];
const RESEARCH = [
  "The parser loses mixed-case records.",
  "",
  ...INVENTORY,
  "",
  ...DISPOSITIONS,
].join("\n");
const STEPS = [
  "| 1 | fix_parser | Fix the parser | src/parser.mjs | - | local | planned | `pass_a` and `pass_b` pass |",
  "| 2 | check_comments | Check the comments | - | 1 | local | planned | `fail_c` fails |",
];
// The command of `pass_a` creates a file, so a case can check that the helper runs no row. The command of `pass_b`
// holds an em dash and two spaces, which the helper must list as the export holds them.
const SIDE_EFFECT = "pass-a-ran";
const PASS_B_COMMAND = "echo 'a—b  c'";
const ROWS = [
  `| pass_a | \`touch ${SIDE_EFFECT}\` | Exit 0 |`,
  `| pass_b | \`${PASS_B_COMMAND}\` | Prints \`a—b  c\` |`,
  "| fail_c | `false` | Exit 1 |",
];
// The gate row form of the contract, exactly so: a wrapper that checks its inputs, then the call of the installed
// `docks-kit` or, only in the checkout of docks-kit itself, `./docks-kit`.
const gateCommand = (number: number, launcher = "docks-kit"): string =>
  `(: "\${R:?reviewed head}" "\${S:?export blob}" "\${K:?code round}"; D=$(git rev-parse --git-path docks-review) && ${launcher} plan dispositions ${number} --export "$D/plan-${number}-reviewed.md" --head "$R" --export-blob "$S" --round "$K" --results "$D/dispositions-${number}-results.txt")`;
const gateRow = (number: number, launcher?: string): string =>
  `| gate | \`${gateCommand(number, launcher)}\` | Exit 0 |`;
// A blob ID of the SHA-1 object format of the scratch repositories that names no export.
const OTHER_DIGEST = "0".repeat(40);
const OTHER_HEAD = "1".repeat(40);
const RUN_INSTRUCTION =
  "run these rows with the Bash tool and write the results file: the header line, then one <row> <status> line per row";

interface PlanParts {
  readonly goal: string;
  readonly research: string;
  readonly steps: ReadonlyArray<string>;
  readonly acceptance: ReadonlyArray<string>;
  readonly verification: string;
}

// A gated plan as a raw issue body, which the fake gh stores as given: Goal, the finding inventory and the
// Dispositions list in Research, the steps, and Acceptance with the gate row.
function planText(number: number, parts: Partial<PlanParts> = {}): string {
  const {
    goal = GOAL,
    research = RESEARCH,
    steps = STEPS,
    acceptance = [...ROWS, gateRow(number)],
    verification = "Not run.",
  } = parts;
  return [
    "<!-- plan-contract: v5 -->",
    "",
    "## Goal",
    "",
    goal,
    "",
    "Mode: plan-and-implement",
    "",
    "## Research",
    "",
    research,
    "",
    "## Steps",
    "",
    "| # | Id | Task | Files | Depends | Effect | Status | Done when |",
    "|---:|---|---|---|---|---|---|---|",
    ...steps,
    "",
    "## Acceptance",
    "",
    "| ID | Command | Expected |",
    "|---|---|---|",
    ...acceptance,
    "",
    "## Do not touch",
    "",
    "Release tooling.",
    "",
    "## Open questions",
    "",
    "None.",
    "",
    "## Verification Results",
    "",
    verification,
    "",
  ].join("\n");
}

const planReview = (digest: string, round = 1): string =>
  [
    `### Plan review round ${round}`,
    "",
    "Plan-review: pass",
    "",
    "None.",
    "",
    `Reviewed export: plan-review round ${round} blob ${digest}`,
  ].join("\n");
const planPassLine = (round = 1): string => `Plan pass: item 1, round ${round}`;
const planResponse = (round = 1): string =>
  `#### Manager response to round ${round}\n\n${planPassLine(round)}`;
// The verdicts of a code-review round comment.
type CodeVerdict = "pass" | "fixes-required" | "blocked";
// A code review round comment with the `Reviewed head:` footer of the contract's Code-review rounds, `pass` unless
// `verdict` says otherwise.
const codeReview = (
  head: string,
  round = 1,
  findings = "None.",
  verdict: CodeVerdict = "pass",
): string =>
  `### Code review round ${round}\n\nCode-review: ${verdict}\n\n${findings}\n\nReviewed head: ${head} base tip ${head}`;
// The one open LOW finding of a code pass that files a follow-up issue (contract, Code pass item 4).
const LOW_FINDING =
  "- [LOW] Maintainability - src/parser.mjs:1 - The parser could name its constant.";
// The landing line of a code pass; a string item keeps its digits as written, such as `04`.
const landingLine = (head: string, item: number | string = 1): string =>
  `Landing: Code pass item ${item}, reviewed head ${head}`;
const codeResponse = (head: string, item = 1): string =>
  `#### Manager response to round 1\n\n${landingLine(head, item)}`;
const REOPENED = ["Reopened: none (#41-3)", "Reopened: none (#41/extra)"];
const codeRecord = (
  head: string,
  digest: string,
  reopened: ReadonlyArray<string> = REOPENED,
  item: number | string = 1,
): string => [landingLine(head, item), `Reviewed plan: blob ${digest}`, ...reopened].join("\n");

// A function entry gets the comment IDs that the thread posted before it, such as the ID that a receipt names.
type Entry =
  | string
  | { readonly text: string; readonly author: string }
  | ((posted: ReadonlyArray<string>) => string);

interface Values {
  readonly S: string;
  readonly R: string;
}

// The comments of a plan whose plan pass and code pass completed: the review rounds, their pass responses, and their
// record comments.
const passedThread = ({ S, R }: Values): Array<Entry> => [
  planReview(S),
  planResponse(),
  planPassLine(),
  codeReview(R),
  codeResponse(R),
  codeRecord(R, S),
];

const FOLLOW_UP = "Follow-up issue: https://github.com/DocksDocks/fixture/issues/50";

// The ID that a receipt names, from the IDs posted before it and the position of the pass response that it binds.
type Bind = (posted: ReadonlyArray<string>, response: number) => string;
const ownResponse: Bind = (posted, response) => posted[response];

// The code filing of a pass that lands under Code pass item 4 in `round`: the review with one open LOW finding, the
// pending response (contract, Follow-up issues item 1), the receipt that names it, and the record, which names the same
// URL. `response` is the position of the pending response in the posted thread, which `bind` turns into an ID.
const codeFiling = (
  { S, R }: Values,
  round: number,
  response: number,
  bind: Bind = ownResponse,
): Array<Entry> => [
  codeReview(R, round, LOW_FINDING),
  `#### Manager response to round ${round}\n\n${landingLine(R, 4)}\n\nFollow-up issue: pending\n\nThe open finding stays LOW.`,
  (posted) => `${FOLLOW_UP}\nFor: ${bind(posted, response)}`,
  `${codeRecord(R, S, REOPENED, 4)}\n${FOLLOW_UP}`,
];

// A plan pass of item 3 and a code pass of item 4, each in round 3, the round this fixture chooses; a plan pass files a
// follow-up issue only from round 3, and a code pass files in any round. The pass response starts with the pending
// header (contract, Follow-up issues item 1), the receipt that names the ID of that response follows, and the record,
// which names the same URL, comes last. `bind` gives the ID that a receipt names; entry 1 is the plan response and
// entry 5 is the code response. The gate runs with `--round 3`.
const filingThread = ({ S, R }: Values, bind: Bind = ownResponse): Array<Entry> => [
  [
    "### Plan review round 3",
    "",
    "Plan-review: pass",
    "",
    "- [LOW] goal_fit - Step 2 could name its test file.",
    "",
    `Reviewed export: plan-review round 3 blob ${S}`,
    "",
    "#### Manager response to round 2",
    "",
    "Fixed the findings of round 2.",
  ].join("\n"),
  "#### Manager response to round 3\n\nPlan pass: item 3, round 3\n\nFollow-up issue: pending\n\nThe open finding stays LOW.",
  (posted) => `${FOLLOW_UP}\nFor: ${bind(posted, 1)}`,
  `Plan pass: item 3, round 3\n${FOLLOW_UP}`,
  ...codeFiling({ S, R }, 3, 5, bind),
];

const ROUND_3 = { round: "3" };

// The default plan pass, then a code review of `round` with `response` and `record`.
const codeRound = (
  { S, R }: Values,
  response: string,
  round = 3,
  record = `${codeRecord(R, S, REOPENED, 4)}\n${FOLLOW_UP}`,
): Array<Entry> => [
  ...passedThread({ S, R }).slice(0, 3),
  codeReview(R, round, LOW_FINDING),
  response,
  record,
];

interface GateOptions {
  /** A plan created before, such as a child plan; the default creates the plan. */
  readonly number?: number;
  readonly text?: (number: number) => string;
  /** The live body from the reviewed export. */
  readonly live?: (text: string) => string;
  readonly thread?: (values: Values) => ReadonlyArray<Entry>;
}

interface Gate extends Values {
  readonly context: PlanCliContext;
  readonly number: number;
  readonly exportFile: string;
  readonly resultsFile: string;
  readonly header: string;
  /** The IDs of the thread comments, in thread order. */
  readonly posted: ReadonlyArray<string>;
}

const commit = (context: PlanCliContext): string => {
  context.git("commit", "--quiet", "--allow-empty", "-m", "next");
  return context.git("rev-parse", "HEAD");
};

// A gated plan at HEAD: the reviewed export in the review folder, the live body, and the comments of `thread`.
function gate(context: PlanCliContext, options: GateOptions = {}): Gate {
  const R = context.git("rev-parse", "HEAD");
  const number = options.number ?? context.createPlan("gated plan");
  const text = (options.text ?? ((n: number) => planText(n)))(number);
  context.updateIssue(number, (entry) => {
    entry.body = (options.live ?? ((value: string) => value))(text);
  });
  const folder = join(context.scratch, ".git", "docks-review");
  mkdirSync(folder, { recursive: true });
  const exportFile = join(folder, `plan-${number}-reviewed.md`);
  writeFileSync(exportFile, text);
  // The Git blob ID of the export bytes, as `git hash-object --no-filters` gives it in a SHA-1 repository.
  const bytes = Buffer.from(text, "utf8");
  const S = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
  const posted: Array<string> = [];
  for (const entry of (options.thread ?? passedThread)({ S, R })) {
    if (typeof entry === "string") posted.push(post(context, number, entry));
    else if (typeof entry === "function") posted.push(post(context, number, entry(posted)));
    else posted.push(post(context, number, entry.text, entry.author));
  }
  return {
    context,
    number,
    exportFile,
    resultsFile: join(folder, `dispositions-${number}-results.txt`),
    header: `results for plan #${number} head ${R} export ${S} code round 1`,
    S,
    R,
    posted,
  };
}

interface Overrides {
  readonly head?: string;
  readonly digest?: string;
  readonly round?: string;
  /** The working folder of the run; the default is the scratch repository root. */
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  /** The child deadline, after which the run gets SIGKILL. */
  readonly deadlineMs?: number;
}

function dispositions(g: Gate, mode: ReadonlyArray<string>, overrides: Overrides = {}): PlanResult {
  return g.context.runWithEnv(
    { cwd: overrides.cwd, env: overrides.env, deadlineMs: overrides.deadlineMs },
    "dispositions",
    String(g.number),
    "--export",
    g.exportFile,
    "--head",
    overrides.head ?? g.R,
    "--export-blob",
    overrides.digest ?? g.S,
    "--round",
    overrides.round ?? "1",
    ...mode,
  );
}

const list = (g: Gate, overrides?: Overrides): PlanResult => dispositions(g, ["--list"], overrides);

function results(
  g: Gate,
  lines: ReadonlyArray<string> = ["pass_a 0", "pass_b 0"],
  header = g.header,
): PlanResult {
  writeFileSync(g.resultsFile, [header, ...lines, ""].join("\n"));
  return dispositions(g, ["--results", g.resultsFile]);
}

// An input refusal prints its reason and no row.
function refused(result: PlanResult, reason: string): void {
  refuse(result, `dispositions: refused: ${reason}`);
  expect(result.stdout).not.toMatch(/^row /m);
}

function listed(result: PlanResult): void {
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toMatch(new RegExp(`^row pass_a: touch ${SIDE_EFFECT}$`, "m"));
}

function passed(result: PlanResult, total = 4): void {
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toMatch(
    new RegExp(`^dispositions: ${total} of ${total} IDs and parts fixed or rejected$`, "m"),
  );
}

// The default thread with the entry at `index` replaced by `entry`.
const replaced =
  (index: number, entry: Entry) =>
  (values: Values): Array<Entry> =>
    passedThread(values).map((old, position) => (position === index ? entry : old));

// The default thread with the code pass response and record comments of `build`.
const codePass =
  (build: (values: Values) => ReadonlyArray<Entry>) =>
  (values: Values): Array<Entry> => [...passedThread(values).slice(0, 4), ...build(values)];

const PLAN_REVIEW = 0;
const PLAN_RESPONSE = 1;

/** A checkout proof case: its own context, its setup, and every assertion on it. */
interface CheckoutRefusal {
  readonly label: string;
  readonly prove: () => void;
}

// One row per context, so that each fixture gets its own deadline (`spawnTimeout.ts`).
const CHECKOUT_REFUSALS: ReadonlyArray<CheckoutRefusal> = [
  {
    label: "an untracked file",
    prove: () => {
      const context = planCliContext();
      const g = gate(context);
      writeFileSync(join(context.scratch, "stray.txt"), "stray\n");
      refused(list(g), `the checkout differs from ${g.R}: stray.txt`);
      // A control character of a path is printed escaped.
      context.git("clean", "--quiet", "-f");
      writeFileSync(join(context.scratch, "stray\x1b[31m.txt"), "stray\n");
      refused(list(g), `the checkout differs from ${g.R}: stray\\x1b[31m.txt`);
    },
  },
  {
    label: "a gitlink",
    prove: () => {
      // A checkout whose reviewed commit tree holds a gitlink refuses, because the gate supports no submodule; the path
      // prints escaped.
      const nested = planCliContext();
      const parent = nested.git("rev-parse", "HEAD");
      nested.git("update-index", "--add", "--cacheinfo", `160000,${parent},sub\x1b[31m`);
      nested.git("commit", "--quiet", "-m", "add a gitlink");
      const withSubmodule = gate(nested);
      refused(
        list(withSubmodule),
        "the checkout holds the submodule sub\\x1b[31m; the disposition gate supports no submodule",
      );
    },
  },
  {
    label: "an assume-unchanged path",
    prove: () => {
      // A path that the index marks assume-unchanged refuses, because the content proof reads no flag of the index.
      const flagged = planCliContext();
      writeFileSync(join(flagged.scratch, "tracked.txt"), "one\n");
      flagged.git("add", "tracked.txt");
      flagged.git("commit", "--quiet", "-m", "tracked");
      const withFlag = gate(flagged);
      flagged.git("update-index", "--assume-unchanged", "tracked.txt");
      writeFileSync(join(flagged.scratch, "tracked.txt"), "two\n");
      expect(flagged.git("status", "--porcelain=v1"), "the flag hides the change").toBe("");
      refused(list(withFlag), `the checkout differs from ${withFlag.R}: tracked.txt`);
      // The proof covers the whole work tree: from a child folder with the edited file outside it, and with an
      // inherited literal pathspec mode.
      mkdirSync(join(flagged.scratch, "child"));
      for (const overrides of [
        { cwd: join(flagged.scratch, "child") },
        { env: { GIT_LITERAL_PATHSPECS: "1" } },
      ])
        refused(list(withFlag, overrides), `the checkout differs from ${withFlag.R}: tracked.txt`);
    },
  },
  {
    label: "a replacement object",
    prove: () => {
      // A replacement object for the reviewed head cannot make a change look clean.
      const swapped = planCliContext();
      writeFileSync(join(swapped.scratch, "tracked.txt"), "one\n");
      swapped.git("add", "tracked.txt");
      swapped.git("commit", "--quiet", "-m", "tracked");
      const withReplacement = gate(swapped);
      writeFileSync(join(swapped.scratch, "tracked.txt"), "two\n");
      swapped.git("add", "tracked.txt");
      const tree = swapped.git("write-tree");
      const other = swapped.git("commit-tree", tree, "-p", withReplacement.R, "-m", "other");
      swapped.git("replace", withReplacement.R, other);
      expect(swapped.git("status", "--porcelain=v1"), "the replacement hides the change").toBe("");
      refused(list(withReplacement), `the index differs from ${withReplacement.R}: tracked.txt`);
    },
  },
  {
    label: "a filesystem monitor",
    prove: () => {
      // A filesystem monitor that reports no change cannot hide a tracked edit, because the scan reads the files.
      const monitored = planCliContext();
      writeFileSync(join(monitored.scratch, "tracked.txt"), "one\n");
      monitored.git("add", "tracked.txt");
      monitored.git("commit", "--quiet", "-m", "tracked");
      const withMonitor = gate(monitored);
      // Git runs the monitor through a shell in the work tree root, so a fixed relative path holds no scratch path
      // character that the shell would split or unquote.
      // The monitor leaves a marker when it runs; the gate must not recreate it.
      writeFileSync(
        join(monitored.scratch, ".git", "fsmonitor-hook"),
        "#!/bin/sh\ntouch .git/fsmonitor-ran\nprintf 'token\\0'\n",
        {
          mode: 0o755,
        },
      );
      monitored.git("config", "core.fsmonitor", ".git/fsmonitor-hook");
      monitored.git("status", "--porcelain=v1");
      monitored.git("status", "--porcelain=v1");
      writeFileSync(join(monitored.scratch, "tracked.txt"), "two\n");
      expect(monitored.git("status", "--porcelain=v1"), "the monitor hides the change").toBe("");
      const monitorMarker = join(monitored.scratch, ".git", "fsmonitor-ran");
      expect(existsSync(monitorMarker), "the control calls run the monitor").toBe(true);
      unlinkSync(monitorMarker);
      refused(list(withMonitor), `the checkout differs from ${withMonitor.R}: tracked.txt`);
      expect(existsSync(monitorMarker), "the gate runs no monitor").toBe(false);
    },
  },
  {
    label: "a change after the first 64 KiB read",
    prove: () => {
      // A clean file larger than one 64 KiB read passes; a change after the first read refuses.
      const chunked = planCliContext();
      const large = Buffer.alloc(70_000, "a");
      writeFileSync(join(chunked.scratch, "large.bin"), large);
      chunked.git("add", "large.bin");
      chunked.git("commit", "--quiet", "-m", "large");
      const withLarge = gate(chunked);
      listed(list(withLarge));
      large[69_999] = "b".charCodeAt(0);
      writeFileSync(join(chunked.scratch, "large.bin"), large);
      refused(list(withLarge), `the checkout differs from ${withLarge.R}: large.bin`);
    },
  },
  {
    label: "stat data that hides a change",
    prove: () => {
      // Under `core.trustctime=false`, a same-size edit that keeps an old modification time stays hidden from git
      // status, and under `core.fileMode=false` an executable-bit change does; the proof hashes each file again and
      // reads the executable bit.
      const stat = planCliContext();
      const old = new Date("2000-01-01T00:00:00Z");
      writeFileSync(join(stat.scratch, "tracked.txt"), "one\n");
      utimesSync(join(stat.scratch, "tracked.txt"), old, old);
      writeFileSync(join(stat.scratch, "tool.sh"), "#!/bin/sh\n");
      chmodSync(join(stat.scratch, "tool.sh"), 0o644);
      stat.git("add", "tracked.txt", "tool.sh");
      stat.git("commit", "--quiet", "-m", "tracked");
      const withStat = gate(stat);
      stat.git("config", "core.trustctime", "false");
      writeFileSync(join(stat.scratch, "tracked.txt"), "two\n");
      utimesSync(join(stat.scratch, "tracked.txt"), old, old);
      expect(stat.git("status", "--porcelain=v1"), "the stat data hides the change").toBe("");
      refused(list(withStat), `the checkout differs from ${withStat.R}: tracked.txt`);
      writeFileSync(join(stat.scratch, "tracked.txt"), "one\n");
      stat.git("config", "core.fileMode", "false");
      chmodSync(join(stat.scratch, "tool.sh"), 0o755);
      expect(stat.git("status", "--porcelain=v1"), "the mode setting hides the change").toBe("");
      refused(list(withStat), `the checkout differs from ${withStat.R}: tool.sh`);
      // The same checkout passes once its content is the reviewed tree again.
      chmodSync(join(stat.scratch, "tool.sh"), 0o644);
      listed(list(withStat));
    },
  },
  {
    label: "a staged change",
    prove: () => {
      // A staged change whose work file holds the reviewed bytes again refuses, because the index must equal the tree.
      const staged = planCliContext();
      writeFileSync(join(staged.scratch, "tracked.txt"), "one\n");
      staged.git("add", "tracked.txt");
      staged.git("commit", "--quiet", "-m", "tracked");
      const withStaged = gate(staged);
      writeFileSync(join(staged.scratch, "tracked.txt"), "two\n");
      staged.git("add", "tracked.txt");
      writeFileSync(join(staged.scratch, "tracked.txt"), "one\n");
      refused(list(withStaged), `the index differs from ${withStaged.R}: tracked.txt`);
    },
  },
  {
    label: "a sparse checkout",
    prove: () => {
      // A sparse checkout, here with the reviewed file missing from the work tree, refuses before the scan.
      const sparse = planCliContext();
      writeFileSync(join(sparse.scratch, "tracked.txt"), "one\n");
      sparse.git("add", "tracked.txt");
      sparse.git("commit", "--quiet", "-m", "tracked");
      const withSparse = gate(sparse);
      sparse.git("sparse-checkout", "set", "--no-cone", "/nothing/");
      expect(existsSync(join(sparse.scratch, "tracked.txt")), "the sparse checkout").toBe(false);
      refused(
        list(withSparse),
        "the repository sets core.sparseCheckout; run the gate in a full checkout",
      );
    },
  },
  {
    label: "a link replaced by a file and a case-only rename",
    prove: () => {
      // Under `core.symlinks=false`, a regular file with the target text in place of a reviewed link refuses, and so
      // does a case-only rename under `core.ignoreCase=true` on a case-sensitive file system.
      const linked = planCliContext();
      writeFileSync(join(linked.scratch, "Readme.txt"), "one\n");
      symlinkSync("Readme.txt", join(linked.scratch, "link"));
      linked.git("add", "Readme.txt", "link");
      linked.git("commit", "--quiet", "-m", "linked");
      const withLink = gate(linked);
      linked.git("config", "core.symlinks", "false");
      unlinkSync(join(linked.scratch, "link"));
      writeFileSync(join(linked.scratch, "link"), "Readme.txt");
      refused(list(withLink), `the checkout differs from ${withLink.R}: link`);
      unlinkSync(join(linked.scratch, "link"));
      symlinkSync("Readme.txt", join(linked.scratch, "link"));
      listed(list(withLink));
      // A case-only rename refuses on a case-sensitive and on a case-insensitive file system: the rename goes through
      // an intermediate name, so the case changes on both, and either spelling may be the one that the gate names.
      const caseRename = (to: string): void => {
        const from = ["Readme.txt", "README.txt"].find((name) =>
          readdirSync(linked.scratch).includes(name),
        );
        renameSync(join(linked.scratch, from ?? ""), join(linked.scratch, "renaming.txt"));
        renameSync(join(linked.scratch, "renaming.txt"), join(linked.scratch, to));
      };
      const renamed = (): void => {
        const result = list(withLink);
        expect(result.status, result.stderr).toBe(1);
        expect([
          `dispositions: refused: the checkout differs from ${withLink.R}: Readme.txt\n`,
          `dispositions: refused: the checkout differs from ${withLink.R}: README.txt\n`,
        ]).toContain(result.stderr);
      };
      linked.git("config", "core.ignoreCase", "true");
      caseRename("README.txt");
      renamed();
      // The names come from the folder itself, so an ignore rule that hides the new spelling hides no rename.
      caseRename("Readme.txt");
      listed(list(withLink));
      writeFileSync(join(linked.scratch, ".git", "info", "exclude"), "README.txt\n", { flag: "a" });
      caseRename("README.txt");
      renamed();
    },
  },
  {
    label: "a clean filter",
    prove: () => {
      // A clean filter that would give the reviewed blob for other bytes does not run: the bytes refuse, and the
      // marker that the filter would create stays absent.
      const filtered = planCliContext();
      writeFileSync(join(filtered.scratch, "tracked.txt"), "one\n");
      filtered.git("add", "tracked.txt");
      filtered.git("commit", "--quiet", "-m", "tracked");
      const withFilter = gate(filtered);
      // The filter would run through a shell in the work tree root, so its marker path is fixed and relative.
      const marker = join(filtered.scratch, ".git", "filter-ran");
      filtered.git("config", "filter.lower.clean", "touch .git/filter-ran && tr A-Z a-z");
      writeFileSync(join(filtered.scratch, ".git", "info", "attributes"), "*.txt filter=lower\n");
      writeFileSync(join(filtered.scratch, "tracked.txt"), "ONE\n");
      refused(list(withFilter), `the checkout differs from ${withFilter.R}: tracked.txt`);
      expect(existsSync(marker), "the gate runs no filter").toBe(false);
    },
  },
  {
    label: "a partial clone",
    prove: () => {
      // A partial clone fetches no missing object: the missing tree of the reviewed head fails the tree read, and the
      // `ext::` transport that a fetch would start never runs.
      const partial = planCliContext();
      mkdirSync(join(partial.scratch, "sub"));
      writeFileSync(join(partial.scratch, "sub", "tracked.txt"), "one\n");
      partial.git("add", "sub/tracked.txt");
      partial.git("commit", "--quiet", "-m", "tracked");
      const withPartial = gate(partial);
      const missing = partial.git("rev-parse", "HEAD:sub");
      unlinkSync(join(partial.scratch, ".git", "objects", missing.slice(0, 2), missing.slice(2)));
      // `ext::` starts its command with no shell and reads `% ` as a space and `%%` as `%` in an argument.
      const fetched = join(partial.scratch, ".git", "fetched");
      partial.git(
        "config",
        "remote.origin.url",
        `ext::touch ${fetched.replaceAll("%", "%%").replaceAll(" ", "% ")}`,
      );
      partial.git("config", "remote.origin.promisor", "true");
      partial.git("config", "extensions.partialClone", "origin");
      partial.git("config", "protocol.ext.allow", "always");
      refused(
        list(withPartial),
        `git ls-tree -r -z --full-tree ${withPartial.R} failed: error: Could not read ${missing}`,
      );
      expect(existsSync(fetched), "the gate fetches no object").toBe(false);
    },
  },
  {
    label: "a split or intent-to-add index",
    prove: () => {
      // The index file is read before git opens it: a split index and an intent-to-add entry refuse, and an index of
      // version 4 is read.
      const indexed = planCliContext();
      const withIndex = gate(indexed);
      indexed.git("update-index", "--split-index");
      // The refusal leaves the shared index file as it was: the gate refuses before git reads the index.
      const shared = readdirSync(join(indexed.scratch, ".git")).filter((name) =>
        name.startsWith("sharedindex."),
      );
      expect(shared).toHaveLength(1);
      const sharedFile = join(indexed.scratch, ".git", shared[0]);
      const known = new Date("2001-01-01T00:00:00Z");
      utimesSync(sharedFile, known, known);
      refused(list(withIndex), "the index is a split index; run the gate without it");
      expect(statSync(sharedFile).mtimeMs).toBe(known.getTime());
      indexed.git("update-index", "--no-split-index");
      indexed.git("update-index", "--index-version", "4");
      listed(list(withIndex));
      writeFileSync(join(indexed.scratch, "added.txt"), "");
      indexed.git("add", "-N", "added.txt");
      refused(list(withIndex), "the index holds an intent-to-add entry: added.txt");
      // A configured `core.splitIndex` key refuses on its own, also `false` with an index that is not split.
      indexed.git("reset", "--quiet", "added.txt");
      indexed.git("config", "core.splitIndex", "false");
      refused(
        list(withIndex),
        "the repository sets core.splitIndex; run the gate without a split index",
      );
    },
  },
];

const PURE_OWNER = "reviewer";
const PURE_BLOB = "a".repeat(40);
const PURE_HEAD = "b".repeat(40);
const PURE_VALUES: Values = { S: PURE_BLOB, R: PURE_HEAD };

const pureExport = (text = planText(1)): PassExport => ({
  plan: strictPlan(text, "the reviewed export"),
  blob: PURE_BLOB,
  closures: ["docksdocks/fixture#41"],
  nameWithOwner: "DocksDocks/fixture",
});

const DEFAULT_PURE_EXPORT = pureExport();

interface BuiltThread {
  readonly source: CommentSource;
  readonly posted: ReadonlyArray<string>;
}

function buildThread(entries: ReadonlyArray<Entry>): BuiltThread {
  const comments: Array<IssueComment> = [];
  const posted: Array<string> = [];
  for (const entry of entries) {
    const id = String(100 + comments.length + 1);
    const body =
      typeof entry === "string" ? entry : typeof entry === "function" ? entry(posted) : entry.text;
    const author = typeof entry === "object" ? entry.author : PURE_OWNER;
    posted.push(id);
    comments.push({
      fullDatabaseId: id,
      body,
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, comments.length)).toISOString(),
      author: { login: author },
    });
  }
  return { source: { assignees: [{ login: PURE_OWNER }], comments }, posted };
}

function expectPlanRefusal(fn: () => unknown, message: string): void {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(PlanRefusal);
  if (caught instanceof PlanRefusal) expect(caught.message).toBe(message);
}

const expectRefused = (fn: () => unknown, reason: string): void =>
  expectPlanRefusal(fn, `dispositions: refused: ${reason}`);

const expectOptionRefused = (fn: () => unknown, message: string): void =>
  expectPlanRefusal(fn, message);

const rebind = (posted: ReadonlyArray<string>, response: number): string =>
  posted[response === 5 ? 6 : response];

const receiptOf = (
  built: { readonly posted: ReadonlyArray<string> },
  at: number,
  phase = "plan",
): string => `the receipt ${built.posted[at]} after the pass response to ${phase} round 3`;

const OTHER_URL = FOLLOW_UP.replace("/50", "/51");
const DOTTED = "Follow-up issue: https://github.com/DocksDocks/../issues/50";
const PAGE = "Follow-up issue: https://github.com/DocksDocks/fixture";
const PORT = "Follow-up issue: https://github.com:99999/DocksDocks/fixture/issues/50";
const BARE = "Follow-up issue:";
const SPLIT_URL = FOLLOW_UP.replace("/fixture/", "/fix\rture/");

const responseTail =
  (tail: string, round = 3) =>
  (values: Values): Array<Entry> =>
    codeRound(
      values,
      `#### Manager response to round ${round}\n\n${landingLine(values.R, 4)}\n\n${tail}`,
      round,
    );

const secondReceipt =
  (text: (posted: ReadonlyArray<string>) => string) =>
  (values: Values): Array<Entry> =>
    filingThread(values, rebind).flatMap((entry, index): Array<Entry> =>
      index === 2 ? [entry, text] : [entry],
    );

const competingRecord =
  (text: string) =>
  (values: Values): Array<Entry> =>
    filingThread(values, rebind).flatMap((entry, index): Array<Entry> =>
      index === 3 ? [entry, text] : [entry],
    );

const filingWith =
  (index: number, entry: Entry) =>
  (values: Values): Array<Entry> =>
    filingThread(values).map((old, position) => (position === index ? entry : old));

interface PureRecordRefusal {
  readonly label: string;
  readonly phase: ReviewKind;
  readonly round: number;
  readonly entries: ReadonlyArray<Entry>;
  readonly reason: (built: BuiltThread) => string;
}

const RECORD_REFUSALS: ReadonlyArray<PureRecordRefusal> = [
  {
    label: "a code record without a response",
    phase: "code",
    round: 1,
    entries: codePass(({ S, R }) => [codeRecord(R, S)])(PURE_VALUES),
    reason: () => "code review round 1 has no single completion response",
  },
  {
    label: "two complete code responses",
    phase: "code",
    round: 1,
    entries: codePass(({ S, R }) => [codeResponse(R), codeResponse(R), codeRecord(R, S)])(
      PURE_VALUES,
    ),
    reason: () => "code review round 1 has no single completion response",
  },
  {
    label: "a plan record without a response",
    phase: "plan",
    round: 1,
    entries: passedThread(PURE_VALUES)
      .slice(0, 3)
      .filter((_, index) => index !== PLAN_RESPONSE),
    reason: () => "plan review round 1 has no single completion response",
  },
  {
    label: "a filing plan pass without its receipt",
    phase: "plan",
    round: 3,
    entries: filingThread(PURE_VALUES)
      .slice(0, 4)
      .filter((_, index) => index !== 2),
    reason: () =>
      "the pass response to plan round 3 files a follow-up issue, and no receipt names its URL",
  },
  {
    label: "a receipt bound to another response",
    phase: "code",
    round: 3,
    entries: filingThread(PURE_VALUES, (posted) => posted[1]),
    reason: (built) =>
      `${receiptOf(built, 6, "code")} is not exactly its Follow-up issue line and the line For: ${built.posted[5]}`,
  },
  {
    label: "a URL only in a fenced example",
    phase: "code",
    round: 3,
    entries: responseTail(`\`\`\`text\n${FOLLOW_UP}\n\`\`\``)(PURE_VALUES),
    reason: () =>
      "the pass response to code round 3 files a follow-up issue, and no receipt names its URL",
  },
  {
    label: "a URL in a pending response",
    phase: "code",
    round: 3,
    entries: responseTail(`Follow-up issue: pending\n\n${FOLLOW_UP}`)(PURE_VALUES),
    reason: () =>
      "the pass response to code round 3 files a follow-up issue, and no receipt names its URL",
  },
  {
    label: "a filing record without a Follow-up issue line",
    phase: "plan",
    round: 3,
    entries: filingWith(3, "Plan pass: item 3, round 3")(PURE_VALUES).slice(0, 4),
    reason: (built) =>
      `comment ${built.posted[3]} differs from the record at line 2, where the record reads ${FOLLOW_UP}`,
  },
  {
    label: "a filing record with another URL",
    phase: "code",
    round: 3,
    entries: filingWith(
      7,
      `${codeRecord(PURE_HEAD, PURE_BLOB, REOPENED, 4)}\n${OTHER_URL}`,
    )(PURE_VALUES),
    reason: (built) =>
      `comment ${built.posted[7]} differs from the record at line 5, where the record reads ${FOLLOW_UP}`,
  },
  {
    label: "a receipt with a bare CR",
    phase: "plan",
    round: 3,
    entries: filingWith(
      2,
      (posted) => `${FOLLOW_UP}\nFor: ${posted[1]}\r`,
    )(PURE_VALUES).slice(0, 4),
    reason: (built) => `${receiptOf(built, 2)} holds a line break other than LF or CRLF: line 2`,
  },
  {
    label: "a receipt-backed filing without the pending header",
    phase: "plan",
    round: 3,
    entries: filingWith(
      1,
      "#### Manager response to round 3\n\nPlan pass: item 3, round 3\n\nThe open finding stays LOW.",
    )(PURE_VALUES).slice(0, 4),
    reason: () =>
      "the pass response to plan round 3 does not start with the pending header (line 5)",
  },
  {
    label: "a Follow-up issue line in a record that files nothing",
    phase: "code",
    round: 1,
    entries: codePass(({ S, R }) => [codeResponse(R), `${codeRecord(R, S)}\n${FOLLOW_UP}`])(
      PURE_VALUES,
    ),
    reason: (built) =>
      `comment ${built.posted[5]} differs from the record at line 5, where the record ends`,
  },
  {
    label: "a pending line in a response that files nothing",
    phase: "code",
    round: 1,
    entries: codePass(({ S, R }) => [
      `${codeResponse(R)}\n\nFollow-up issue: pending`,
      codeRecord(R, S),
    ])(PURE_VALUES),
    reason: () =>
      "the code pass of round 1 files no follow-up issue, but it holds Follow-up issue: pending",
  },
  {
    label: "a receipt with a dot-segment URL",
    phase: "plan",
    round: 3,
    entries: filingWith(2, (posted) => `${DOTTED}\nFor: ${posted[1]}`)(PURE_VALUES).slice(0, 4),
    reason: (built) => `${receiptOf(built, 2)} holds ${DOTTED}, which names no issue URL`,
  },
  {
    label: "a second receipt with a repository URL",
    phase: "plan",
    round: 3,
    entries: secondReceipt((posted) => `${PAGE}\nFor: ${posted[1]}`)(PURE_VALUES).slice(0, 5),
    reason: (built) => `${receiptOf(built, 3)} holds ${PAGE}, which names no issue URL`,
  },
  {
    label: "an inline URL with a port out of range",
    phase: "code",
    round: 3,
    entries: responseTail(PORT)(PURE_VALUES),
    reason: () => `the pass response to code round 3 holds ${PORT}, which names no issue URL`,
  },
  {
    label: "a second inline URL that is no issue URL",
    phase: "code",
    round: 3,
    entries: responseTail(`${FOLLOW_UP}\n\n${PAGE}`)(PURE_VALUES),
    reason: () => `the pass response to code round 3 holds ${PAGE}, which names no issue URL`,
  },
  {
    label: "a record with a URL that is no issue URL",
    phase: "plan",
    round: 3,
    entries: filingWith(3, `Plan pass: item 3, round 3\n${PAGE}`)(PURE_VALUES).slice(0, 4),
    reason: (built) =>
      `comment ${built.posted[3]} differs from the record at line 2, where the record reads ${FOLLOW_UP}`,
  },
  {
    label: "a bare Follow-up issue line next to an inline URL",
    phase: "code",
    round: 3,
    entries: responseTail(`${FOLLOW_UP}\n\n${BARE}`)(PURE_VALUES),
    reason: () => `the pass response to code round 3 holds ${BARE}, which names no issue URL`,
  },
  {
    label: "a receipt with a bare Follow-up issue line",
    phase: "plan",
    round: 3,
    entries: filingWith(2, (posted) => `${BARE}\nFor: ${posted[1]}`)(PURE_VALUES).slice(0, 4),
    reason: (built) => `${receiptOf(built, 2)} holds ${BARE}, which names no issue URL`,
  },
  {
    label: "a receipt with a U+2028 in its URL",
    phase: "plan",
    round: 3,
    entries: filingWith(
      2,
      (posted) => `${FOLLOW_UP}\u2028x\nFor: ${posted[1]}`,
    )(PURE_VALUES).slice(0, 4),
    reason: (built) => `${receiptOf(built, 2)} holds a line break other than LF or CRLF: line 1`,
  },
  {
    label: "a competing record with a bare Follow-up issue line",
    phase: "plan",
    round: 3,
    entries: competingRecord(`Plan pass: item 3, round 3\n${BARE}`)(PURE_VALUES).slice(0, 5),
    reason: () => "plan review round 3 has two record candidates",
  },
  {
    label: "a second receipt with a third line",
    phase: "plan",
    round: 3,
    entries: secondReceipt((posted) => `${FOLLOW_UP}\nFor: ${posted[1]}\n${BARE}`)(
      PURE_VALUES,
    ).slice(0, 5),
    reason: (built) =>
      `${receiptOf(built, 3)} is not exactly its Follow-up issue line and the line For: ${built.posted[1]}`,
  },
  {
    label: "a second receipt whose URL a bare CR splits",
    phase: "plan",
    round: 3,
    entries: secondReceipt((posted) => `${SPLIT_URL}\nFor: ${posted[1]}`)(PURE_VALUES).slice(0, 5),
    reason: (built) => `${receiptOf(built, 3)} holds a line break other than LF or CRLF: line 1`,
  },
  {
    label: "a competing record whose URL a bare CR splits",
    phase: "plan",
    round: 3,
    entries: competingRecord(`Plan pass: item 3, round 3\n${SPLIT_URL}`)(PURE_VALUES).slice(0, 5),
    reason: () => "plan review round 3 has two record candidates",
  },
  ...(["2028", "2029", "0085"] as const).map((code): PureRecordRefusal => ({
    label: `a competing record split by U+${code}`,
    phase: "code",
    round: 1,
    entries: codePass(({ S, R }) => [
      codeResponse(R),
      codeRecord(R, S),
      `Reviewed plan: blob ${S}${String.fromCharCode(Number.parseInt(code, 16))}${landingLine(R)}`,
    ])(PURE_VALUES),
    reason: () => "code review round 1 has two record candidates",
  })),
  {
    label: "a stray Landing record in a plan round",
    phase: "plan",
    round: 1,
    entries: [...passedThread(PURE_VALUES).slice(0, 3), landingLine(PURE_HEAD)],
    reason: () => "plan review round 1 has two record candidates",
  },
  {
    label: "a stray Plan pass record in a code round",
    phase: "code",
    round: 1,
    entries: codePass(({ S, R }) => [codeResponse(R), codeRecord(R, S), planPassLine()])(
      PURE_VALUES,
    ),
    reason: () => "code review round 1 has two record candidates",
  },
  ...(
    [
      ["a heading with trailing words", "#### Manager response to round 1 notes\n\n"],
      ["a heading of round 0", "#### Manager response to round 0\n\n"],
      ["a heading of round 01", "#### Manager response to round 01\n\n"],
      ["a heading with a bare CR", "#### Manager response to round 1\r"],
    ] as const
  ).map(([label, first]): PureRecordRefusal => ({
    label,
    phase: "code",
    round: 1,
    entries: codePass(({ S, R }) => [
      codeResponse(R),
      codeRecord(R, S),
      `${first}${landingLine(R)}`,
    ])(PURE_VALUES),
    reason: () => "code review round 1 has two record candidates",
  })),
  {
    label: "a receipt with two line endings",
    phase: "plan",
    round: 3,
    entries: secondReceipt((posted) => `${FOLLOW_UP}\nFor: ${posted[1]}\n\n`)(PURE_VALUES).slice(
      0,
      5,
    ),
    reason: (built) =>
      `${receiptOf(built, 3)} is not exactly its Follow-up issue line and the line For: ${built.posted[1]}`,
  },
  {
    label: "a receipt after a pass that files nothing",
    phase: "code",
    round: 1,
    entries: codePass(({ S, R }) => [codeResponse(R), "Follow-up issue:", codeRecord(R, S)])(
      PURE_VALUES,
    ),
    reason: (built) =>
      `the receipt ${built.posted[5]} after the pass response to code round 1 follows a pass that files no follow-up issue`,
  },
  {
    label: "a receipt with a third line of spaces",
    phase: "plan",
    round: 3,
    entries: secondReceipt((posted) => `${FOLLOW_UP}\nFor: ${posted[1]}\n   `)(PURE_VALUES).slice(
      0,
      5,
    ),
    reason: (built) =>
      `${receiptOf(built, 3)} is not exactly its Follow-up issue line and the line For: ${built.posted[1]}`,
  },
  {
    label: "a Follow-up issue line right after the pass line",
    phase: "code",
    round: 1,
    entries: codePass(({ S, R }) => [`${codeResponse(R)}\n${FOLLOW_UP}`, codeRecord(R, S)])(
      PURE_VALUES,
    ),
    reason: () => `the code pass of round 1 files no follow-up issue, but it holds ${FOLLOW_UP}`,
  },
  {
    label: "a second pending line in a receipt-backed response",
    phase: "plan",
    round: 3,
    entries: filingWith(
      1,
      "#### Manager response to round 3\n\nPlan pass: item 3, round 3\n\nFollow-up issue: pending\n\nFollow-up issue: pending",
    )(PURE_VALUES).slice(0, 4),
    reason: () => "the pass response to plan round 3 holds another pass or pending line (line 7)",
  },
];

const withProse = (lines: string) => (number: number) =>
  planText(number, {
    research: RESEARCH.replace("Run `git status` to see the findings of #41.", lines),
  });
const notFinding = (lines: string, line: string): string =>
  `inventory line ${lines.split("\n").indexOf(line) + 2} is not a finding item: ${line.replaceAll("\t", String.raw`\x09`)}`;
const nonProse: ReadonlyArray<readonly [string, string]> = [
  ["1234567890. Export batch of #41.", "1234567890. Export batch of #41."],
  ["-\u00a0Export batch of #41.", "-\u00a0Export batch of #41."],
  ["The oldest export is from\n2026. It is the first batch.", "2026. It is the first batch."],
  [
    "The oldest export is from\n2026. `plan export` wrote it first.",
    "2026. `plan export` wrote it first.",
  ],
  ["The first note.\n\n- - -\n\nThe second note.", "- - -"],
  ["- #41-1 The parser keeps the case.", "- #41-1 The parser keeps the case."],
  ["Export notes.\n\n1. Export batch of #41.", "1. Export batch of #41."],
  ["Export notes.\n1. Export batch of #41.", "1. Export batch of #41."],
  [">\t- #41-1 The parser keeps the case.", ">\t- #41-1 The parser keeps the case."],
  ["Export notes.\n\n    git status\n2. Export batch of #41.", "    git status"],
];
const planTextFixtures: ReadonlyArray<{
  readonly name: string;
  readonly text: (number: number) => string;
  readonly reason: string | null;
}> = [
  {
    name: "a fence in a Research list after `>`",
    text: (number) =>
      planText(number, {
        research: RESEARCH.replace(
          "- `#41-3` The parser keeps the comments.",
          "- `#41-3` The parser keeps the comments.\n\n> ```text\n> - `#41-9` A quoted example.\n> ```",
        ),
      }),
    reason: "the reviewed export holds an unsupported fence on line 21",
  },
  {
    name: "a no-break space line after the first inventory item",
    text: (number) =>
      planText(number, { research: RESEARCH.replace("- `#41-2`", "\u00a0\n- `#41-2`") }),
    reason: "inventory line 5 is not a finding item: \u00a0",
  },
  {
    name: "inventory prose lines that start with a letter, a backtick, or (",
    text: withProse("Export notes.\n`git status` lists them\n(as of #41).\n\nÉtat des lieux."),
    reason: null,
  },
  ...nonProse.map(([lines, line]) => ({
    name: `the inventory line ${JSON.stringify(line)} before the first item`,
    text: withProse(lines),
    reason: notFinding(lines, line),
  })),
  {
    name: "an HTML block in Research",
    text: (number) => planText(number).replace("The parser loses", "<pre>\nThe parser loses"),
    reason: "the reviewed export holds HTML on line 11",
  },
  {
    name: "an HTML comment around the Goal and Research headings",
    text: (number) =>
      planText(number).replace("## Goal", "<!--\n## Goal").replace("## Steps", "-->\n\n## Steps"),
    reason: "the reviewed export holds HTML on line 3",
  },
  {
    name: "a <pre> block around the Acceptance heading and table",
    text: (number) =>
      planText(number)
        .replace("## Acceptance", "<pre>\n## Acceptance")
        .replace("## Do not touch", "</pre>\n\n## Do not touch"),
    reason: "the reviewed export holds HTML on line 35",
  },
  {
    name: "a <pre> block opened after `- ` around an indented Goal heading",
    text: (number) => planText(number).replace("## Goal", "- <pre>\n  ## Goal"),
    reason: "the reviewed export holds HTML on line 3",
  },
  {
    name: "a <pre> block opened after `1. ` around an indented Goal heading",
    text: (number) => planText(number).replace("## Goal", "1. <pre>\n   ## Goal"),
    reason: "the reviewed export holds HTML on line 3",
  },
  {
    name: "a <pre> block opened after `> ` around a quoted Goal heading",
    text: (number) => planText(number).replace("## Goal", "> <pre>\n> ## Goal"),
    reason: "the reviewed export holds HTML on line 3",
  },
  {
    name: "a heading nested under a finding",
    text: (number) =>
      planText(number).replace("record.\n- `#41-2`", "record.\n  ### Notes\n- `#41-2`"),
    reason: "the reviewed export holds a heading that is not at column 0 on line 18",
  },
  {
    name: "a setext heading",
    text: (number) => planText(number).replace("## Acceptance", "Acceptance\n=========="),
    reason: "the reviewed export holds a setext heading on line 36",
  },
  {
    name: "a setext heading in a block quote",
    text: (number) => planText(number).replace("## Acceptance", "> Acceptance\n> =========="),
    reason: "the reviewed export holds a setext heading on line 36",
  },
  {
    name: "a setext heading under a line that starts with a pipe",
    text: (number) => planText(number).replace("Release tooling.", "| a note on the tooling\n---"),
    reason: "the reviewed export holds a setext heading on line 47",
  },
  {
    name: "a U+0085 line break in a Research list",
    text: (number) =>
      planText(number, {
        research: RESEARCH.replace("keeps the comments.", "keeps the comments.\u0085"),
      }),
    reason: "the reviewed export holds a line break other than LF or CRLF: line 19",
  },
  {
    name: "a U+2029 line break at the end of the last Research list",
    text: (number) => planText(number, { research: `${RESEARCH}\u2029` }),
    reason: "the reviewed export holds a line break other than LF or CRLF: line 26",
  },
];

describe.skipIf(!PLAN_CLI_HOST_SUPPORTED)("plan dispositions", () => {
  // The gate refuses Git older than 2.45, so every case below needs it; one check names the cause once.
  beforeAll(() => {
    const version = spawnSync("git", ["--version"], { encoding: "utf8" }).stdout?.trim() ?? "";
    const found = /^git version (\d+)\.(\d+)/.exec(version);
    if (found === null || Number(found[1]) * 1000 + Number(found[2]) < 2045)
      throw new Error(
        `the disposition tests need Git 2.45 or later; git reports ${version === "" ? "no version" : version}`,
      );
  });
  it(
    "lists each mapped row with its command as written",
    () => {
      // The Acceptance rows come in another order than the Dispositions list names them, and the list follows
      // Acceptance.
      const g = gate(planCliContext(), {
        text: (number) =>
          planText(number, { acceptance: [ROWS[1], ROWS[0], ROWS[2], gateRow(number)] }),
      });
      const result = list(g);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toBe("");
      expect(result.stdout).toBe(
        [
          `dispositions: plan #1 head ${g.R} export ${g.S} code round 1`,
          "closes: docksdocks/fixture#41",
          `row pass_b: ${PASS_B_COMMAND}`,
          `row pass_a: touch ${SIDE_EFFECT}`,
          RUN_INSTRUCTION,
          `results for plan #1 head ${g.R} export ${g.S} code round 1`,
          "",
        ].join("\n"),
      );
      expect(existsSync(join(g.context.scratch, SIDE_EFFECT)), "the helper runs no row").toBe(
        false,
      );
      // In a kit-like checkout, whose root holds a package.json named docks-kit and the launcher file, the gate row
      // may call ./docks-kit.
      const kit = planCliContext();
      writeFileSync(join(kit.scratch, "package.json"), '{ "name": "docks-kit" }\n');
      writeFileSync(join(kit.scratch, "docks-kit"), "#!/bin/sh\n", { mode: 0o755 });
      kit.git("add", "package.json", "docks-kit");
      kit.git("commit", "--quiet", "-m", "kit launcher");
      const checkout = gate(kit, {
        text: (number) =>
          planText(number, { acceptance: [...ROWS, gateRow(number, "./docks-kit")] }),
      });
      listed(list(checkout));
      // A backslash right before a pipe refuses in the strict tables, so the gate never reads an escaped pipe.
      const escaped = gate(planCliContext(), {
        text: (number) =>
          planText(number, {
            acceptance: [
              ROWS[0],
              "| pass_b | `printf a \\| cat` | Exit 0 |",
              ROWS[2],
              gateRow(number),
            ],
          }),
      });
      refused(list(escaped), "the reviewed export holds an escaped pipe in Acceptance row 2");
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "exits 0 when every mapped row has status 0",
    () => {
      const g = gate(planCliContext());
      const result = results(g);
      expect(existsSync(join(g.context.scratch, SIDE_EFFECT)), "the helper runs no row").toBe(
        false,
      );
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toBe("");
      expect(result.stdout).toBe(
        [
          `dispositions: plan #1 head ${g.R} export ${g.S} code round 1`,
          "closes: docksdocks/fixture#41",
          "row pass_a: pass",
          "row pass_b: pass",
          "#41-1 fixed: pass_a",
          "#41-2 fixed: pass_a, pass_b",
          "#41-3 rejected: D2",
          "#41/extra rejected: D3",
          "dispositions: 4 of 4 IDs and parts fixed or rejected",
          "",
        ].join("\n"),
      );
      // A results file with CRLF line endings holds the same lines.
      writeFileSync(g.resultsFile, [g.header, "pass_a 0", "pass_b 0", ""].join("\r\n"));
      passed(dispositions(g, ["--results", g.resultsFile]));
      // An export with CRLF line endings is hashed as written and read line by line.
      const crlf = gate(planCliContext(), {
        text: (number) => planText(number).replaceAll("\n", "\r\n"),
      });
      const crlfResult = results(crlf);
      passed(crlfResult);
      expect(crlfResult.stdout).toMatch(/^#41-2 fixed: pass_a, pass_b$/m);
      // Rejection evidence is printed with its control characters escaped.
      const evidence = gate(planCliContext(), {
        text: (number) =>
          planText(number, { research: RESEARCH.replace("rejected: D3", "rejected: D3\x1b[2J") }),
      });
      const escaped = results(evidence);
      passed(escaped);
      expect(escaped.stdout).toMatch(/^#41\/extra rejected: D3\\x1b\[2J$/m);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses an export with another blob ID",
    () => {
      const g = gate(planCliContext());
      refused(
        list(g, { digest: OTHER_DIGEST }),
        `${g.exportFile} has blob ${g.S}, not ${OTHER_DIGEST}`,
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses a plan review comment for another digest",
    () => {
      const g = gate(planCliContext(), { thread: replaced(PLAN_REVIEW, planReview(OTHER_DIGEST)) });
      refused(
        list(g),
        `plan review round 1 reviewed round 1 blob ${OTHER_DIGEST}, not round 1 blob ${g.S}`,
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses when a newer plan review reads repair",
    () => {
      const g = gate(planCliContext(), {
        thread: (values) => [
          ...passedThread(values),
          "### Plan review round 2\n\nPlan-review: repair\n\n- [medium] Step 2 names no file.",
        ],
      });
      refused(list(g), "plan review reads repair, not pass");
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "takes no record across an intervening review",
    () => {
      const g = gate(planCliContext(), {
        thread: ({ S, R }) => [
          planReview(S),
          planResponse(),
          codeReview(R),
          planPassLine(),
          codeResponse(R),
          codeRecord(R, S),
        ],
      });
      refused(list(g), "plan review round 1 has no single record comment with a Plan pass line");
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "takes the record after a pending response",
    () => {
      const g = gate(planCliContext(), {
        thread: (values) => [
          planReview(values.S),
          "#### Manager response to round 1\n\nThe checks run now.",
          ...passedThread(values).slice(PLAN_RESPONSE),
        ],
      });
      listed(list(g));
      // A receipt may end in one line ending, CRLF included.
      const crlf = gate(planCliContext(), {
        thread: (values) =>
          filingThread(values).map((entry, index) =>
            index === 2
              ? (posted: ReadonlyArray<string>) => `${FOLLOW_UP}\r\nFor: ${posted[1]}\r\n`
              : entry,
          ),
      });
      listed(list(crlf, ROUND_3));
      // A pass response with CRLF line endings, and its separate record, complete the pass.
      const crlfResponse = gate(planCliContext(), {
        thread: codePass(({ S, R }) => [
          codeResponse(R).replaceAll("\n", "\r\n"),
          codeRecord(R, S),
        ]),
      });
      listed(list(crlfResponse));
    },
    SPAWN_TIMEOUT_MS,
  );

  // A code pass files in any round (contract, Code pass item 4): its pending response, the bound receipt, then its
  // record, all built by `codeFiling`. Round 3 follows the plan filing of round 3; round 1 follows the plan pass of
  // round 1. The round that names the row is also the `--round` of the run, so a thread of another round fails.
  it.each([
    [3, (values: Values) => filingThread(values)],
    [1, (values: Values) => [...passedThread(values).slice(0, 3), ...codeFiling(values, 1, 4)]],
  ] as const)(
    "takes a code filing record of round %s",
    (round, thread) => {
      listed(list(gate(planCliContext(), { thread }), { round: String(round) }));
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses a record with an item 1 and an item 6 Landing line",
    () => {
      const g = gate(planCliContext(), {
        thread: codePass(({ S, R }) => [
          codeResponse(R),
          `${landingLine(R, 6)}\n${codeRecord(R, S)}`,
        ]),
      });
      refused(list(g), "the record holds 2 Landing lines");
      // A record holds each field other than Reopened at most once, Follow-up issue included.
      const followUp = gate(planCliContext(), {
        thread: codePass(({ S, R }) => [
          codeResponse(R),
          [
            codeRecord(R, S),
            "Follow-up issue: https://github.com/DocksDocks/fixture/issues/50",
            "Follow-up issue: https://github.com/DocksDocks/fixture/issues/51",
          ].join("\n"),
        ]),
      });
      refused(list(followUp), "the record holds 2 Follow-up issue lines");
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "takes no fields from a comment that is not a record",
    () => {
      const g = gate(planCliContext(), {
        thread: codePass(({ S, R }) => [`${codeResponse(R)}\n\n\`\`\`text\n${codeRecord(R, S)}`]),
      });
      refused(list(g), "code review round 1 has no single record comment with a Landing line");
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses a code record for another reviewed plan",
    () => {
      const g = gate(planCliContext(), {
        thread: codePass(({ R }) => [codeResponse(R), codeRecord(R, OTHER_DIGEST)]),
      });
      refused(list(g), `code round 1 evaluated reviewed plan ${OTHER_DIGEST}, not ${g.S}`);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "plan dispositions takes an added Files path and an appended local step marked done after the reviewed export",
    () => {
      const exempt = gate(planCliContext(), {
        live: (text) =>
          text
            .replace("| src/parser.mjs |", "| src/parser.mjs, src/format.mjs |")
            .replace(
              STEPS[1],
              `${STEPS[1]}\n| 3 | add_format | Add the format | src/format.mjs | 1 | local | done | \`pass_a\` passes |`,
            ),
      });
      listed(list(exempt));
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "plan dispositions takes a Research edit that keeps the finding inventory and refuses a changed Dispositions line",
    () => {
      const locator = gate(planCliContext(), {
        live: (text) =>
          text.replace(
            "The parser loses mixed-case records.",
            "The parser (`src/parser.mjs`) loses mixed-case records.",
          ),
      });
      listed(list(locator));
      const disposition = gate(planCliContext(), {
        live: (text) => text.replace("- `#41-3` rejected: D2", "- `#41-3` rejected: D4"),
      });
      refused(
        list(disposition),
        "the plan changed after its reviewed export in Research; review those edits first",
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  // The list readers read whitespace as written: a no-break space line is text, and a trailing space stays. So a live
  // edit that adds such a line, or drops the hard-break spaces of an item of the reviewed export (`text`), changes a
  // finding list that the reviewer read; `plan edit` gives that edit the advice of a list change.
  const hardBreakItem = "- `#41-2` The parser keeps the order of the records.";
  const whitespaceEdits: Array<
    [name: string, live: (text: string) => string, text?: (number: number) => string]
  > = [
    [
      "plan dispositions refuses a no-break space line added to the Dispositions list",
      (text) => text.replace("- `#41-3` rejected: D2", "\u00a0\n- `#41-3` rejected: D2"),
    ],
    [
      "plan dispositions refuses a no-break space line added to the finding inventory",
      (text) => text.replace("- `#41-2`", "\u00a0\n- `#41-2`"),
    ],
    [
      "refuses hard-break spaces dropped from a finding list",
      (text) => text.replace(`${hardBreakItem}  `, hardBreakItem),
      (number) => planText(number).replace(hardBreakItem, `${hardBreakItem}  `),
    ],
  ];
  for (const [name, live, text] of whitespaceEdits)
    it(
      name,
      () => {
        refused(
          list(gate(planCliContext(), { live, text })),
          "the plan changed after its reviewed export in Research; review those edits first",
        );
      },
      SPAWN_TIMEOUT_MS,
    );

  it(
    "plan dispositions takes a Research subsection appended after the Dispositions list",
    () => {
      // The blank line before the new heading separates the subsections; it is no line of the Dispositions list.
      const appended = gate(planCliContext(), {
        live: (text) =>
          text.replace(
            "- `#41/extra` rejected: D3",
            "- `#41/extra` rejected: D3\n\n### Notes\n\nThe parser reads each record once.",
          ),
      });
      listed(list(appended));
    },
    SPAWN_TIMEOUT_MS,
  );

  // Each Steps edit after the reviewed export (`text`, or the default) that needs a plan-review round. A comma inside
  // backticks belongs to the path, so a space after it names another file, not an added path; an appended step is a new
  // step only when its Id, as `plan edit` normalizes it, differs from every Id before it.
  const stepsRefusals: Array<
    [name: string, live: (text: string) => string, text?: (number: number) => string]
  > = [
    [
      "plan dispositions refuses a changed Done when",
      (text) => text.replace("| `fail_c` fails |", "| `fail_c` and `pass_b` fail |"),
    ],
    [
      "refuses a Files path changed at a quoted comma",
      (text) => text.replace("| `src/a,b.ts` |", "| `src/a, b.ts` |"),
      (number) => planText(number).replace("| src/parser.mjs |", "| `src/a,b.ts` |"),
    ],
    [
      // `plan edit` reads `fix-parser` as the Id `fix_parser`.
      "plan dispositions refuses an appended local step whose ID repeats an existing one",
      (text) =>
        text.replace(
          STEPS[1],
          `${STEPS[1]}\n| 3 | fix-parser | Fix the parser again | src/format.mjs | 1 | local | planned | \`pass_a\` passes |`,
        ),
    ],
    [
      "plan dispositions refuses two appended local steps that share a new ID",
      (text) =>
        text.replace(
          STEPS[1],
          `${STEPS[1]}\n| 3 | add_format | Add the format | src/format.mjs | 1 | local | planned | \`pass_a\` passes |\n| 4 | add-format | Add the format again | src/format.mjs | 1 | local | planned | \`pass_a\` passes |`,
        ),
    ],
  ];
  for (const [name, live, text] of stepsRefusals)
    it(
      name,
      () => {
        refused(
          list(gate(planCliContext(), { live, text })),
          "the plan changed after its reviewed export in Steps; review those edits first",
        );
      },
      SPAWN_TIMEOUT_MS,
    );

  it(
    "refuses while a live Acceptance edit awaits review",
    () => {
      const g = gate(planCliContext(), {
        live: (text) =>
          text.replace("| fail_c | `false` | Exit 1 |", "| fail_c | `false` | Exit 2 |"),
      });
      refused(
        list(g),
        "the plan changed after its reviewed export in Acceptance; review those edits first",
      );
      // The comparison reads the bytes as written: an edit that the plan-write normalization would undo still counts.
      const dash = gate(planCliContext(), { live: (text) => text.replace("a—b", "a - b") });
      refused(
        list(dash),
        "the plan changed after its reviewed export in Acceptance; review those edits first",
      );
      // A step whose Status cell the live edit deleted is a malformed row, not a status edit.
      const noStatus = gate(planCliContext(), {
        live: (text) => text.replace("| local | planned | `pass_a`", "| local | `pass_a`"),
      });
      refused(list(noStatus), "plan #1 holds Steps row 1 with 7 cells, not 8");
      // A live edit that deletes the delimiter row of the Steps table leaves no table.
      const noDelimiter = gate(planCliContext(), {
        live: (text) => text.replace("|---:|---|---|---|---|---|---|---|\n", ""),
      });
      refused(
        list(noDelimiter),
        "plan #1 holds Steps line 2, which is not a row of its one table: | 1 | fix_parser | Fix the parser | src/parser.mjs | - | local | planned | `pass_a` and `pass_b` pass |",
      );
      // A live body that is no plan refuses with the prefix of the helper.
      const unreadable = gate(planCliContext(), {
        live: (text) => text.replace("<!-- plan-contract: v5 -->\n", ""),
      });
      refused(list(unreadable), "unreadable plan contract: #1");
      // The live body gets the checks of the export before any parsing: a comment around its sections refuses.
      const comment = gate(planCliContext(), {
        live: (text) =>
          text.replace("## Goal", "<!--\n## Goal").replace("## Steps", "-->\n\n## Steps"),
      });
      refused(list(comment), "plan #1 holds HTML on line 3");
      // A heading that is not at column 0 refuses in the live body: a one-space Goal heading before the Goal, and a
      // two-space Acceptance heading with a second table after Verification Results.
      for (const [live, reason] of [
        [
          (text: string) => text.replace("## Goal", " ## Goal\n\nOther goal.\n\n## Goal"),
          "plan #1 holds a heading that is not at column 0 on line 3",
        ],
        [
          (text: string) =>
            `${text}\n  ## Acceptance\n\n| ID | Command | Expected |\n|---|---|---|\n| pass_a | \`false\` | Exit 1 |\n`,
          "plan #1 holds a heading that is not at column 0 on line 56",
        ],
        // A fence inside a list item is no column-0 fence, so it refuses before it could mask the outdented heading.
        [
          (text: string) =>
            text.replace(
              "\nNot run.\n",
              "\n- Notes:\n\n  ```text\n  x\n  ```\n\n## Acceptance\n\n| ID | Command | Expected |\n|---|---|---|\n| pass_a | `false` | Exit 1 |\n",
            ),
          "plan #1 holds an unsupported fence on line 56",
        ],
      ] as const) {
        const heading = gate(planCliContext(), { live });
        refused(list(heading), reason);
      }
      // A failed GitHub read refuses with the prefix of the helper too.
      const failed = gate(planCliContext());
      failed.context.updateIssue(failed.number, (entry) => {
        entry.readError = "HTTP 502: Bad Gateway";
      });
      const read = list(failed);
      expect(read.status).toBe(1);
      expect(read.stderr).toMatch(/^dispositions: refused: [^\n]*HTTP 502: Bad Gateway\n$/);
      expect(read.stdout).toBe("");
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "accepts a live step status and Verification Results edit",
    () => {
      const g = gate(planCliContext(), {
        live: (text) =>
          text
            .replace("| local | planned | `pass_a`", "| local | done | `pass_a`")
            .replace("\nNot run.\n", "\npass_a: exit 0; pass_b: exit 0.\n- - -\n"),
      });
      passed(results(g));
      // A column-0 fence masks its lines: an indented heading and setext-like lines inside it are example text.
      const example = gate(planCliContext(), {
        live: (text) =>
          text.replace(
            "\nNot run.\n",
            "\n```\n## Expected output\n  ## Indented heading\nText\n===\n---\n```\n",
          ),
      });
      passed(results(example));
      // A v4 contract marker is a supported line 1, and `-## note` is text, not a list item that holds a heading.
      const legacy = gate(planCliContext(), {
        text: (number) =>
          planText(number, { verification: "-## note" }).replace(
            "<!-- plan-contract: v5 -->",
            "<!-- plan-contract: v4 -->",
          ),
      });
      listed(list(legacy));
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "accepts a delegation line removal after a parent event ended the grant",
    () => {
      const context = planCliContext();
      const parent = context.createPlan("ultra-yolo parent", withGoal(ULTRA_LINE));
      const parentGrant = postUltra(context, parent, "none");
      const child = context.createChild("child plan", parent).number;
      postUltra(context, child, "none", { parentEvent: parentGrant });
      const g = gate(context, {
        number: child,
        text: (number) => planText(number, { goal: `${GOAL}\n\n${ULTRA_LINE}` }),
        live: (text) => text.replace(`\n${ULTRA_LINE}\n`, ""),
      });
      post(context, parent, "Delegation revoked");
      passed(results(g));
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses a HEAD other than --head",
    () => {
      const context = planCliContext();
      const g = gate(context);
      const head = commit(context);
      refused(list(g), `HEAD is ${head}, not ${g.R}`);
      // A variable that points git at another repository, work tree, index, or configuration refuses before any git
      // call.
      for (const name of [
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_INDEX_FILE",
        "GIT_COMMON_DIR",
        "GIT_CONFIG",
        "GIT_CONFIG_GLOBAL",
        "GIT_CONFIG_SYSTEM",
        "GIT_CONFIG_COUNT",
        "GIT_CONFIG_PARAMETERS",
      ])
        refused(
          list(g, { env: { [name]: join(context.scratch, ".git") } }),
          `the environment sets ${name}; run the gate without it, in the reviewed checkout`,
        );
      // A switch to a commit with other content refuses: its index differs from the reviewed tree, and HEAD is read
      // again after the proof.
      writeFileSync(join(context.scratch, "switched.txt"), "switched\n");
      context.git("add", "switched.txt");
      context.git("commit", "--quiet", "-m", "switched");
      refused(list(g), `the index differs from ${g.R}: switched.txt`);
      // A configured work tree refuses, because `git -C` could then read another repository than `git status`; a
      // `GIT_CONFIG` file without the key cannot hide it, and a blank value counts as set (the blank folder exists
      // under `.git`, so git can start and reads the key).
      const emptyConfig = join(context.scratch, ".git", "empty-config");
      writeFileSync(emptyConfig, "");
      const worktree = "the repository sets core.worktree; run the gate in a checkout without it";
      context.git("config", "core.worktree", context.scratch);
      refused(list(g), worktree);
      refused(
        list(g, { env: { GIT_CONFIG: emptyConfig } }),
        "the environment sets GIT_CONFIG; run the gate without it, in the reviewed checkout",
      );
      mkdirSync(join(context.scratch, ".git", " "));
      context.git("config", "core.worktree", " ");
      refused(list(g), worktree);
    },
    SPAWN_TIMEOUT_MS,
  );

  // `%s` prints the whole label: Vitest cuts a `$label` value at 40 characters.
  it.each(CHECKOUT_REFUSALS.map((row) => [row.label, row] as const))(
    "proves the checkout against the reviewed head: %s",
    (_label, { prove }) => prove(),
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses when a git call of the checkout proof fails",
    () => {
      // A missing tree object of the reviewed head makes the tree read fail; an index file without its header refuses
      // before git opens it.
      // A missing index with an empty reviewed tree is the reviewed checkout.
      const empty = planCliContext();
      const withEmpty = gate(empty);
      unlinkSync(join(empty.scratch, ".git", "index"));
      listed(list(withEmpty));
      const context = planCliContext();
      mkdirSync(join(context.scratch, "sub"));
      writeFileSync(join(context.scratch, "sub", "tracked.txt"), "one\n");
      context.git("add", "sub/tracked.txt");
      context.git("commit", "--quiet", "-m", "tracked");
      const g = gate(context);
      writeFileSync(join(context.scratch, ".git", "index"), "damaged");
      refused(list(g), "the index file has no index header");
      // A missing index file is an empty index: the entry comparison still runs, and a reviewed path refuses.
      unlinkSync(join(context.scratch, ".git", "index"));
      const first = context.git("ls-tree", "-r", "--name-only", g.R).split("\n")[0];
      refused(list(g), `the index differs from ${g.R}: ${first}`);
      const missing = context.git("rev-parse", "HEAD:sub");
      unlinkSync(join(context.scratch, ".git", "objects", missing.slice(0, 2), missing.slice(2)));
      refused(
        list(g),
        `git ls-tree -r -z --full-tree ${g.R} failed: error: Could not read ${missing}`,
      );
      // A folder that git cannot open leaves the listing incomplete though git exits 0, so its warning refuses. A
      // privileged runner can still read a mode-000 folder, so this subcase runs only where the folder is unreadable.
      const locked = planCliContext();
      const lockedGate = gate(locked);
      const folder = join(locked.scratch, "locked");
      mkdirSync(folder);
      writeFileSync(join(folder, "hidden.txt"), "hidden\n");
      chmodSync(folder, 0o000);
      try {
        let readable = true;
        try {
          accessSync(folder, constants.R_OK);
        } catch {
          readable = false;
        }
        if (!readable)
          refused(
            list(lockedGate),
            "git -C . ls-files --others --exclude-standard -z reported: warning: could not open directory 'locked/': Permission denied",
          );
      } finally {
        chmodSync(folder, 0o755);
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses a code record without a Landing line",
    () => {
      const g = gate(planCliContext(), {
        thread: codePass(({ S, R }) => [
          codeResponse(R),
          [`Reviewed plan: blob ${S}`, ...REOPENED].join("\n"),
        ]),
      });
      refused(list(g), "code review round 1 has no single record comment with a Landing line");
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses a Landing line for another head",
    () => {
      const g = gate(planCliContext(), {
        thread: codePass(({ S }) => [codeResponse(OTHER_HEAD), codeRecord(OTHER_HEAD, S)]),
      });
      refused(list(g), `the Landing line names ${OTHER_HEAD}, not ${g.R}`);
      // The Reviewed head footer of the round comment must name the reviewed head.
      const stale = gate(planCliContext(), { thread: replaced(3, codeReview(OTHER_HEAD)) });
      refused(list(stale), `code review round 1 reviewed head ${OTHER_HEAD}, not ${stale.R}`);
      const bare = gate(planCliContext(), {
        thread: replaced(3, "### Code review round 1\n\nCode-review: pass\n\nNone."),
      });
      refused(list(bare), "code review round 1 holds no Reviewed head record");
      // A fence whose info string holds U+2028 cannot hide a footer example: the comment refuses, also with no real
      // footer.
      const separator = gate(planCliContext(), {
        thread: (values) =>
          replaced(
            3,
            `### Code review round 1\n\nCode-review: pass\n\nNone.\n\n   \`\`\`text\u2028x\nReviewed head: ${values.R} base tip ${values.R}`,
          )(values),
      });
      refused(
        list(separator),
        "code review round 1 holds a line break other than LF or CRLF: line 7",
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses an older --round after a newer code review",
    () => {
      const g = gate(planCliContext(), {
        thread: (values) => [...passedThread(values), codeReview(values.R, 2)],
      });
      refused(list(g), "the latest code review is round 2, not 1");
      // The heading names a whole round number, alone or before a documented suffix; `round 1.5` names no round.
      const heading = (from: string, to: string): Gate =>
        gate(planCliContext(), {
          thread: (values) =>
            passedThread(values).map((entry) =>
              typeof entry === "string" && entry.startsWith(from) ? entry.replace(from, to) : entry,
            ),
        });
      refused(
        list(heading("### Code review round 1\n", "### Code review round 1.5\n")),
        "the latest code review names no round",
      );
      refused(
        list(heading("### Code review round 1\n", "### Code review round 1.5, rerun of round 1\n")),
        "the latest code review names no round",
      );
      refused(
        list(heading("### Plan review round 1\n", "### Plan review round 01\n")),
        "the latest plan review names no round",
      );
      listed(
        list(heading("### Code review round 1\n", "### Code review round 1, lens security\n")),
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses a record without the Reopened line of a rejected ID",
    () => {
      const g = gate(planCliContext(), {
        thread: codePass(({ S, R }) => [codeResponse(R), codeRecord(R, S, [REOPENED[1]])]),
      });
      refused(list(g), "the code record has 0 lines Reopened: none (#41-3)");
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses a record without the Reopened line of a rejected part",
    () => {
      const g = gate(planCliContext(), {
        thread: codePass(({ S, R }) => [codeResponse(R), codeRecord(R, S, [REOPENED[0]])]),
      });
      refused(list(g), "the code record has 0 lines Reopened: none (#41/extra)");
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "reads no record by another author",
    () => {
      const g = gate(planCliContext(), {
        thread: codePass(({ S, R }) => [
          codeResponse(R),
          { text: codeRecord(R, S), author: "foreign-agent" },
        ]),
      });
      refused(list(g), "code review round 1 has no single record comment with a Landing line");
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses a plan whose Goal closes no other issue",
    () => {
      const g = gate(planCliContext(), {
        text: (number) => planText(number, { goal: `Fix the parser.\n\nCloses #${number}` }),
      });
      refused(list(g), "plan #1 closes no other issue in its Goal, so it has no disposition gate");
      // A Goal line with a run of three or more backticks or tildes must open or close a fence at column 0: a quoted,
      // listed, indented, or unclosed fence and a closing run with text after it refuse before any section is read,
      // and a run inside a line refuses in the Goal; a line break other than LF or CRLF refuses first.
      const context = planCliContext();
      const fence = (line: number): string =>
        `the reviewed export holds an unsupported fence on line ${line}`;
      const separator = "the reviewed export holds a line break other than LF or CRLF: line 7";
      for (const [example, reason] of [
        ["> ```text\n> Closes #42\n> ```", fence(7)],
        ["- ```text\n  Closes #42\n  ```", fence(7)],
        ["   ```text\n   Closes #42\n   ```", fence(7)],
        ["```text\nCloses #42", "the reviewed export holds an unclosed fence on line 7"],
        ["Use ```a``` here.", "the reviewed export holds an unsupported fence in Goal: line 3"],
        ["```text\nCloses #42\n``` x\n```", fence(9)],
        ["> ```text\u2028x\n> Closes #42", separator],
        ["Done.\rCloses #42", separator],
        ["Done.\u0085Closes #42", separator],
        // A separator at the end of the Goal, which the section reader trims, refuses too.
        ["Done.\u2028", separator],
        [
          "<pre>\n```\n</pre>\n\nCloses #42\n\n<pre>\n```\n</pre>",
          "the reviewed export holds HTML on line 7",
        ],
      ]) {
        const fenced = gate(context, {
          text: (number) => planText(number, { goal: `${GOAL}\n\n${example}` }),
        });
        refused(list(fenced), reason);
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "gates a Goal that resolves an issue of another repository",
    () => {
      const g = gate(planCliContext(), {
        text: (number) =>
          planText(number, {
            goal: [
              "Fix the parser.",
              "",
              "Resolves: Other/Repo#7",
              "",
              "An example that closes nothing:",
              "",
              "```text",
              "Closes #42",
              "```\t",
            ].join("\n"),
            research: [
              "### Finding inventory",
              "",
              "- `Other/Repo#7-1` The parser reads the other format.",
              "",
              "### Dispositions",
              "",
              "- `Other/Repo#7-1` fixed: pass_a",
            ].join("\n"),
          }),
        thread: codePass(({ S, R }) => [codeResponse(R), codeRecord(R, S, [])]),
      });
      const result = results(g, ["pass_a 0"]);
      passed(result, 1);
      expect(result.stdout).toMatch(/^closes: other\/repo#7$/m);
      expect(result.stdout).toMatch(/^Other\/Repo#7-1 fixed: pass_a$/m);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses a closure without an inventory ID",
    () => {
      const g = gate(planCliContext(), {
        text: (number) => planText(number, { goal: `${GOAL}\n\nFixes #42.` }),
      });
      refused(list(g), "closure docksdocks/fixture#42 has no inventory ID");
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "ignores a finding that mentions Reviewed export: mid-line",
    () => {
      const g = gate(planCliContext(), {
        thread: (values) =>
          replaced(
            PLAN_REVIEW,
            [
              "### Plan review round 1",
              "",
              "Plan-review: pass",
              "",
              `- Note: Step 4 quotes Reviewed export: plan-review round 1 blob ${values.S} in prose.`,
              "",
              `Reviewed export: plan-review round 1 blob ${values.S}`,
            ].join("\n"),
          )(values),
      });
      listed(list(g));
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses a gated plan without the gate row",
    () => {
      const g = gate(planCliContext(), {
        text: (number) => planText(number, { acceptance: ROWS }),
      });
      refused(list(g), "the reviewed export has 0 gate rows");
      // Each other row that names the helper refuses the plan, whatever the shell would do with it: a printed or
      // quoted call, a call after a comment mark, and the gate row form with an unquoted `#<n>`.
      const others: ReadonlyArray<(number: number) => readonly [string, string]> = [
        (number) => ["echo_gate", `echo docks-kit plan dispositions ${number} --help`],
        (number) => ["quote_gate", `printf '%s; docks-kit plan dispositions ${number} x' a`],
        (number) => ["comment_gate", `true # note; docks-kit plan dispositions ${number} --help`],
        (number) => [
          "gate",
          gateCommand(number).replace(
            `plan dispositions ${number} `,
            `plan dispositions #${number} `,
          ),
        ],
      ];
      for (const other of others) {
        const [id] = other(1);
        const mention = gate(planCliContext(), {
          text: (number) =>
            planText(number, {
              acceptance: [...ROWS, `| ${other(number)[0]} | \`${other(number)[1]}\` | Exit 0 |`],
            }),
        });
        refused(list(mention), `row ${id} names plan dispositions outside the gate-row form`);
      }
      // A plain-text Command cell that names the helper refuses too.
      const plain = gate(planCliContext(), {
        text: (number) =>
          planText(number, {
            acceptance: [
              ...ROWS,
              `| plain_gate | docks-kit plan dispositions ${number} --help | Exit 0 |`,
              gateRow(number),
            ],
          }),
      });
      refused(list(plain), "row plain_gate names plan dispositions outside the gate-row form");
      // In a checkout of another repository, the gate row cannot call ./docks-kit.
      const relative = gate(planCliContext(), {
        text: (number) =>
          planText(number, { acceptance: [...ROWS, gateRow(number, "./docks-kit")] }),
      });
      refused(
        list(relative),
        "the gate row calls ./docks-kit, which only the checkout of docks-kit holds; call the installed docks-kit",
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses a gated plan without a Dispositions list",
    () => {
      const g = gate(planCliContext(), {
        text: (number) => planText(number, { research: INVENTORY.join("\n") }),
      });
      refused(list(g), "the reviewed export has no ### Dispositions");
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses a Dispositions line that is not a disposition",
    () => {
      const g = gate(planCliContext(), {
        text: (number) =>
          planText(number, {
            research: RESEARCH.replace("- `#41-3` rejected: D2", "- `#41-3` dropped: D2"),
          }),
      });
      refused(list(g), "Dispositions line 4 is not a disposition: - `#41-3` dropped: D2");
      // Each list item counts, whatever its marker or indent, so that no rejected part drops out of the gate.
      for (const line of [
        "* `#41/extra` rejected: D3",
        "  - `#41/extra` rejected: D3",
        "`#41/extra` rejected: D3",
      ]) {
        const marker = gate(planCliContext(), {
          text: (number) =>
            planText(number, {
              research: RESEARCH.replace("- `#41/extra` rejected: D3", line),
            }),
        });
        refused(list(marker), `Dispositions line 5 is not a disposition: ${line}`);
      }
      // A line of a no-break space between the items is text, not a blank line.
      const space = gate(planCliContext(), {
        text: (number) =>
          planText(number, {
            research: RESEARCH.replace("- `#41-3` rejected: D2", "\u00a0\n- `#41-3` rejected: D2"),
          }),
      });
      refused(list(space), "Dispositions line 4 is not a disposition: \u00a0");
      // A no-break space line after the last item at the end of Research stays text: the reader trims only blank lines.
      const last = gate(planCliContext(), {
        text: (number) => planText(number, { research: `${RESEARCH}\n\u00a0` }),
      });
      refused(list(last), "Dispositions line 6 is not a disposition: \u00a0");
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses an inventory ID without a disposition",
    () => {
      const g = gate(planCliContext(), {
        text: (number) =>
          planText(number, { research: RESEARCH.replace("- `#41-2` fixed: pass_a, pass_b\n", "") }),
      });
      refused(list(g), "inventory ID #41-2 has no disposition");
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses an inventory item with another list marker",
    () => {
      const g = gate(planCliContext(), {
        text: (number) =>
          planText(number, {
            research: RESEARCH.replace("- `#41-3` The parser", "* `#41-3` The parser"),
          }),
      });
      refused(
        list(g),
        "inventory line 6 is not a finding item: * `#41-3` The parser keeps the comments.",
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  const planTextCliSmokes = [
    "inventory prose lines that start with a letter, a backtick, or (",
    "an HTML block in Research",
  ].map((name) => {
    const fixture = planTextFixtures.find((entry) => entry.name === name);
    if (fixture === undefined) throw new Error(`missing planTextFixtures entry: ${name}`);
    return fixture;
  });

  it.each(planTextCliSmokes)(
    "checks the plan text via CLI with $name",
    ({ text, reason }) => {
      const g = gate(planCliContext(), { text });
      if (reason === null) listed(list(g));
      else refused(list(g), reason);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses a row ID that two Acceptance rows hold",
    () => {
      const g = gate(planCliContext(), {
        text: (number) =>
          planText(number, {
            acceptance: [...ROWS, "| pass_a | `test -n a` | Exit 0 |", gateRow(number)],
          }),
      });
      refused(list(g), "row pass_a appears 2 times in Acceptance");
      // A no-break space before the Command code span is cell text in GitHub's table, so the cell is no single span.
      const spaced = gate(planCliContext(), {
        text: (number) =>
          planText(number, {
            acceptance: [ROWS[0], "| pass_b | \u00a0`echo b` | Exit 0 |", ROWS[2], gateRow(number)],
          }),
      });
      refused(list(spaced), "row pass_b holds no single code span");
      // An Acceptance ID is a plain ID, and a Done when reference is a single-backtick span of exactly one ID, so two
      // spellings of one rendered ID cannot be two keys.
      const quoted = gate(planCliContext(), {
        text: (number) =>
          planText(number, {
            acceptance: [ROWS[0], "| `pass_b` | `echo b` | Exit 0 |", ROWS[2], gateRow(number)],
          }),
      });
      refused(
        list(quoted),
        "the reviewed export holds Acceptance row 2, whose ID is not a plain ID: `pass_b`",
      );
      // An ID that starts or ends with `_` can render as emphasis, so it is no plain ID.
      const emphasis = gate(planCliContext(), {
        text: (number) =>
          planText(number, {
            acceptance: [ROWS[0], "| _pass_b_ | `echo b` | Exit 0 |", ROWS[2], gateRow(number)],
          }),
      });
      refused(
        list(emphasis),
        "the reviewed export holds Acceptance row 2, whose ID is not a plain ID: _pass_b_",
      );
      for (const span of ["``pass_b``", "` pass_b `"]) {
        const spelled = gate(planCliContext(), {
          text: (number) =>
            planText(number, {
              steps: [
                STEPS[0],
                `| 2 | check_comments | Check the comments | - | 1 | local | planned | ${span} passes |`,
              ],
            }),
        });
        refused(
          list(spelled),
          `the reviewed export holds Steps row 2, whose Done when holds a code span that is no row ID: ${span}`,
        );
      }
      // Acceptance is one canonical table: a second table without leading pipes and a pipe-prefixed line inside a fence
      // refuse, so no row count covers only part of the rows.
      for (const [extra, line] of [
        [["", "ID | Command | Expected", "--- | --- | ---", "pass_a | `false` | Exit 1"], ""],
        [["```text", "| pass_a | `false` | Exit 1 |", "```"], "```text"],
      ] as const) {
        const tables = gate(planCliContext(), {
          text: (number) => planText(number, { acceptance: [...ROWS, gateRow(number), ...extra] }),
        });
        refused(
          list(tables),
          `the reviewed export holds Acceptance line 7, which is not a row of its one table: ${line}`,
        );
      }
      // The header must be exactly the canonical one, the delimiter must have three cells, and only spaces or tabs may
      // follow a closing pipe.
      for (const [edit, line, text] of [
        [
          (plan: string) =>
            plan.replace(
              "| ID | Command | Expected |\n|---|---|---|",
              "| ID | Command | Expected |\n|---|",
            ),
          2,
          "|---|",
        ],
        [
          (plan: string) =>
            plan.replace("| ID | Command | Expected |", "| ID | Command | Expected |\u00a0"),
          1,
          "| ID | Command | Expected |\u00a0",
        ],
      ] as const) {
        const shape = gate(planCliContext(), { text: (number) => edit(planText(number)) });
        refused(
          list(shape),
          `the reviewed export holds Acceptance line ${line}, which is not a row of its one table: ${text}`,
        );
      }
      // A command with a control character refuses, so the list never shows a changed command.
      const control = gate(planCliContext(), {
        text: (number) =>
          planText(number, {
            acceptance: [
              "| pass_a | `touch x\x1b[2J` | Exit 0 |",
              ROWS[1],
              ROWS[2],
              gateRow(number),
            ],
          }),
      });
      refused(list(control), "row pass_a holds a control character in its command");
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses a row of a step whose effect is probe",
    () => {
      const g = gate(planCliContext(), {
        text: (number) =>
          planText(number, {
            steps: [
              "| 1 | fix_parser | Fix the parser | src/parser.mjs | - | local | planned | `pass_a` passes |",
              STEPS[1],
              "| 3 | probe_pipe | Probe the pipe | - | 1 | probe | planned | `pass_b` passes |",
            ],
          }),
      });
      refused(list(g), "row pass_b belongs to step probe_pipe with effect probe");
      // A row that no step names refuses, and so does a row that a local step and a probe step both name.
      const unnamed = gate(planCliContext(), {
        text: (number) =>
          planText(number, {
            steps: [
              "| 1 | fix_parser | Fix the parser | src/parser.mjs | - | local | planned | `pass_a` passes |",
              STEPS[1],
            ],
          }),
      });
      refused(list(unnamed), "row pass_b is named by no step");
      const both = gate(planCliContext(), {
        text: (number) =>
          planText(number, {
            steps: [
              STEPS[0],
              STEPS[1],
              "| 3 | probe_pipe | Probe the pipe | - | 1 | probe | planned | `pass_b` passes |",
            ],
          }),
      });
      refused(list(both), "row pass_b belongs to step probe_pipe with effect probe");
      // A Steps row with a ninth cell refuses before the table proves an effect, though GitHub shows its eight cells.
      const ninth = gate(planCliContext(), {
        text: (number) =>
          planText(number, {
            steps: [
              STEPS[0],
              "| 2 | check_comments | Check the comments | - | 1 | probe | planned | `pass_b` passes | extra |",
            ],
          }),
      });
      refused(list(ninth), "the reviewed export holds Steps row 2 with 9 cells, not 8");
      // A row without its leading pipe, a missing delimiter row, or a delimiter row of another width is no row of the
      // one table, though GitHub can show the first, so each refuses before the table proves an effect.
      const noPipe = gate(planCliContext(), {
        text: (number) =>
          planText(number, {
            steps: [
              STEPS[0],
              "2 | check_comments | Check the comments | - | 1 | probe | planned | `pass_b` passes |",
            ],
          }),
      });
      refused(
        list(noPipe),
        "the reviewed export holds Steps line 4, which is not a row of its one table: 2 | check_comments | Check the comments | - | 1 | probe | planned | `pass_b` passes |",
      );
      for (const delimiter of ["", "|---|---|---|\n"]) {
        const table = gate(planCliContext(), {
          text: (number) =>
            planText(number).replace("|---:|---|---|---|---|---|---|---|\n", delimiter),
        });
        refused(
          list(table),
          `the reviewed export holds Steps line 2, which is not a row of its one table: ${delimiter === "" ? STEPS[0] : "|---|---|---|"}`,
        );
      }
      // A `<` outside a code span can open inline HTML, in whose attribute GitHub shows no code span, so a Done when
      // reference inside it refuses before it can prove a local effect.
      const markup = gate(planCliContext(), {
        text: (number) =>
          planText(number, {
            steps: [
              STEPS[0],
              '| 2 | check_comments | Check the comments | - | 1 | local | planned | <span title="`fail_c`">x</span> |',
            ],
          }),
      });
      refused(list(markup), "the reviewed export holds inline markup in Steps row 2");
      // A link title or destination, an image text, and an autolink can show backticks as text, so `[`, `]`, `!`, `\`,
      // a scheme separator, and a `www.` word outside a code span refuse too.
      for (const doneWhen of [
        '[x](y "`fail_c`")',
        "![`fail_c`](y)",
        "\\`fail_c` passes",
        "https://example.com/`fail_c`/x",
        "see www.example.com/`fail_c`",
      ]) {
        const link = gate(planCliContext(), {
          text: (number) =>
            planText(number, {
              steps: [
                STEPS[0],
                `| 2 | check_comments | Check the comments | - | 1 | local | planned | ${doneWhen} |`,
              ],
            }),
        });
        refused(list(link), "the reviewed export holds inline markup in Steps row 2");
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "reports the ID of a row with a nonzero status open",
    () => {
      const g = gate(planCliContext());
      const result = results(g, ["pass_a 0", "pass_b 1"]);
      expect(result.status).toBe(1);
      expect(result.stderr).toBe("dispositions: 1 of 4 IDs and parts open\n");
      expect(result.stdout).toMatch(/^row pass_a: pass$/m);
      expect(result.stdout).toMatch(/^row pass_b: fail \(status 1\)$/m);
      expect(result.stdout).toMatch(/^#41-1 fixed: pass_a$/m);
      expect(result.stdout).toMatch(/^#41-2 open: pass_b$/m);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses results that miss a row or name another row",
    () => {
      const g = gate(planCliContext());
      refused(results(g, ["pass_a 0"]), "results miss row pass_b");
      refused(
        results(g, ["pass_a 0", "pass_b 0", "fail_c 1"]),
        "results name row fail_c, which the map lacks",
      );
      refused(
        results(g, ["pass_a 0", "pass_b \x1b[2J"]),
        "results line 3 is not <row> <status>: pass_b \\x1b[2J",
      );
      // Two statuses for one row refuse before any row output, so a later 0 cannot hide a failure.
      refused(results(g, ["pass_a 1", "pass_a 0", "pass_b 0"]), "results name row pass_a twice");
      // A status is a canonical unpadded decimal, and a line with a no-break space is no blank line.
      refused(
        results(g, ["pass_a 00", "pass_b 0"]),
        "results line 2 is not <row> <status>: pass_a 00",
      );
      refused(
        results(g, ["pass_a 0", "\u00a0", "pass_b 0"]),
        "results line 3 is not <row> <status>: \u00a0",
      );
      passed(results(g, ["pass_a 0", " \t", "pass_b 0"]));
      // Status 255 is a row failure, and 256 refuses the file before any row output.
      const failed = results(g, ["pass_a 0", "pass_b 255"]);
      expect(failed.status).toBe(1);
      expect(failed.stdout).toMatch(/^row pass_b: fail \(status 255\)$/m);
      refused(
        results(g, ["pass_a 0", "pass_b 256"]),
        "results line 3 is not <row> <status>: pass_b 256",
      );
      // A results file or an export larger than the gate reads refuses before it is read.
      writeFileSync(g.resultsFile, `${g.header}\n${" ".repeat(65_536)}`);
      refused(
        dispositions(g, ["--results", g.resultsFile]),
        `${g.resultsFile} holds ${g.header.length + 1 + 65_536} bytes, more than the 65536 that the gate reads`,
      );
      // A file that reports a size within the limit refuses when it gives more bytes: on Linux, `/proc/self/environ`
      // of the gate reports 0 bytes and holds its environment.
      if (process.platform === "linux")
        refused(
          dispositions(g, ["--results", "/proc/self/environ"], {
            env: { DISPOSITIONS_PAD: "x".repeat(70_000) },
          }),
          "/proc/self/environ holds more than the 65536 bytes that the gate reads",
        );
      writeFileSync(g.exportFile, " ".repeat(262_145));
      refused(
        list(g),
        `${g.exportFile} holds 262145 bytes, more than the 262144 that the gate reads`,
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  // A named pipe without a writer refuses at once as no regular file. The run alone has the spawn budget as its child
  // deadline: a run that blocks in `open` gets SIGKILL there, so the case fails instead of waiting, and the case
  // ceiling covers the fixture setup and that run.
  it(
    "refuses a named pipe as the results file",
    () => {
      const g = gate(planCliContext());
      expect(spawnSync("mkfifo", [g.resultsFile]).status).toBe(0);
      const pipe = dispositions(g, ["--results", g.resultsFile], { deadlineMs: SPAWN_TIMEOUT_MS });
      expect(pipe.signal, "the run blocked on the named pipe").toBeNull();
      refused(pipe, `${g.resultsFile} is not a regular file`);
    },
    2 * SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses a results file for an earlier head",
    () => {
      const context = planCliContext();
      const previous = context.git("rev-parse", "HEAD");
      commit(context);
      const g = gate(context);
      const stale = g.header.replace(g.R, previous);
      refused(
        results(g, ["pass_a 0", "pass_b 0"], stale),
        `the results file is for ${stale}, not ${g.header}`,
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses a Reopened ID outside the rejection map",
    () => {
      const g = gate(planCliContext(), {
        thread: codePass(({ S, R }) => [
          codeResponse(R),
          codeRecord(R, S, [...REOPENED, "Reopened: none (#41-1)"]),
        ]),
      });
      refused(list(g), "the code record reopens nothing for #41-1, which the map does not reject");
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses a record with a backtick value",
    () => {
      const g = gate(planCliContext(), {
        thread: codePass(({ S, R }) => [
          codeResponse(R),
          codeRecord(R, S, ["Reopened: none (`#41-3`)", REOPENED[1]]),
        ]),
      });
      refused(
        list(g),
        "the record of code round 1 holds a line that is no field: Reopened: none (`#41-3`)",
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses a filing plan pass without its receipt",
    () => {
      const built = gate(planCliContext(), {
        thread: (values) => filingThread(values).filter((_, index) => index !== 2 && index !== 6),
      });
      refused(
        list(built, ROUND_3),
        `the pass response to plan round 3 files a follow-up issue, and no receipt For: ${built.posted[1]} comes before its record`,
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  it.each<{
    readonly label: string;
    readonly thread: (values: Values) => ReadonlyArray<Entry>;
    readonly overrides?: Overrides;
    readonly reason: string;
  }>([
    {
      label: "a code record without a response",
      thread: codePass(({ S, R }) => [codeRecord(R, S)]),
      reason: "code review round 1 has no single completion response before its record",
    },
    {
      label: "two complete code responses",
      thread: codePass(({ S, R }) => [codeResponse(R), codeResponse(R), codeRecord(R, S)]),
      reason: "code review round 1 has no single completion response before its record",
    },
    {
      label: "a response with two decisions",
      thread: codePass(({ S, R }) => [`${codeResponse(R)}\n\n${planPassLine()}`, codeRecord(R, S)]),
      reason: "the pass response to code round 1 does not agree with its record",
    },
    {
      label: "a Follow-up issue line in a record that files nothing",
      thread: codePass(({ S, R }) => [codeResponse(R), `${codeRecord(R, S)}\n${FOLLOW_UP}`]),
      reason: `the code pass of round 1 files no follow-up issue, but it holds ${FOLLOW_UP}`,
    },
    {
      label: "a filing record with another URL",
      thread: (values) =>
        filingWith(7, `${codeRecord(values.R, values.S, REOPENED, 4)}\n${OTHER_URL}`)(values),
      overrides: ROUND_3,
      reason: `the record of code round 3 names ${OTHER_URL}, not ${FOLLOW_UP}`,
    },
    {
      label: "a filing record without a Follow-up issue line",
      thread: filingWith(3, "Plan pass: item 3, round 3"),
      overrides: ROUND_3,
      reason: `the record of plan round 3 names no Follow-up issue line, not ${FOLLOW_UP}`,
    },
    {
      label: "a record with a URL that is no issue URL",
      thread: filingWith(3, `Plan pass: item 3, round 3\n${PAGE}`),
      overrides: ROUND_3,
      reason: `the record of plan round 3 holds ${PAGE}, which names no issue URL`,
    },
  ])(
    "refuses a disposition response check: $label",
    ({ thread, overrides, reason }) => {
      const built = gate(planCliContext(), { thread });
      refused(list(built, overrides), reason);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses a pass response whose Landing names another head",
    () => {
      const g = gate(planCliContext(), {
        thread: codePass(({ S, R }) => [codeResponse(OTHER_HEAD), codeRecord(R, S)]),
      });
      refused(list(g), "the pass response to code round 1 does not agree with its record");
    },
    SPAWN_TIMEOUT_MS,
  );
});

// `docks-kit plan record`: the record comment of a pass, built from the plan and its comments with the readers of the
// disposition gate. Each case stores the reviewed export in the object store, as `review-inputs --kind plan` does.
describe.skipIf(!PLAN_CLI_HOST_SUPPORTED)("plan record", () => {
  const RECORD_REFUSED = "record: refused: ";

  // A gated plan with `thread`, its reviewed export stored by its blob ID.
  function stored(options: GateOptions = {}): Gate {
    const g = gate(planCliContext(), options);
    expect(g.context.git("hash-object", "--no-filters", "-w", g.exportFile)).toBe(g.S);
    return g;
  }

  // The arguments of a code round 1 record.
  const CODE_ROUND: ReadonlyArray<string> = ["--phase", "code", "--round", "1"];

  // A `record` run of `g` with `args` after the issue number and `--repo`, the code round 1 arguments by default, and
  // the variables `env`.
  function record(
    g: Gate,
    args: ReadonlyArray<string> = CODE_ROUND,
    env?: NodeJS.ProcessEnv,
  ): PlanResult {
    return g.context.runWithEnv(
      { env },
      "record",
      String(g.number),
      "--repo",
      REVIEW_TARGET,
      ...args,
    );
  }

  // The `--input` mutation requests of the fake gh: one per post.
  const postCalls = (g: Gate): number =>
    g.context.loadState().calls.filter((call) => call.includes("--input")).length;

  // The thread of `passedThread` without its code record.
  const unrecorded = (values: Values): Array<Entry> => passedThread(values).slice(0, 5);

  const dashPrintFile = (g: Gate): void =>
    writeFileSync(join(g.context.scratch, "--print"), `${codeRecord(g.R, g.S)}\n`);

  it(
    "refuses --file --print with a file named --print on disk and no GitHub call",
    () => {
      const g = stored({ thread: unrecorded });
      dashPrintFile(g);
      g.context.updateState((state) => {
        state.calls = [];
      });
      const result = record(g, [...CODE_ROUND, "--file", "--print"]);
      expect(result.status).toBe(1);
      expect(result.stderr).toBe(`${RECORD_REFUSED}--file has no value\n`);
      expect(g.context.loadState().calls).toStrictEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses a --repo that takes the --print flag as its value with no GitHub call",
    () => {
      const g = stored({ thread: unrecorded });
      g.context.updateState((state) => {
        state.calls = [];
      });
      const result = g.context.runWithEnv(
        {},
        "record",
        String(g.number),
        "--repo",
        "--print",
        ...CODE_ROUND,
      );
      expect(result.status).toBe(1);
      expect(result.stderr).toBe(`${RECORD_REFUSED}--repo has no value\n`);
      expect(g.context.loadState().calls).toStrictEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "reads a record file named --print through a path that does not start with --",
    () => {
      const g = stored({ thread: unrecorded });
      dashPrintFile(g);
      g.context.updateState((state) => {
        state.clock = 1_000;
      });
      const result = record(g, [...CODE_ROUND, "--file", "./--print"]);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toMatch(/^record: posted the record of code round 1 of plan #\d+/);
      expect(postCalls(g)).toBe(1);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "prints the code record of a gated plan",
    () => {
      const g = stored({ thread: unrecorded });
      const result = record(g, [...CODE_ROUND, "--print"]);
      expect(result.status, result.stderr).toBe(0);
      // `#41/extra` is a rejected part that only the Dispositions list names, beside the inventory IDs.
      expect(result.stdout).toBe(`${codeRecord(g.R, g.S)}\n`);
      expect(postCalls(g)).toBe(0);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "posts the code record once",
    () => {
      const g = stored({ thread: unrecorded });
      // The fake gh dates a posted comment by its own clock; set it past the thread, so that the record follows the
      // comments that the harness dated by their IDs, as on GitHub.
      g.context.updateState((state) => {
        state.clock = 1_000;
      });
      const first = record(g);
      expect(first.status, first.stderr).toBe(0);
      const id = /as comment (\d+)$/m.exec(first.stdout)?.[1];
      expect(first.stdout).toBe(
        `record: posted the record of code round 1 of plan #${g.number} as comment ${id}\n`,
      );
      // A second run finds the record in the window and posts nothing.
      const second = record(g);
      expect(second.status, second.stderr).toBe(0);
      expect(second.stdout).toBe(first.stdout);
      expect(postCalls(g)).toBe(1);
      // The disposition gate takes the posted record.
      listed(list(g));
    },
    SPAWN_TIMEOUT_MS,
  );

  // The record of #426 code round 2 lacked a Reopened line; neither a record file nor a posted record may lack one.
  it.each([
    {
      label: "a record file",
      thread: unrecorded,
      args: (g: Gate): Array<string> => {
        const file = join(g.context.scratch, ".git", "record.txt");
        writeFileSync(file, `${codeRecord(g.R, g.S, [REOPENED[0]])}\n`);
        return ["--file", file];
      },
      reason: (): string => "the record file differs",
    },
    {
      label: "a posted record",
      thread: (values: Values): Array<Entry> => [
        ...unrecorded(values),
        codeRecord(values.R, values.S, [REOPENED[0]]),
      ],
      args: (): Array<string> => [],
      reason: (g: Gate): string => `comment ${g.posted[5]} differs from the record`,
    },
  ])(
    "refuses $label that differs",
    ({ thread, args, reason }) => {
      const g = stored({ thread });
      refuse(
        record(g, [...CODE_ROUND, ...args(g)]),
        `${RECORD_REFUSED}${reason(g)} at line 4, where the record reads ${REOPENED[1]}`,
      );
      expect(postCalls(g)).toBe(0);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "prints a plan record with its follow-up issue",
    () => {
      // The plan part of `filingThread`: the review of round 3, its pending response, and the receipt.
      const g = stored({ thread: (values) => filingThread(values).slice(0, 3) });
      const result = record(g, ["--phase", "plan", "--round", "3", "--print"]);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toBe(`Plan pass: item 3, round 3\n${FOLLOW_UP}\n`);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "prints the plan record of round 2 without a response heading",
    () => {
      // The response to round 1 was posted as its own comment, so the round 2 comment ends at its receipt.
      const g = stored({
        thread: (values) => [planReview(values.S, 2), planResponse(2)],
      });
      const result = record(g, ["--phase", "plan", "--round", "2", "--print"]);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toBe(`${planPassLine(2)}\n`);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses an ungated plan",
    () => {
      const g = stored({
        text: (number) => planText(number, { goal: "Fix the parser." }),
        thread: unrecorded,
      });
      refuse(
        record(g),
        `${RECORD_REFUSED}plan #${g.number} closes no other issue in its reviewed Goal, so it takes no record comment`,
      );
      expect(postCalls(g)).toBe(0);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "is listed by plan --help",
    () => {
      refuse(
        planCliContext().run("--help"),
        "usage: docks-kit plan <new|show|export|edit|status|step|list|stats|archive|retire|reopen|follow-up|follow-ups|dispositions|land-check|land-confirm|review-inputs|round-comment|record|base-blob|checkout-state> ...",
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  // A record file of `g` holding `text`, outside the checkout.
  const recordFile = (g: Gate, text: string): Array<string> => {
    const file = join(g.context.scratch, ".git", "record.txt");
    writeFileSync(file, text);
    return [...CODE_ROUND, "--file", file];
  };

  interface RecordCommandRefusal {
    readonly label: string;
    readonly thread?: (values: Values) => ReadonlyArray<Entry>;
    readonly live?: (text: string) => string;
    /** Whether the reviewed export is in the object store; the default stores it. */
    readonly store?: boolean;
    readonly arrange?: (g: Gate) => void;
    readonly args?: (g: Gate) => ReadonlyArray<string>;
    readonly env?: (g: Gate) => NodeJS.ProcessEnv;
    readonly reason: (g: Gate) => string;
  }

  // Refusals of `record`, from its arguments to the publication window of the post, on the `passedThread` variants.
  // A refusal posts nothing.
  it.each<RecordCommandRefusal>([
    {
      label: "Git older than 2.45",
      thread: unrecorded,
      env: (g) => {
        const bin = join(g.context.scratch, ".git", "old-git");
        mkdirSync(bin);
        writeFileSync(join(bin, "git"), "#!/bin/sh\necho 'git version 2.44.0'\n", { mode: 0o755 });
        return {
          PATH: `${bin}${PATH_DELIMITER}${GH_STUB_DIR}${PATH_DELIMITER}${process.env["PATH"] ?? ""}`,
        };
      },
      reason: () => "record needs Git 2.45 or later, and git reports git version 2.44.0",
    },
    {
      label: "an unknown --phase",
      thread: unrecorded,
      args: () => ["--phase", "both", "--round", "1"],
      reason: () => "invalid --phase: both (use plan or code)",
    },
    {
      label: "a --round with a leading zero",
      thread: unrecorded,
      args: () => ["--phase", "code", "--round", "01"],
      reason: () => "invalid --round: 01",
    },
    {
      label: "a body without a contract marker",
      thread: unrecorded,
      live: (text) => text.replace("<!-- plan-contract: v5 -->\n", ""),
      reason: (g) => `unreadable plan contract: #${g.number}`,
    },
    {
      label: "a plan with another owner",
      thread: unrecorded,
      arrange: (g) =>
        g.context.updateIssue(g.number, (entry) => {
          entry.assignees = ["someone-else"];
        }),
      reason: (g) => `plan #${g.number} is owned by someone-else`,
    },
    {
      label: "a plan with no assignee",
      thread: unrecorded,
      arrange: (g) =>
        g.context.updateIssue(g.number, (entry) => {
          entry.assignees = [];
        }),
      reason: (g) => `plan #${g.number} has no sole assignee`,
    },
    {
      label: "a plan without a plan pass",
      thread: (values) => passedThread(values).slice(3, 5),
      reason: (g) => `plan #${g.number} has no plan pass`,
    },
    {
      label: "an export not in the object store",
      thread: unrecorded,
      store: false,
      reason: (g) =>
        `the export of plan-review round 1, blob ${g.S}, is not in the object store; store it with git hash-object -w`,
    },
    {
      label: "a record file with an extra line",
      thread: unrecorded,
      args: (g) => recordFile(g, `${codeRecord(g.R, g.S)}\nReopened: none (#41-9)\n`),
      reason: () => "the record file differs at line 5, where the record ends",
    },
    {
      label: "a record file with a no-break space",
      thread: unrecorded,
      args: (g) => recordFile(g, `${codeRecord(g.R, g.S)}\n\u00a0\n`),
      reason: () => "the record file differs at line 5, where the record ends",
    },
    {
      label: "a post after its publication window",
      thread: unrecorded,
      env: () => ({ PLAN_CLI_ROUND_WINDOW_MS: "1" }),
      reason: () =>
        "the checks after the authorizing read passed the publication window of 1 ms; nothing was posted",
    },
  ])(
    "refuses $label",
    ({ thread, live, store, arrange, args, env, reason }) => {
      const options: GateOptions = { thread, live };
      const g = store === false ? gate(planCliContext(), options) : stored(options);
      arrange?.(g);
      refuse(record(g, args?.(g), env?.(g)), `${RECORD_REFUSED}${reason(g)}`);
      expect(postCalls(g)).toBe(0);
    },
    SPAWN_TIMEOUT_MS,
  );

  // The gate reads a filing item with a leading zero as its number, so the record of `item 03` or `item 04` names the
  // follow-up issue of the inline line of its response.
  it.each([
    {
      label: "plan pass item 03",
      thread: (values: Values): Array<Entry> => [
        filingThread(values)[0],
        `#### Manager response to round 3\n\nPlan pass: item 03, round 3\n\n${FOLLOW_UP}`,
      ],
      args: ["--phase", "plan", "--round", "3", "--print"],
      expected: (): string => `Plan pass: item 03, round 3\n${FOLLOW_UP}\n`,
    },
    {
      label: "code pass item 04",
      thread: (values: Values): Array<Entry> => [
        ...passedThread(values).slice(0, 3),
        codeReview(values.R, 1, LOW_FINDING),
        `#### Manager response to round 1\n\n${landingLine(values.R, "04")}\n\n${FOLLOW_UP}`,
      ],
      args: [...CODE_ROUND, "--print"],
      expected: (g: Gate): string => `${codeRecord(g.R, g.S, REOPENED, "04")}\n${FOLLOW_UP}\n`,
    },
  ])(
    "prints the record of $label",
    ({ thread, args, expected }) => {
      const g = stored({ thread });
      const result = record(g, args);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toBe(expected(g));
    },
    SPAWN_TIMEOUT_MS,
  );

  // A post that neither its result nor the reconciliation read confirms exits 3, also when an older comment of the
  // plan, the record of an earlier round on the same head, has the same body.
  it.each([
    { label: "an unconfirmed post", thread: unrecorded, round: 1 },
    {
      label: "an unconfirmed post beside an old record",
      thread: (values: Values): Array<Entry> => [
        ...passedThread(values).slice(0, 5),
        `${codeRecord(values.R, values.S)}\n`,
        codeReview(values.R, 2),
        `#### Manager response to round 2\n\n${landingLine(values.R)}`,
      ],
      round: 2,
    },
  ])(
    "reports $label",
    ({ thread, round }) => {
      const g = stored({ thread });
      g.context.updateState((state) => {
        state.addCommentErrorOnce = "Something went wrong while executing your query.";
      });
      const before = g.context.issue(g.number).comments?.length ?? 0;
      const result = record(g, ["--phase", "code", "--round", String(round)]);
      expect(result.status, result.stderr).toBe(3);
      expect(result.stderr).toBe(
        `record: unknown: the record of code round ${round} may have posted on plan #${g.number}; reconcile with its comments before any retry\n`,
      );
      expect(result.stdout).toBe("");
      expect(g.context.issue(g.number).comments?.length ?? 0).toBe(before);
    },
    SPAWN_TIMEOUT_MS,
  );
});

// Git older than 2.45 cannot turn off lazy fetches. This case runs on any Git: its fake git reports 2.44.0, and the
// gate refuses before any other git call.
describe.skipIf(!PLAN_CLI_HOST_SUPPORTED)("plan dispositions on an older Git", () => {
  it(
    "refuses Git older than 2.45 before any other git call",
    () => {
      const g = gate(planCliContext());
      const bin = join(g.context.scratch, ".git", "old-git");
      mkdirSync(bin);
      const calls = join(bin, "calls.log");
      writeFileSync(
        join(bin, "git"),
        `#!/bin/sh\necho "$@" >> "$DISPOSITIONS_GIT_LOG"\necho 'git version 2.44.0'\n`,
        { mode: 0o755 },
      );
      refused(
        list(g, {
          env: {
            PATH: `${bin}${PATH_DELIMITER}${GH_STUB_DIR}${PATH_DELIMITER}${process.env["PATH"] ?? ""}`,
            DISPOSITIONS_GIT_LOG: calls,
          },
        }),
        "the disposition gate needs Git 2.45 or later, and git reports git version 2.44.0",
      );
      expect(readFileSync(calls, "utf8")).toBe(
        "-c core.fsmonitor=false -c core.hooksPath=/dev/null --version\n",
      );
    },
    SPAWN_TIMEOUT_MS,
  );
});

describe("plan dispositions pure checks", () => {
  const RECORD_CODE_ARGS: ReadonlyArray<string> = [
    "--repo",
    REVIEW_TARGET,
    "--phase",
    "code",
    "--round",
    "1",
  ];

  it.each([
    {
      args: [...RECORD_CODE_ARGS, "--print", "--file"],
      problem: { kind: "no value", flag: "--file" },
      reason: "--file has no value",
    },
    {
      args: [...RECORD_CODE_ARGS, "--file", "--print"],
      problem: { kind: "no value", flag: "--file" },
      reason: "--file has no value",
    },
    {
      args: ["--repo", REVIEW_TARGET, "--phase", "code", "--file", "--round", "1", "--print"],
      problem: { kind: "no value", flag: "--file" },
      reason: "--file has no value",
    },
    {
      args: [...RECORD_CODE_ARGS, "--print", "--file="],
      problem: { kind: "unknown", flag: "--file=" },
      reason: "invalid option: --file=",
    },
    {
      args: [...RECORD_CODE_ARGS, "--print", "--file", ""],
      problem: { kind: "no value", flag: "--file" },
      reason: "--file has no value",
    },
    {
      args: [...RECORD_CODE_ARGS, "--print", "--file", "a", "--file", "b"],
      problem: { kind: "twice", flag: "--file" },
      reason: "invalid option: --file",
    },
    {
      args: [...RECORD_CODE_ARGS, "--print", "--print"],
      problem: { kind: "twice", flag: "--print" },
      reason: "invalid option: --print",
    },
    {
      args: ["--repo", REVIEW_TARGET, "--phase", "code", "--round", "--print", "1"],
      problem: { kind: "no value", flag: "--round" },
      reason: "--round has no value",
    },
    {
      args: ["--repo", REVIEW_TARGET, "--phase", "", "--round", "1", "--print"],
      problem: { kind: "no value", flag: "--phase" },
      reason: "--phase has no value",
    },
    {
      args: ["--repo", "--print", "--phase", "code", "--round", "1"],
      problem: { kind: "no value", flag: "--repo" },
      reason: "--repo has no value",
    },
  ] as const)("rejects malformed record flags $args: $reason", ({ args, problem, reason }) => {
    expect(readFlags(args, RECORD_FLAGS)).toStrictEqual(problem);
    expectOptionRefused(() => parseOptions(args, RECORD_FLAGS), reason);
  });

  it("rejects non-canonical round numbers", () => {
    expect(ROUND_NUMBER.test("01")).toBe(false);
    expect(ROUND_NUMBER.test("0")).toBe(false);
    expect(ROUND_NUMBER.test("1")).toBe(true);
    expect(ROUND_NUMBER.test("3")).toBe(true);
  });

  it.each(planTextFixtures)("checks plan text directly with $name", ({ text, reason }) => {
    const body = text(1);
    const check = (): void => {
      const exported = pureExport(body);
      passRecord(buildThread(passedThread(PURE_VALUES)).source, PURE_OWNER, "code", 1, exported);
    };
    if (reason === null) expect(check).not.toThrow();
    else expectRefused(check, reason);
  });

  it.each(RECORD_REFUSALS.map((row) => [row.label, row] as const))(
    "refuses a record without its pass response: %s",
    (_label, { phase, round, entries, reason }) => {
      const built = buildThread(entries);
      expectRefused(
        () => passRecord(built.source, PURE_OWNER, phase, round, DEFAULT_PURE_EXPORT),
        reason(built),
      );
    },
  );

  it.each([
    ["refuses a Landing line of item 5", 5],
    ["refuses a Landing line of item 6", 6],
  ] as const)("%s", (_title, item) => {
    const built = buildThread(
      codePass(({ S, R }) => [codeResponse(R, item), codeRecord(R, S, REOPENED, item)])(
        PURE_VALUES,
      ),
    );
    expectRefused(
      () => passRecord(built.source, PURE_OWNER, "code", 1, DEFAULT_PURE_EXPORT),
      `the Landing line reads item ${item}, which does not land`,
    );
  });

  it.each(["3", "03"])("refuses a Plan pass item %s record of round 1", (item) => {
    expect(completesPlanPass(item, 1)).toBe(false);
    expect(completesPlanPass(item, 2)).toBe(false);
    expect(completesPlanPass(item, 3)).toBe(true);
    expect(completesPlanPass("1", 1)).toBe(true);
    const built = buildThread([
      planReview(PURE_BLOB),
      `#### Manager response to round 1\n\nPlan pass: item ${item}, round 1\n\n${FOLLOW_UP}`,
      `Plan pass: item ${item}, round 1\n${FOLLOW_UP}`,
    ]);
    expectRefused(
      () => passRecord(built.source, PURE_OWNER, "plan", 1, DEFAULT_PURE_EXPORT),
      "Plan pass item 3 counts only from round 3, not round 1",
    );
  });

  it.each([1, 3])("takes a Code pass item 4 record of round %s", (round) => {
    const built = buildThread(responseTail(FOLLOW_UP, round)(PURE_VALUES));
    const result = passRecord(built.source, PURE_OWNER, "code", round, DEFAULT_PURE_EXPORT);
    expect(result.posted?.fullDatabaseId).toBe(built.posted.at(-1));
    expect(result.lines).toStrictEqual([
      landingLine(PURE_HEAD, 4),
      `Reviewed plan: blob ${PURE_BLOB}`,
      ...REOPENED,
      FOLLOW_UP,
    ]);
  });

  it("refuses passRecord when review verdict, round, or window fails", () => {
    const failedReview = buildThread([
      ...passedThread(PURE_VALUES).slice(0, 3),
      codeReview(PURE_HEAD, 1, LOW_FINDING, "fixes-required"),
    ]);
    expectRefused(
      () => passRecord(failedReview.source, PURE_OWNER, "code", 1, DEFAULT_PURE_EXPORT),
      "code review reads fixes-required, not pass",
    );

    const wrongRound = buildThread(passedThread(PURE_VALUES).slice(0, 5));
    expectRefused(
      () => passRecord(wrongRound.source, PURE_OWNER, "code", 2, DEFAULT_PURE_EXPORT),
      "the latest code review is round 1, not 2",
    );

    const laterReview = buildThread([
      ...passedThread(PURE_VALUES).slice(0, 5),
      `${planReview(PURE_BLOB, 2)}\n\n#### Manager response to round 1\n\nNo finding to answer.`,
    ]);
    expectRefused(
      () => passRecord(laterReview.source, PURE_OWNER, "code", 1, DEFAULT_PURE_EXPORT),
      "a later review follows code review round 1",
    );
  });

  it("counts no Reopened line outside the record comment", () => {
    const built = buildThread(
      codePass(({ S, R }) => [
        `${codeResponse(R)}\n\n${REOPENED[1]}`,
        codeRecord(R, S, [REOPENED[0]]),
      ])(PURE_VALUES),
    );
    expectRefused(
      () => passRecord(built.source, PURE_OWNER, "code", 1, DEFAULT_PURE_EXPORT),
      `comment ${built.posted[5]} differs from the record at line 4, where the record reads ${REOPENED[1]}`,
    );
  });

  it("refuses two record comments for one round", () => {
    const built = buildThread([...passedThread(PURE_VALUES), codeRecord(PURE_HEAD, PURE_BLOB)]);
    expectRefused(
      () => passRecord(built.source, PURE_OWNER, "code", 1, DEFAULT_PURE_EXPORT),
      "code review round 1 has two record candidates",
    );
  });

  it("refuses a round comment with two Reviewed export lines", () => {
    expectRefused(
      () =>
        planRoundReceipt(
          `${planReview(PURE_BLOB)}\n\nReviewed export: plan-review round 1 blob ${PURE_BLOB}`,
          1,
          PURE_BLOB,
        ),
      "plan review round 1 holds 2 Reviewed export lines",
    );
    expectRefused(
      () =>
        planRoundReceipt(
          [
            "### Plan review round 1",
            "",
            "Plan-review: pass",
            "",
            "Reviewed export: plan-review round 1 blob abc",
            "",
            `Reviewed export: plan-review round 1 blob ${PURE_BLOB}`,
          ].join("\n"),
          1,
          PURE_BLOB,
        ),
      "plan review round 1 holds 2 Reviewed export lines",
    );
  });

  it("refuses a receipt at another position", () => {
    expectRefused(
      () =>
        planRoundReceipt(
          [
            "### Plan review round 1",
            "",
            "Plan-review: pass",
            "",
            `Reviewed export: plan-review round 1 blob ${PURE_BLOB}`,
            "",
            "None.",
          ].join("\n"),
          1,
          PURE_BLOB,
        ),
      "plan review round 1 holds its Reviewed export line at another position",
    );
  });

  it("refuses disagreeing or multi-decision pass responses", () => {
    const plan = buildThread([
      planReview(PURE_BLOB),
      "#### Manager response to round 1\n\nPlan pass: item 3, round 1",
      planPassLine(),
    ]);
    expectRefused(
      () => passRecord(plan.source, PURE_OWNER, "plan", 1, DEFAULT_PURE_EXPORT),
      "the pass response to plan round 1 files a follow-up issue, and no receipt names its URL",
    );

    const both = buildThread(
      codePass(({ S, R }) => [`${codeResponse(R)}\n\n${planPassLine()}`, codeRecord(R, S)])(
        PURE_VALUES,
      ),
    );
    expectRefused(
      () => passRecord(both.source, PURE_OWNER, "code", 1, DEFAULT_PURE_EXPORT),
      "the pass response to code round 1 holds 2 pass lines",
    );
  });

  it("refuses a round 1 receipt that ends an unclosed fence", () => {
    expectRefused(
      () =>
        planRoundReceipt(
          [
            "### Plan review round 1",
            "",
            "Plan-review: pass",
            "",
            "```text",
            `Reviewed export: plan-review round 1 blob ${PURE_BLOB}`,
          ].join("\n"),
          1,
          PURE_BLOB,
        ),
      "plan review round 1 holds 0 Reviewed export lines",
    );
  });

  it("ignores a closed example with a receipt and a response heading above the real ones", () => {
    const reviewBody = [
      "### Plan review round 2",
      "",
      "Plan-review: pass",
      "",
      "An example of the layout:",
      "",
      "```text",
      `Reviewed export: plan-review round 2 blob ${OTHER_DIGEST}`,
      "#### Manager response to round 1",
      "```",
      "",
      `Reviewed export: plan-review round 2 blob ${PURE_BLOB}`,
      "",
      "#### Manager response to round 1",
      "",
      "Fixed the findings of round 1.",
    ].join("\n");
    expect(planRoundReceipt(reviewBody, 2, PURE_BLOB)).toBe(PURE_BLOB);
    const built = buildThread([reviewBody, planResponse(2), planPassLine(2)]);
    expect(checkPlanReceipt(built.source, PURE_BLOB).round).toBe(2);
    expect(
      passRecord(built.source, PURE_OWNER, "plan", 2, DEFAULT_PURE_EXPORT).posted?.fullDatabaseId,
    ).toBe(built.posted[2]);
  });

  it("checks HTML pre lines, inline triple backticks, and non-LF line breaks in round comments and records", () => {
    expectRefused(
      () =>
        planRoundReceipt(
          [
            "### Plan review round 1",
            "",
            "Plan-review: pass",
            "",
            "<pre>",
            "None.",
            "</pre>",
            "",
            `Reviewed export: plan-review round 1 blob ${PURE_BLOB}`,
          ].join("\n"),
          1,
          PURE_BLOB,
        ),
      "plan review round 1 holds markup that can hide an example: line 5",
    );

    expectRefused(
      () =>
        checkCodeRoundComment(
          "### Code review round 1\n\nCode-review: pass\n\n<pre>\nNone.\n</pre>",
          1,
          PURE_HEAD,
        ),
      "code review round 1 holds markup that can hide an example: line 5",
    );

    expect(
      checkCodeRoundComment(
        `### Code review round 1\n\nCode-review: pass\n\n  \`\`\`a\`\`\` is inline.\n\nReviewed head: ${PURE_HEAD} base tip ${PURE_HEAD}`,
        1,
        PURE_HEAD,
      ).head,
    ).toBe(PURE_HEAD);

    expectRefused(
      () => planRoundReceipt(planReview(PURE_BLOB).replace("None.", "None.\u2029"), 1, PURE_BLOB),
      "plan review round 1 holds a line break other than LF or CRLF: line 5",
    );

    const responseBreak = buildThread([
      planReview(PURE_BLOB),
      `${planResponse()}\rDone.`,
      planPassLine(),
    ]);
    expectRefused(
      () => passRecord(responseBreak.source, PURE_OWNER, "plan", 1, DEFAULT_PURE_EXPORT),
      "the pass response to plan round 1 holds a line break other than LF or CRLF: line 3",
    );

    const recordBreak = buildThread([planReview(PURE_BLOB), planResponse(), `${planPassLine()}\r`]);
    expectRefused(
      () => passRecord(recordBreak.source, PURE_OWNER, "plan", 1, DEFAULT_PURE_EXPORT),
      "the record of plan round 1 holds a line break other than LF or CRLF: line 1",
    );
  });

  it("takes no fenced or list-nested Landing line as corroboration", () => {
    for (const response of [
      `#### Manager response to round 1\n\n\`\`\`text\n${landingLine(PURE_HEAD)}\n\`\`\``,
      `#### Manager response to round 1\n\n- Example:\n${landingLine(PURE_HEAD)}`,
      `#### Manager response to round 1\n\n- Example:\n\u00a0\n${landingLine(PURE_HEAD)}`,
    ]) {
      const built = buildThread(codePass(({ S, R }) => [response, codeRecord(R, S)])(PURE_VALUES));
      expectRefused(
        () => passRecord(built.source, PURE_OWNER, "code", 1, DEFAULT_PURE_EXPORT),
        "code review round 1 has no single completion response",
      );
    }
  });

  it("ignores a receipt line under a quoted example", () => {
    const body = [
      "### Plan review round 1",
      "",
      "Plan-review: pass",
      "",
      "> Example:",
      `Reviewed export: plan-review round 1 blob ${OTHER_DIGEST}`,
      "",
      `Reviewed export: plan-review round 1 blob ${PURE_BLOB}`,
    ].join("\n");
    expect(planRoundReceipt(body, 1, PURE_BLOB)).toBe(PURE_BLOB);
  });

  it("takes a receipt directly before the response heading", () => {
    const built = buildThread([
      "### Plan review round 1\n\nPlan-review: repair\n\n- [medium] Step 2 names no file.",
      [
        "### Plan review round 2",
        "",
        "Plan-review: pass",
        "",
        "None.",
        "",
        `Reviewed export: plan-review round 2 blob ${PURE_BLOB}`,
        "#### Manager response to round 1",
        "",
        "Step 2 names its file.",
      ].join("\n"),
      planResponse(2),
      planPassLine(2),
    ]);
    expect(checkPlanReceipt(built.source, PURE_BLOB).round).toBe(2);
    expect(
      passRecord(built.source, PURE_OWNER, "plan", 2, DEFAULT_PURE_EXPORT).posted?.fullDatabaseId,
    ).toBe(built.posted[3]);
  });

  it("takes a Plan pass line directly after the response heading", () => {
    for (const response of [
      `#### Manager response to round 1\n${planPassLine()}`,
      `#### Manager response to round 1\n\n####\tResult\n${planPassLine()}`,
    ]) {
      const built = buildThread([planReview(PURE_BLOB), response, planPassLine()]);
      expect(
        passRecord(built.source, PURE_OWNER, "plan", 1, DEFAULT_PURE_EXPORT).posted?.fullDatabaseId,
      ).toBe(built.posted[2]);
    }
  });

  it("verifies receipt candidates directly", () => {
    const candidate = (id: string, body: string): ReceiptCandidate => {
      const comment: IssueComment = {
        fullDatabaseId: id,
        body,
        createdAt: "2026-01-01T00:00:00.000Z",
        author: { login: PURE_OWNER },
      };
      const found = receiptCandidate(comment);
      if (found === undefined) throw new Error(`expected receipt candidate for ${id}`);
      return found;
    };
    const whereOf = (receipt: ReceiptCandidate): string =>
      `the receipt ${receipt.comment.fullDatabaseId}`;
    const multiple = (count: number): string => `receipts for ${count} follow-up issues`;

    const valid = verifiedReceipts(
      [candidate("201", `${FOLLOW_UP}\nFor: 101`)],
      "101",
      whereOf,
      multiple,
    );
    expect(valid.first?.comment.fullDatabaseId).toBe("201");
    expect([...valid.lines]).toStrictEqual([FOLLOW_UP]);

    expectRefused(
      () =>
        verifiedReceipts(
          [candidate("201", `${FOLLOW_UP}\nFor: 101`), candidate("202", `${OTHER_URL}\nFor: 101`)],
          "101",
          whereOf,
          multiple,
        ),
      "receipts for 2 follow-up issues",
    );

    expectRefused(
      () =>
        verifiedReceipts([candidate("203", `${FOLLOW_UP}\nFor: 101\r`)], "101", whereOf, multiple),
      "the receipt 203 holds a line break other than LF or CRLF: line 2",
    );

    expectRefused(
      () => verifiedReceipts([candidate("204", `${PAGE}\nFor: 101`)], "101", whereOf, multiple),
      `the receipt 204 holds ${PAGE}, which names no issue URL`,
    );

    expectRefused(
      () =>
        verifiedReceipts([candidate("205", `${FOLLOW_UP}\nFor: 999`)], "101", whereOf, multiple),
      "the receipt 205 is not exactly its Follow-up issue line and the line For: 101",
    );
  });
});
