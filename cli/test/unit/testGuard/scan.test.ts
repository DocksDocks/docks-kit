import fc from "fast-check";
import { expect, it } from "vitest";

import { scanTestSource } from "../../../src/testGuard/scan";

/** The two lines above each row: the Vitest import and a callback that the rows pass. */
const PREFIX = ['import { describe, expect, it, test } from "vitest";', "const f = () => {};"];

const ASSERT_IMPORT = 'import assert from "node:assert/strict";';
const BUN_IMPORT = 'import { test as bt } from "bun:test";';

/** The source of one row: the prefix, the extra lines, then the row. */
const source = (lines: ReadonlyArray<string>): string => [...PREFIX, ...lines].join("\n");

type Row = { readonly lines: ReadonlyArray<string>; readonly file?: string };

/** The findings that a row expects. */
type Expected = {
  readonly findings: ReadonlyArray<{ line: number; column: number; form: string }>;
};

/** The scan result of each row, for one `toEqual` over the whole table. */
const scanRows = (rows: ReadonlyArray<Row>) =>
  rows.map((row) => ({
    row: row.lines.join(" / "),
    result: scanTestSource(source(row.lines), row.file ?? "a.test.ts"),
  }));

/** One finding of `form` at `line`:`column`. */
const found = (line: number, column: number, form: string): Expected => ({
  findings: [{ line, column, form }],
});

/** One `form` finding at each `[line, column]`, in that order. */
const foundEach = (
  form: string,
  ...positions: ReadonlyArray<readonly [number, number]>
): Expected => ({ findings: positions.map(([line, column]) => ({ line, column, form })) });

const NONE: Expected = { findings: [] };

/** The result that each row of `table` expects, in the shape of `scanRows`. */
const expectedRows = (table: ReadonlyArray<readonly [Row, Expected]>) =>
  table.map(([row, result]) => ({ row: row.lines.join(" / "), result }));

/** The scan result of each row as written, without the prefix. */
const scanWritten = (table: ReadonlyArray<readonly [Row, Expected]>) =>
  table.map(([row]) => ({
    row: row.lines.join(" / "),
    result: scanTestSource(row.lines.join("\n"), "a.test.ts"),
  }));

/** The finding of a `var` with a runner initializer that is no direct statement of its `var` scope. */
const offScopeVar = (name: string): string =>
  `unsupported test API: var ${name} outside the direct body of its var scope`;

