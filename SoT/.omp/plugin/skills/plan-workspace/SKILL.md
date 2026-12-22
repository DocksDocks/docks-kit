---
name: plan-workspace
description: "Use when bootstrapping, migrating, auditing, or explicitly refreshing a GitHub-issue plan workspace, its labels, docs/PLAN.md standard, or root routing. Not for deciding, drafting, reviewing, or implementing an individual goal (use plan-manager or plan-reviewer)."
metadata:
  updated: "2026-12-22"
---

# Plans Workspace

Maintain repository-level plan routing: bootstrap, migration, audit, and
explicit refresh. Read `skill://plan-manager/references/plan-contract.md` for
the canonical lifecycle contract.

<constraint>
Classify before writing. Audit is read-only. Refresh requires an explicit
request. Preserve project-owned rules. Never turn drift into permission to
overwrite a customized workspace.
</constraint>

<constraint>
Preserve all legacy plan files at their original paths without opening,
parsing, hashing, copying, uploading, deleting, or rewriting them. Never open
or inventory `docs/plans/finished/`. Create fresh issues only for titles and
goals the user restates; derive no content from legacy files.
</constraint>

## Resolve repository and classify

Resolve repo root and target via
`gh repo view --json nameWithOwner,visibility,defaultBranchRef` (stop before
writing if unresolved; audit may report it). Use `docks-kit plan` through one
launcher for the whole run (the plan contract's Helper commands and output);
never vendor or recreate it, and report its resolved path or absence.

Inspect the standard, routing nodes, root Plans section, pull-request template
(`docks-kit agent-docs pr-template detect`), and project `verify` skill
(`docks-kit agent-docs verify-skill detect`). Missing/unusable templates,
missing skills, and `verify unverified:` lines are report items, not drift;
report `ERROR` lines as failed checks. Recognize legacy workspaces only from
generated scaffolding outside frozen history.

| Class | Evidence | Action |
|---|---|---|
| `LEGACY_MARKDOWN` | Recognizable generated tracked-plan scaffolding | Explicit migration only |
| `GREENFIELD` | No plan standard or existing issue-backed workspace | Bootstrap |
| `CURRENT` | Standard and routing match current guidance | No-op or audit |
| `STALE` | Recognizable generated workspace has drift | Explicit refresh only |
| `AMBIGUOUS_CUSTOM` | Customized or unrecognized content | Report and stop |

Legacy classification takes precedence over greenfield. Labels are not a
bootstrap prerequisite (`new` creates them). Do not create a queue. Follow
[`references/operations.md`](references/operations.md#legacy-claudemd-rules)
for any `docs/CLAUDE.md`, root `CLAUDE.md`, `.claude/CLAUDE.md`, or
`CLAUDE.local.md`. Before any write, report each target, proposed action, and
observed reason (for audit, that report is final).

## Operations

Follow [`references/operations.md`](references/operations.md) for full steps
and the generated root `## Plans` block:

- **Bootstrap:** copy [`references/plan-md-template.md`](references/plan-md-template.md)
  to `docs/PLAN.md`, add root `## Plans` without touching unrelated rules (no
  routing-only `docs/AGENTS.md`, never `docs/CLAUDE.md`), and offer both
  [`references/pull-request-template.md`](references/pull-request-template.md)
  and [`references/verify-skill-template.md`](references/verify-skill-template.md).
- **Migrate:** keep legacy files untouched, file fresh issues only for
  user-restated titles/goals via `plan-manager` preflight + `new`, and replace
  only recognized generated scaffolding.
- **Refresh:** reclassify first, repair only recognized stale generated
  surfaces (`CURRENT` is a no-op; never edit issue bodies).

## Verification

Account for any net shrink in generated content, preserve project-owned rules,
and run from repo root:

```bash
test -s docs/PLAN.md && echo "PLAN.md present"
grep -n 'docs/PLAN.md' AGENTS.md               # root routes to the plan pointer
grep -n '^## Plans' AGENTS.md                  # root Plans section
find . \( -name .git -o -name node_modules -o -path ./docs/plans/finished \) -prune -o \( -name CLAUDE.md -o -name CLAUDE.local.md \) -print   # no output
docks-kit agent-docs pr-template detect
docks-kit agent-docs verify-skill detect
```

Interpret `pr-template detect`, `verify-skill detect`, migration read-back, and
audit rules per [`references/operations.md`](references/operations.md#verification-checks-and-output).

## BAD / GOOD

```text
BAD: Audit finds drift and overwrites the standard.
GOOD: Report drift and wait for an explicit refresh request.

BAD: Parse a legacy plan to create a fresh issue.
GOOD: Preserve the file and use only the user's restated title and goal.
```

## References

| Reference | Load when |
|---|---|
| [`references/operations.md`](references/operations.md) | When running Bootstrap, Migrate, or Refresh, handling legacy `CLAUDE.md` files, writing the root `## Plans` block, or interpreting verification output |
| [`references/plan-md-template.md`](references/plan-md-template.md) | On Bootstrap or Refresh when writing `docs/PLAN.md` |
| [`references/pull-request-template.md`](references/pull-request-template.md) | On Bootstrap or Refresh when offering or writing `.github/pull_request_template.md` |
| [`references/verify-skill-template.md`](references/verify-skill-template.md) | On Bootstrap or Refresh when offering, creating, or re-verifying `.agents/skills/verify/SKILL.md` |

## Report a problem with this skill

When this skill gives a wrong, outdated, or unsafe instruction, or a script that it ships fails, report the problem in the public DocksDocks/docks-kit repository. Use the `report-skill-issue` skill of the docks-kit kit plugin for the report. If that skill is not installed, do not file anything: give the user a draft instead. The draft names this skill and the docks-kit version, quotes the instruction, and states what happened and what you expected. Leave out secrets and private names.
