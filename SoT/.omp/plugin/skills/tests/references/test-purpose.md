# Test-purpose rule

A test stays only when a plausible defect in the code makes it fail.
Apply this rule when you add, change, keep, or review a test.

## When a test stays

- Name the defect that the test catches: a wrong result, boundary, error, or
  state change that a consumer sees. When you cannot name one, add no test.
- The test runs the code and asserts on a value, an error, an exit code,
  output, or a file state that the code produced.
- Make the named defect, or read the assertion against it, before you keep the
  test. A test that still passes with the defect guards nothing.

## Variants share one data provider

Cases of one behavior with other inputs are rows of one table: `it.each`,
`@pytest.mark.parametrize`, a table-driven Go test, a table loop in Rust, or a
JUnit `@ParameterizedTest`. Add a row, not a test. Add a test only for a new
behavior or a new failure path.

## Tests that go

Delete or merge a test of wiring (one module calls or imports another), an
echo (it asserts a value that the test set), source text, a mock call only (it
asserts only the calls of an internal mock, not an effect or an argument that a
consumer depends on), a tautology (a literal compared with a literal), and a
second test of one path.

## Forms that the guard refuses

`docks-kit tests guard <path>...` parses JavaScript and TypeScript test files
(`*.test.*`, `*.spec.*`, `*_test.*`, `*_spec.*`, and script files under
`__tests__`) that use the `vitest` or `bun:test` API, imported or global. It
reads the code as written and refuses four forms:

- A literal-only assertion, such as `expect(1).toBe(1)`, `assert.ok(true)`, or
  `expect.assert(true)`.
- An assertion-count mark: `expect.assertions(n)` or `expect.hasAssertions()`.
  When the test checks a callback, replace the mark with an assertion on the
  behavior that a consumer depends on: the callback's observable effect, or
  the arguments that the code passes to the callback that the consumer
  supplies. Never assert only the call count of an internal mock: that is a
  mock call only. When the assertions run in straight-line code, delete the
  mark.
- An unconditional skip: a `skip` or `todo` member in a test registration, the
  Bun skip aliases `xit`, `xtest`, and `xdescribe` imported from `bun:test`, a
  registration with a name and no function (Vitest marks it todo, also when a
  later call on it registers a child), or a literal condition that skips
  (`skipIf(true)`, `runIf(false)`, `if(false)`, `todoIf(true)`).
- A focus mark: an `only` member in a test registration.

The four forms above need a code change. Two findings need a manual review:
`modifier option` (an options object of a registration that holds a `skip`,
`only`, or `todo` key, a spread, or a computed key) and `unclear member` (a
computed member whose key is not one string literal). Read the object or the
key, and change the code only when it skips or focuses a test. A combination
that still runs, such as `test.skip.skipIf(false)`, is reported too: drop the
member. A condition that reads the code or the environment gives no finding.

The guard supports only `vitest`, `bun:test`, and `node:assert` (`assert`,
`assert/strict`). It reports `unsupported test API` and exits 2 for a file that
imports or requires another test or assert module (`@jest/globals`, `jest`,
`node:test`, `mocha`, `chai`, `ava`, `tap`, `uvu`), calls a Jest or Jasmine
global such as `fit`, `fdescribe`, `xit`, `xtest`, or `xdescribe` without
importing it from `bun:test`, or declares a runner in a form that it cannot
read. It also exits 2 on an input that it refuses or cannot parse. For Jest
suites (including globals-only Jest files) and other unsupported APIs, apply
the test-purpose rule in review instead of relying on the guard.

A clean result does not cover a runner reached through another module, a
wrapper function, or a runtime value, a skip call inside a test body, or an
options object passed through a variable. Review those, and the same forms in
other languages: `assert True`, `@pytest.mark.skip` without a condition,
`t.Skip()` without a condition, `#[ignore]`, `@Disabled`.

## In review

Report a test that breaks this rule with `class: test without a guarded
defect`. Name the defect that the test misses, or its data provider.