it("refuses each form that guards no defect, at the position of its root name", () => {
  const literal = "literal-only assertion";
  const count = "assertion-count mark";
  const skip = "unconditional skip";
  const focus = "focus mark";
  const table: ReadonlyArray<readonly [Row, Expected]> = [
    [{ lines: ['expect([1, { a: "x" }]).not.toStrictEqual([-1, null])'] }, found(3, 1, literal)],
    [{ lines: ["expect.soft(`x`).toBe(true)"] }, found(3, 1, literal)],
    [{ lines: ["expect(1 as number).toBe(1)"] }, found(3, 1, literal)],
    [{ lines: ["expect(<number>1).toBe(1)"] }, found(3, 1, literal)],
    [{ lines: ["expect(1).toBe((<number>1)!)"] }, found(3, 1, literal)],
    [{ lines: ["expect([(<number>1)!]).toEqual([1])"] }, found(3, 1, literal)],
    [
      {
        lines: [
          'import * as v from "bun:test";',
          'it("a", ({ expect: v }) => {',
          "  v(1).toBe(1);",
          "  { const v = f; v(1).toBe(1); }",
          "  v(1).toBe(1);",
          "});",
          'v.xit("b", f);',
        ],
      },
      {
        findings: [
          { line: 5, column: 3, form: literal },
          { line: 7, column: 3, form: literal },
          { line: 9, column: 1, form: skip },
        ],
      },
    ],
    [{ lines: ["expect.assert(true)"] }, found(3, 1, literal)],
    [{ lines: ["assert.ok(true)"] }, found(3, 1, literal)],
    [{ lines: ["globalThis.expect(1).toBe(1)"] }, found(3, 1, literal)],
    [{ lines: [ASSERT_IMPORT, "assert.equal(1, 1);"] }, found(4, 1, literal)],
    [{ lines: ['it("a", ({ expect: e }) => { e(1).toBe(1); });'] }, found(3, 30, literal)],
    [{ lines: ['it("a", (c) => c.expect(1).toBe(1));'] }, found(3, 16, literal)],
    [
      { lines: ['it.for([1])("a", (r, { expect: e }) => { e(1).toBe(1); });'] },
      found(3, 42, literal),
    ],
    [{ lines: ["expect.assertions(2)"] }, found(3, 1, count)],
    [{ lines: ["expect.hasAssertions()"] }, found(3, 1, count)],
    [{ lines: ['test.todo("a")'] }, found(3, 1, skip)],
    [{ lines: ['test("a")'] }, found(3, 1, skip)],
    [{ lines: ['test("a", undefined)'] }, found(3, 1, skip)],
    [{ lines: ['test("a", {}, undefined)'] }, found(3, 1, skip)],
    [{ lines: ['test("a", undefined, 5000)'] }, found(3, 1, skip)],
    [{ lines: ['test("a", 5000)'] }, found(3, 1, skip)],
    [{ lines: ['test("a", (undefined as never))'] }, found(3, 1, skip)],
    [{ lines: ['describe.each([1])("a", { timeout: 1 })'] }, found(3, 1, skip)],
    [{ lines: ['describe.skip.each([1])("a", f)'] }, found(3, 1, skip)],
    [{ lines: ['it.skipIf(true)("a", f)'] }, found(3, 1, skip)],
    [{ lines: ['test.runIf(false)("a", f)'] }, found(3, 1, skip)],
    [{ lines: ['test.skip.skipIf(false)("a", f)'] }, found(3, 1, skip)],
    [{ lines: [BUN_IMPORT, 'bt.if(0)("a", f);'] }, found(4, 1, skip)],
    [{ lines: [BUN_IMPORT, 'bt.todoIf(1)("a", f);'] }, found(4, 1, skip)],
    [{ lines: ['test["only"]("a", f)'] }, found(3, 1, focus)],
    [{ lines: ['suite.only("a", f)'] }, found(3, 1, focus)],
    [{ lines: ['globalThis.test.only("a", f)'] }, found(3, 1, focus)],
    [{ lines: ['test.extend({}).only("a", f)'] }, found(3, 1, focus)],
    [
      { lines: ["const integration = test.extend({});", 'integration.only("a", f);'] },
      found(4, 1, focus),
    ],
    [{ lines: ['import * as v from "vitest";', 'v.test.only("a", f);'] }, found(4, 1, focus)],
    [{ lines: ['const s = `${it.only("a", f)}`;'] }, found(3, 14, focus)],
    [{ lines: ['it.only("a", () => <div />);'], file: "a.tsx" }, found(3, 1, focus)],
    [{ lines: ['describe("g", (t) => { t.only("a", f); });'] }, found(3, 24, focus)],
    [{ lines: ['it!.only("a", f)'] }, found(3, 1, focus)],
    [{ lines: ['(test as typeof test).only("a", f)'] }, found(3, 2, focus)],
    [{ lines: ['test.each`a ${1}`("a", { skip: true }, f)'] }, found(3, 24, "modifier option")],
    [{ lines: ['it.for`a`("a", (r, { expect: e }) => { e(1).toBe(1); })'] }, found(3, 40, literal)],
    [
      {
        lines: ["const cases = test.for([1]);", 'cases("a", (r, { expect: e }) => e(1).toBe(1));'],
      },
      found(4, 34, literal),
    ],
    [
      { lines: ['describe("g", () => { custom.only("a", f); }); const custom = test.extend({});'] },
      found(3, 23, focus),
    ],
    [
      { lines: ['describe("g", () => { custom.only("a", f); }); let custom = test.extend({});'] },
      found(3, 23, focus),
    ],
    [
      {
        lines: [
          'switch (f) { case 1: describe("g", () => { c.only("a", f); }); const c = test.extend({}); }',
        ],
      },
      found(3, 44, focus),
    ],
    [{ lines: ['test.describe("g", (t) => t.only("a", f))'] }, found(3, 27, focus)],
    [{ lines: ["(expect<number>)(1).toBe(1)"] }, found(3, 2, literal)],
    [{ lines: ['test.describe("g", opts, (t) => t.only("a", f))'] }, found(3, 33, focus)],
    [{ lines: ['test("a", opts, ({ expect }) => expect(1).toBe(1))'] }, found(3, 33, literal)],
    [{ lines: ['test("a", ({ expect }) => expect(1).toBe(1), ...t)'] }, found(3, 27, literal)],
    [{ lines: ['describe("g", f).test.skipIf(true)("a", f)'] }, found(3, 1, skip)],
    [{ lines: ['namespace N { var it = f; } it.only("a", f);'] }, found(3, 29, focus)],
    [{ lines: ['it("a", ({ ["expect"]: e }) => e(1).toBe(1));'] }, found(3, 32, literal)],
    [{ lines: ["expect({ 1n: true }).toEqual({ 1n: true })"] }, found(3, 1, literal)],
  ];
  expect(scanRows(table.map(([row]) => row))).toEqual(
    table.map(([row, result]) => ({ row: row.lines.join(" / "), result })),
  );
});

