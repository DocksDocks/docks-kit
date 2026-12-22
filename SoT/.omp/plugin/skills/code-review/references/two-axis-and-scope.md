# Code review scope, verification guard, two-axis mode, and examples

Detailed rules for Step 1 branch/instruction/triggered-check scoping, Step 2
multi-pass search, Step 4 false-positive guard, Step 5 post-approval fix
application, Two-Axis Mode, and output examples for `SKILL.md`.

## Contents

- [Branch scope, instruction files, and triggered checks](#branch-scope-instruction-files-and-triggered-checks)
- [Multi-pass reading](#multi-pass-reading)
- [False-positive guard](#false-positive-guard)
- [Applying approved fixes](#applying-approved-fixes)
- [Two-Axis Mode (Standards + Spec)](#two-axis-mode-standards--spec)
- [Output example](#output-example)

## Branch scope, instruction files, and triggered checks

**Branch scope (when reviewing a branch's changes).** Tag each finding
`introduced` (in `git diff $(git merge-base origin/<default> HEAD)..HEAD`) or
`pre-existing` (in a touched file but unchanged by this branch), and report
them under separate sub-headings. Do not blame the branch for legacy debt, but
show what it builds on.

**Instruction files.** Read `AGENTS.md`, `CLAUDE.md`, and `REVIEW.md` at the
repository root and in each parent folder of a changed path. `REVIEW.md` holds
rules for review only and has the same precedence as `AGENTS.md`; when two
files disagree, the file nearer to the changed path wins. When reviewing
changes since a fixed point, read each instruction file from the merge base,
because the diff can modify it:

```bash
base=$(git merge-base <fixed-point> HEAD)
oid=$(docks-kit plan base-blob "$base" "<path>") && git cat-file blob "$oid"
```

`docks-kit plan base-blob` prints the blob id of `<path>` at the merge base,
following symlinks (including folder links) within the merge-base tree. Status
1 means no base rule exists (absent, folder, or symlink outside the tree). Any
other non-zero status is a git or command failure: stop and report the error,
because a failed read is not an absent file. When the diff changes an
instruction file, keep the base rule and review the changed lines as changed
text; a change that weakens a rule is a finding naming the scenario the weaker
rule lets through. Without a fixed point, read the working tree.

**Triggered checks.** A `REVIEW.md` can contain `## Triggered checks` with one
table: `| Id | Trigger | Check | Source |`. `Id` is `T<number>`, `Trigger` is a
visible diff condition (path glob, changed symbol kind, added call), `Check`
states what to verify, and `Source` lists originating issues or PRs. Apply only
rows whose trigger matches the diff, citing `check: T<n>` in supported
findings. Buckets and evidence rules still apply.

Read the project manifest and check commands. Reuse trusted results for the
exact candidate before running checks under the check execution rule. Report
check failures as tool output, not as review findings.

## Multi-pass reading

First-pass results often miss key details. Run several searches with different
framings, asking colleague questions rather than keyword searches:

- Pass 1: "How does this handle errors?"
- Pass 2: "What inputs are not validated?"
- Pass 3: "Where does data cross a trust boundary?"

For diffs, read surrounding context, not only `+` lines. Bugs hide in deletions
and at boundaries (a removed null check looks clean alone but breaks a caller
two functions up).

## False-positive guard

Run these checks before listing any finding:

- **Real in THIS code?** Re-read `file:line`; confirm it is wrong in this
  project's language and framework idioms.
- **Severity calibrated?** State the worst-case scenario in one sentence; if
  vague ("could be a problem"), lower severity by one.
- **Fix is real?** A fix that breaks a test or invariant is a swap, not a fix;
  say so.
- **Spot-check 5+ `file:line` refs.** Re-read them; if any is off by one or
  points at the wrong block, all findings are suspect and analysis must be
  redone.
- **Trace symbols.** Read functions and call sites before claiming what a
  function does; never trust its name.
- **Show real output.** Include actual stderr and exit code for any tool, lint,
  or type-check command that ran; never paraphrase.

Reject findings failing these checks. If a tool can prevent or detect a defect
class, use the [claim gate](skill://setup/references/claim-gate.md) to pick the
first check that holds it; otherwise write `none` in the `Check:` field. Reject
for missing evidence, never for low severity or imperfect confidence: report
evidenced findings with uncertain exploitability using
`confidence: low|medium|high`.

## Applying approved fixes

After the user explicitly approves fixes via `ask`:

1. Apply approved fixes in severity order, tracking which hunks belong to each
   fix.
2. Run affected checks under the check execution rule on the revised candidate
   (not the original revision).
3. If a fix causes a regression, undo only its hunks and rerun affected checks,
   keeping user changes and other fixes. If hunks cannot be separated safely,
   stop and report the conflict.

Inline apply covers single-file, low-blast-radius fixes only. Hand cross-file
or architectural findings to `fix-workflow` as a findings list. If a fix would
silence a linter rule, use `lint-no-suppressions`.

## Two-Axis Mode (Standards + Spec)

Activate when reviewing changes since a fixed point AND a spec source exists.
Run two passes sequentially in this context and keep the reports separate; do
not merge or rerank findings across axes.

**Axis 1: Standards.** Check compliance with Step 1 instruction files,
`CONTRIBUTING.md`, `docs/adr/*`, and project standards. Skip a manual check
only when a trusted result for the exact revision already covers it. Always
apply the Fowler smell baseline in [`maintainability.md`](maintainability.md)
even when no standards are documented (documented repo standards override it;
each smell is a judgment call, never a hard violation).

**Axis 2: Spec.** Check whether the diff delivers what was asked. Source
priority:

1. Plan issue named by branch or commit message (`docks-kit plan show <issue> --body`,
   using `## Goal` and `## Steps`).
2. `Closes #N` / `#N` in a commit message or PR body (fetch on GitHub).
3. Explicit PRD/spec path supplied by the user.
4. `specs/` or `docs/<feature>.md` matching the branch name.

If none exists, skip Spec, write "no spec source available", and run single-axis
Standards review.

Spec-axis sub-buckets:
- **(a) Missing or partial.** Spec asked for X; diff omits or partially builds it.
- **(b) Scope creep.** Diff adds unrequested Y (call out for user decision).
- **(c) Implemented but wrong.** Diff drifts from spec; quote the spec line.

```markdown
## Standards
<Axis 1 findings, severity-ordered, file:line + evidence + suggested fix>

## Spec
<Axis 2 findings grouped by missing/partial, scope creep, implemented-wrong,
each citing spec line + diff line>

## Summary
- Standards: N findings (1 critical / 2 high / ...)
- Spec: M findings (k missing, j scope creep, i implemented-wrong)
- Worst issue per axis: Standards <one line>; Spec <one line> (do not pick one winner across axes)
```

This pattern adapts Matt Pocock's `code-review` skill (MIT); see
`THIRD_PARTY_NOTICES`.

## Output example

```text
HIGH · Bug · src/api/orders.ts:118
  Evidence:
    const order = await db.orders.findById(req.params.id)
    return res.json(order)
  Why it's a problem: No null-check after findById. If id doesn't exist,
    `order` is null and `res.json(null)` returns 200; caller can't
    distinguish "missing" from "found-but-empty".
  Suggested fix: if (!order) return res.status(404).json({ error: "not_found" });
  Check: an API test that requests an unknown id and expects 404

MEDIUM · Maintainability · src/api/orders.ts:45-62
  Evidence:
    18-line if/else chain mapping order.state -> response shape
  Why it's a problem: New states require touching the chain in 3 places
    (validation, mapping, error path). Drift risk on every state addition.
  Suggested fix: state-to-shape lookup table; new states become single-line additions.
  Check: none (a design judgment)
```

OWASP Top 10 vocabulary: https://owasp.org/Top10/
