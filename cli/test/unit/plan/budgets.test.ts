import { readFileSync, writeFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
  PLAN_CLI_HOST_SUPPORTED,
  type PlanCliContext,
  type PlanResult,
  body,
  expectSuccess,
  planCliContext,
  refuse,
} from "../../lib/plan/harness";
import { SPAWN_TIMEOUT_MS } from "../../lib/spawnTimeout";

// The split budgets (E4) and the scope-freeze advice of a started v5 plan (E3).
const SPLIT = /^advice: split into child plans: /m;

// A plan body of exactly `bytes` UTF-8 bytes: the Verification Results text pads it.
function bodyOfSize(bytes: number): string {
  const base = Buffer.byteLength(body().replace("Not run.", ""), "utf8");
  const text = body().replace("Not run.", "x".repeat(bytes - base));
  expect(Buffer.byteLength(text, "utf8")).toBe(bytes);
  return text;
}

// A step row with its own file, so rows need no Depends link.
function stepRow(index: number): string {
  return `| ${index} | step_${index} | Step ${index} | src/step-${index}.mjs | - | local | planned | Step ${index} works |`;
}

// A plan body with `count` step rows.
function bodyWithSteps(count: number): string {
  const rows = Array.from({ length: count }, (_, index) => stepRow(index + 1)).join("\n");
  return body().replace(/^\| 1 \| fix_parser .*$/m, rows);
}

// The GitHub limit of an issue body, in code points (contract, Normalization, advice, and refusals).
const BODY_LIMIT = 65_536;
// A pad character of one code point, four UTF-8 bytes, and two UTF-16 units.
const WIDE = "\u{1F600}";
// At most this many wide pad characters: a `new --goal` argument stays below the 128 KiB that Linux allows one argument.
const WIDE_PAD_MAX = 20_000;

function codePoints(text: string): number {
  const points = text[Symbol.iterator]();
  let count = 0;
  while (!points.next().done) count += 1;
  return count;
}

// `count` code points of padding: wide characters first, so the bytes and the UTF-16 units pass the count, then `x`.
function padding(count: number): string {
  const wide = Math.min(count, WIDE_PAD_MAX);
  return WIDE.repeat(wide) + "x".repeat(count - wide);
}

// `text` with its Verification Results text padded to exactly `size` code points.
function paddedBody(text: string, size: number): string {
  const padded = text.replace("Not run.", padding(size - codePoints(text.replace("Not run.", ""))));
  expect(codePoints(padded)).toBe(size);
  return padded;
}

// A prepared command: its run, and the issue body that it wrote.
interface LimitRun {
  readonly run: () => PlanResult;
  readonly written: () => string;
}

// Each command that writes a plan body, prepared so that the body that it writes holds `size` code points.
const LIMIT_CASES: ReadonlyArray<{
  readonly command: string;
  readonly prepare: (context: PlanCliContext, size: number) => LimitRun;
}> = [
  {
    command: "new",
    prepare: (context, size) => {
      const probe = context.run("new", "--title", "probe", "--goal", "x");
      expectSuccess(probe, "new probe");
      const latest = (): string => context.loadState().issues.at(-1)?.body ?? "";
      const goal = padding(size - (codePoints(latest()) - 1));
      // With no plan label in the repository, `new` creates labels before its issue: a refused body must create none.
      context.updateState((state) => {
        state.labels = {};
      });
      return {
        run: () => context.run("new", "--title", `limit ${size}`, "--goal", goal),
        written: latest,
      };
    },
  },
  {
    command: "edit",
    prepare: (context, size) => {
      const plan = context.createPlan(`edit ${size}`);
      const file = context.exported(plan);
      writeFileSync(file, paddedBody(readFileSync(file, "utf8"), size));
      return {
        run: () => context.run("edit", String(plan), "--file", file),
        written: () => context.issue(plan).body,
      };
    },
  },
  {
    command: "status",
    prepare: (context, size) => {
      const plan = context.createPlan(`status ${size}`, paddedBody(body(), size));
      return {
        run: () => context.run("status", String(plan), "ongoing"),
        written: () => context.issue(plan).body,
      };
    },
  },
  {
    command: "step",
    prepare: (context, size) => {
      const plan = context.createPlan(`step ${size}`);
      expectSuccess(context.run("status", String(plan), "ongoing"), "status ongoing");
      // `planned` becomes `in-flight`: the step adds two code points.
      context.updateIssue(plan, (entry) => {
        entry.body = paddedBody(entry.body, size - 2);
      });
      return {
        run: () => context.run("step", String(plan), "fix_parser", "in-flight"),
        written: () => context.issue(plan).body,
      };
    },
  },
];

