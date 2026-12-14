# Data preservation — root → nodes relocation

Self-contained algorithm for `init` / `refresh`, so that no root section is lost when content moves into nodes.

## Why per-section, not a byte-percentage

Added headings and routing rows can hide missing content in a byte count. Account for each original section instead.

## Step-by-step

### 1. Inventory (before any write)

Before writing, back up each file the run will change outside the repository. Keep relative paths. Do not use `git stash`, which reverts the working tree. Treat text before the first heading as a section.

```bash
BACKUP="${XDG_STATE_HOME:-$HOME/.local/state}/context-tree/$(basename "$(git rev-parse --show-toplevel 2>/dev/null || pwd)")-$(date +%Y%m%dT%H%M%S)"
mkdir -p "$BACKUP" && cp AGENTS.md "$BACKUP/AGENTS.md"    # repeat per changed node: mkdir -p "$BACKUP/<folder>" && cp <folder>/AGENTS.md "$BACKUP/<folder>/"
SOURCE_BEFORE="$BACKUP/AGENTS.md"
grep -nE '^#{1,3} ' "$SOURCE_BEFORE"        # the section list you must account for
```

### 2. Per-section relocation table (the gate)

Render at the approval gate — alongside the node list — a row for EVERY section:

```text
| Section (root heading) | Gate class   | Destination                    | Reason                                  |
|------------------------|--------------|--------------------------------|-----------------------------------------|
| ## Authoring skills    | judgment     | skills/AGENTS.md               | folder-local authoring rules            |
| ## CI triggers         | judgment     | .github/AGENTS.md              | CI config change axis                   |
| ## Repository purpose  | judgment     | KEEP in root                   | cross-cutting; not folder-local         |
| ## Skill frontmatter   | enforceable  | CHECK: skill validator         | the validator prints the rule and fix   |
| ## Directory layout    | restates code| DROP (user-confirmed)          | `ls` shows it                           |
| ## 2024 migration      | history      | CHANGELOG: release entry       | record the approved bullet text         |
```

The `Gate class` column holds the class that [`claim-gate.md` of the `setup` skill](skill://setup/references/claim-gate.md) gives each section. A section routed to a node is judgment. A section of another class gets its gate row: `DROP` (restates code), `CHANGELOG` (history), or `CHECK` (enforceable; name the check). Root-wide sections stay `KEEP in root`.

Keep unclassified text in the root file. Each `DROP`, `CHANGELOG`, and `CHECK` row needs the user's approval. A legacy `CLAUDE.md` stops relocation. Report the `agent-first-setup` proposal and wait for the user to complete migration.

For a `CHANGELOG` row, show the exact proposed text and its destination before approval. It need not repeat the source heading.

When a canonical plan is warranted, `plan-manager` reviews the proposal first. Then print the node list and this table, and ask for approval as the SKILL.md Intent gate says. `--dry-run` and preview-only requests stop here permanently.

### 3. Two-phase write

**Phase A — nodes first, root untouched.** After the user approves, write each `<folder>/AGENTS.md`, copying the routed sections **verbatim** (reformatting heading levels / list markers is fine; rewording is not, unless the user approved the new wording in the table). Write each `CHANGELOG` row into the changelog, and build and prove each `CHECK` row. Never write a `CLAUDE.md`. Confirm each AGENTS.md is non-empty and ≤500 lines. A halt now leaves duplication, which is recoverable, not loss.

**Phase B — prune root last.** Re-read the root and confirm it still matches `"$SOURCE_BEFORE"`. Show the exact lines to remove (the relocated sections and the approved gate rows) and ask for the second confirmation as a separate `ask` call. After the user confirms, delete them and update the `## Context tree` routing table. Never delete a section you cannot point to inside an already-written node, the changelog, a proven check, or an approved `DROP` row.

### 4. Verification (fail loud)

Check each row at its named destination. Compare the retained section with the source, allowing approved formatting changes. For a `CHANGELOG` row, compare the written text with the approved replacement, not the old heading. For a `CHECK` row, verify that the check still passes. For a `DROP` row, verify that the user approved the deletion.

If verification fails, stop. Restore only the lines this run removed from the root and leave concurrent changes intact. Report any material already written to its new location so the next run does not duplicate it.
