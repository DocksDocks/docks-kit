# Code clarity examples, transformations, and review template

Detailed examples, transformation table, assessment output format, and
verification checklist for `SKILL.md`.

## Contents

- [Comments that earn their place](#comments-that-earn-their-place)
- [Executable test examples](#executable-test-examples)
- [BAD / GOOD transformations](#bad--good-transformations)
- [Assessment-only review output](#assessment-only-review-output)
- [Verification ladder](#verification-ladder)

## Comments that earn their place

Comments should explain a decision the syntax cannot express: ordering,
security posture, compatibility, platform behavior, or a deliberately rejected
shortcut. Remove comments that restate the next line or preserve obsolete
history better handled by version control.

```rust
// BAD: repeats the assignment and drifts when the field changes.
record.state = FanoutState::Collected; // Mark the record collected.

// GOOD: explains why apparently simpler ordering would violate the contract.
// Persist process-reap evidence before releasing the slot; a crash between
// these writes must retain capacity rather than admit a third worker.
record.state = FanoutState::Collected;
```

Do not convert a necessary module-level lifecycle explanation into scattered
line comments. Keep one durable overview near the owning Module and let local
code use its vocabulary consistently.

## Executable test examples

A clarity test asserts behavior, not implementation choreography. Prefer names
that expose state, trigger, and result:

```rust
// BAD: no contract is visible, and it can pass for the wrong reason.
#[test]
fn works() { assert!(run_case().is_ok()); }

// GOOD: the name and exact value document the fail-closed capacity rule.
#[test]
fn unconfirmed_reap_keeps_the_leaf_slot_occupied() {
    let result = reserve_third_leaf(after_unconfirmed_reap());
    assert_eq!(result.unwrap_err(), "fanout cap reached (2 active descendants)");
}
```

Use the project's existing test style. Keep fixtures at the semantic level the
test needs: a helper named `active_worker` is useful; a generic builder with 14
optional setters usually hides the scenario. Assert outputs, persisted state,
or externally visible effects. A mock-call assertion alone does not explain the
behavior it protects. Route a behavior that needs a new test to `tests`.

## BAD / GOOD transformations

| BAD | GOOD |
|---|---|
| `data`, `item`, `handle`, `process` across a state machine | Domain nouns and verbs: `reservation`, `fence_worker`, `collect_handback` |
| Boolean parameters whose meaning appears only at call sites | Enum variants or two named functions when the modes have different contracts |
| One struct with optional fields valid only in certain states | Rust enum / tagged union when invalid combinations cause real branching |
| Helper called once that merely forwards arguments | Keep the operation local; extract only when the name hides meaningful detail |
| Trait around one concrete filesystem client and no fake | Pass the concrete dependency or function; wait for a real second Adapter |
| Comment narrates syntax | Comment explains ordering, compatibility, threat, or tradeoff |
| README duplicates every internal function | Docs state public contract, rationale, examples, and operation procedures |
| Tests named after methods | Tests named after scenario and outcome |

## Assessment-only review output

For an assessment-only request, report evidenced findings without editing:

| Field | Content |
|---|---|
| Location | `path` + symbol; add line numbers only in the point-in-time report |
| Guess forced | What the reader cannot infer safely |
| Better home | Code, type, test, comment, module docs, user docs, or runbook |
| Minimal change | Smallest change that removes the guess |
| Preserved knowledge | Rationale/contract that must remain documented |
| Verification | Focused command or mutation that proves behavior stayed intact |

Distinguish required changes from taste. Formatting preference, synonym swaps,
and function extraction without a measurable Locality gain are not findings.

## Verification ladder

Use a narrow-to-broad ladder:

1. Re-read every changed symbol and caller using the final names.
2. Run the focused tests for the behavior whose explanation changed.
3. Check that each removed comment/doc paragraph had no unique rationale,
   guarantee, recovery step, or security boundary.
4. For every rewritten test, ask which production mutation makes it fail; if
   none is concrete, strengthen or remove the test.
5. Run the project's formatter, linter/type checker, and broader CI when the
   repository requires them.
6. Inspect the diff for behavior changes, public-surface drift, and
   documentation loss; split any such change out rather than relabeling it as
   clarity work.

Success is fewer places where a maintainer must guess, not fewer comments,
shorter files, more abstractions, or a higher raw test count.
