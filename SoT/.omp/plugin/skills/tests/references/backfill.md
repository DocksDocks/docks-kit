# Backfill

<constraint>
The test-purpose rule in [test-purpose.md](test-purpose.md) says what a test asserts and which tests go. Apply it to each test.
</constraint>

<constraint>
Production code is read-only in this mode. When a test fails because the test is wrong (a typo, a bad mock, a wrong import path), fix the test. When it fails because the production code is wrong, report the defect and stop. Fix defects in a separate cycle.
</constraint>

<constraint>
Do not write tests for code without behavior to verify: re-export barrels (`index.ts`), type-only modules (`*.types.ts`, `.d.ts`), generated clients (Prisma, protoc, OpenAPI, GraphQL codegen), migration files, constant modules, and framework config files (`*.config.*`, `@Configuration` classes, `appsettings.json`). A test that only asserts that the file exports a function raises the coverage number and catches nothing. Exclude these files in the coverage configuration, so that the number counts behavior. The framework files in this folder give the configuration.
</constraint>

## Contents

- [When to Use](#when-to-use)
- [The Six-Step Procedure](#the-six-step-procedure)
- [Common Traps](#common-traps)
- [Anti-Hallucination Checks](#anti-hallucination-checks)

## When to Use

- A file or directory has no test coverage and the user wants tests added
- Coverage report shows a function below the project's threshold and the user asks to backfill
- The user says "add tests for X", "test this file", "I need coverage for Y", or specifies a path/function
- A bug fix landed without a regression test and you're adding the test after the fact

NOT for:
- Test-first development where the test is the spec (use [test-first.md](test-first.md) when the user asks for test-first work)
- Structural refactoring itself (use the `refactor` skill; use backfill characterization first only when existing behavior needs pinning)
- Pure smoke tests that only check "does it import" (those tests are noise; write meaningful assertions or skip)

## The Six-Step Procedure

These steps run in order.

### Step 1 — Detect framework + conventions

Read these in order:

1. `package.json` `scripts.test` / `bunfig.toml` / `pyproject.toml [tool.pytest]` / `Cargo.toml [dev-dependencies]` / `go.mod` / `pom.xml` or `build.gradle`: the canonical framework declaration
2. One existing test file from the project (find with `Glob '**/*.test.*'` or `**/*_test.*` or `**/Test*.java`): captures the project's actual style (assertion library, describe/it vs flat, mock helpers, file naming)
3. Coverage config if present: `vitest.config.*` / `bunfig.toml` / `jest.config.*` / `.coveragerc` / `tarpaulin.toml` / `.tarpaulin.toml` / JaCoCo plugin block: tells you which thresholds matter

Do not continue without these three reads. Copy the style of the sample, so that the new tests fit the project.

### Step 2 — Inventory the target

For the path/function the user gave you:

- List every exported function/class/module
- For each: parameter types, return type, side effects (filesystem, network, DB, env vars), error paths
- Dependencies: use real local dependencies when they start in seconds (temporary folder, SQLite, child process, local server; see [test-types.md](test-types.md)); mock only what the test cannot own (paid or remote services, clock, non-deterministic boundaries)
- Edge cases: null/undefined, boundary values (0, -1, MAX_INT, empty string, empty array), invalid types if the function is dynamically typed, async error paths, concurrent invocations
- Test kind for each item: choose from the table in [test-types.md](test-types.md).

Write this inventory down before you write tests. It is the test plan: it makes you test what the file holds, not what you remember of it.

### Step 3 — Structure pass (skeleton only, no assertions yet)

Write the test file as `describe`/`it` blocks (or the project's idiomatic equivalent — fixtures, `#[test]`, `func Test...`) with imports, mock setup, and empty test bodies. Universal principle (sample shown in Vitest; applies in every framework):

```ts
// BAD — start writing assertions immediately, find out halfway that import path is wrong
import { foo } from "../utils/helpers"; // wrong path
describe("foo", () => {
  it("returns 42 for valid input", () => {
    expect(foo("x")).toBe(42); // 12 lines down before noticing import broke
  });
});
```

```ts
// GOOD — structure pass first; every import resolved before assertions
import { parseDuration } from "@/utils/parse-duration"; // verified path
import { describe, it, expect } from "vitest";
describe("parseDuration", () => {
  it.each([["1h30m", 5_400_000], ["750ms", 750]])("parses %s to %i ms", (input, ms) => { /* assertion in step 4 */ });
  it("throws on invalid input '7 furlongs'", () => { /* assertion in step 4 */ });
});
```

Verify every import path resolves (`Glob` or read the source) BEFORE filling in assertions. A broken import makes every test in the file fail with the same misleading "module not found", so the structure pass surfaces this early. These empty placeholder bodies are temporary for Step 3 only: replace every one with real defect-guarding assertions in Step 4 before running or finishing (and never leave `.todo` or `.skip` stubs, which `docks-kit tests guard` refuses).

### Step 4 — Implementation pass (fill assertions)

Now write the setup → act → assert per test. Use the inventory from Step 2 as the spec. For every test, make sure:

- The test meets the rule in [test-purpose.md](test-purpose.md)
- Mock return values match the real function's actual return shape (read the source if unsure — don't guess)
- Async tests use the framework's async pattern (`async`/`await`, `.resolves`/`.rejects`, `tokio::test`, `pytest-asyncio`), never mixing patterns in one test or using deprecated `done` callbacks
- Cleanup happens (close files, reset mocks, restore env vars) — usually `afterEach` / `beforeEach` / `t.Cleanup` / pytest fixture teardown

### Step 5 — Pre-run verification

Read the test file you just wrote. For each test, ask:

- **Would this test fail if the behavior that it names broke?** Check it against [test-purpose.md](test-purpose.md). For example, when the function returns a value, a test that asserts `expect(result).toBeDefined()` passes for any result except `undefined`, `null` included. Assert the value that the contract names; keep `toBeDefined()` only when the contract promises no more than a defined result.
- **Would this test fail if a critical branch were removed?** If you mock the dependency that contains the branch, the test no longer covers that branch. Redesign — either don't mock, or add a separate test that exercises the real code path.
- **Are mocks set up to match reality?** Read the real implementation of the mocked function. If your mock returns `{ data: [] }` but the real function returns `[]`, the test passes against the mock but breaks against reality.
- **Verify every import and mock path**: check each `import` path, `vi.mock("...")` / `mock.module("...")` path, and `from "..."` path with `Glob` or `Read` to confirm it resolves.

Reject any test that fails these checks before running the suite.

### Step 6 — Run, then post-verify

Use the runner the project actually uses, never inventing one. Per-framework command details live in the matching reference file (`vitest run`, `bun test`, `pnpm test`, `pytest`, `cargo test`, `go test`, `mvn test` / `gradle test`).

After the suite passes, do NOT report "tests added" yet. Run the post-verification:

- On Vitest and Bun (`bun:test`) files, run `docks-kit tests guard` on the changed test files or folders and resolve any finding (see [test-purpose.md](test-purpose.md#forms-that-the-guard-refuses)). For Jest and other frameworks, apply the test-purpose rule in review.
- Verify the new test file is in the suite's discovery glob (`vitest.config.ts` `include`, `bunfig.toml`, `pytest.ini` `testpaths`, etc.)
- Run with the project's coverage flag if it has one and confirm the target source file appears in coverage output with the expected branches covered

## Common Traps

| Trap | Wrong fix | Right fix |
|---|---|---|
| Test passes against mocks, fails against reality | Mock returns whatever shape makes the test green | Read the real function's return type/value; mock returns the same shape |
| A test stays green when the behavior that it names breaks | Keep it because it passes | Apply [test-purpose.md](test-purpose.md): fix the assertion, or delete the test |
| Test imports broken; every test fails with same error | Add `// @ts-ignore` to silence import errors | Verify import paths in the structure pass (Step 3); fix the path, not the type system |
| Coverage thresholds set to 90% so you mock everything to get there | Mock all deps to skip uncovered branches | Cover the branches with real code paths; if you must mock, mock at the boundary, not deep |
| Async test never awaits; passes "instantly" without exercising the code | `it("async thing", () => { thing(); })` returns synchronously | `it("async thing", async () => { const r = await thing(); expect(r).toBe(...); })` |
| Test file passes locally but isn't picked up by CI | New test file outside the project's discovery glob | Confirm in coverage report; if missing, fix the glob or rename the file to match |
| Generating 50 tests at once without inventory | Skip Step 2, write tests by intuition | Inventory first (Step 2), then test the inventory items one by one |
| Modifying production code mid-test to make a test pass | "I'll just fix this one thing in the source while I'm here" | Stop. Backfill mode is read-only on production code. Bug? Report it. |
| A new test fails now and then | Add a retry flag, a sleep, or a skip until the run passes | Find the root cause (seed, clock, order, shared state, network). If no cause is found, delete the test and record the reason. See [test-types.md](test-types.md) |

## Anti-Hallucination Checks

- Before claiming a test is "ready", verify with `test -f <test-file-path>` that the file actually exists
- Run the test before reporting; do not infer pass/fail from reading the code
- Coverage claims need numerical evidence — quote the coverage tool's output, don't paraphrase
