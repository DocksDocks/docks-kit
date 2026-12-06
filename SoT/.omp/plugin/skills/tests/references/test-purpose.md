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

The four forms above need a code change. It reports `modifier option` for an options object of a
registration that holds a `skip`, `only`, or `todo` key, a spread, or a computed key, and
`unclear member` for a computed member whose key is not one string literal; these two need a manual
review: read the object or the key, and change the code only when it skips or focuses a test. The
`modifier option` check reads each object literal argument of any runner chain call outside
`extend`, `scoped`, `each`, and `for`, fixture overrides included, so a valid override such as
`test.override({ ["config"]: 2 })` can need a review too. Each of these findings exits 1 when no
exit-2 condition below occurs in the run. A combination that still runs, such as
`test.skip.skipIf(false)`, is reported too: drop the member. A condition that reads the code or the
environment gives no finding. The guard reports `unsupported test API` for the module specifiers,
globals, and declarations that it knows, and exits 2: a value import (not `import type`) of exactly
`node:test`, `@jest/globals`, `jest`, `mocha`, `chai`, `ava`, `tap`, `uvu`, `@playwright/test`, or
`jasmine`; a default import of `vitest` or `bun:test`, as `import v from "vitest"` or
`import { default as v } from "vitest"`; a value `import x = require("...")` whose module is a
string literal; a `require()` or a dynamic `import()` whose module argument is a string literal or a
template without substitutions; each of those three naming a test or assert module; a call of the
Jest and Jasmine globals `xit`, `xtest`, `xdescribe`, `fit`, and `fdescribe`, bare or as a
`globalThis` member with an identifier or a quoted key; and a `var` whose initializer is a test
runner, or an alias of one, and that is not a direct statement of a function body, the program, a
static block, or a namespace body, a destructuring pattern included, reported as
`var <name> outside the direct body of its var scope`; the author restructures that code so that the
guard can read it. Check those files in review. A clean result does not cover another module
specifier, a subpath such as `chai/register-expect.js` included, a computed module argument, or
another access form: review a file that uses one. A type-only declaration (a type alias or an
interface), an `import type x = require("...")` alias, an erased ambient declaration (`declare`, or
a `module "name"` declaration), or a namespace of only types, interfaces, and such namespaces hides
no test global. A value declaration (a variable, parameter, function, class, enum, `import`, or
other namespace, one with an `import` alias included; `namespace a.b` declares `a`) hides the
global in the scope that declares it; a function declared inside a block hides it only inside that
block. The guard then reads that name only when the declaration binds a recognized test API, as
`const test = base.extend({})` does when `base` is the `vitest` `test`. It also exits 2 when an
operand is empty, when an operand or a folder on its path is a symbolic link (a link inside a named
folder is skipped, not refused), when an operand names a file before a `/`, when a file cannot be
read or parsed, or when the whole invocation finds no test file. It does not follow a runner through
another module, a wrapper function, or a runtime value. Review checks those, a skip call inside a
test body, an options object passed through a variable, and the same forms in other languages:
`assert True`, `@pytest.mark.skip` without a condition, `t.Skip()` without a condition, `#[ignore]`,
`@Disabled`.

## In review

Report a test that breaks this rule with `class: test without a guarded
defect`. Name the defect that the test misses, or its data provider.
