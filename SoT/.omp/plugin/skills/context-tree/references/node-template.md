# Node template — the AGENTS.md node + the root section

## One file per node

A node is `<folder>/AGENTS.md` and nothing else. Do not write a `CLAUDE.md` beside it (see the first constraint of `SKILL.md`).

## AGENTS.md skeleton

```markdown
# <Folder purpose> (<relative/path/>)

<One paragraph: what lives here and the one thing a reader must know before
editing.>

## Conventions
<The rules owned by this folder, stated in full. Tables and BAD/GOOD beat
prose. Anchor code by `path` — `symbol` — purpose (verify: `command`), never
by a `path:NN` that the line-anchor rule of
`../../write-skill/references/durable-anchors.md` reports. For a volatile fact
(count, version, size, date), never write the value: write the identity + the rule that produces it
+ (verify: `command`).>

## Owned elsewhere
<One line per fact this folder depends on but does not own: what it is + the
owning file as a repo-root-relative backticked path, e.g.
"Validation commands: `scripts/AGENTS.md`". Never copy the fact.>

## Gotchas
<Concrete corrections specific to this folder, if any.>

Pointers here name concepts, not coordinates — if a path or symbol moved,
trust the stated purpose and re-locate it (grep the symbol) before acting.

<!-- machine-readable drift aid — `audit` reads `sources:` to scope its content check -->
## tree (metadata)
- sources: <every file this node's claims cite — `audit` pre-filters on this list>
```

If a node grows past 500 lines, the folder probably needs to split.

## Pre-write checklist (run before writing each node)

- [ ] Every rule owned by this folder is stated in THIS file (actionable when it is the only file loaded)
- [ ] Every fact owned elsewhere is a backticked repo-root-relative path, not a copy (no `duplicated-fact`)
- [ ] No "see root", "refer to parent", or "as described elsewhere" without a path; every backticked path resolves (no `dead-pointer`)
- [ ] No volatile value: no live count, version, size, score, or date, no "currently" / "now has" / "recently" — identity + rule + `verify:` command instead (no `volatile-value`)
- [ ] No hand-kept list of things that change unless a check compares it with disk (no `unchecked-list`)
- [ ] Durable anchors only (`path` — `symbol` — purpose), and the stale-tolerance line is present
- [ ] Every "X enforces/automates/blocks Y" claim carries a cue that EXERCISES the behavior (should-fail probe), not an existence check — or the claim is cut
- [ ] Reads correctly if it's the ONLY context file loaded (the agent opened it from the root table, or a task subagent read it)
- [ ] `## tree` `sources:` lists every file this node's claims cite (so `audit` can verify them)

## Root "Context tree" section

Insert into the root `AGENTS.md`:

```markdown
## Context tree

Per-folder conventions live in nested `AGENTS.md` nodes. omp loads the nodes
from the working directory up to the root when a session starts, so open the
node for the folder you edit from this table. Do not add CLAUDE.md files: omp
ignores a CLAUDE.md next to an AGENTS.md. Edit the node, not this list, when a
folder's rules change. `context-tree audit` checks this table against the
AGENTS.md files on disk.

| Node | Governs |
|---|---|
| `<folder>/AGENTS.md` | <one-line purpose> |
```

This table is the one allowed hand-kept list: it is the single home of the routing fact, and `docks-kit agent-docs agent-first check` compares it with disk (C2). Write the first cell of each row as the node path in backticks, `` `<folder>/AGENTS.md` ``, never as a bare `@<folder>/AGENTS.md` (an eager import, C7). Fill the table from the `node:` lines of `docks-kit agent-docs agent-first detect`. Each row is a pointer only; the rules live in the node, so the root stays sparse.

## Per-section relocation table (the approval gate)

Alongside the node list, the gate shows the per-section relocation table of [`data-preservation.md`](data-preservation.md) §2, with a row for EVERY root `^#{1,3}` section.
