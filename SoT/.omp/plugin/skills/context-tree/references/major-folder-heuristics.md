# Major-folder heuristics — what earns a node

A folder earns an `AGENTS.md` node when a reader needs local rules *before* editing there. A folder is a candidate if it hits ANY "qualifies" row and no hard skip. It qualifies only when the claim gate ([`claim-gate.md` of the `setup` skill](../../setup/references/claim-gate.md)) leaves it at least one judgment claim.

## Qualifies (any one)

| Signal | Example |
|---|---|
| Distinct authoring convention | `plugins/docks/skills/` — how to scope a skill and word its description |
| Distinct change axis / stakeholder | `.github/` — CI config; changes for different reasons than source |
| A subsystem with its own contract | `docs/` — plan-record routing and issue-body contract |
| ≥ ~5 files sharing a non-obvious rule that no check enforces | a module dir whose files must all follow one pattern |

## Hard skips (never a node)

| Skip | Why |
|---|---|
| The repo root | That's the root context file, not a node |
| A dir of leaf files with no local rules | Nothing to say that root doesn't already cover |
| Build output / `node_modules` / `dist` / `.git` | Generated or vendored |
| A dir that only re-exports / barrels | No conventions of its own |
| `_assets/`, fixture/data dirs | Data, not rules |
| A folder whose claims code states or a check enforces | The gate deletes those claims, so nothing is left |
| A folder whose only rule is "see parent" | It owns no rules, so it has nothing to state; it isn't a node |
| A subtree already governed by a parent node that states its rules | Prefer one node per major folder; keep child routing in the parent |
| A folder whose tooling lints every `*.md` in it | An `AGENTS.md` there fails that lint (e.g. a plugin `agents/` folder, where a strict plugin validator parses every `*.md` as a subagent). Keep those authoring rules in the nearest parent node |

## Depth rule

Prefer ONE node per major folder, not one per subfolder. Roll child conventions up into the parent's AGENTS.md until two children genuinely diverge on rules — then split. Example: one `plugins/docks/skills/AGENTS.md` covers all categories until `engineering/` and `productivity/` need different authoring rules.

## Detection procedure

1. List top-level dirs and one level down (`find . -maxdepth 2 -type d`, excluding `.git`, `node_modules`, build output).
2. For each, check the "qualifies" table.
3. Drop anything matching a hard skip.
4. Mark folders that already have an AGENTS.md as EXISTING — detected, not rewritten (unless `refresh` targets them). See `conflict-resolution.md`.
5. Run the claim gate on the claims of each remaining folder. The folders with a judgment claim are the proposed node set for the approval gate. None left is a valid result.

## Existing nodes

Read existing nodes from the `node:` lines of `docks-kit agent-docs agent-first detect`. [Decode quoted paths](../../agent-first-setup/SKILL.md#path-fields) before use.

Before you scaffold a node, check whether a tool lints every markdown file in that folder (see the hard-skip table). Run that tool on a scratch `AGENTS.md` in the folder; if it fails, the folder cannot host a node.