it("passes each form whose effect depends on the code or the environment", () => {
  const rows: ReadonlyArray<Row> = [
    { lines: ["expect(f()).toBe(1)"] },
    { lines: ["expect((<number>f())!).toBe(1)"] },
    { lines: ["expect(1).toEqual({ n: <number>f() })"] },
    { lines: ["expect(1).toEqual(expect.any(Number))"] },
    { lines: [ASSERT_IMPORT, 'assert.fail("x");'] },
    { lines: ['it.skipIf(false)("a", f)'] },
    { lines: ['it.runIf(true)("a", f)'] },
    { lines: ['it.skipIf(process.platform === "win32")("a", f)'] },
    { lines: ['const onLinux = it.runIf(process.platform === "linux");'] },
    { lines: ['it("a", f, 5000)'] },
    { lines: ['it("a", { timeout: 5 }, f)'] },
    { lines: [BUN_IMPORT, 'bt("a", f, { timeout: 5 });'] },
    { lines: ['test("a", (() => expect(f()).toBe(1)) as () => void)'] },
    { lines: ['test("a", g)'] },
    { lines: ['test(...["a", () => expect(readValue()).toBe("ok")])'] },
    { lines: ["const integration = test.extend({ skip: true });"] },
    { lines: ['test.each([{ only: 1 }])("a", f)'] },
    { lines: ['it.each([{ expect: f }])("a", ({ expect }) => { expect(1).toBe(1); })'] },
    { lines: ['{ const globalThis = { test: { only: f } }; globalThis.test.only("a"); }'] },
    { lines: ['obj.it.only("a", f)'] },
    { lines: ['{ const test = { only: f }; test.only("a"); }'] },
    { lines: ['if (f) {} /it.only(n)/.test("x");'] },
    { lines: ["test.beforeEach(f);", "test.override({ config: 1 });"] },
    { lines: ['bench.from("baseline", "./baseline.json")'] },
    { lines: ['test("n", undefined, () => expect(f()).toBe(1))'] },
    { lines: ["const cases = test.each([1]);", 'cases("a", (c) => c.expect(1).toBe(1));'] },
    {
      lines: [
        'import { describe as bd, test as bt } from "bun:test";',
        'bd(() => { bt("a", f); });',
      ],
    },
    { lines: ["test.toString()"] },
    { lines: ['import type { TestContext } from "node:test";'] },
  ];
  expect(scanRows(rows)).toEqual(
    rows.map((row) => ({ row: row.lines.join(" / "), result: { findings: [] } })),
  );
  // A CommonJS file may return at the top level; it holds no import of the prefix.
  expect(scanTestSource("if (!globalThis.x) return;\nmodule.exports = 1;\n", "a.cjs")).toEqual({
    findings: [],
  });
});

