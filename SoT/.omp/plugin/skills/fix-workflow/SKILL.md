---
name: fix-workflow
description: Use when fixing a specific bug, security finding, vulnerable code path behind a CVE advisory, performance regression, or dead-code report — given a path to scan, a bug description, or a list of findings (e.g. from security or code-review). Produces a tiered fix plan with blast-radius analysis, test strategy, and revert triggers per change. Not for full security audits (use security), dependency audits or package upgrades (use dep-vuln-workflow), or refactoring-driven cleanup (use refactor).
metadata:
  updated: "2026-12-22"
---

# Fix Workflow

<constraint>
Keep pre-approval phases (Steps 0 through 4: feedback-loop setup, scope, reproduction, discovery, root-cause diagnosis, and fix proposal) strictly read-only, with no file edits, throwaway test files, or side effects before user approval. Before writes are authorized, run only existing tests or read-only checks. If existing safe read-only evidence cannot establish a failing reproduction, stop and request narrowly scoped user approval to add a local reproduction proof before writing any code or test.
</constraint>

<constraint>
Step 0 applies whenever you fix a reproducible bug, crash, wrong-output, or performance regression (whenever Step 2 runs): establish a tight feedback loop that goes red on *this* bug using [`references/feedback-loops.md`](references/feedback-loops.md), and pass its exit check before Step 2. Before writes are authorized, build Step 0 from existing read-only checks or tests only; if those cannot prove the failure, stop and request narrowly scoped user approval for a local reproduction proof before writing any test or harness. When the scope is a static scan (lint, type-check, dead code) or an upstream findings list without a reported runtime repro, skip Step 0 and Step 2 and start at Step 1 -> Step 3 -> Step 4 (still defining a deterministic Test strategy in Step 4 for each behavioral or security fix).
</constraint>

<constraint>
Each fix MUST have a revert trigger declared up front. BAD: "If anything breaks, we will figure it out." GOOD: "If test X fails after this change, run `git restore <file>`." Write it down before the fix lands. Without it, you cannot back the fix out cleanly when CI goes red.
</constraint>

<constraint>
Reproduce a reported bug BEFORE you fix it. During pre-approval (Steps 0 through 4), run existing read-only checks or tests to confirm the failure. If existing safe read-only evidence cannot reproduce it, stop and request narrowly scoped user approval to add a local reproduction proof before writing any code or test. A fix without a reproduction can move the bug instead of removing it.
</constraint>

<constraint>
Tier fixes by blast radius. Tier 1 = local change, single file, has a test (low risk). Tier 2 = cross-file change that touches ≤5 files (medium risk). Tier 3 = architectural change to shared interfaces or several modules (high risk). Apply Tier 1 first, and get explicit approval for each Tier 3 fix. Keep at least one commit per tier: bundled tiers make a clean revert impossible when one tier breaks. Do not change a public API to get around a private failure; an API change is a separate Tier 3 fix.
</constraint>

## When to Use

- A bug is reported: the user describes a failure, and you find and fix the root cause
- A security finding (from the `security` skill or the `code-review` skill) needs a fix, including the vulnerable code path behind an advisory
- A linter or type-checker reports issues across a path, and the user wants them resolved
- A dead-code report (`knip` / `depcheck` / `ts-prune` / `vulture`) needs cleanup

NOT for:
- Full adversarial security audits: use the `security` skill
- Dependency audits, advisory triage, and package upgrades: use the `dep-vuln-workflow` skill. The code fix of the vulnerable path stays here, also when it goes with a version bump.
- Architectural refactors with per-principle SOLID analysis: use the `refactor` skill
- New features (use `tests` for test-first, or write the code)

## When to Load Per-Finding-Type Templates

The six-step procedure below applies to every fix. For test strategies, revert triggers, and anti-patterns per finding type, load one of these:

| Finding type | Reference file |
|---|---|
| Building / iterating / debugging the loop itself (Step 0 + Step 2) | `references/feedback-loops.md` |
| Security audit finding, or the code path behind an advisory | `references/security-fix-templates.md` |
| Performance regression / slow query / N+1 / render cascade | `references/perf-fix-templates.md` |
| Functional bug reproducible via test / crash / wrong-output | `references/bug-fix-templates.md` |