// What a refused write must leave: every issue with its body and labels.
function issueState(context: PlanCliContext): string {
  return JSON.stringify(
    context.loadState().issues.map(({ number, body: text, labels }) => ({ number, text, labels })),
  );
}

function addComments(context: PlanCliContext, number: number, count: number): void {
  context.updateState((state) => {
    const entry = state.issues.find((candidate) => candidate.number === number);
    if (entry === undefined) throw new Error(`no issue #${number}`);
    entry.comments ??= [];
    state.nextComment ??= 1;
    for (let index = 0; index < count; index += 1) {
      const id = state.nextComment++;
      entry.comments.push({
        id,
        body: "Routine discussion.",
        author: "foreign-agent",
        createdAt: "2026-08-20T20:00:00Z",
      });
    }
  });
}

function shownAdvice(context: PlanCliContext, number: number): Array<string> {
  const shown = context.run("show", String(number));
  expectSuccess(shown, `show #${number}`);
  return shown.stdout.split("\n").filter((line) => SPLIT.test(line));
}

const SCOPE = (number: number): string =>
  `advice: check for new scope; move new work into a child plan (new --parent ${number})`;

function scopeAdvice(result: PlanResult): Array<string> {
  expectSuccess(result, "edit");
  return result.stdout.split("\n").filter((line) => line.startsWith("advice: check for new scope"));
}

