---
name: tests
description: "Use when writing, changing, or judging tests: tests or coverage for code that already exists, test-first work when the user asks for TDD, test-first, or red-green-refactor, characterization before a refactor or a port, the choice of a test type, a flaky test, or whether a test still guards a defect. Runs docks-kit tests guard on JavaScript and TypeScript. Not for slow CI or test runs (use ci-speed), a bug fix with its regression test (use fix-workflow), or tests of Effect code (use effect-ts)."
user-invocable: false
metadata:
  pattern: tool-wrapper
  updated: "2026-12-09"
  content_hash: "a9d506a3b9a08c712806a3f3d66ae26cb5c7edd5eb2d2e7dab75cce4dfe7ec41"
---

# Tests

<constraint>
Keep a test only when a plausible defect in the code makes it fail. Read [references/test-purpose.md](references/test-purpose.md) before you add, change, or keep a test.
</constraint>

<constraint>
Write tests in the project's existing test framework (Vitest, Jest, pytest, cargo test, go test, JUnit, or another). Never add a new framework as a side effect. Before the first test, read `package.json`, `Cargo.toml`, `pyproject.toml`, `go.mod`, `pom.xml`, or `build.gradle`, and the existing `*.test.*`, `*_test.*`, or `Test*.java` files.
</constraint>

<constraint>
In backfill mode, production code is read-only: report a defect that a test finds, and stop. In test-first mode, test assertions are read-only after the failing baseline: when a test is wrong, stop and ask.
</constraint>

## Choose the mode

| Situation | Mode | Read |
|---|---|---|
| The user asks for TDD, test-first, or red-green-refactor | Test-first | `references/test-first.md` |
| Code exists and needs tests or coverage, also a regression test for a fix that landed without one | Backfill | `references/backfill.md` |
| A refactor or a port needs the current behavior pinned | Backfill (characterization) | `references/backfill.md` |
| Any other request to add tests, also with examples of inputs and outputs | Backfill, after the code | `references/backfill.md` |

Run one mode at a time. Test-first tests define behavior that does not exist yet. Backfill tests pin behavior that exists. In both modes, stop after the third failed attempt on the same test and ask (the lint-loop 3-strike rule).

## Choose the test type

Read [references/test-types.md](references/test-types.md). Test from the outside in: a user flow needs an end-to-end test, and code that meets a real dependency needs an integration test. A parser or a serializer needs a property test, a large output a golden test, a component with states a model-based test, a replaced implementation a differential test, and an interface that two sides change apart a contract test. Write a unit test only for a rule with many cases that the outer surface reaches slowly, and put the examples of one behavior in one data provider. To learn whether the tests catch faults, run a mutation tool on the changed files.

## Run only the affected tests while you iterate

- The changed file or test: `vitest run <file> -t <name>`, `pytest <file>::<name>`, `go test ./<package> -run <Name>`, `cargo test <name>`, `mvn -Dtest=<Class>#<method> test`.
- The affected tests of a change: `vitest related --run <files>`, `vitest run --changed`, `jest --findRelatedTests <files>`.

Run the full suite once at the end, or at the point that the project instructions name.

## Example: one behavior, one data provider

```ts
// BAD: three tests of one path, and a tautology that no code change can fail
it("parses 1h", () => {
  expect(parseDuration("1h")).toBe(3_600_000);
});
it("parses 2h", () => {
  expect(parseDuration("2h")).toBe(7_200_000);
});
it("parses 3h", () => {
  expect(parseDuration("3h")).toBe(10_800_000);
});
it("knows the hour", () => {
  expect(3_600_000).toBe(3_600_000);
});
```

```ts
// GOOD: one data provider; each row fails on a wrong unit or a wrong sum
it.each([
  ["1h", 3_600_000],
  ["1h30m", 5_400_000],
  ["750ms", 750],
])("parses %s", (text, millis) => {
  expect(parseDuration(text)).toBe(millis);
});
it("refuses an unknown unit", () => {
  expect(() => parseDuration("7 furlongs")).toThrow(/unknown unit/);
});
```

## Guard

Before you report tests as done, run `docks-kit tests guard` on the Vitest and Bun test files or folders that you changed. Fix or review each finding as [references/test-purpose.md](references/test-purpose.md#forms-that-the-guard-refuses) says. For tests in other languages or of other test APIs, apply the test-purpose rule in review.

## Per-framework references

Framework details: file layout, mocks, assertion idioms, async patterns, parallelism, coverage scope, and discovery commands.

| Framework | Reference file |
|---|---|
| Vitest / Jest (JS / TS) | `references/jest-vitest.md` |
| pytest (Python) | `references/pytest.md` |
| `cargo test` (Rust) | `references/cargo-test.md` |
| `go test` (Go) | `references/go-test.md` |
| JUnit 5 / Jupiter (Java / JVM) | `references/junit.md` |

## Report a problem with this skill

When this skill gives a wrong, outdated, or unsafe instruction, or a script that it ships fails, report the problem in the public DocksDocks/docks-kit repository. Use the `report-skill-issue` skill of the docks-kit kit plugin for the report. If that skill is not installed, do not file anything: give the user a draft instead. The draft names this skill and the docks-kit version, quotes the instruction, and states what happened and what you expected. Leave out secrets and private names.
