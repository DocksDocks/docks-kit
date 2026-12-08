---
name: context-tree
description: "Use when a repo's root AGENTS.md grew too large and per-area conventions should load per folder — scaffolding, auditing, or refreshing nested AGENTS.md nodes per major folder (skills/, scripts/, .github/). Ops: init / audit / refresh folder / refresh all. Not for single-root-context repos, legacy CLAUDE.md migration (use claude-md-migration), generic doc generation, plan workspace setup/refresh (use plan-workspace), or one-shot full repo setup (use agent-first-setup)."
user-invocable: true
metadata:
  pattern: meta-skill
  updated: "2026-12-08"
  content_hash: "e59b9af7d74f93018f354520afaffc3e77b03c224fcd7c0232e9306fdbce7555"
---

# Context Tree — per-folder AGENTS.md

A *context tree* is a repo where each major folder carries its own `AGENTS.md` (conventions for that area). When a session starts, omp loads the `AGENTS.md` of the working directory and of each folder above it, up to the repository root, one project context file per folder depth. omp does not load a node below the working directory, so the agent opens that node from the root routing table. So the **root context file stays sparse**: per-area rules load when the session starts in that area, or when the agent follows the root table to the node. This skill scaffolds, audits, and refreshes that structure.

<constraint>
**A node is a single `<folder>/AGENTS.md`. Never write a `CLAUDE.md`.** A legacy CLAUDE.md is any `CLAUDE.md`, `.claude/CLAUDE.md`, or `CLAUDE.local.md` in the project, root or nested. Each one keeps instructions outside AGENTS.md: omp ignores a `CLAUDE.md` next to an `AGENTS.md`; a `CLAUDE.md` alone at its depth loads in place of a node; a `.claude/CLAUDE.md` loads only in the working directory, and there it wins over the `AGENTS.md` of that folder; omp does not load `CLAUDE.local.md` by default. This skill never edits or deletes a CLAUDE.md: `audit` reports each one, and `claude-md-migration` owns every write to it.
</constraint>

<constraint>
**One fact, one home — a node is actionable alone.** In a session that starts outside its folder, the agent opens the node by hand from the root table, and a task subagent gets no `AGENTS.md` context file at all. So a node must be actionable when it is the only file loaded. It states the rules owned by ITS folder (what an agent needs to edit files there). A fact owned elsewhere (a command defined in another folder, repo-wide policy, generated data) is a pointer: the owning file's repo-root-relative path in backticks, e.g. `scripts/AGENTS.md`. Never restate that fact, and never write "see root" or "refer to the parent" without a path. Use a bare `@path` import only when the target must always be in context: omp expands it inline each time it loads the file. An `@path` inside backticks is a code span, not an import. Copy a fact into a second file only when you delete it from the first. A pointer must resolve: a dead pointer is worse than a stale copy.
</constraint>

<constraint>
**Durable facts only.** A node is read as current state, so it never holds a value that changes when code changes: no line anchor that the line-anchor rule of `../write-skill/references/durable-anchors.md` reports, no live counts, versions, sizes, scores, or dates, no "currently" / "as of today" / "now has" / "recently". Write the durable identity (symbol, file name, constant, config key) + the rule that produces the value + `(verify: <command>)` that re-derives it. A stable policy threshold that IS the rule (e.g. "a node is at most 500 lines") is durable in the file that owns the rule. A hand-kept list of things that change is allowed only when it is the single home of that fact AND a check compares it with disk: the root Context-tree routing table qualifies; any other enumeration is an `unchecked-list` finding.
</constraint>

