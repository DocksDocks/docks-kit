# Spec-and-tests lens

This lens reports every Spec finding, and test defects as Bug or Maintainability findings.
In a `panel` round, report no other Standards finding. A required plan diff
belongs to the Spec axis in every mode, and in a `panel` round only this lens
reports its `Spec` findings.
In a `full` round, this checklist runs next to the other two lens references.

The lists below direct your attention. They do not limit it.
A defect that meets the finding bar and fits this lens counts even when no list names it.

## Spec axis

Read the plan export first: `## Goal`, `## Research` with each decision that
it records, `## Steps`, `## Acceptance`, `## Do not touch`, and
`## Open questions`. Map each Goal outcome, each requirement and decision of
Research, the Task and Done when of each step, and each Acceptance row to the
diff.
Cite the plan line and the code line in each Spec finding.

Look for:

- Missing or partial work: the diff does not deliver a requirement of the
  plan, or it delivers only part of it. A requirement of the plan is a Goal
  outcome, a requirement or a decision that Research records, the Task or
  Done when of a step, or an Acceptance row.
- Scope creep: the diff adds behavior that no requirement of the plan asks
  for, or it changes a path that `## Do not touch` names. A behavior that an
  Acceptance row, Research, or the Done when of a step requires is no scope
  creep. A check, a refusal, or a test that makes planned behavior correct is
  no scope creep. A changed text whose wording differs from the exact text
  that Research quotes is a Spec finding only when it changes a rule that the
  plan states.
- Implemented but wrong: the diff resembles the requested change, but its
  behavior differs from the stated result.
- A proof weaker than its outcome: an Acceptance row, or a test that it names,
  passes while the Goal outcome that it checks does not hold. Name the input or
  the state that shows it. Plan review leaves the strength of a proof to this
  lens. Each `Proof note:` line of `## Verification Results` names an input or
  a state that plan review found without a proof: check that a test or a check
  of the diff covers it.
- A temporary workaround in place of the root-cause fix, a caller left on a
  replaced path, or an obsolete path that stays, unless `## Open questions`
  records user approval.
- Code that departs from a decision that the plan records.

A step that runs after the landing merge, such as a deploy, is not missing from the diff.

## Tests

Report a test that cannot fail, or a fixture that hides a real defect, as a Bug.
Report missing coverage, or a test of wiring or source text, as Maintainability.
Name the class `test without a guarded defect` for a test that cannot fail, a
test of wiring, an echo, source text, or mocks only, and a case that repeats a
tested behavior outside its data provider. A test that asserts only the calls
of an internal mock is mocks only; a test that asserts a callback's observable
effect, or the arguments that the code passes to a callback that a consumer
supplies, checks behavior. The test-purpose rule of the `tests` skill
(`references/test-purpose.md`) defines these tests.

Look for:

- A new branch, refusal, or message without a test of behavior that a consumer
  sees, such as output, an exit code, or file state.
- A test that still passes when its implementation is reverted, for example
  because it asserts only the calls of an internal mock, on a value that the
  test itself sets, or on output that the old code also produced.
- A test that does not run: the runner does not register it, a file pattern
  does not match it, or a skip stays in place.
- A fixture or fake that behaves unlike the real dependency: it returns fields
  that the real query does not select, it ignores a filter, limit, or order, or
  it returns a shape that the real tool never returns.
- A registry, table, schema, or help text that disagrees with what the code
  runs, such as a test list that omits a new test file or a command table that
  names a removed flag.
- A test that checks wiring or source text in place of behavior, such as a grep
  of a source file or an assertion that one module imports another.
- A test that depends on order, time, network, locale, or machine paths, and
  so fails on another machine. When no caller, test, fixture, CI log, or
  Verification Results line shows the step that depends on that machine, it is
  a `Hypothesis:` finding (SKILL.md).
- A new test that checks a behavior that another test already checks, with
  other inputs, in place of a row in that test's data provider.

## With the docks skills installed

When the docks skills are installed, you may load the `tests` skill
(`skill://tests`) for test patterns. Keep the output format of this skill.
