---
name: code-clarity
description: "Use when code is hard to understand without narration; improving names, types, function boundaries, comments, docstrings, error messages, or test names; deciding what belongs in code versus documentation; or removing prose that merely restates mechanics. Not for dead-code/duplication sweeps (use refactor), demonstrated SOLID design patterns (use solid), correctness/security review (use code-review), or type design alone (use type-safety-discipline)."
metadata:
  updated: "2026-12-22"
---

# Code Clarity

Make local mechanics and invariants legible in code while preserving rationale
and operating knowledge that only documentation can carry. "Self-explanatory"
means the next maintainer can follow behavior without parallel narration, not
comment-free or documentation-free code.

<constraint>
Never delete rationale, public contracts, security boundaries, operational
procedures, compatibility promises, or cross-module lifecycle explanations
merely because the implementation is readable. Code explains what happens;
comments and documentation retain why the constraint exists and how the system
must be operated safely.
</constraint>

<constraint>
Treat clarity work as behavior-preserving by default. Establish current
behavior from callers and tests before editing. If clearer code requires a
behavior or public-contract change, split it into a separately named change
with its own acceptance evidence instead of hiding it inside cleanup.
</constraint>

<constraint>
Do not manufacture abstractions for appearance. Extract a Module or Interface
only when it improves Locality around a real change axis or a second Adapter
(a test fake counts) proves the Seam. Otherwise prefer a well-named function,
enum, or local helper over a trait, class, wrapper, or configuration layer.
</constraint>

## Clarity model

Classify each confusing fact before changing it. Destination matters more than
line count.

| Fact | Best home | Evidence that it belongs there |
|---|---|---|
| Local mechanics | Names, control flow, small functions | Reader follows input to output in one locality |
| Invalid state or transition | Type, constructor, parser, exhaustive match | Compiler or boundary validation rejects it |
| Behavioral example | Focused test with a specific name | Test fails when the behavior is removed |
| Non-obvious invariant | Enforcement + test; short `why` comment if needed | Code proves it and prose explains the surprising constraint |
| Design rationale or rejected alternative | Module docs / architecture docs | Answers "why this design" rather than narrating syntax |
| Public or operational guarantee | User docs / runbook / protocol docs | Consumer or operator needs it without reading source |
| Stale prose duplicating obvious code | Remove after verifying no unique rationale | Deletion loses no decision, guarantee, or recovery knowledge |

## Workflow

For an assessment-only request, establish the explanation surface (step 1) and
report evidenced findings without editing, using the review output format in
[`references/examples-and-review.md`](references/examples-and-review.md#assessment-only-review-output).
Skip steps 2 to 4.

1. **Establish the explanation surface.** Read target, callers, tests, and
   docs. Inventory observable behavior, state transitions and failure modes,
   guessing points in names or optional fields, comments/docs with unique
   rationale, and tests acting as executable specs. Trace symbols before
   renaming or moving them: for a public function or type, include downstream
   call sites and serialized forms so a locally clearer rename never breaks a
   wire or file format.
2. **Improve in leverage order.** Apply the smallest useful level and stop once
   confusion is gone:
   1. Replace vague or overloaded names with domain vocabulary.
   2. Replace invalid optional-field combinations with existing enums,
      newtypes, constructors, or parsers; route repeated raw values to
      `code-guardrails`.
   3. Flatten control flow with early returns and exhaustive matching.
   4. Extract a function only when it names one operation cleanly with narrow
      inputs/outputs; keep coupled state transitions together.
   5. Make errors name failed operation, subject, and recovery condition.
   6. Make tests narrate the contract via scenario names and exact outputs.
   7. Rewrite comments and docs only after code and tests expose what can move.
   Escalate structural smells (dead code, widespread duplication, multi-axis
   files) to `refactor`, and new public ID, newtype, tagged-union, or
   serialized-state redesigns to `type-safety-discipline`. Use `solid` only
   after its smell thresholds and Seam tests are met.
3. **Keep comments that earn their place.** Retain ordering, security,
   compatibility, platform, and rejected-shortcut rationale; keep module
   lifecycle overviews near the owning module; delete syntax narration.
4. **Make tests executable explanation.** Name tests by state, trigger, and
   result; keep fixtures semantic; assert outputs or persisted state rather
   than mock choreography. Route missing behavioral coverage to `tests`.

```rust
// BAD: repeats the assignment and drifts when the field changes.
record.state = FanoutState::Collected; // Mark the record collected.

// GOOD: explains why simpler ordering would violate the crash-safety contract.
// Persist process-reap evidence before releasing the slot; a crash between
// these writes must retain capacity rather than admit a third worker.
record.state = FanoutState::Collected;
```

## Verification

Re-read changed symbols and callers, run focused tests, verify no deleted prose
held unique rationale or boundaries, confirm rewritten tests fail on concrete
mutations, run required format/lint/type checks, and audit the diff for
behavior or public-surface drift. Success is fewer guesses, not fewer comments
or shorter files. Full 6-step ladder in
[`references/examples-and-review.md`](references/examples-and-review.md#verification-ladder).

## References

| Reference | Load when |
|---|---|
| [`references/examples-and-review.md`](references/examples-and-review.md) | For an assessment-only report template, comment and Rust test examples, the 8-row BAD/GOOD transformation table, or the full 6-step verification ladder |

## Report a problem with this skill

When this skill gives a wrong, outdated, or unsafe instruction, or a script that it ships fails, report the problem in the public DocksDocks/docks-kit repository. Use the `report-skill-issue` skill of the docks-kit kit plugin for the report. If that skill is not installed, do not file anything: give the user a draft instead. The draft names this skill and the docks-kit version, quotes the instruction, and states what happened and what you expected. Leave out secrets and private names.
