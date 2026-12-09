# Claim gate

Run this gate on each claim before you write it into an `AGENTS.md` file, a skill, a rule, or another file that agents read. Run it again on each claim of an existing file when you audit it.

Keep instructions for operating a surface, public contracts, and reasons for live design constraints in their on-demand reference. A check verifies them but does not replace what a reader needs to use the surface. Classify incidental details separately.

## Classes

| Class | Test | Action |
|---|---|---|
| Restates code | The fact is in a code, type, config, or test file that an agent can read | Delete the claim. Name the symbol only when a search for its name would not find it. |
| History | A date, a version, a decision record, a citation, or a reason with no instruction | Move it to the changelog or the commit message. |
| Enforceable | A tool can catch a violation | Build the check at the first level of the enforcement order below that can hold the claim. Put the rule and the fix in its failure message. Then delete the claim. |
| Judgment | No tool can decide it | Keep it as one short sentence, in the file that loads only where it applies. |

## Enforcement order

Route each enforceable claim to the first level that can hold it. A later level is a fallback, not a choice of style. Each level names the skills that build its checks.

1. Codebase shape: make the right thing the easy thing. Use types that make an illegal state unrepresentable, refinement types, deep modules with clear boundaries, and codemods that edit the syntax tree (ast-grep, jscodeshift) instead of a search and replace. Delete dead code and legacy APIs, so that an agent cannot copy the wrong pattern. Skills: `type-safety-discipline`, `solid`, `refactor`.
2. Static analysis: type checks, custom lint rules, formatters, import-boundary and dependency rules, and dead-code and unused-export detection. Skills: `code-guardrails`, `lint-no-suppressions`, `effect-ts` for Effect code.
3. Tests: integration and end-to-end tests before unit tests, snapshot and golden tests, property-based tests and fuzzing, model-based, differential, and contract tests, and mutation tests that prove a test catches a bug. Skills: `tests`, and `fix-workflow` for the test of a fix.
4. Formal methods: model checking (TLA+), proof assistants (Lean, Coq), SMT solvers (Z3), and design by contract. No kit skill builds them: plan the work with `plan-manager`, and ask the user before you add a tool.
5. Runtime: assertions and invariants, runtime verification, deterministic simulation and record-and-replay, observability and tracing, feature flags, and canary releases. No kit skill builds them: plan the work with `plan-manager`.
6. Feedback loop: CI gates, hermetic and reproducible builds, sandboxed environments, fast test loops, and evals. This level makes levels 1 to 5 usable by agents. Skills: `ci-speed`, the project verify skill, and the ablation of `setup` for evals of agent-facing text.
7. Agent judgment: rules, skills, prompts, and code review, only for what no level above can decide. Skills: `write-skill`, `skill-maintenance`, `context-tree`, `agent-first-setup`, `code-review`.

## Context cost

- Keep startup text to judgment claims. Verify what appears in the opening prompt. Do not count triggered rules or dispatched agents as startup text.
- Delete an on-demand file only when the gate leaves no useful content in it.
- Before you keep a large set of judgment text, measure it with the ablation of the `setup` skill (`references/ablation.md`). Without that measurement, say in the report that the set is unmeasured.
