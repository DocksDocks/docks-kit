---
name: fix-workflow
description: Use when fixing a specific bug, security finding, performance regression, dependency vulnerability, or dead-code report — given either a path to scan, a bug description, or a list of findings (e.g. from the security skill or code-review). Produces a tiered fix plan with blast-radius analysis, test strategy, and revert triggers per change. Not for full security audits (use the security skill). Not for refactoring-driven cleanup (use the refactor skill).
user-invocable: false
metadata:
  pattern: tool-wrapper
  updated: "2026-12-08"
  content_hash: "a6661a2016b784c59279e8b2cffa52a69a02914fa36803edf688c635cdc958c0"
---

# Fix Workflow

<constraint>
Step 0, before anything else: build a feedback loop that goes red on *this* bug. Bisection, hypothesis tests, and instrumentation all consume that signal; without it, a fix is speculation. Build it with [`references/feedback-loops.md`](references/feedback-loops.md). Step 0 ends only when its exit check passes.
</constraint>

<constraint>
Each fix MUST have a revert trigger declared up front. BAD: "If anything breaks, we will figure it out." GOOD: "If test X fails after this change, run `git restore <file>`." Write it down before the fix lands. Without it, you cannot back the fix out cleanly when CI goes red.
</constraint>

<constraint>
Reproduce a reported bug BEFORE you fix it. If the user describes a specific failure ("session expires immediately after login"), write or run a test that shows the failure first. A fix without a reproduction can move the bug instead of removing it.
</constraint>

<constraint>
Tier fixes by blast radius. Tier 1 = local change, single file, has a test (low risk). Tier 2 = cross-file change that touches ≤5 files (medium risk). Tier 3 = architectural change to shared interfaces or several modules (high risk). Apply Tier 1 first, and get explicit approval for each Tier 3 fix. Keep at least one commit per tier: bundled tiers make a clean revert impossible when one tier breaks. Do not change a public API to get around a private failure; an API change is a separate Tier 3 fix.
</constraint>

## When to Use

- A bug is reported: the user describes a failure, and you find and fix the root cause
- A security finding (from the `security` skill, the `code-review` skill, or a dependency advisory) needs a fix
- A dependency audit (`bun audit` / `pnpm audit` / `npm audit` / `pip-audit`) returns vulnerable packages
- A linter or type-checker reports issues across a path, and the user wants them resolved
- A dead-code report (`knip` / `depcheck` / `ts-prune` / `vulture`) needs cleanup

NOT for:
- Full adversarial security audits: use the `security` skill
- Architectural refactors with per-principle SOLID analysis: use the `refactor` skill
- New features (use `tests` for test-first, or write the code)

## When to Load Per-Finding-Type Templates

The six-step procedure below applies to every fix. For test strategies, revert triggers, and anti-patterns per finding type, load one of these:

| Finding type | Reference file |
|---|---|
| Building / iterating / debugging the loop itself (Step 0 + Step 2) | `references/feedback-loops.md` |
| CVE / GHSA / dependency vulnerability / security audit finding | `references/security-fix-templates.md` |
| Performance regression / slow query / N+1 / render cascade | `references/perf-fix-templates.md` |
| Functional bug reproducible via test / crash / wrong-output | `references/bug-fix-templates.md` |

## The Six-Step Procedure

### Step 1 — Stack and scope

Establish what runs and what's in scope:

- Test runner: `package.json` `scripts.test` / `pytest.ini` / `cargo test` / `go test ./...`
- Type-checker: `npx tsc --noEmit` / `mypy` / `ruff check`
- Linter: `npx eslint` / `ruff` / `golangci-lint`
- Audit tool: `bun audit` / `pnpm audit` / `npm audit` / `pip-audit` / `cargo audit`

Run `git status --short` and `git log --oneline -5` for context. If the working tree isn't clean, ask the user whether to stash, commit, or proceed — fixing on a dirty tree pollutes the diff.

### Step 2 — Reproduce (only when fixing a specific bug)

Skip this step if scope is "scan a directory" or "fix the audit report." Run it when the user gave you a bug description.

This step uses the feedback loop of Step 0. If you skipped Step 0 because the loop felt obvious, check the ranked menu in `references/feedback-loops.md`: it often has a sharper, more deterministic option.

- Find or write a failing test that demonstrates the bug (or whichever loop method from the menu fits this bug)
- If existing test infrastructure exists: try the smallest possible test first (single function, mocked dependencies)
- If no test infrastructure: STOP and discuss with the user — adding a test framework is a separate task
- Confirm the failure before continuing. "I think I see why this happens" is not reproduction.
- For non-deterministic bugs: raise the reproduction rate before debugging (loop 100×, pin clock/RNG, freeze network). 1%-flake is not debuggable; 50% is. See `references/feedback-loops.md` § Non-deterministic bugs.
- Once the loop is red, minimise the repro before Step 3 — see `references/feedback-loops.md` § Minimise.

### Step 3 — Discover (parallel by default)

Run two passes against the scope, ideally in the same turn — whenever you have multiple independent operations (reads, greps, fetches, independent edits), invoke them concurrently rather than sequentially:

**Code-quality pass** — find bugs, dead code, refactoring opportunities, performance issues:

```bash
# Adapt to project's actual tools — these are starting points
npx tsc --noEmit                            # type errors
npx eslint src/ --max-warnings=0            # lint errors
npx knip --reporter=compact                 # dead exports
ruff check . && mypy .                      # python equivalent
go vet ./... && staticcheck ./...           # go equivalent
```

**Dependency pass** — vulnerabilities, outdated, unused, missing peers:

```bash
bun audit --audit-level=high                # high-and-critical JS CVEs
pnpm audit --prod                           # runtime CVEs
pip-audit                                   # python CVEs
cargo audit                                 # rust CVEs
govulncheck ./...                           # go CVEs (reachability-aware)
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

Normalize upstream findings into these fields before planning. For a `security` finding, map `location` plus `evidence` to **Files/Before**, `remediation` to **After**, `CWE` plus `exploitation` to **Why/Blast radius**, and derive **Test strategy/Revert trigger** from the exploitation path and its narrowest deterministic signal. For a `code-review` line (`SEVERITY / category / locator / defect / fix`), map `locator` plus `defect` to **Files/Before**, `fix` to **After**, `SEVERITY` plus `category` and `defect` to **Why/Blast radius**, and derive **Test strategy/Revert trigger** from the defect's observable behavior.

Route any fix with non-local effects through the `plan-manager` skill (from the docks-kit kit plugin); do not treat the local fix table as approval to bypass that lifecycle.
Show the user the table grouped by tier. If the plan contains any Tier 2/3 fix, ask for approval with the omp `ask` tool. Put all open questions for this plan in one form; `ask` takes one form per call. Do not call `edit` or `write` until the user approves. An error, a cancel, or a timeout result is not approval: write nothing and end the turn. Silence is not consent; an ambiguous answer means show the table again. A plain-text "Approve? yes/no" in the reply is wrong when `ask` is available. If `ask` is not available or returns an error (for example, in a headless subagent or a print-mode run), put the table and the open questions in your final answer and end the turn. Do not invent a tool call. A Tier-1-only plan may proceed directly.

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
