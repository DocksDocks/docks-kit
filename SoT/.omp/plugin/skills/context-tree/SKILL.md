---
name: context-tree
description: "Use when a repo's root AGENTS.md grew too large and per-area conventions should load per folder — scaffolding, auditing, or refreshing nested AGENTS.md nodes per major folder (skills/, scripts/, .github/). Ops: init / audit / refresh folder / refresh all. Not for single-root-context repos, legacy CLAUDE.md files (use agent-first-setup), generic doc generation, plan workspace setup/refresh (use plan-workspace), or the full agent-text pass with checks and an ablation (use setup)."
user-invocable: true
metadata:
  pattern: meta-skill
  updated: "2026-12-08"
  content_hash: "b1b527b14a02302a1ed6547e90032aabdc2a616b7b84200d126829732c086330"
---

# Context Tree — per-folder AGENTS.md

A *context tree* is a repo where each major folder carries its own `AGENTS.md` (conventions for that area). When a session starts, omp loads the `AGENTS.md` of the working directory and of each folder above it, up to the repository root, one project context file per folder depth. omp does not load a node below the working directory, so the agent opens that node from the root routing table. So the **root context file stays sparse**: per-area rules load when the session starts in that area, or when the agent follows the root table to the node. This skill scaffolds, audits, and refreshes that structure.

<constraint>
**A node is a single `<folder>/AGENTS.md`. Never write a `CLAUDE.md`.** A legacy CLAUDE.md is any `CLAUDE.md`, `.claude/CLAUDE.md`, or `CLAUDE.local.md` in the project, root or nested. Each one keeps instructions outside AGENTS.md: omp ignores a `CLAUDE.md` next to an `AGENTS.md`; a `CLAUDE.md` alone at its depth loads in place of a node; a `.claude/CLAUDE.md` loads only in the working directory, and there it wins over the `AGENTS.md` of that folder; omp does not load `CLAUDE.local.md` by default. This skill never edits or deletes a CLAUDE.md: `audit` reports each one, and `agent-first-setup` owns every write to it.
</constraint>

<constraint>
**Claim gate: a node holds judgment only.** Run [`references/claim-gate.md`](references/claim-gate.md) on each claim before you write it into a node, and on each claim of an existing node in `audit` and `refresh`. Delete a claim that restates code. Move a history claim to the changelog. For an enforceable claim, build the check at the highest level of the enforcement order, with the rule and the fix in its failure message (`code-guardrails` owns lint rules, `tests` owns tests). Prove the check before you delete the claim: add a violating line, the check must fail and name the fix, then revert. A folder that the gate leaves with no judgment claim gets no node, so `init` can end with zero nodes.
</constraint>

<constraint>
**One fact, one home — a node is actionable alone.** In a session that starts outside its folder, the agent opens the node by hand from the root table, and a task subagent gets no `AGENTS.md` context file at all. So a node must be actionable when it is the only file loaded. It states the judgment claims of ITS folder. A judgment claim owned by another file is a pointer: the owning file's repo-root-relative path in backticks, e.g. `scripts/AGENTS.md`. Never write "see root" or "refer to the parent" without a path. Use a bare `@path` import only when the target must always be in context: omp expands it inline each time it loads the file. An `@path` inside backticks is a code span, not an import. A pointer must resolve. The root Context-tree routing table is the only hand-kept list, because a check compares it with disk.
</constraint>

<constraint>
**Intent gate — NOT Plan Mode.** `audit`, `--dry-run`, and an explicit preview/proposal request are read-only and end after the report. An explicit `init`, `refresh`, or "fix the audit findings" request renders the node list and the per-section relocation table; when a canonical plan is warranted, the unified `plan-manager` creates and freshly reviews it first. Then the approval gate applies: print the tables, then ask for approval with the omp `ask` tool, all open questions in one call. An error, empty, or default result is not approval: print the question, write nothing, and end the turn. If the session has no `ask` tool (headless or print-mode runs), print the question as the final message and end the turn. Do not write until the user answers; silence is not consent; an ambiguous answer re-shows the tables. After approval, write Phase A. Before Phase B prunes root, show the exact lines to remove and ask again, as a separate question. No lifecycle command beyond these two approvals is required. Unclassified sections stay in root; a `DROP`, `CHANGELOG`, or `CHECK` row needs the user's approval of that row.
</constraint>

Prerequisite: the docks-kit kit plugin (`docks-kit-omp`) must be installed. If `plan-workspace` or `plan-manager` is unavailable, STOP, name the missing docks-kit kit plugin, and do not create or mutate a plan.

<constraint>
**No content loss when relocating — per-section, NOT byte-percentage.** A split adds scaffolding, so a lost section hides under the added bytes of a byte-% floor. Instead: (1) inventory every source `^#{1,3}` section before writing; (2) the relocation table accounts for EACH section → a node, `KEEP in root`, or an approved gate row (`DROP`, `CHANGELOG`, `CHECK`); unclassified → KEEP in root; (3) relocate verbatim (reformat OK, reword NOT, unless the user approves the new wording in the table); (4) two-phase write — nodes, changelog entries, and checks first + the node check (every AGENTS.md non-empty, ≤500 lines, no CLAUDE.md written), then re-read the source preimage and prune root LAST; (5) the `## Verification` block confirms every source section survives downstream + flags any net shrink. On a miss: stop, restore, locate it — do NOT report success. Full algorithm: [`references/data-preservation.md`](references/data-preservation.md).
</constraint>