## The Six-Step Procedure

### Step 1 — Stack and scope

Establish what runs and what's in scope:

- Test runner: `package.json` `scripts.test` / `pytest.ini` / `cargo test` / `go test ./...`
- Type-checker: `npx tsc --noEmit` / `mypy` / `ruff check`
- Linter: `npx eslint` / `ruff` / `golangci-lint`

Run `git status --short` and `git log --oneline -5` for context. If the working tree isn't clean, ask the user whether to stash, commit, or proceed — fixing on a dirty tree pollutes the diff.

### Step 2: Reproduce (skip only for static scans or upstream findings lists)

Skip Step 0 and Step 2 only when the scope is a static scan ("scan a directory" for lint, type errors, or dead code) or an upstream findings list without a reported runtime repro. Run both when fixing a reported bug, crash, wrong output, or performance regression.

First complete Step 0 using the ranked menu in `references/feedback-loops.md` so you have a fast, red-capable command, then minimise the repro here before Step 3:

- During pre-approval (Steps 0 through 4), run only existing failing tests or read-only checks that demonstrate the bug. Do not write new test files, throwaway harnesses, or edits before approval.
- If existing safe read-only evidence cannot establish a failing reproduction, stop and request narrowly scoped user approval to add a local reproduction proof before writing any code or test.
- Once writes are approved and test infrastructure exists: write the smallest possible failing test first (single function, mocked dependencies).
- If no test infrastructure exists: STOP and discuss with the user. Adding a test framework is a separate task.
- Confirm the failure before continuing. "I think I see why this happens" is not reproduction.
- For non-deterministic bugs: raise the reproduction rate before debugging (loop 100×, pin clock/RNG, freeze network). 1%-flake is not debuggable; 50% is. See `references/feedback-loops.md` § Non-deterministic bugs.
- Once the loop is red, minimise the repro before Step 3 — see `references/feedback-loops.md` § Minimise.

### Step 3 — Discover

Find bugs, dead code, refactoring opportunities, and performance issues in the scope. Keep discovery strictly read-only with no file edits or side effects. Run independent reads, searches, and read-only checks in parallel, in one turn:

```bash
# Adapt to project's actual tools — these are starting points
npx tsc --noEmit                            # type errors
npx eslint src/ --max-warnings=0            # lint errors
npx knip --reporter=compact                 # dead exports
ruff check . && mypy .                      # python equivalent
go vet ./... && staticcheck ./...           # go equivalent
```

Capture each tool's actual output (stderr + stdout, exit code). Don't paraphrase.

### Step 4 — Plan tiered fixes

For each finding, fill in this template before writing any code:

| Field | Required content |
|---|---|
| Tier | 1 (local), 2 (cross-file ≤5), or 3 (architectural) |
| Files | Exact file:line refs |
| Before | The current code |
| After | The proposed code |
| Why | Root cause, in one sentence |
| Test strategy | Existing test that covers it, or new test to add |
| Revert trigger | Specific test/lint that, if it flips, triggers `git restore` |
| Blast radius | What else touches this code path |

