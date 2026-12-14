# Node template — the AGENTS.md node + the root section

## One file per node

A node is `<folder>/AGENTS.md` and nothing else. Do not write a `CLAUDE.md` beside it (see the first constraint of `SKILL.md`).

## AGENTS.md skeleton

```markdown
# <Folder purpose> (<relative/path/>)

<The judgment claims that the claim gate leaves for this folder, one short
sentence each. A judgment claim that another node owns is a pointer: the
owning file's repo-root-relative path in backticks.>
```

If a node grows past 500 lines, the folder probably needs to split.

## Pre-write checklist (run before writing each node)

- [ ] Each claim passed the claim gate ([`claim-gate.md` of the `setup` skill](skill://setup/references/claim-gate.md)) as judgment; no claim restates code, records history, or states a rule that a check can enforce
- [ ] Each enforceable claim that the run removed has a check, and the check failed on a violating probe
- [ ] Each pointer is a backticked repo-root-relative path that resolves; no "see root" or "refer to parent" without a path (no `dead-pointer`)
- [ ] Reads correctly if it's the ONLY context file loaded (the agent opened it from the root table, or a task subagent read it)

## Root "Context tree" section

Insert into the root `AGENTS.md` when the run writes the first node:

```markdown
## Context tree

Before you edit files in a folder of this table, read its node. omp loads a
node only when the session starts in that folder or below it.

| Node | Governs |
|---|---|
| `<folder>/AGENTS.md` | <one-line purpose> |
```

Keep one routing table under `## Context tree`. Use `Node | Governs` as the header. Check C2 also accepts `Node | Scope`. Put each live `node:` path in the first column as a code span. [Decode quoted paths](skill://agent-first-setup/SKILL.md#path-fields) before use. Do not use a bare `@<folder>/AGENTS.md` import. When `refresh` removes the last node, delete the section.

## Per-section relocation table (the approval gate)

Alongside the node list, the gate shows the per-section relocation table of [`data-preservation.md`](data-preservation.md) §2, with a row for EVERY root `^#{1,3}` section.
