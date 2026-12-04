import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { ULTRA_LINE, post, postUltra, withGoal } from "../../lib/plan/grantFixtures";
import {
  PLAN_CLI_HOST_SUPPORTED,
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
  "The findings of #41.",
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
const ROWS = [
  "| pass_a | `true` | Exit 0 |",
  "| pass_b | `echo a \\| cat` | Prints `a` |",
  "| fail_c | `false` | Exit 1 |",
];
const gateRow = (number: number): string =>
  `| gate | \`docks-kit plan dispositions ${number} --export plan.md --head HEAD --export-sha256 S --round 1 --results results.txt\` | Exit 0 |`;
const OTHER_DIGEST = "0".repeat(64);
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

// A gated plan body as the helper writes it: Goal, the finding inventory and the Dispositions list in Research, the
// steps, and Acceptance with the gate row.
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
    `Reviewed export: plan-review round ${round} sha256 ${digest}`,
  ].join("\n");
const planPassLine = (round = 1): string => `Plan pass: item 1, round ${round}`;
const planResponse = (round = 1): string =>
  `#### Manager response to round ${round}\n\n${planPassLine(round)}`;
const codeReview = (round = 1): string =>
  `### Code review round ${round}\n\nCode-review: pass\n\nNone.`;
const landingLine = (head: string, item = 1): string =>
  `Landing: Code pass item ${item}, reviewed head ${head}`;
const codeResponse = (head: string, item = 1): string =>
  `#### Manager response to round 1\n\n${landingLine(head, item)}`;
const REOPENED = ["Reopened: none (#41-3)", "Reopened: none (#41/extra)"];
const codeRecord = (
  head: string,
  digest: string,
  reopened: ReadonlyArray<string> = REOPENED,
  item = 1,
): string => [landingLine(head, item), `Reviewed plan: sha256 ${digest}`, ...reopened].join("\n");

type Entry = string | { readonly text: string; readonly author: string };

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
  codeReview(),
  codeResponse(R),
  codeRecord(R, S),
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
}

function git(context: PlanCliContext, ...args: ReadonlyArray<string>): string {
  const result = spawnSync(
    "git",
    [
      "-c",
      "user.name=Plan CLI test",
      "-c",
      "user.email=plan-cli@example.invalid",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    {
      cwd: context.scratch,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: join(context.scratch, ".git", "test-global-config"),
        GIT_CONFIG_NOSYSTEM: "1",
      },
    },
  );
  expect(result.status, result.stderr).toBe(0);
  return result.stdout.trim();
}

const commit = (context: PlanCliContext): string => {
  git(context, "commit", "--quiet", "--allow-empty", "-m", "next");
  return git(context, "rev-parse", "HEAD");
};

// A gated plan at HEAD: the reviewed export in the review folder, the live body, and the comments of `thread`.
function gate(context: PlanCliContext, options: GateOptions = {}): Gate {
  const R = git(context, "rev-parse", "HEAD");
  const number = options.number ?? context.createPlan("gated plan");
  const text = (options.text ?? ((n: number) => planText(n)))(number);
  context.updateIssue(number, (entry) => {
    entry.body = (options.live ?? ((value: string) => value))(text);
  });
  const folder = join(context.scratch, ".git", "docks-review");
  mkdirSync(folder, { recursive: true });
  const exportFile = join(folder, `plan-${number}-reviewed.md`);
  writeFileSync(exportFile, text);
  const S = createHash("sha256").update(text, "utf8").digest("hex");
  for (const entry of (options.thread ?? passedThread)({ S, R })) {
    if (typeof entry === "string") post(context, number, entry);
    else post(context, number, entry.text, entry.author);
  }
  return {
    context,
    number,
    exportFile,
    resultsFile: join(folder, `dispositions-${number}-results.txt`),
    header: `results for plan #${number} head ${R} export ${S} code round 1`,
    S,
    R,
  };
}

interface Overrides {
  readonly head?: string;
  readonly digest?: string;
  readonly round?: string;
}