describe.skipIf(!PLAN_CLI_HOST_SUPPORTED)("plan budgets", () => {
  it(
    "show advises a split for a body above 50,000 bytes and not for a body of 50,000 bytes",
    () => {
      const context = planCliContext();
      const over = context.createPlan("large body", bodyOfSize(50_001));
      expect(shownAdvice(context, over)).toStrictEqual([
        "advice: split into child plans: body is 50001 bytes (budget 50000)",
      ]);
      const atBudget = context.createPlan("body at budget", bodyOfSize(50_000));
      expect(shownAdvice(context, atBudget)).toStrictEqual([]);
      // The budget counts UTF-8 bytes: one two-byte character takes a body of 50,000 characters past it.
      const multibyte = context.createPlan(
        "multibyte body",
        bodyOfSize(50_000).replace("Fix the parser.", "Fix the pars\u00e9r."),
      );
      expect(shownAdvice(context, multibyte)).toStrictEqual([
        "advice: split into child plans: body is 50001 bytes (budget 50000)",
      ]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "show advises a split for 21 steps and not for 20 steps",
    () => {
      const context = planCliContext();
      expect(shownAdvice(context, context.createPlan("21 steps", bodyWithSteps(21)))).toStrictEqual(
        ["advice: split into child plans: 21 steps (budget 20)"],
      );
      expect(shownAdvice(context, context.createPlan("20 steps", bodyWithSteps(20)))).toStrictEqual(
        [],
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "show advises a split for 61 comments and not for 60 comments",
    () => {
      const context = planCliContext();
      const over = context.createPlan("61 comments");
      addComments(context, over, 61);
      expect(shownAdvice(context, over)).toStrictEqual([
        "advice: split into child plans: 61 comments (budget 60)",
      ]);
      const atBudget = context.createPlan("60 comments");
      addComments(context, atBudget, 60);
      expect(shownAdvice(context, atBudget)).toStrictEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "edit advises a split for each budget that the edited plan passes",
    () => {
      const context = planCliContext();
      const plan = context.createPlan("growing plan", bodyWithSteps(20));
      addComments(context, plan, 61);
      const base = Buffer.byteLength(context.issue(plan).body.replace("Not run.", ""), "utf8");
      const edited = context.edit(plan, (text) =>
        text
          .replace(
            "Not run.",
            "x".repeat(50_001 - base - Buffer.byteLength(`${stepRow(21)}\n`, "utf8")),
          )
          .replace(stepRow(20), `${stepRow(20)}\n${stepRow(21)}`),
      );
      expectSuccess(edited, "edit past every budget");
      expect(edited.stdout.split("\n").filter((line) => SPLIT.test(line))).toStrictEqual([
        "advice: split into child plans: body is 50001 bytes (budget 50000)",
        "advice: split into child plans: 21 steps (budget 20)",
        "advice: split into child plans: 61 comments (budget 60)",
      ]);
    },
    SPAWN_TIMEOUT_MS,
  );

  // One case per edit keeps the spawns of each case near one plan (see spawnTimeout.ts). Each case starts from a
  // started v5 plan; the removed-path case starts from a row that holds the second path, so its edit removes one.
  const row =
    "| 1 | fix_parser | Fix parser | src/parser.mjs | - | local | in-flight | Records round-trip |";
  const startedPlan = (context: PlanCliContext, text: string = body("in-flight")): number => {
    const plan = context.createPlan("started v5 plan", text);
    context.updateIssue(plan, (entry) => {
      entry.labels = ["plan", "plan:ongoing"];
    });
    return plan;
  };
  const twoPaths = (status: string): string =>
    body(status).replace("| src/parser.mjs |", "| src/parser.mjs, src/lexer.mjs |");
  // Each edit from `start` or the default body; a comma inside backticks belongs to its path, so a space after it names
  // a new path.
  const advisedEdits: Array<
    [name: string, change: (text: string) => string, start?: (status: string) => string]
  > = [
    [
      "an added row",
      (text: string): string =>
        text.replace(
          row,
          `${row}\n| 2 | add_docs | Add docs | docs/a.md | - | local | planned | Docs exist |`,
        ),
    ],
    [
      "an added Files path",
      (text: string): string =>
        text.replace("| src/parser.mjs |", "| src/parser.mjs, src/lexer.mjs |"),
    ],
    [
      "a changed Task",
      (text: string): string => text.replace("| Fix parser |", "| Rewrite parser |"),
    ],
    [
      "a changed Done when",
      (text: string): string =>
        text.replace("| Records round-trip |", "| Records and dates round-trip |"),
    ],
    [
      "a quoted path changed at its comma",
      (text: string): string => text.replace("| `src/a,b.ts` |", "| `src/a, b.ts` |"),
      (status: string): string => body(status).replace("| src/parser.mjs |", "| `src/a,b.ts` |"),
    ],
  ];
  it.each(advisedEdits)(
    "an edit of a started v5 plan advises a child plan for new rows, new paths, and changed Task or Done when: %s",
    (name, change, start) => {
      const context = planCliContext();
      const plan = startedPlan(context, start?.("in-flight"));
      expect(scopeAdvice(context.edit(plan, change)), name).toStrictEqual([SCOPE(plan)]);
    },
    SPAWN_TIMEOUT_MS,
  );

  const quietEdits: Array<
    [name: string, start: (status: string) => string, change: (text: string) => string]
  > = [
    ["an evidence edit", body, (text: string): string => text.replace("Not run.", "Smoke passed.")],
    [
      "a removed Files path",
      twoPaths,
      (text: string): string => text.replace("src/parser.mjs, src/lexer.mjs", "src/parser.mjs"),
    ],
    ["a no-op edit", body, (text: string): string => text],
  ];
  it.each(quietEdits)(
    "an edit of a started v5 plan gives no scope advice for %s",
    (name, start, change) => {
      const context = planCliContext();
      const plan = startedPlan(context, start("in-flight"));
      expect(scopeAdvice(context.edit(plan, change)), name).toStrictEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "an added row gets no scope advice before work starts or on a started v4 plan",
    () => {
      const context = planCliContext();
      const addRow = (text: string): string =>
        text.replace(
          /^(\| 1 \| fix_parser .*)$/m,
          "$1\n| 2 | add_docs | Add docs | docs/a.md | - | local | planned | Docs exist |",
        );
      const unstarted = context.createPlan("unstarted v5 plan");
      expect(scopeAdvice(context.edit(unstarted, addRow))).toStrictEqual([]);
      const legacy = context.createPlan("started v4 plan", body("in-flight", 4));
      context.updateIssue(legacy, (entry) => {
        entry.labels = ["plan", "plan:ongoing"];
      });
      expect(scopeAdvice(context.edit(legacy, addRow))).toStrictEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  // GitHub refuses a longer issue body only at the remote write, near the end of a run, so each command that writes a
  // plan body counts its code points first: a body of more bytes or UTF-16 units passes, one more code point refuses.
  it.each(LIMIT_CASES)(
    "$command takes 65,536 characters and refuses one more",
    ({ command, prepare }) => {
      const context = planCliContext();
      const fits = prepare(context, BODY_LIMIT);
      expectSuccess(fits.run(), `${command} at the limit`);
      const written = fits.written();
      expect(codePoints(written)).toBe(BODY_LIMIT);
      expect(Buffer.byteLength(written, "utf8")).toBeGreaterThan(BODY_LIMIT);
      expect(written.length).toBeGreaterThan(BODY_LIMIT);
      const over = prepare(context, BODY_LIMIT + 1);
      const before = issueState(context);
      context.updateState((state) => {
        state.calls = [];
      });
      refuse(
        over.run(),
        `the plan body holds ${BODY_LIMIT + 1} characters; GitHub takes at most 65536 in an issue body`,
      );
      expect(issueState(context), `${command} writes nothing`).toBe(before);
      const labelCreates = context
        .loadState()
        .calls.filter(([group, action]) => group === "label" && action === "create");
      expect(labelCreates, `${command} creates no label`).toEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );
});