it("reports a modifier option or an unclear member for review", () => {
  const option = "modifier option";
  const unclear = "unclear member";
  const table: ReadonlyArray<readonly [Row, Expected]> = [
    [{ lines: ['test("a", { skip: false }, f)'] }, found(3, 11, option)],
    [
      { lines: ['test.skip("a", { skip: x }, f)'] },
      {
        findings: [
          { line: 3, column: 1, form: "unconditional skip" },
          { line: 3, column: 16, form: option },
        ],
      },
    ],
    [{ lines: ['test("a", { ...o }, f)'] }, found(3, 11, option)],
    [{ lines: [BUN_IMPORT, 'bt("a", f, { only: true })'] }, found(4, 12, option)],
    [{ lines: ['test[mode]("a", f)'] }, found(3, 1, unclear)],
    [{ lines: ['test[["only"]]("a", f)'] }, found(3, 1, unclear)],
    [{ lines: ['test[`only`]("a", f)'] }, found(3, 1, unclear)],
    [
      { lines: ['test[mode]("a", { only: true }, f)'] },
      {
        findings: [
          { line: 3, column: 1, form: unclear },
          { line: 3, column: 17, form: option },
        ],
      },
    ],
  ];
  expect(scanRows(table.map(([row]) => row))).toEqual(
    table.map(([row, result]) => ({ row: row.lines.join(" / "), result })),
  );
});

it("names each unsupported test API", () => {
  const table: ReadonlyArray<readonly [string, number, string]> = [
    ['import test from "node:test";', 1, "node:test"],
    ['const { test: t } = require("vitest");', 21, "require vitest"],
    ['const assert = require("node:assert");', 16, "require node:assert"],
    ['void import("node:test");', 6, "import node:test"],
    ['import { describe } from "@jest/globals";', 1, "@jest/globals"],
    ['xit("a", f);', 1, "global xit"],
    ['import v from "vitest";', 1, "vitest default import"],
    ['import t = require("node:test");', 1, "require node:test"],
    ['import { default as v } from "vitest";', 1, "vitest default import"],
  ];
  expect(table.map(([text]) => scanTestSource(text, "a.test.ts"))).toEqual(
    table.map(([, column, api]) => found(1, column, `unsupported test API: ${api}`)),
  );
});

it("reports a registration through a Bun skip alias as one unconditional skip", () => {
  const skip = "unconditional skip";
  const table: ReadonlyArray<readonly [Row, Expected]> = [
    [
      { lines: ['import { xit as skip } from "bun:test";', 'skip("example", f);'] },
      found(4, 1, skip),
    ],
    [
      {
        lines: ['import { xtest, xdescribe as xd } from "bun:test";', 'xtest("a", f); xd("g", f);'],
      },
      foundEach(skip, [4, 1], [4, 16]),
    ],
    [
      { lines: ['import * as b from "bun:test";', 'b.xit("a", f); b.xdescribe("g", f);'] },
      foundEach(skip, [4, 1], [4, 16]),
    ],
    [
      { lines: ['import * as b from "bun:test";', "const run = b.xit;", 'run("case", f);'] },
      found(5, 1, skip),
    ],
  ];
  expect(scanRows(table.map(([row]) => row))).toEqual(expectedRows(table));
});

it("names a Jasmine global called as a static member of globalThis", () => {
  const table: ReadonlyArray<readonly [Row, Expected]> = [
    [{ lines: ['globalThis.xit("a", f);'] }, found(1, 1, "unsupported test API: global xit")],
    [
      { lines: ['globalThis["fdescribe"]("g", f);'] },
      found(1, 1, "unsupported test API: global fdescribe"),
    ],
  ];
  expect(scanWritten(table)).toEqual(expectedRows(table));
});