## Operations

| Op | What it does | Writes? |
|---|---|---|
| `context-tree init` | First-time scaffold: detect major folders, run the claim gate on each candidate claim, build the node and relocation tables, run manager review when canonical, stop at the approval gate, write a node only for a folder with judgment claims, insert the `## Context tree` routing table into root `AGENTS.md` when it writes the first node. Zero nodes is a valid result. Re-running detects existing nodes and leaves them. | yes |
| `context-tree audit` | Read-only. Run the claim gate on each claim of each node, and report: legacy CLAUDE.md files, claims that fail the gate, judgment claims that no longer match **current source**, nodes with no judgment claim (delete candidates), folders that newly qualify as nodes, and the graph **Lint** across nodes. | no |
| `context-tree refresh <folder>` | Apply the gate findings of one node, only when something SEMANTIC changed in the folder (the same check `audit` runs); otherwise a no-op. A node with no judgment claim left is deleted, with its root row. | only if changed |
| `context-tree refresh` | Regenerate every node (use when the convention itself changes). Same intent-aware manager handoff and approval gate as `init`. | yes |

## Plan lifecycle handoff

`context-tree` is not a plan operator, but multi-node writing can warrant a canonical plan. For an explicit `init`, full `refresh`, or "fix the audit findings" request, route missing-workspace bootstrap to `plan-workspace`; the unified `plan-manager` owns any canonical-plan creation, fresh review, start checkpoint, lifecycle, and finish/archive. The manager review comes before the approval gate; it does not replace it. After the user approves the tables, write without a new lifecycle command; stop again only for the Phase B confirmation, an unresolved section destination, an explicit `DROP`, a concurrent change, or a verification failure.

## What counts as a node

A folder earns a node when the claim gate leaves it at least one judgment claim that a reader needs before editing there. The heuristics find the candidate folders; the gate decides. Full heuristics + the skip-list: [`references/major-folder-heuristics.md`](references/major-folder-heuristics.md).

## The node (the core pattern)

```text
plugins/docks/skills/
└── AGENTS.md      # the judgment claims for editing files in this folder
```

No sibling file. The AGENTS.md skeleton and the pre-write checklist are in [`references/node-template.md`](references/node-template.md).

## BAD / GOOD — node content

```markdown
<!-- BAD: a rule a validator can check, a restated command, a pathless pointer, a volatile value -->
# skills/ conventions
Frontmatter: name matches dir, description starts "Use when", at most 1024 chars.
Validate with `node scripts/validate.mjs --strict`.
For authoring rules, see root.
The folder currently holds 42 skills.

<!-- GOOD: the validator enforces the frontmatter and prints the fix; the node keeps judgment only -->
# Authoring skills (plugins/docks/skills/)
Write the description for the task that the user names, not for the files that the skill edits.
```

## Workflow — `context-tree init`

1. **Acknowledge state.** Note whether a root `AGENTS.md` exists, whether any nested nodes already exist (e.g. `docs/`), and list every legacy CLAUDE.md. Detect and preserve each existing node; never clobber it. A new node next to a `CLAUDE.md` makes omp ignore that file, and a `.claude/CLAUDE.md` wins over the node of the session folder, so `init` stops until `agent-first-setup` removes every `CLAUDE.md` and `.claude/CLAUDE.md`. Report a `CLAUDE.local.md` and continue.
2. **Detect candidates.** Apply the heuristics (`references/major-folder-heuristics.md`) to enumerate major folders. Exclude already-existing nodes from the write set.
3. **Inventory + gate + propose (per-section).** Copy the root `AGENTS.md` and every existing node the run will change into the backup directory outside the repo (`references/data-preservation.md` step 1), and list every source `^#{1,3}` section. Run the claim gate on each section and each candidate claim. Render TWO tables: (a) node list — `folder | new? | sources | judgment claims`, only for folders with a judgment claim; (b) **relocation table — `Section | Gate class | Destination | Reason`** covering EVERY root section; unclassified → `KEEP in root`. A `--dry-run` or preview-only request stops here after also printing the post-prune root preview + each node preview. For an implementation request, resolve only genuine open decisions and route the complete proposal through `plan-manager` when canonical. Then print the tables and ask for approval with the omp `ask` tool (the approval gate; fallback in the Intent gate). Write nothing until the user answers.
4. **Phase A — write nodes, changelog entries, and checks (root untouched).** For each approved folder: write `<folder>/AGENTS.md` (actionable alone, judgment sections relocated **verbatim** per the table). Write each `CHANGELOG` row into the changelog. Build and prove each `CHECK` row (see the claim gate constraint). Confirm each `AGENTS.md` is non-empty and ≤500 lines. A halt here leaves duplication (recoverable), never loss.
5. **Phase B — prune root after preimage verification.** Re-read the root and verify it still matches the backed-up preimage, show the exact lines assigned to written nodes and approved gate rows, and confirm those sections are present at their destination or that their check failed on the probe. Then ask for the second confirmation as a new `ask` call (same fallback); delete them from root only after the user confirms. Never delete a section whose content you cannot point to in an already-written node, the changelog, a proven check, or an approved `DROP` row.
6. **Root section.** When the run wrote at least one node, insert/update the `## Context tree` routing table in root `AGENTS.md`: one row per node, first cell `` `<folder>/AGENTS.md` `` (see `references/node-template.md`).
7. **Verify (fail loud).** Run the `## Verification` block below, then run `docks-kit agent-docs agent-first check` (C2: every node on disk has a row in the root table) and the project's own checks (lint / tests / CI), if it has any.

