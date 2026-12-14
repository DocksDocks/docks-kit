# Embedded Template — `AGENTS.md`

Scaffold for the root `AGENTS.md` when it does not exist. Fill each `<!-- TODO -->` marker, then run the claim gate of [`claim-gate.md` of the `setup` skill](skill://setup/references/claim-gate.md) on each filled line. Delete a section that the gate leaves empty.

The format follows the [agents.md open standard](https://agents.md/): plain Markdown, any headings.

## Fill rules

- Write only judgment claims: rules that no check enforces. A command list, a version, a folder layout, or a style rule that a config file or a linter states restates code: leave it out.
- A rule that a tool can catch becomes a check, not a line here. List it in the Step 1 table as a `CHECK` row for `setup`.
- Write the rule, not the state: no "currently", "now", or "recently".
- Do not add a `## Context tree` section. `context-tree` adds it when it writes the first nested node.

````markdown
# AGENTS.md

<!-- TODO: one line: what this project is and who uses it -->

## Rules

<!-- TODO: the repo-wide rules that no check enforces, one short sentence each -->

## Landing a change

- Before you finish, run `<!-- TODO: the one command that runs every check -->`. A failing check is a blocker.
- <!-- TODO: the commit and pull-request rules that no check enforces -->
````
