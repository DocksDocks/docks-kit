---
name: agent-first-setup
description: "Use when giving a repository the agent-first file layout or auditing it. Proposes legacy Claude context migration and .claude cleanup without writes, creates a missing root AGENTS.md and project verify skill behind approval, and runs the check. Not for the full agent-text pass (use setup), nested nodes (use context-tree), or plan workspace setup (use plan-workspace)."
metadata:
  updated: "2026-12-14"
---

# Agent-First Setup

Give a repository the file layout that an omp agent expects. An agent-first repository is:

- **Findable**: a root `AGENTS.md`; skills live in `.agents/skills/`, and project agents in `.omp/agents/`.
- **Small**: each `AGENTS.md` holds only the judgment claims that the claim gate leaves.
- **Verifiable**: the check in Step 3 is a command, not prose. A project `verify` skill names the commands that start, drive, inspect, and stop the real product.
- **Free of legacy Claude Code files**: omp keeps one context file for each folder depth, and `AGENTS.md` comes first, so omp ignores a `CLAUDE.md` next to an `AGENTS.md`. A `.claude/CLAUDE.md` in the folder where a session starts replaces the `AGENTS.md` of that folder. omp also reads `.claude/skills` as a skill source with a higher priority than `.agents/skills`, so a `.claude/skills/<name>` that differs from `.agents/skills/<name>` gets the bare skill name. omp reads project agents only from `.omp/agents`, not from `.claude/agents`. It reads `.claude/settings.json` as project settings.

This skill proposes legacy migration and `.claude/` cleanup. It can create a missing root `AGENTS.md`, add a project `verify` skill, and offer a pull-request template. Use `context-tree` for nested nodes and `setup` for the full pass.