it("passes an imported fail under any local name", () => {
  const table: ReadonlyArray<readonly [Row, Expected]> = [
    [
      {
        lines: [
          'import { fail as missingError } from "node:assert/strict";',
          'missingError("expected an error");',
        ],
      },
      NONE,
    ],
    [{ lines: ['import { fail } from "node:assert";', 'fail("x");'] }, NONE],
  ];
  expect(scanRows(table.map(([row]) => row))).toEqual(expectedRows(table));
});

it("lets no erased ambient declaration hide a test global", () => {
  const literal = "literal-only assertion";
  const table: ReadonlyArray<readonly [Row, Expected]> = [
    [
      { lines: ['declare const expect: typeof import("vitest").expect;', "expect(1).toBe(1);"] },
      found(2, 1, literal),
    ],
    [
      { lines: ["declare function expect(value: unknown): void;", "expect(1).toBe(1);"] },
      found(2, 1, literal),
    ],
    [
      { lines: ["namespace expect { export type Input = string; }", "expect(1).toBe(1);"] },
      found(2, 1, literal),
    ],
    [
      { lines: ['it("a", () => { declare var expect: unknown; expect(1).toBe(1); });'] },
      found(1, 46, literal),
    ],
    [{ lines: ["namespace expect { export const x = 1; }", "expect(1).toBe(1);"] }, NONE],
    [{ lines: ['module "fixture";', "expect(1).toBe(1);"] }, found(2, 1, literal)],
    [
      { lines: ['import type expect = require("node:assert");', "expect(1).toBe(1);"] },
      found(2, 1, literal),
    ],
    [
      {
        lines: [
          "namespace expect.assert { export function ok(value: boolean) { return value; } }",
          "expect.assert.ok(true);",
        ],
      },
      NONE,
    ],
  ];
  expect(scanWritten(table)).toEqual(expectedRows(table));
});

it("names a var with a test runner initializer off the top of its function as unsupported", () => {
  const table: ReadonlyArray<readonly [Row, Expected]> = [
    [
      {
        lines: [
          'describe("g", () => custom.only("a", f)); { const local = test.extend({}); var custom = local; }',
        ],
      },
      found(3, 80, offScopeVar("custom")),
    ],
    [
      {
        lines: ['custom?.only("a", f); { const local = test.extend({}); var custom = local; }'],
      },
      found(3, 60, offScopeVar("custom")),
    ],
    [
      {
        lines: [
          'import { xit } from "bun:test";',
          'function register(t) { t("runs", f); { const local = xit; var t = local; } }',
        ],
      },
      found(4, 63, offScopeVar("t")),
    ],
    [
      { lines: ['describe("g", (t) => { t.only("a", f); var t = test.extend({}); });'] },
      found(3, 24, "focus mark"),
    ],
    [
      {
        lines: ['function register(t) { (() => t("runs", f))(); var t = test.extend({}); }'],
      },
      NONE,
    ],
    [{ lines: ["if (enabled) var run = test;"] }, found(3, 18, offScopeVar("run"))],
    [
      {
        lines: [
          'class Cases { static { const local = test; if (enabled) var run = local; run?.("case", f); } }',
        ],
      },
      found(3, 61, offScopeVar("run")),
    ],
    [{ lines: ["{ var n = 1; }"] }, NONE],
    [
      { lines: ['if (enabled) { var { describe: suite } = test; } suite?.only("group", f);'] },
      found(3, 20, offScopeVar("suite")),
    ],
    [
      { lines: ["if (enabled) var { only: focused } = test;"] },
      found(3, 18, offScopeVar("focused")),
    ],
    [
      { lines: ["{ const local = test; var { skip: register } = local; }"] },
      found(3, 27, offScopeVar("register")),
    ],
    [{ lines: ["if (debug) { var description = test.toString(); }"] }, NONE],
    [{ lines: ["if (enabled) var label = test.name;"] }, NONE],
    [{ lines: ["if (enabled) var label = test.toLocaleString();"] }, NONE],
    [{ lines: ["if (enabled) var proto = test.prototype;"] }, NONE],
    [
      { lines: ["if (enabled) var choose = describe.skipIf;"] },
      found(3, 18, offScopeVar("choose")),
    ],
    [
      { lines: ["{ const pick = describe.runIf; var choose = pick; }"] },
      found(3, 36, offScopeVar("choose")),
    ],
    [
      { lines: ["const choose = describe.skipIf; if (enabled) var run = choose(true);"] },
      // The alias keeps the `skipIf` method, so its call also reads the literal condition.
      {
        findings: [
          { line: 3, column: 50, form: offScopeVar("run") },
          { line: 3, column: 56, form: "unconditional skip" },
        ],
      },
    ],
    [
      { lines: ['describe("g", () => custom.only("a", f)); { var custom = test.extend({}); }'] },
      found(3, 49, offScopeVar("custom")),
    ],
  ];
  expect(scanRows(table.map(([row]) => row))).toEqual(expectedRows(table));
});