Normalize upstream findings into these fields before planning. For a `security` finding (`Title`, `Location`, `Severity`, `CWE`, `Description`, `Trigger path and verification`, `Remediation`), map `Location` plus `Description` to **Files/Before**, `Remediation` to **After**, `Severity` (`Critical`/`High`/`Medium`/`Low`), `CWE`, and `Trigger path and verification` to **Why/Blast radius**, and derive **Test strategy/Revert trigger** from the verified trigger path and its narrowest deterministic signal. For a `code-review` finding (`SEVERITY · CATEGORY · file:line` with `Evidence`, `Why it's a problem`, `Suggested fix`, and `Check`), map `file:line` plus `Evidence` to **Files/Before**, `Suggested fix` to **After**, `SEVERITY` (`Critical`/`High`/`Medium`/`Low`) plus `CATEGORY` and `Why it's a problem` to **Why/Blast radius**, and use `Check` (or the defect's observable behavior when `Check` is `none`) to derive **Test strategy/Revert trigger**.

Route any fix with non-local effects through the `plan-manager` skill (from the docks-kit kit plugin); do not treat the local fix table as approval to bypass that lifecycle.
Show the user the table grouped by tier. Keep Steps 0 through 4 strictly read-only with no file edits, throwaway test files, or side effects before user approval. If the plan contains any Tier 2/3 fix, ask for approval with the omp `ask` tool. Put all open questions for this plan in one form; `ask` takes one form per call. Do not call `edit` or `write` until the user approves. An error, cancel, timeout, empty, or default result of `ask` is not approval, and silence is not consent: do not take the step, put the proposal and the open questions in your final message, and end the turn. An ambiguous answer is not approval: show the proposal again and ask again. When `ask` is not available (for example, in a headless subagent or a print-mode run), do the same as after an error. Do not ask in plain reply text when `ask` is available. Do not invent a tool call. An approval covers only the action that the user approved. Here the proposal is the tier table, and "Approve? yes/no" in reply text is the wrong form. A Tier-1-only plan may proceed directly.

### Step 5 — Pre-verify against the codebase

Before applying, validate each proposed fix:

- **Read every cited file:line** — confirm the "before" code matches what's actually there
- **Spot-check 5+ refs** — if any are wrong, redo the analysis (your search may have been stale)
- **Validate the "after" code** — does it compile? Does it import correctly? Do referenced symbols exist?
- **Check the test strategy** — does the named test actually exist and exercise this path? Run it BEFORE the fix to confirm it's currently passing (or failing as expected, for bug reproductions)

Reject any fix that fails these checks. A fix list with rejected items is fine; a fix list of fragile guesses is not.

### Step 6 — Apply, verify, revert if needed

```bash
# 1. Apply Tier 1 fixes first (lowest blast radius)
# Use Edit for in-place changes, git rm for dead-code removal

# 2. After each fix (or each tier), run the verification:
pnpm test path/to/affected.test.ts && \
  npx tsc --noEmit && \
  npx eslint <changed-files>

# 3. If the revert trigger fires, restore immediately:
git restore <file>
# Document in the plan: "Tier 2 fix #3 reverted — broke unrelated.test.ts"

# 4. Move to next tier only if previous tier's verification passed
```

After all approved fixes land, run the full verification sweep (tests + lint + type-check). Report final state: what landed, what was reverted, what's still pending.

## Pairing With Other Skills

| Situation | Skill / command |
|---|---|
| Lint or type errors flagged, tempted to add suppressions | `lint-no-suppressions` (always fix root cause) |
| Splitting fix work into reviewable commits, messages, PR descriptions | `commit-discipline` (generic commit/PR hygiene; tier grouping stays here) |
| CVE / GHSA advisory, package upgrade decision | `dep-vuln-workflow` (severity triage + ecosystem-readiness; a dependency bump never shares a commit with feature work) |
| Code review surfaced findings, want them fixed | This skill — `code-review` produces the input list |
| Adversarial security audit needed first | `security` skill (sequential OWASP pipeline), then this skill on the findings |
| Architectural cleanup beyond bug-fixing | `refactor` skill (SOLID, per-principle, dead code at scale) |


## Anti-Hallucination Checks

- Run the test that the plan names, and capture its actual output. Claim "fixed" only on an observed green run.
- If `git diff` shows a change that you did not intend, your edit has a bug: revert it and redo it.
- The revert trigger in the plan is binding. If that test fails, revert at once; do not patch the patch.
- After 3 failed fix attempts on the same file, stop and ask the user: the diagnosis is probably wrong.

The feedback-loop framing in `references/feedback-loops.md` adapts Matt Pocock's `diagnosing-bugs` skill (MIT); see `THIRD_PARTY_NOTICES`.

## Report a problem with this skill

When this skill gives a wrong, outdated, or unsafe instruction, or a script that it ships fails, report the problem in the public DocksDocks/docks-kit repository. Use the `report-skill-issue` skill of the docks-kit kit plugin for the report. If that skill is not installed, do not file anything: give the user a draft instead. The draft names this skill and the docks-kit version, quotes the instruction, and states what happened and what you expected. Leave out secrets and private names.