<constraint>
Claim gate. Run [`claim-gate.md` of the `setup` skill](skill://setup/references/claim-gate.md) on each claim before you write it into an `AGENTS.md`: each filled line of the template, and each section of a legacy `CLAUDE.md`. Write only judgment claims. A restated claim is deleted, a history claim goes to the changelog, and an enforceable claim becomes a `CHECK` row that the report hands to `setup`, with its enforcement level.
</constraint>

<constraint>
Preserve legacy sources. When the [legacy context gate](#legacy-context-gate) reports a source or unresolved link, propose migration and stop before any repository write. The user completes the migration.
</constraint>

<constraint>
Before each write, show the proposal and ask for approval with `ask`. After approval, repeat the legacy context gate. This skill can create a root `AGENTS.md`, create or update the project `verify` skill, and create a pull-request template. It never changes an existing `AGENTS.md` or an entry under `.claude/`. Audit mode never writes. Step 3 reports findings without fixing them.
</constraint>

## Modes

| Invocation | Runs | Writes? |
|---|---|---|
| `agent-first-setup` (default) | Step 0 → Step 1 → Step 2 → Step 2a → Step 2b → Step 2c → Step 3 → Step 4 | only through the gates of Step 1, Step 2b, and Step 2c |
| `agent-first-setup audit` | Step 0 → Step 1 table → Step 2 → Step 2a proposal → Step 2b detection → Step 2c detection → Step 3 → Step 4 | never |

## Asking the user

Ask every question with the omp `ask` tool. This includes approval gates, owner choices, and missing build, test, or lint commands. The tool blocks until the user answers and records the answer in the transcript. A question in plain reply text does neither. Put all open questions for one gate into one call. An error, cancel, timeout, empty, or default result of `ask` is not approval, and silence is not consent: do not take the step, put the proposal and the open questions in your final message, and end the turn. An ambiguous answer is not approval: show the proposal again and ask again. When `ask` is not available (for example, in a headless subagent or a print-mode run), do the same as after an error. Do not ask in plain reply text when `ask` is available. Do not invent a tool call. An approval covers only the action that the user approved.

## When to Use

- A new or inherited repository must have the file layout that omp agents expect.
- The user says "make this repo agent-first", "remove CLAUDE.md", or `/skill:agent-first-setup`.
- A repository still has a `CLAUDE.md` or a Claude Code `.claude/` folder with skills, agents, or settings.
- A health check after a large restructure: run `audit` for a pass/fail table with the owning skill for each fix.

## When NOT to use

| Situation | Use instead |
|---|---|
| Inventory all agent text, gate it, build the checks, and measure it with an ablation | `setup` |
| Add, audit, or refresh nested AGENTS.md nodes | `context-tree` |
| Set up or refresh the GitHub issue plan workspace (`docs/PLAN.md` and root Plans section) | `plan-workspace` |
| Fix a stale or invalid SKILL.md found by the check | `skill-maintenance` |
| Author a new skill | `write-skill` |

## Workflow

### Step 0 — Resolve root and detect state (read-only)

The read-only checks and the write gates of this skill are helpers of the `docks-kit agent-docs` command of the kit CLI. Run the detection from any folder inside the repository:

```bash
docks-kit agent-docs agent-first detect
```

The first line is the repository root. Run every later command from that root. Record the state; do not write. Each line names a fact, and the step that handles it:

- `root AGENTS.md: missing`, `legacy:`, `legacy link:`, and `personal:` lines: Step 1.
- `node:` lines: Step 2.
- `legacy skills`, `legacy agents`, `legacy settings`, `legacy other`, and `not-a-symlink` lines: Step 2a.
- `verify skill:` and `verify unverified:` lines: Step 2b ([`verify-skill-template.md` of the `plan-workspace` skill](skill://plan-workspace/references/verify-skill-template.md)).
- `pull-request template:` lines: Step 2c ([`pull-request-template.md` of the `plan-workspace` skill](skill://plan-workspace/references/pull-request-template.md)).

Report each `ERROR` line. An error is not a missing item: an `ERROR` line of the template detection is not a missing template. After an `ERROR` line, the command exits with status 2 and its cause is on stderr; read every line that it printed.

Apply the legacy context gate to this result before Step 1 or any later write.

#### Path fields

For the root line, node paths, legacy paths and targets, and C2 through C8 diagnostic paths, use the printed value as data. Decode a field starting with `"` as one JSON string. Otherwise use it as printed. In a `legacy link:` line, only an unquoted ` -> ` separates the path and target.

#### Legacy context gate

Use `docks-kit agent-docs agent-first detect` from the repository root. Reuse the Step 0 result during the initial check. Stop on a nonzero exit. Proceed with writes only when detection succeeds without a `legacy:` or `legacy link:` line. Otherwise report the proposal in Step 1.

Before a write, refuse a destination if it or any folder between it and the repository root is a symbolic link.

### Step 1 — Root instructions

Report each `personal:` line. omp does not load `CLAUDE.local.md`. The user decides whether to add it to `contextFiles.extra`, move its content, or keep it. Never change it.

When detection prints any `legacy link:` line, report each link and its target. Stop without opening other files. Do not give removal commands. Only the user resolves the links.

When detection prints a `legacy:` line but no `legacy link:` line:

1. List every section of each regular legacy file, including text before the first heading as `(preamble)`. For a source through a link, report the path and link target without following it. Keep migration pending until the user supplies its text or verifies a readable in-repository target.
2. Apply the claim gate. Show each section's source, proposed action, and destination. Use the `AGENTS.md` at the same folder depth for judgment. Include the proposed text of each destination edit and each replacement check.
3. Give the user the proposal, not removal commands. Require verified replacement checks before any write that shadows a source. Before removal, require verified replacement checks, review of the proposed edits, and review of instructions that depend on the source path.
4. In default mode, stop before any repository write, including cleanup. Resume only after the legacy context gate clears. In audit mode, continue with the read-only checks.

When the legacy context gate clears and root `AGENTS.md` is missing, fill [references/agents-md-template.md](references/agents-md-template.md) and apply the claim gate. Print the draft. In audit mode, stop this step. Otherwise ask for approval. After approval, repeat the legacy context gate. Run `docks-kit agent-docs verify-skill write-gate AGENTS.md`. Create the file only when the legacy gate clears, the write gate exits 0 without output, and the path still has no file or link. Leave an existing root file unchanged.

### Step 2 — Nested nodes (report only)

This skill writes no nested node. List the `node:` lines of Step 0 in the report. `context-tree` owns their gate and routing rows.

### Step 2a — Propose `.claude/` cleanup

Use the Step 0 inventory. List the immediate entries of a `legacy skills:` folder only when it resolves inside the repository. Report proposed skill and agent destinations in `.agents/skills` and `.omp/agents`. Report occupied destinations instead of proposing an overwrite.

When a `legacy agents:` file resolves inside the repository, run `docks-kit agent-docs agent-first convert-agent <path>`. Show the converted text or its error. Note that omp adds its Model Context Protocol tools, extension tools, and custom tools to an explicit tool list.

Report settings files and external links without following the links. omp can read `.claude/settings.json` as project settings. Do not move or remove anything under `.claude/`, including folders and links. Give no removal command. The user checks path dependents and performs cleanup.

### Step 2b — Create the project `verify` skill

Follow Create or re-verify in [`verify-skill-template.md` of the `plan-workspace` skill](skill://plan-workspace/references/verify-skill-template.md). Ask each question with `ask`. If the tool is unavailable, report Step 2b as blocked and stop.

- When the section stops without a write, record its reason for the report, for example "no runnable surface" or an occupied `.agents/skills/verify`, and go to Step 2c.
- Step 2b is complete only when the section leaves the skill verified: each command ran and showed its expected result, and the skill holds no `not observed:` entry. A failed command stays in the report with its output.

In `audit` mode, use the Step 0 output and run only step 4 and step 5 of that section, which write nothing. Record whether the skill exists, each `verify unverified:` or `ERROR` line, or the surface that needs the skill.

### Step 2c — Offer the pull-request template

This skill owns this write, behind its own approval gate. Follow [`pull-request-template.md` of the `plan-workspace` skill](skill://plan-workspace/references/pull-request-template.md). Offer the template only when Step 0 printed `pull-request template: none`, and list each `unusable` line with it. On a usable template, make no change; on an `ERROR` line, report the error and write nothing. Fill in the check command from the root `AGENTS.md` (or `Checks pass` when it names none), print the draft and the path `.github/pull_request_template.md`, and ask with the `ask` tool. After approval, run the write gate of the reference, `docks-kit agent-docs pr-template gate`, and write only on `target free`. On `target occupied`, report the entry that occupies the path and write nothing; the user resolves it. Never write through a symlink. Tell the user that GitHub uses the template only after it is on the default branch. In `audit` mode, record the Step 0 lines only.

### Step 3 — Agent-first check (read-only)

Run the check from the repository root. It only reads.

```bash
docks-kit agent-docs agent-first check
```

`FAIL` is a contract break. `FINDING` needs a human decision. `ERROR` means a check did not run. The command exits 2 after an `ERROR` line. If unresolved links stopped the command, mark the remaining checks as not run. Report the output and any cause on stderr. No output with exit 0 means every check passed.

C3 reports a legacy source that omp's exact lookup cannot reach as a file without calling it missing from the inventory. Link findings show the target without reading through it.

Read each `FINDING` line before you report it. Mark these `accepted`, with the reason:

- C1: a build, test, or lint command that the repository does not have, or that one gate covers.
- C4: a settings file that the user keeps.
- C5: a line anchor that the line-anchor rule of `skill://write-skill/references/durable-anchors.md` does not report, a count that is a stated policy threshold, a time phrase inside a quoted BAD example, and a value inside a dated record (a file or sentence that carries its own date, such as an incident note or "Measured <date>").
- C9: a missing `verify` skill in a repository with no runnable surface.
- C10: no pull-request template in a repository that wants none.

When Step 3 exits 0 and the root `AGENTS.md` names a documentation check, run it and report its output.

### Step 4 — Report

Print one table. Use `pass`, `fail (<count>)`, `findings (<count>)`, `error (<count>)`, or `not run`. Copy counts from Step 3. When a check prints lines of more than one kind, show each kind.

| Check | Result | Fix owner |
|---|---|---|
| C1 root AGENTS.md + commands | | this skill, Step 1; the user supplies the commands |
| C2 root routing ↔ nodes on disk | | `context-tree` (`init` / `refresh`) |
| C3 legacy context files | | Step 1 proposes the migration. The user completes it before setup resumes. |
| C4 legacy `.claude` entries | | this skill, Step 2a |
| C5 durable-doc findings | | `setup` for root claims; `context-tree audit` for nodes; `skill-maintenance` for skills |
| C6 skill descriptions | | `skill-maintenance` |
| C7 no eager `@path` imports | | `context-tree` (`audit` / `refresh`) |
| C8 node size (500-line kit policy) | | `context-tree` (`audit` / `refresh`; split the folder) |
| C9 project `verify` skill | | this skill, Step 2b |
| C10 pull-request template | | this skill, Step 2c |

List any migration proposal, each changed path and command, remaining `.claude` entries with reasons, and Step 2 nodes. List unverified project commands and each open finding, failure, or error.

**Idempotency:** on a repository that is already agent-first, Step 1, Step 2a, Step 2b, and Step 2c are no-ops by their own contracts, Step 3 prints no `FAIL` line, no `ERROR` line, and no unaccepted `FINDING`, and no file is written. Any write on such a repository is a defect: report it.


## Common Traps

```text
BAD  — Step 1 creates AGENTS.md while CLAUDE.md still holds live instructions.
GOOD — Show the proposal and stop. The user verifies replacement checks before
       any write that shadows a source.

BAD  — "Approve these changes? (yes/no)" as plain reply text.
GOOD — The same question through the `ask` tool, one call per gate.

BAD  — Move a .claude folder when the scan found no legacy context.
GOOD — Report the cleanup proposal. The user checks dependents and moves files.

BAD  — C5 reports a line anchor in a node, so the agent rewrites the node on the spot.
GOOD — Report it as FINDING with the fix owner; context-tree refresh makes
       the change behind its own gate.
```

| Trap | Wrong fix | Right fix |
|---|---|---|
| A Claude agent has `disallowedTools`, `permissionMode`, or a `Bash(...)` pattern | Drop the field and convert the rest | Without that field, the omp agent loses a limit of the Claude agent. Report the refusal and leave the file; the user ports it by hand |
| `audit` mode finds a fixable problem | Fix it in the same run | Report it; the user runs the default mode or the owning skill |
| The `verify` skill lists only the unit-test command | Accept it as verification | A unit test does not drive the product. Add a row that starts the surface, drives a main flow, and names the observable result |
| The `verify` skill waits with `sleep 5` | Raise the sleep until the run passes | Wait on a readiness signal: an open port, a health URL, or a log line |
| A `verify` command fails because a service or a dependency is not available | Remove the command from the skill, overwrite its expected result with the failure, ask the user while the server still runs, or on a later run rerun only the marked rows | Run Stop and cleanup first. Keep the command and mark it `not observed: expect <result>; got <first line of the failure>`; the commands after it keep their `expect` marks. Report the failure and ask the user for the fix. A later run first marks every result again, then reruns every command in order, because a flow can depend on an earlier flow. Step 2b stays open until each command shows its expected result |

## Anti-Hallucination Checks

- Report `pass` only for a check that ran without a finding, failure, or error.
- Do not report migration complete until the legacy context gate clears.
- Do not claim "no writes" in idempotent runs without `git status --short` showing no path changed by this run.
- Do not write an expected result into the `verify` skill without a `not observed:` mark unless you observed it in this session.

## References

- [`claim-gate.md` of the `setup` skill](skill://setup/references/claim-gate.md): the claim classes and the enforcement order (Step 1).
- [references/agents-md-template.md](references/agents-md-template.md) — the root `AGENTS.md` template (Step 1).
- [`verify-skill-template.md` of the `plan-workspace` skill](skill://plan-workspace/references/verify-skill-template.md) — the project `verify` skill template, surface recipes, and a worked example (Step 2b).
- `context-tree` — nested AGENTS.md nodes (Step 2).
- `setup`: the full agent-text pass: builds the `CHECK` rows and runs the ablation.
- `skill-maintenance` — fixes for C5 and C6 findings in SKILL.md files.
- omp docs: `context-files.md` (which context file loads at each depth), `skills.md` (project skills in `.agents/skills`), `task-agent-discovery.md` (project agents in `.omp/agents`, extra tools, project settings sources).

## Report a problem with this skill

When this skill gives a wrong, outdated, or unsafe instruction, or a script that it ships fails, report the problem in the public DocksDocks/docks-kit repository. Use the `report-skill-issue` skill of the docks-kit kit plugin for the report. If that skill is not installed, do not file anything: give the user a draft instead. The draft names this skill and the docks-kit version, quotes the instruction, and states what happened and what you expected. Leave out secrets and private names.
