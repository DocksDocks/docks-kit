# Plan workspace operations, templates, and check interpretation

Detailed procedures for Bootstrap, Migrate, Refresh, legacy `CLAUDE.md`
handling, the generated root `## Plans` section, and verification output
interpretation for `SKILL.md`.

## Contents

- [Legacy CLAUDE.md rules](#legacy-claudemd-rules)
- [Bootstrap](#bootstrap)
- [Migrate or refresh](#migrate-or-refresh)
- [Generated root Plans section](#generated-root-plans-section)
- [Verification checks and output](#verification-checks-and-output)

## Legacy CLAUDE.md rules

A legacy `docs/CLAUDE.md` is a second home for instructions:

- If it holds only `@AGENTS.md`, it is redundant generated scaffolding: report
  it and propose removal (delete only during explicit migration or refresh
  after the pre-mutation report and user confirmation).
- If it holds any other content, classify it as `AMBIGUOUS_CUSTOM` and leave it
  in place.

omp ignores a `CLAUDE.md` next to an `AGENTS.md`, a `.claude/CLAUDE.md` hides
the `AGENTS.md` of its folder, and omp does not load `CLAUDE.local.md`. Report
each root `CLAUDE.md`, `.claude/CLAUDE.md`, and `CLAUDE.local.md`; do not
remove them in this skill.

## Bootstrap

1. Confirm the operation and resolved repository.
2. Copy the terminal fence from [`plan-md-template.md`](plan-md-template.md)
   into `docs/PLAN.md` (a short pointer to the canonical contract).
3. Route plan work from the root `## Plans` section below (naming
   `docs/PLAN.md`). Do not create `docs/AGENTS.md` for routing alone; keep an
   existing `docs/AGENTS.md` with its unrelated rules, and never create
   `docs/CLAUDE.md`.
4. Add the root `## Plans` section below without changing unrelated rules.
5. Offer to create the pull-request template from
   [`pull-request-template.md`](pull-request-template.md). Run
   `docks-kit agent-docs pr-template detect` first. Offer only on
   `pull-request template: none`: fill the check command from the root
   instruction file, print the draft with each `unusable` line, and ask. On
   approval, write `.github/pull_request_template.md` only when
   `docks-kit agent-docs pr-template gate` allows; never write through a
   symlink.
6. Offer to create the project `verify` skill from
   [`verify-skill-template.md`](verify-skill-template.md) (`plan-manager` runs
   end-to-end Acceptance rows through its flows) by running its Create or
   re-verify section.

## Migrate or refresh

**Explicit migration:**
- Identify only recognizable generated scaffolding; leave all legacy plans and
  directories in place without inspecting them.
- Ask for the title and goal of each goal that should remain live.
- Use the publication preflight and `new` in `plan-manager` for those fresh
  records; read each created issue with `show` and report its number, URL, and
  drafting state.
- Replace only recognized generated standard and routing sections. Never
  translate legacy plans or queues. Ambiguous content stops migration rather
  than becoming an inferred contract.

**Explicit refresh:**
- Reclassify before writing and repair only recognized stale generated
  surfaces. `CURRENT` remains a no-op. Refresh never edits issue bodies.
- Delete a legacy `docs/CLAUDE.md` only when it holds `@AGENTS.md` alone, after
  pre-mutation report and user confirmation.

## Generated root Plans section

```markdown
## Plans

Read `docs/PLAN.md` before plan work. The installed docks-kit kit plugin's
`plan-manager/references/plan-contract.md` is the canonical contract.
Use `plan-workspace` for setup, main-context `plan-manager` for the six phases,
and read-only `plan-reviewer` and `code-reviewer` wrappers for review.
Use direct implementation only for a clear, reversible, low-risk local diff
with one bounded acceptance path. Otherwise follow the plan-manager decision.
Plan issues are the live records. Leave `docs/plans/finished/` frozen.
```

## Verification checks and output

Check each changed surface: standard pointer, docs routing, absence of legacy
`docs/CLAUDE.md`, root routing, pull-request template, and project `verify`
skill. If generated content shrinks, account for each removed section in the
canonical reference or state why it was obsolete. Preserve project-owned rules
and verify links resolve in the installed plugin.

**Pull-request template (`docks-kit agent-docs pr-template detect`):**
- Prints a usable template, or `pull-request template: none` only when the user
  declined the offer or an unusable entry occupies the target.
- Report any `ERROR` line as a failed check.

**Project `verify` skill (`docks-kit agent-docs verify-skill detect`):**
- A complete run prints `verify skill: present` with no `verify unverified:` or
  `ERROR` line. Report other results with cause:
  - `verify skill: missing`: user declined, no runnable surface, a question
    stopped the run, or the operation was migration/refresh (which make no
    offer).
  - `verify unverified:`: user declined re-verification, or a command failed
    (name the command and its output).
  - `ERROR`: failed check.

**Migration & audit:**
- For migration, confirm each issue uses a user-restated title and goal, read
  back its drafting state, and confirm no legacy plan files or frozen history
  were touched or inventoried (without inspecting those files to prove it).
- Report changed paths and created issues. Audit reports missing or stale
  surfaces without repairing them.