<constraint>
**Intent gate — NOT Plan Mode.** `audit`, `--dry-run`, and an explicit preview/proposal request are read-only and end after the report. An explicit `init`, `refresh`, or "fix the audit findings" request renders the node list and the per-section relocation table; when a canonical plan is warranted, the unified `plan-manager` creates and freshly reviews it first. Then the approval gate applies: print the tables, then ask for approval with the omp `ask` tool, all open questions in one call. An error, empty, or default result is not approval: print the question, write nothing, and end the turn. If the session has no `ask` tool (headless or print-mode runs), print the question as the final message and end the turn. Do not write until the user answers; silence is not consent; an ambiguous answer re-shows the tables. After approval, write Phase A. Before Phase B prunes root, show the exact lines to remove and ask again, as a separate question. No lifecycle command beyond these two approvals is required. Unclassified sections stay in root; only an explicit user mark makes a row `DROP`.
</constraint>

Prerequisite: the docks-kit kit plugin (`docks-kit-omp`) must be installed. If `plan-workspace` or `plan-manager` is unavailable, STOP, name the missing docks-kit kit plugin, and do not create or mutate a plan.

<constraint>
**No content loss when relocating — per-section, NOT byte-percentage.** A split adds scaffolding, so a lost section hides under the added bytes of a byte-% floor. Instead: (1) inventory every source `^#{1,3}` section before writing; (2) the relocation table accounts for EACH section → a destination or an explicit user `DROP` (unclassified → KEEP in root); (3) relocate verbatim (reformat OK, reword NOT); (4) two-phase write — nodes first + the node check (every AGENTS.md non-empty, ≤500 lines, no CLAUDE.md written), then re-read the source preimage and prune root LAST; (5) the `## Verification` block confirms every source section survives downstream + flags any net shrink. On a miss: stop, restore, locate it — do NOT report success. Full algorithm: [`references/data-preservation.md`](references/data-preservation.md).
</constraint>

## Operations

| Op | What it does | Writes? |
|---|---|---|
| `context-tree init` | First-time scaffold: detect major folders, build the node and relocation tables, run manager review when canonical, stop at the approval gate, write every node, insert the `## Context tree` routing table into root `AGENTS.md`. Re-running detects existing nodes and leaves them. | yes |
| `context-tree audit` | Read-only. Report drift: legacy CLAUDE.md files, claims that no longer match **current source**, durable-docs findings, folders that newly qualify as nodes, and the graph **Lint** across nodes. | no |
| `context-tree refresh <folder>` | Regenerate one node from current disk state, only when something SEMANTIC changed in the folder (the same check `audit` runs); otherwise a no-op. | only if changed |
| `context-tree refresh` | Regenerate every node (use when the convention itself changes). Same intent-aware manager handoff and approval gate as `init`. | yes |

## Plan lifecycle handoff

`context-tree` is not a plan operator, but multi-node writing can warrant a canonical plan. For an explicit `init`, full `refresh`, or "fix the audit findings" request, route missing-workspace bootstrap to `plan-workspace`; the unified `plan-manager` owns any canonical-plan creation, fresh review, start checkpoint, lifecycle, and finish/archive. The manager review comes before the approval gate; it does not replace it. After the user approves the tables, write without a new lifecycle command; stop again only for the Phase B confirmation, an unresolved section destination, an explicit `DROP`, a concurrent change, or a verification failure.

## What counts as a node

A folder earns a node when it has **its own conventions a reader needs before editing there** — distinct authoring rules, a distinct change axis, or tooling local to that folder. Trivial folders (a dir of leaf files with no local rules) do not. Full heuristics + the skip-list: [`references/major-folder-heuristics.md`](references/major-folder-heuristics.md).

## The node (the core pattern)

```text
plugins/docks/skills/
└── AGENTS.md      # the conventions for authoring skills in this folder
```

No sibling file. The AGENTS.md skeleton (sections, the pre-write checklist, optional `tree:` metadata) is in [`references/node-template.md`](references/node-template.md).

## BAD / GOOD — node content