it("reports a todo suite whose result registers a child", () => {
  const table: ReadonlyArray<readonly [Row, Expected]> = [
    [{ lines: ['describe("group").test("case", f)'] }, found(3, 1, "unconditional skip")],
    [{ lines: ['describe("group", f).test("case", f)'] }, NONE],
    [{ lines: ['describe("group", null, () => {}).test("case", f)'] }, NONE],
    [{ lines: ['describe("group", null, f).test("case", f)'] }, NONE],
  ];
  expect(scanRows(table.map(([row]) => row))).toEqual(expectedRows(table));
});

it("reads assert.strict of node:assert as the assert", () => {
  const table: ReadonlyArray<readonly [Row, Expected]> = [
    [
      { lines: ['import assert from "node:assert";', "assert.strict.equal(1, 1);"] },
      found(2, 1, "literal-only assertion"),
    ],
    [{ lines: ['import assert from "node:assert";', 'assert.strict.fail("x");'] }, NONE],
  ];
  expect(scanWritten(table)).toEqual(expectedRows(table));
});

it("reports a file that does not parse with the parser message and position", () => {
  const table: ReadonlyArray<readonly [string, string, string, number]> = [
    ['it("a", () => {', "a.test.ts", "Unexpected token", 16],
    ["const x = <div />;", "a.test.ts", 'Unexpected token, expected ","', 16],
    ['const s = "open;', "a.test.ts", "Unterminated string constant.", 11],
  ];
  expect(table.map(([row, file]) => scanTestSource(source([row]), file))).toEqual(
    table.map(([, , message, column]) => ({ unparsable: { message, line: 3, column } })),
  );
});

/** Refused rows with the column of their finding; none holds a backslash, a backtick, `${`, or `*\/`. */
const REFUSED_ROWS: ReadonlyArray<readonly [string, number, string]> = [
  ['it.only("a", f);', 1, "focus mark"],
  ["expect(1).toBe(1);", 1, "literal-only assertion"],
  ["expect.assertions(1);", 1, "assertion-count mark"],
  ['test.todo("a");', 1, "unconditional skip"],
  ['it.skipIf(true)("a", f);', 1, "unconditional skip"],
  ['test("a", { skip: false }, f);', 11, "modifier option"],
  ['test[mode]("a", f);', 1, "unclear member"],
];

it("a refused form is one finding as code and none in a comment, a string, or template text", () => {
  fc.assert(
    fc.property(
      fc.constantFrom(...REFUSED_ROWS),
      fc.nat({ max: 30 }),
      ([row, column, form], blanks) => {
        const padding = Array.from({ length: blanks }, () => "");
        const scan = (line: string) => scanTestSource(source([...padding, line]), "a.test.ts");
        expect(scan(row)).toEqual(found(3 + blanks, column, form));
        const escaped = row
          .replaceAll("\\", "\\\\")
          .replaceAll("`", "\\`")
          .replaceAll("${", "\\${");
        for (const inert of [
          `// ${row}`,
          `/* ${row} */`,
          `const s = ${JSON.stringify(row)};`,
          `const t = \`${escaped}\`;`,
        ]) {
          expect(scan(inert)).toEqual({ findings: [] });
        }
      },
    ),
    { numRuns: 100 },
  );
});

