# Conflict resolution — existing files, drift, no-op refresh

## Contents

- [Existing-node detection](#existing-node-detection-run-first-always) · [Legacy CLAUDE.md](#legacy-claudemd-report-and-route) · [Merge vs overwrite](#merge-vs-overwrite) · [Per-section relocation](#per-section-relocation-init--full-refresh)
- [Drift detection (`audit`)](#drift-detection-audit--content-accuracy-not-existence) — checkable claims, per-claim verdicts, durable-docs findings, [Graph Lint](#graph-lint-cross-node-health--after-the-per-claim-pass), pre-filter
- [No-op refresh (nudge safety)](#no-op-refresh-nudge-safety)

## Existing-node detection (run first, always)

Before writing anything, find folders that already have a node: a folder is an existing node when `test -f <folder>/AGENTS.md` succeeds.

Existing nodes are PRESERVED by `init` — never clobbered. `docs/` is the canonical subsystem example: `init` detects it and excludes it from the write set. Only an explicit `refresh <folder>` touches an existing node; route setup or refresh of `docs/AGENTS.md` + `docs/PLAN.md` to `plan-workspace`.

## Legacy CLAUDE.md (report and route)

`docks-kit agent-docs agent-first check` prints a C3 line for each legacy CLAUDE.md, with its omp effect. `audit` reports each one as `legacy-claude-md`, with the fix owner `claude-md-migration`. A `CLAUDE.md` or `.claude/CLAUDE.md` stops `init` until it is migrated; a `CLAUDE.local.md` is report-only, and `init` continues. context-tree never edits or deletes a CLAUDE.md.

## Merge vs overwrite

When `refresh` targets a node that already has hand-written content:

- **Preserve** human-authored rules — `refresh` updates machine-derived parts (the `tree:` metadata, drift-corrected claims), not the prose a person wrote. Treat the existing AGENTS.md as the base; surface proposed changes as a diff at the approval gate.
- **Never** silently overwrite a node whose content diverged intentionally.

## Per-section relocation (init / full refresh)

When content moves *out of* the root into nodes, route it **per section**, not per folder. Full algorithm + verification: [`data-preservation.md`](data-preservation.md). Classification rules:

| Root section looks like | Route to |
|---|---|
| Folder-local authoring/tooling rules (matches one node's scope) | that node's `AGENTS.md` (verbatim) |
| Cross-cutting / repo-wide (purpose, security, tool-agnostic rules) | KEEP in root |
| Obsolete, user-confirmed | `DROP` (explicit only) |
| Can't confidently classify | **KEEP in root** (default safe — never silently move) |

## Drift detection (`audit`) — content-accuracy, not existence

`audit` verifies that each node's **source-anchored claims still match current source**, re-derived from disk. A path can resolve while the node describes it wrongly. `audit` is read-only: it reports drift and never auto-fixes; the user decides whether to `refresh`.

<constraint>
Vertical accuracy, not horizontal change. The node's git history proves only that text changed, never that it matches source. Ignore it here; open and read the cited source for every claim. Re-derive from disk as it is now: pre-baseline drift (a claim already wrong before the last refresh) is invisible to any date- or diff-based check.
</constraint>

<constraint>
No node may be reported drift-free without stating how many claims were opened and verified: a "no drift" verdict with zero claims checked is a fail, not a pass. Reproduce every drift finding against the cited source before recording it; drop any you cannot reproduce, with a reason. Reproduce a `line-anchor` finding against the node text and the line-anchor rule of `../../write-skill/references/durable-anchors.md`, never against the contents of the cited file. An absolute anchor, or one whose path has a `.` or `..` part, stands whether or not its file exists. A relative anchor with no `.` or `..` part counts only when its file exists from the repo root or from the folder of the node: check that the file exists, without reading it.
</constraint>

### What counts as a checkable claim

| Claim type | Example in a node | Verify by |
|---|---|---|
| path / file:line ref | `` `src/db.ts:42` ``, `` `Makefile:18` `` | read it; confirm it says what the node asserts, not only that it resolves. A reported `path:NN` is ALSO a `line-anchor` finding, even when accurate today |
| durable anchor | `` `path` — `symbol` — purpose (verify: `cmd`) `` | grep the symbol (defined, matching purpose) and RUN the `verify:` command — confirm it re-derives the stated fact |
| behavior claim | "guard X enforces Y", "CI validates Z", "W is automated" | EXERCISE it — feed the tool an input it claims to reject/handle and confirm it actually does (a should-fail probe); existence/green-run proves nothing about coverage. No probe possible → flag the claim itself |
| code / command snippet | a fenced `bash`/`md` block, a CLI invocation | grep or run it; confirm it still appears / still works |
| named identifier | a validator, script target, env var, config key, function | grep the symbol; confirm it is DEFINED, not merely named |
| policy threshold | "a node is at most 500 lines" | confirm this node owns the rule or points at the file that enforces it; a bare live count or version is a `volatile-value` finding, not a claim to re-verify |
| backticked repo path (pointer) | `` `scripts/AGENTS.md` `` | resolve it from the repo root (`test -e <path>`); confirm the target owns the fact the pointer names. Unresolved → `dead-pointer` |
| hand-kept list | a list of files, skills, nodes, or tables | find the check that compares it with disk; none → `unchecked-list`. The root Context-tree table is checked by C2 |
| coverage | a new file/folder the node's rules don't mention | flag as a coverage gap (candidate `refresh`) |

Soft prose (rationale, "prefer X" advice) has no source anchor — mark it `unverifiable`, never drift.

### Verdict per claim

`confirmed` · `broken-ref` (path/line gone) · `stale-snippet` (snippet/command drifted) · `fictional-identifier` (named thing not defined) · `drifted-claim` (threshold/behaviour wrong) · `legacy-claude-md` · `line-anchor` · `volatile-value` · `duplicated-fact` · `dead-pointer` · `unchecked-list` · `eager-import` (see the durable-docs table below) · `unverifiable`. A node is **CLEAN** only at zero drift AND a non-zero stated claim count; otherwise report it as a `refresh` candidate with its top finding.

### Durable-docs findings

A node is read as current state. These findings apply even when the text is accurate today, because it stops being accurate without any edit to the node. Fenced blocks that teach a BAD example are exempt, except from the `line-anchor` finding, which the line-anchor rule decides inside fences too.

| Finding | Detect | Fix |
|---|---|---|
| `volatile-value` | a live count, version, size, score, or date (a `path:NN` line number is the `line-anchor` verdict alone), or "currently" / "as of today" / "now has" / "recently" | delete the value; write the durable identity (symbol, file, config key) + the rule that produces the value + `(verify: <command>)` that re-derives it |
| `duplicated-fact` | a fact restated from the file that owns it (a command defined in another folder, repo-wide policy, generated data) | replace the copy with the owner's repo-root-relative path in backticks; keep the fact only in its owning file |
| `dead-pointer` | a backticked repo path that resolves neither from the node's own folder nor from the repo root, or a "see root" / "see parent" with no path. A path that names a location in another project (consumer repo, upstream) is not a pointer | re-locate the owner by the pointer's stated purpose (grep the symbol) and fix the path; if no owner exists, state the rule in the node or cut the pointer |
| `unchecked-list` | a hand-kept enumeration of things that change, with no check that compares it with disk | replace with the rule + the `find`/`grep` command that lists them; keep a list only when it is the single home of the fact AND a check compares it with disk |
| `line-anchor` | a `path:NN` that the line-anchor rule reports (see the second constraint) | convert to `` `path` — `symbol` — purpose (verify: `cmd`) ``; never re-point the number |
| `legacy-claude-md` | a C3 line of `docks-kit agent-docs agent-first check` | route to `claude-md-migration`; context-tree never edits or deletes it |
| `eager-import` | a `FINDING C7 eager import` line of `docks-kit agent-docs agent-first check` | put the path in backticks; keep a bare import only when the target must always be in context, and say why |

### Graph Lint (cross-node health — after the per-claim pass)

The per-claim checks above judge one node at a time; these five judge the tree as a graph. Same rules apply: read-only, report findings, never auto-fix.

| Lint check | Verify by |
|---|---|
| Contradictions between nodes | Compare rules that govern the same file/tool/threshold across nodes AND the root; two nodes giving incompatible instructions for the same case is a finding, whichever is "right" |
| Orphan node — no inbound link | A `FAIL C2 node not routed from root` line of `docks-kit agent-docs agent-first check`: omp still loads the node when a session starts in its folder, but a reader navigating from the root never finds it. A `FAIL C2 dead route in root table` line is a `dead-pointer` |
| Concept mentioned but lacking a node | A folder/subsystem repeatedly named across nodes (or in root) that qualifies as a node under "What counts as a node" yet has no node |
| Missing cross-references | Node A depends on a convention owned by node B without naming B's path; the `refresh` fix is a backticked pointer to B. If A restates the convention, that is also a `duplicated-fact` |
| Web-fillable data gap | A claim that needs an external fact the repo cannot supply (a version, an upstream URL, a spec value) left vague where a source could pin it |

Output: append the graph findings to the per-node report as `graph: <check> — <finding>` lines; each is a `refresh` candidate (or a root `## Context tree` table fix), decided by the user.

### Pre-filter (cheap, not authoritative)

Scope the read with the node's `## tree` `sources:` list (the files its claims cite); the git delta since the node's last commit (`git log -1 --format=%H -- <folder>/AGENTS.md`) narrows where to look first. Neither substitutes for opening every claim — they only order the work.

Output per node: `claims checked | confirmed | broken-ref | stale-snippet | fictional-identifier | drifted-claim | volatile-value | duplicated-fact | dead-pointer | unchecked-list | line-anchor | eager-import | verdict`, plus a dropped-on-failed-reproduction list.

## No-op refresh (nudge safety)

The `context-tree-nudge` omp extension of the docks-kit kit plugin nudges the agent to run `refresh <folder>` after every edit inside a node; it never runs refresh itself. So `refresh` MUST be a no-op when nothing semantic changed, or the nudge-refresh cycle write-loops. Compute the would-be content, compare it with the node on disk, and write only on a real difference.