```markdown
<!-- BAD — pathless pointer, a copied fact, and a volatile value -->
# skills/ conventions
For authoring rules, see root.
Validate with `node scripts/validate.mjs --strict` (copied from scripts/).
The folder currently holds 42 skills.

<!-- GOOD — states the folder's own rules; points at facts owned elsewhere -->
# Authoring skills (plugins/docks/skills/)
Frontmatter: name matches dir, description starts "Use when…", ≤1024 chars.
Body ≤500 lines (sweet spot 80–310).
Validation commands: owned by `scripts/AGENTS.md`.
Skill count (verify: `find plugins/docks/skills -name SKILL.md | wc -l`).
```

**Durable anchors — how a node references code.** Anchor by
`` `path` — `symbol/config key` — purpose (verify: `command`) ``. Line numbers survive only
where the line-anchor rule of `../write-skill/references/durable-anchors.md` allows them.
Each emitted node carries one stale-tolerance line:
"Pointers here name concepts, not coordinates — if a path or symbol moved, trust the stated
purpose and re-locate it (grep the symbol) before acting."

**Behavior claims need an exercising cue.** "Guard X enforces Y" / "Z is automated" is the
drift that hides longest: the tool exists, runs, and passes while doing less than the
sentence says. Its cue must EXERCISE the behavior — a should-fail probe ("add a violating
line → the guard run must fail naming it; revert"), never an existence check. A behavior
claim with no probe is not written into a node.

## Workflow — `context-tree init`

1. **Acknowledge state.** Note whether a root `AGENTS.md` exists, whether any nested nodes already exist (e.g. `docs/`), and list every legacy CLAUDE.md. Detect and preserve each existing node; never clobber it. A new node next to a `CLAUDE.md` makes omp ignore that file, and a `.claude/CLAUDE.md` wins over the node of the session folder, so `init` stops until `claude-md-migration` migrates every `CLAUDE.md` and `.claude/CLAUDE.md`. Report a `CLAUDE.local.md` and continue.
2. **Detect candidates.** Apply the heuristics (`references/major-folder-heuristics.md`) to enumerate major folders. Exclude already-existing nodes from the write set.
3. **Inventory + propose (per-section).** Copy the root `AGENTS.md` and every existing node the run will change into the backup directory outside the repo (`references/data-preservation.md` step 1), and list every source `^#{1,3}` section. Render TWO tables: (a) node list — `folder | new? | sources | one-line summary`; (b) **relocation table — `Section | Destination | Reason`** covering EVERY root section; unclassified → `KEEP in root` (only an explicit user instruction may mark a row `DROP`). A `--dry-run` or preview-only request stops here after also printing the post-prune root preview + each node preview. For an implementation request, resolve only genuine open decisions and route the complete proposal through `plan-manager` when canonical. Then print the tables and ask for approval with the omp `ask` tool (the approval gate; fallback in the Intent gate). Write nothing until the user answers.
4. **Phase A — write nodes (root untouched).** For each approved folder: write `<folder>/AGENTS.md` (actionable alone, sections relocated **verbatim** per the table). Confirm each `AGENTS.md` is non-empty and ≤500 lines. A halt here leaves duplication (recoverable), never loss.
5. **Phase B — prune root after preimage verification.** Re-read the root and verify it still matches the backed-up preimage, show the exact lines assigned to written nodes, and confirm those sections are present there. Then ask for the second confirmation as a new `ask` call (same fallback); delete them from root only after the user confirms. Never delete a section whose content you cannot point to in an already-written node.
6. **Root section.** Insert/update the `## Context tree` routing table in root `AGENTS.md`: one row per node, first cell `` `<folder>/AGENTS.md` `` (see `references/node-template.md`).
7. **Verify (fail loud).** Run the `## Verification` block below, then run `docks-kit agent-docs agent-first check` (C2: every node on disk has a row in the root table) and the project's own checks (lint / tests / CI), if it has any.

## Workflow — `refresh` / `audit`

- `audit` first lists every legacy CLAUDE.md as a `legacy-claude-md` finding, with its omp effect (see the first constraint) and the fix owner `claude-md-migration`. Then it verifies every source-anchored claim of each node against **current source** — content, not just existence — and reports drift with the count of claims checked. It also reports the durable-docs findings and runs the cross-node **graph Lint**. It never writes. Full procedure: [`references/conflict-resolution.md`](references/conflict-resolution.md). Use it to decide whether a `refresh` is warranted.
- `refresh <folder>` regenerates one node only if something semantic changed (avoids nudge write-loops). `refresh` (no arg) re-runs the full convention across every node behind the intent-aware manager handoff.

Drift handling, existing-file merges, and the already-a-node detection live in [`references/conflict-resolution.md`](references/conflict-resolution.md).

## Verification (run after any relocation — fail loud)

Run the per-section presence check and the net-shrink tripwire of [`references/data-preservation.md`](references/data-preservation.md) §4 against `$SOURCE_BEFORE` from step 3. Any `LOST SECTION` (other than a user-confirmed `DROP`) or `NET SHRINK` line ⇒ restore root from `"$SOURCE_BEFORE"` and locate the content; never report the tree complete with an open miss.

## Gotchas

| Gotcha | Fix |
|---|---|
| `init` tried to clobber `docs/AGENTS.md` | Detect existing nodes first and exclude them; route setup or refresh of `docs/AGENTS.md` + `docs/PLAN.md` to `plan-workspace`. |
| Fixed a multi-node audit directly without a reviewed handoff | Risks unbound relocation and root pruning. Route the implementation request through unified `plan-manager`, then stop at the approval gate before any write. |
| Relocated a section into a node but left it in root too | Duplicated context loads twice. Delete from root in Phase B; leave only a breadcrumb. |
| The nudge leads to `refresh` after every edit, and `refresh` rewrites unchanged nodes | `refresh <folder>` must first re-derive whether anything semantic changed and no-op when nothing did. |
| `audit` passed a node as "no drift" on a file-exists check | Existence ≠ accuracy — a renamed validator or changed rule sails through. `audit` verifies every claim's content against current source and states the count checked. |

## When NOT to use

- A small repo with one root context file that fits comfortably — a tree adds indirection with no payoff.
- Plan workspace setup or refresh for `docs/AGENTS.md` + `docs/PLAN.md` — use `plan-workspace`; context-tree `init` detects the existing `docs/` node and leaves it.
- Generating generic docs/READMEs — this skill only manages the nested AGENTS.md node convention.
- Rewriting a consumer project's non-conforming AGENTS.md — `audit` surfaces them; it does not auto-rewrite.

## References

- [`references/major-folder-heuristics.md`](references/major-folder-heuristics.md) — what qualifies as a node, detection rules, the skip-list.
- [`references/node-template.md`](references/node-template.md) — the AGENTS.md skeleton, the root `## Context tree` routing table, the pre-write checklist.
- [`references/conflict-resolution.md`](references/conflict-resolution.md) — existing-file detection, drift/audit logic, merge-vs-overwrite, no-op refresh.
- [`references/data-preservation.md`](references/data-preservation.md) — the section-inventory algorithm, per-section relocation table, two-phase write, and the verification snippet.
- Companion: `plan-manager` (create, review, execute, and finish a durable plan) · `skill-maintenance` (the update-only-when-meaning-changed discipline the refresh op mirrors) · `claude-md-migration` (owns every legacy CLAUDE.md write: migrate and delete; same split discipline).

## Report a problem with this skill

When this skill gives a wrong, outdated, or unsafe instruction, or a script that it ships fails, report the problem in the public DocksDocks/docks-kit repository. Use the `report-skill-issue` skill of the docks-kit kit plugin for the report. If that skill is not installed, do not file anything: give the user a draft instead. The draft names this skill and the docks-kit version, quotes the instruction, and states what happened and what you expected. Leave out secrets and private names.