it("scans deeply nested binary expressions without overflowing the stack", () => {
  expect(scanTestSource(`${"a+".repeat(13_000)}it.skip(1)`, "a.test.ts")).toEqual({
    findings: [{ line: 1, column: 26_001, form: "unconditional skip" }],
  });
  expect(scanTestSource(`var x = ${"a+".repeat(13_000)}it.skip(1)`, "a.test.ts")).toEqual({
    findings: [{ line: 1, column: 26_009, form: "unconditional skip" }],
  });
});

it("catches chained Jasmine global calls while ignoring non-calls and shadowed locals", () => {
  const table: ReadonlyArray<readonly [Row, Expected]> = [
    [{ lines: ['fit.each([1])("a", f);'] }, found(1, 1, "unsupported test API: global fit")],
    [{ lines: ['xit.each([1])("a", f);'] }, found(1, 1, "unsupported test API: global xit")],
    [
      { lines: ['fdescribe.each([1])("g", f);'] },
      found(1, 1, "unsupported test API: global fdescribe"),
    ],
    [
      { lines: ['xdescribe.each([1])("g", f);'] },
      found(1, 1, "unsupported test API: global xdescribe"),
    ],
    [
      { lines: ['globalThis.fit.each([1])("a", f);'] },
      found(1, 1, "unsupported test API: global fit"),
    ],
    [{ lines: ["const len = fit.length;"] }, NONE],
    [{ lines: ["const ref = globalThis.fit;"] }, NONE],
    [{ lines: ['const fit = { each: () => () => {} }; fit.each([1])("a", f);'] }, NONE],
  ];
  expect(scanWritten(table)).toEqual(expectedRows(table));
});

it("does not emit false modifier option findings for override or condition calls", () => {
  const table: ReadonlyArray<readonly [Row, Expected]> = [
    [{ lines: ["test.override({ ...base });"] }, NONE],
    [{ lines: ["test.override({ skip: () => 1 });"] }, NONE],
    [{ lines: ['test.skipIf({ ...cfg })("a", f);'] }, NONE],
    [{ lines: ['test.skipIf({ skip: true })("a", f);'] }, found(3, 1, "unconditional skip")],
  ];
  expect(scanRows(table.map(([row]) => row))).toEqual(expectedRows(table));
});

it("evaluates __proto__ keys in literal object expressions without invoking Object.prototype setters", () => {
  const rootProto: object = Object.getPrototypeOf({});
  const protoDescriptor = Object.getOwnPropertyDescriptor(rootProto, "__proto__");
  if (protoDescriptor === undefined) {
    throw new Error("Object.prototype.__proto__ descriptor missing");
  }
  const table: ReadonlyArray<readonly [Row, Expected]> = [
    [
      { lines: ["expect({ __proto__: { polluted: true } }).toEqual({});"] },
      found(3, 1, "literal-only assertion"),
    ],
    [
      { lines: ["expect({ __proto__: null }).toEqual({});"] },
      found(3, 1, "literal-only assertion"),
    ],
    [{ lines: ['test.skipIf({ __proto__: null })("a", f);'] }, found(3, 1, "unconditional skip")],
  ];
  let protoSets = 0;
  Object.defineProperty(rootProto, "__proto__", {
    ...protoDescriptor,
    set(this: unknown, value: unknown) {
      protoSets += 1;
      if (
        typeof this === "object" &&
        this !== null &&
        (value === null || typeof value === "object")
      ) {
        Reflect.setPrototypeOf(this, value);
      }
    },
  });
  let scanned: ReturnType<typeof scanRows>;
  try {
    scanned = scanRows(table.map(([row]) => row));
  } finally {
    Object.defineProperty(rootProto, "__proto__", protoDescriptor);
  }
  expect(protoSets).toBe(0);
  expect(scanned).toEqual(expectedRows(table));
});