function dispositions(g: Gate, mode: ReadonlyArray<string>, overrides: Overrides = {}): PlanResult {
  return g.context.runWithEnv(
    {},
    "dispositions",
    String(g.number),
    "--export",
    g.exportFile,
    "--head",
    overrides.head ?? g.R,
    "--export-sha256",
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
  expect(result.stdout).toMatch(/^row pass_a: true$/m);
}

function passed(result: PlanResult, total = 4): void {
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toMatch(
    new RegExp(`^dispositions: ${total} of ${total} IDs and parts fixed or rejected$`, "m"),
  );
}

// The default thread with the plan pass entry at `index` replaced by `entry`.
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

describe.skipIf(!PLAN_CLI_HOST_SUPPORTED)("plan dispositions", () => {
  it(
    "lists each mapped row with its decoded command",
    () => {
      const g = gate(planCliContext());
      const result = list(g);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toBe("");
      expect(result.stdout).toBe(
        [
          `dispositions: plan #1 head ${g.R} export ${g.S} code round 1`,
          "closes: docksdocks/fixture#41",
          "row pass_a: true",
          "row pass_b: echo a | cat",
          RUN_INSTRUCTION,
          `results for plan #1 head ${g.R} export ${g.S} code round 1`,
          "",
        ].join("\n"),
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "exits 0 when every mapped row has status 0",
    () => {
      const g = gate(planCliContext());
      const result = results(g);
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
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses an export with another sha256",
    () => {
      const g = gate(planCliContext());
      refused(
        list(g, { digest: OTHER_DIGEST }),
        `${g.exportFile} has sha256 ${g.S}, not ${OTHER_DIGEST}`,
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
        `plan review round 1 reviewed round 1 sha256 ${OTHER_DIGEST}, not round 1 sha256 ${g.S}`,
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
          codeReview(),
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
            .replace("\nNot run.\n", "\npass_a: exit 0; pass_b: exit 0.\n"),
      });
      passed(results(g));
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
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses a checkout with an untracked file",
    () => {
      const context = planCliContext();
      const g = gate(context);
      writeFileSync(join(context.scratch, "stray.txt"), "stray\n");
      refused(list(g), "the checkout has changes: stray.txt");
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses when git status fails",
    () => {
      const context = planCliContext();
      const g = gate(context);
      writeFileSync(join(context.scratch, ".git", "index"), "damaged");
      refused(
        list(g),
        "git status --porcelain=v1 -z --untracked-files=all failed: fatal: .git/index: index file smaller than expected",
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses a code record without a Landing line",
    () => {
      const g = gate(planCliContext(), {
        thread: codePass(({ S, R }) => [
          codeResponse(R),
          [`Reviewed plan: sha256 ${S}`, ...REOPENED].join("\n"),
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
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses a Landing line of item 6",
    () => {
      const g = gate(planCliContext(), {
        thread: codePass(({ S, R }) => [codeResponse(R, 6), codeRecord(R, S, REOPENED, 6)]),
      });
      refused(list(g), "the Landing line reads item 6, which does not land");
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses an older --round after a newer code review",
    () => {
      const g = gate(planCliContext(), {
        thread: (values) => [...passedThread(values), codeReview(2)],
      });
      refused(list(g), "the latest code review is round 2, not 1");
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
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "gates a Goal that resolves an issue of another repository",
    () => {
      const g = gate(planCliContext(), {
        text: (number) =>
          planText(number, {
            goal: "Fix the parser.\n\nResolves: Other/Repo#7",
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
              `- [low] Step 4 quotes Reviewed export: plan-review round 1 sha256 ${values.S} in prose.`,
              "",
              `Reviewed export: plan-review round 1 sha256 ${values.S}`,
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
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses a results file for an earlier head",
    () => {
      const context = planCliContext();
      const previous = git(context, "rev-parse", "HEAD");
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
    "counts no Reopened line outside the record comment",
    () => {
      const g = gate(planCliContext(), {
        thread: codePass(({ S, R }) => [
          `${codeResponse(R)}\n\n${REOPENED[1]}`,
          codeRecord(R, S, [REOPENED[0]]),
        ]),
      });
      refused(list(g), "the code record has 0 lines Reopened: none (#41/extra)");
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses two record comments for one round",
    () => {
      const g = gate(planCliContext(), {
        thread: (values) => [...passedThread(values), codeRecord(values.R, values.S)],
      });
      refused(list(g), "code review round 1 has no single record comment with a Landing line");
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses a round comment with two Reviewed export lines",
    () => {
      const g = gate(planCliContext(), {
        thread: (values) =>
          replaced(
            PLAN_REVIEW,
            `${planReview(values.S)}\n\nReviewed export: plan-review round 1 sha256 ${values.S}`,
          )(values),
      });
      refused(list(g), "plan review round 1 holds 2 Reviewed export lines");
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses a receipt at another position",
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
              `Reviewed export: plan-review round 1 sha256 ${values.S}`,
              "",
              "None.",
            ].join("\n"),
          )(values),
      });
      refused(list(g), "plan review round 1 holds its Reviewed export line at another position");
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
      refused(list(g), "code review round 1 has no single record comment with a Landing line");
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses a record without its pass response",
    () => {
      const g = gate(planCliContext(), {
        thread: codePass(({ S, R }) => [codeRecord(R, S)]),
      });
      refused(list(g), "code review round 1 has no single completion response before its record");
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

  it(
    "refuses a round 1 receipt that ends an unclosed fence",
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
              "```text",
              `Reviewed export: plan-review round 1 sha256 ${values.S}`,
            ].join("\n"),
          )(values),
      });
      refused(list(g), "plan review round 1 holds 0 Reviewed export lines");
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "ignores a closed example with a receipt and a response heading above the real ones",
    () => {
      const g = gate(planCliContext(), {
        thread: ({ S, R }) => [
          [
            "### Plan review round 2",
            "",
            "Plan-review: pass",
            "",
            "An example of the layout:",
            "",
            "```text",
            `Reviewed export: plan-review round 2 sha256 ${OTHER_DIGEST}`,
            "#### Manager response to round 1",
            "```",
            "",
            `Reviewed export: plan-review round 2 sha256 ${S}`,
            "",
            "#### Manager response to round 1",
            "",
            "Fixed the findings of round 1.",
          ].join("\n"),
          planResponse(2),
          planPassLine(2),
          codeReview(),
          codeResponse(R),
          codeRecord(R, S),
        ],
      });
      listed(list(g));
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses a round comment with an HTML pre line",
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
              "<pre>",
              "None.",
              "</pre>",
              "",
              `Reviewed export: plan-review round 1 sha256 ${values.S}`,
            ].join("\n"),
          )(values),
      });
      refused(list(g), "plan review round 1 holds markup that can hide an example: line 5");
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "takes no fenced Landing line as corroboration",
    () => {
      const g = gate(planCliContext(), {
        thread: codePass(({ S, R }) => [
          `#### Manager response to round 1\n\n\`\`\`text\n${landingLine(R)}\n\`\`\``,
          codeRecord(R, S),
        ]),
      });
      refused(list(g), "code review round 1 has no single completion response before its record");
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "ignores a receipt line under a quoted example",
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
              "> Example:",
              `Reviewed export: plan-review round 1 sha256 ${OTHER_DIGEST}`,
              "",
              `Reviewed export: plan-review round 1 sha256 ${values.S}`,
            ].join("\n"),
          )(values),
      });
      listed(list(g));
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "takes no Landing line under a list item as corroboration",
    () => {
      const g = gate(planCliContext(), {
        thread: codePass(({ S, R }) => [
          `#### Manager response to round 1\n\n- Example:\n${landingLine(R)}`,
          codeRecord(R, S),
        ]),
      });
      refused(list(g), "code review round 1 has no single completion response before its record");
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "takes a receipt directly before the response heading",
    () => {
      const g = gate(planCliContext(), {
        thread: ({ S, R }) => [
          "### Plan review round 1\n\nPlan-review: repair\n\n- [medium] Step 2 names no file.",
          [
            "### Plan review round 2",
            "",
            "Plan-review: pass",
            "",
            "None.",
            "",
            `Reviewed export: plan-review round 2 sha256 ${S}`,
            "#### Manager response to round 1",
            "",
            "Step 2 names its file.",
          ].join("\n"),
          planResponse(2),
          planPassLine(2),
          codeReview(),
          codeResponse(R),
          codeRecord(R, S),
        ],
      });
      listed(list(g));
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "takes a Plan pass line directly after the response heading",
    () => {
      const g = gate(planCliContext(), {
        thread: replaced(PLAN_RESPONSE, `#### Manager response to round 1\n${planPassLine()}`),
      });
      listed(list(g));
    },
    SPAWN_TIMEOUT_MS,
  );
});
