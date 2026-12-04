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
- An unconditional skip: a `skip` or `todo` member in a test registration, a
  registration with a name and no function (Vitest marks it todo), or a
  literal condition that skips (`skipIf(true)`, `runIf(false)`, `if(false)`,
  `todoIf(true)`).
- A focus mark: an `only` member in a test registration.

The four forms above need a code change. It reports `modifier option` for an
options object of a registration that holds a `skip`, `only`, or `todo` key, a
spread, or a computed key, and `unclear member` for a computed member whose key
is not one string literal; these two need a manual review: read the object or
the key, and change the code only when it skips or focuses a test. The
`modifier option` check reads each object literal argument of any runner chain
call outside `extend`, `scoped`, `each`, and `for`, fixture overrides
included, so a valid override such as `test.override({ ["config"]: 2 })` can
need a review too. Each of these findings exits 1 when no exit-2 condition
below occurs in the run. A combination that still runs, such as
`test.skip.skipIf(false)`, is reported too: drop the member. A condition that
reads the code or the environment gives no finding. The guard
reports `unsupported test API` for `node:test`, a `require` or a dynamic
`import()` of a test or assert module, the Jest and Jasmine globals such as
`xit` and `fit`, and other test frameworks, and exits 2; check those files in
review. It also exits 2 when an operand is empty, when an operand or a folder
on its path is a symbolic link (a link inside a named folder is skipped, not
refused), when an operand names a file before a `/`, when a file cannot be
read or parsed, or when the whole invocation finds no test file. It does not
follow a runner through another module, a wrapper function, or a runtime
value. Review checks those, a skip call inside a test body, an options object
passed through a variable, and the same forms in other languages:
`assert True`, `@pytest.mark.skip` without a condition, `t.Skip()` without a
condition, `#[ignore]`, `@Disabled`.

## In review

Report a test that breaks this rule with `class: test without a guarded
defect`. Name the defect that the test misses, or its data provider.
