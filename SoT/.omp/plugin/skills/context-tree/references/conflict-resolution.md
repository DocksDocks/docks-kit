# Conflict resolution — existing files, drift, no-op refresh

## Contents

- [Existing-node detection](#existing-node-detection-run-first-always) · [Legacy CLAUDE.md](#legacy-claudemd-report-and-route) · [Merge vs overwrite](#merge-vs-overwrite) · [Per-section relocation](#per-section-relocation-init--full-refresh)
- [Drift detection (`audit`)](#drift-detection-audit-claim-gate-then-content-accuracy) — the claim gate per claim, per-claim verdicts, [Graph Lint](#graph-lint-cross-node-health--after-the-per-claim-pass), pre-filter
- [No-op refresh (nudge safety)](#no-op-refresh-nudge-safety)

## Existing-node detection (run first, always)

Before writing anything, find folders that already have a node: a folder is an existing node when `test -f <folder>/AGENTS.md` succeeds.

Existing nodes are PRESERVED by `init` — never clobbered. `docs/` is the canonical subsystem example: `init` detects it and excludes it from the write set. Only an explicit `refresh <folder>` touches an existing node; route setup or refresh of `docs/AGENTS.md` + `docs/PLAN.md` to `plan-workspace`.

## Legacy CLAUDE.md (report and route)

`docks-kit agent-docs agent-first check` prints a C3 line for each legacy CLAUDE.md, with its omp effect. `audit` reports each one as `legacy-claude-md`, with the fix owner `agent-first-setup`. A `CLAUDE.md` or `.claude/CLAUDE.md` stops `init` until it is removed; a `CLAUDE.local.md` is report-only, and `init` continues. context-tree never edits or deletes a CLAUDE.md.

## Merge vs overwrite

When `refresh` targets a node that already has hand-written content:

- Treat the existing AGENTS.md as the base. `refresh` applies only the gate findings and the drift fixes that the user approved; surface them as a diff at the approval gate.
- **Never** silently overwrite a node whose content diverged intentionally.

## Per-section relocation (init / full refresh)

When content moves *out of* the root into nodes, route it **per section**, not per folder. Full algorithm + verification: [`data-preservation.md`](data-preservation.md). Classification rules:

| Root section looks like | Route to |
|---|---|
| Folder-local judgment (matches one node's scope) | that node's `AGENTS.md` (verbatim) |
| Cross-cutting / repo-wide (purpose, security, tool-agnostic rules) | KEEP in root |
| Restates code, or obsolete, user-confirmed | `DROP` (explicit only) |
| History | `CHANGELOG` (user-confirmed) |
| Enforceable | `CHECK` (user-confirmed; build and prove the check first) |
| Can't confidently classify | **KEEP in root** (default safe — never silently move) |

## Drift detection (`audit`): claim gate, then content accuracy

`audit` runs the claim gate of [`claim-gate.md`](claim-gate.md) on each claim of each node, then checks that each judgment claim **still matches current source**, re-derived from disk. `audit` is read-only: it reports findings and never auto-fixes; the user decides whether to `refresh`.

<constraint>
Vertical accuracy, not horizontal change. The node's git history proves only that text changed, never that it matches source. Ignore it here; open and read the source that each judgment claim is about. Re-derive from disk as it is now: pre-baseline drift (a claim already wrong before the last refresh) is invisible to any date- or diff-based check.
</constraint>

<constraint>
No node may be reported clean without stating how many claims were opened and classified: a "no drift" verdict with zero claims checked is a fail, not a pass. Reproduce every drift finding against current source before recording it; drop any you cannot reproduce, with a reason.
</constraint>

### Verdict per claim

| Verdict | Detect | Fix |
|---|---|---|
| `restated` | the gate class is restates code: a path, a line anchor, a command, a snippet, a count, a version, a list of files, or a behavior that code or config states. The `FINDING C5` lines of `docks-kit agent-docs agent-first check` are this class | delete the claim |
| `history` | a date, a decision record, or a reason with no instruction | move it to the changelog |
| `enforceable` | a tool can catch a violation | name the enforcement level; build the check, prove it fails on a violating probe, then delete the claim |
| `drifted-claim` | a judgment claim that contradicts current source, or names a folder, file, or pattern that is gone | reword or delete it |
| `dead-pointer` | a backticked repo path that resolves neither from the node's own folder nor from the repo root, or a "see root" / "see parent" with no path | re-locate the owner or cut the pointer |
| `eager-import` | a `FINDING C7 eager import` line of `docks-kit agent-docs agent-first check` | put the path in backticks; keep a bare import only when the target must always be in context, and say why |
| `legacy-claude-md` | a C3 line of `docks-kit agent-docs agent-first check` | route to `agent-first-setup`; context-tree never edits or deletes it |
| `confirmed` | a judgment claim that matches current source | none |

A node with zero `confirmed` claims after the fixes is a `delete-node` finding: `refresh` deletes the node and its root row behind the approval gate. A node is **CLEAN** only when every claim is `confirmed` AND the stated claim count is non-zero; otherwise report it as a `refresh` candidate with its top finding.

### Graph Lint (cross-node health — after the per-claim pass)

The per-claim checks above judge one node at a time; these four judge the tree as a graph. Same rules apply: read-only, report findings, never auto-fix.

| Lint check | Verify by |
|---|---|
| Contradictions between nodes | Compare rules that govern the same file/tool across nodes AND the root; two nodes giving incompatible instructions for the same case is a finding, whichever is "right" |
| Orphan node — no inbound link | A `FAIL C2 node not routed from root` line of `docks-kit agent-docs agent-first check`: omp still loads the node when a session starts in its folder, but a reader navigating from the root never finds it. A `FAIL C2 dead route in root table` line is a `dead-pointer` |
| Concept mentioned but lacking a node | A folder/subsystem repeatedly named across nodes (or in root) that qualifies as a node under "What counts as a node" yet has no node |
| Missing cross-references | Node A depends on a judgment claim owned by node B without naming B's path; the `refresh` fix is a backticked pointer to B. If A copies the claim, delete the copy |

Output: append the graph findings to the per-node report as `graph: <check> — <finding>` lines; each is a `refresh` candidate (or a root `## Context tree` table fix), decided by the user.

### Pre-filter (cheap, not authoritative)

The git delta since the node's last commit (`git log -1 --format=%H -- <folder>/AGENTS.md`) narrows where to look first. It does not substitute for opening every claim; it only orders the work.

Output per node: `claims checked | confirmed | restated | history | enforceable | drifted-claim | dead-pointer | eager-import | verdict`, plus a dropped-on-failed-reproduction list.

## No-op refresh (nudge safety)

The `context-tree-nudge` omp extension of the docks-kit kit plugin nudges the agent to run `refresh <folder>` after every edit inside a node; it never runs refresh itself. So `refresh` MUST be a no-op when nothing semantic changed, or the nudge-refresh cycle write-loops. Compute the would-be content, compare it with the node on disk, and write only on a real difference.