## Workflow — `refresh` / `audit`

- `audit` first lists every legacy CLAUDE.md as a `legacy-claude-md` finding, with its omp effect (see the first constraint) and the fix owner `agent-first-setup`. Then it runs the claim gate on every claim of each node, checks each judgment claim against **current source**, and reports the findings with the count of claims checked. A node with no judgment claim is a `delete-node` finding. It also runs the cross-node **graph Lint**. It never writes. Full procedure: [`references/conflict-resolution.md`](references/conflict-resolution.md). Use it to decide whether a `refresh` is warranted.
- `refresh <folder>` applies the gate findings of one node only if something semantic changed (avoids nudge write-loops). `refresh` (no arg) re-runs the full convention across every node behind the intent-aware manager handoff. Deleting a node removes its root row in the same run.

Drift handling, existing-file merges, and the already-a-node detection live in [`references/conflict-resolution.md`](references/conflict-resolution.md).

## Verification (run after any relocation — fail loud)

Run the per-section presence check and the net-shrink tripwire of [`references/data-preservation.md`](references/data-preservation.md) §4 against `$SOURCE_BEFORE` from step 3. Any `LOST SECTION` (other than an approved `DROP` or `CHECK` row) or `NET SHRINK` line ⇒ restore root from `"$SOURCE_BEFORE"` and locate the content; never report the tree complete with an open miss.

## Gotchas

| Gotcha | Fix |
|---|---|
| `init` tried to clobber `docs/AGENTS.md` | Detect existing nodes first and exclude them; route setup or refresh of `docs/AGENTS.md` + `docs/PLAN.md` to `plan-workspace`. |
| Fixed a multi-node audit directly without a reviewed handoff | Risks unbound relocation and root pruning. Route the implementation request through unified `plan-manager`, then stop at the approval gate before any write. |
| Relocated a section into a node but left it in root too | Duplicated context loads twice. Delete from root in Phase B; leave only a breadcrumb. |
| The nudge leads to `refresh` after every edit, and `refresh` rewrites unchanged nodes | `refresh <folder>` must first re-derive whether anything semantic changed and no-op when nothing did. |
| `audit` passed a node as "no drift" on a file-exists check | Existence ≠ accuracy. `audit` runs the gate on every claim, checks each judgment claim against current source, and states the count checked. |

## When NOT to use

- A small repo with one root context file that fits comfortably — a tree adds indirection with no payoff.
- Plan workspace setup or refresh for `docs/AGENTS.md` + `docs/PLAN.md` — use `plan-workspace`; context-tree `init` detects the existing `docs/` node and leaves it.
- Generating generic docs/READMEs — this skill only manages the nested AGENTS.md node convention.
- Rewriting a consumer project's non-conforming AGENTS.md — `audit` surfaces them; it does not auto-rewrite.

## References

- [`references/claim-gate.md`](references/claim-gate.md): the four claim classes, the enforcement order, and the context cost of each file kind.
- [`references/major-folder-heuristics.md`](references/major-folder-heuristics.md) — what qualifies as a node, detection rules, the skip-list.
- [`references/node-template.md`](references/node-template.md) — the AGENTS.md skeleton, the root `## Context tree` routing table, the pre-write checklist.
- [`references/conflict-resolution.md`](references/conflict-resolution.md) — existing-file detection, gate and drift audit, merge-vs-overwrite, no-op refresh.
- [`references/data-preservation.md`](references/data-preservation.md) — the section-inventory algorithm, per-section relocation table, two-phase write, and the verification snippet.
- Companion: `setup` (the full agent-text pass that calls this skill) · `plan-manager` (create, review, execute, and finish a durable plan) · `skill-maintenance` (the update-only-when-meaning-changed discipline the refresh op mirrors) · `agent-first-setup` (owns every legacy CLAUDE.md write).

## Report a problem with this skill

When this skill gives a wrong, outdated, or unsafe instruction, or a script that it ships fails, report the problem in the public DocksDocks/docks-kit repository. Use the `report-skill-issue` skill of the docks-kit kit plugin for the report. If that skill is not installed, do not file anything: give the user a draft instead. The draft names this skill and the docks-kit version, quotes the instruction, and states what happened and what you expected. Leave out secrets and private names.
