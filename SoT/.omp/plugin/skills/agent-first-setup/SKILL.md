---
name: agent-first-setup
description: "Use when giving a repository the agent-first file layout (root AGENTS.md, .agents/skills, no CLAUDE.md, no legacy .claude folder, a project verify skill), or auditing it. Applies the claim gate to each AGENTS.md it writes, moves the judgment sections of a legacy CLAUDE.md into AGENTS.md, cleans up .claude, and ends with a pass/fail check. Not for the full agent-text pass with checks and an ablation (use setup), nested nodes (use context-tree), or plan workspace setup (use plan-workspace)."
user-invocable: true
metadata:
  pattern: pipeline
  updated: "2026-12-08"
  content_hash: "bd7b1921d0bbaee874060ad58d7fc2aa8622d28019416c81254aedc5d2d0e279"
---

# Agent-First Setup

Give a repository the file layout that an omp agent expects. An agent-first repository is:

- **Findable**: a root `AGENTS.md`; skills live in `.agents/skills/`, and project agents in `.omp/agents/`.
- **Small**: each `AGENTS.md` holds only the judgment claims that the claim gate leaves.
- **Verifiable**: the check in Step 3 is a command, not prose. A project `verify` skill names the commands that start, drive, inspect, and stop the real product.
- **Free of legacy Claude Code files**: omp keeps one context file for each folder depth, and `AGENTS.md` comes first, so omp ignores a `CLAUDE.md` next to an `AGENTS.md`. A `.claude/CLAUDE.md` in the folder where a session starts replaces the `AGENTS.md` of that folder. omp also reads `.claude/skills` as a skill source with a higher priority than `.agents/skills`, so a `.claude/skills/<name>` that differs from `.agents/skills/<name>` gets the bare skill name. omp reads project agents only from `.omp/agents`, not from `.claude/agents`. It reads `.claude/settings.json` as project settings.

This skill writes the root `AGENTS.md` and removes legacy `CLAUDE.md` files in Step 1, cleans up the `.claude/` folder in Step 2a, adds the project `verify` skill in Step 2b, offers a pull-request template in Step 2c, and ends with the check. Nested nodes belong to `context-tree`; the full pass that builds checks and runs an ablation belongs to `setup`.

<constraint>
Claim gate. Run [references/claim-gate.md](references/claim-gate.md) on each claim before you write it into an `AGENTS.md`: each filled line of the template, and each section of a legacy `CLAUDE.md`. Write only judgment claims. A restated claim is deleted, a history claim goes to the changelog, and an enforceable claim becomes a `CHECK` row that the report hands to `setup`, with its enforcement level.
</constraint>

<constraint>
No content loss. Every section of each legacy file gets a row in the Step 1 table, and only an approved row deletes a section. Back up each file before the first write, write every destination before you delete any legacy file, and run the Step 1 verification before you report the step done.
</constraint>

<constraint>
Every write stays behind its own approval gate. At each gate, print the proposal and ask for approval with the omp `ask` tool (see "Asking the user"). Resume this workflow only after the user answers. This skill owns these writes: the root `AGENTS.md`, each `AGENTS.md` that receives a legacy section, and the deletion of each legacy `CLAUDE.md` in Step 1, the `.claude/` cleanup in Step 2a, the project `verify` skill in Step 2b, and the pull-request template in Step 2c. It never overwrites an existing file. `audit` mode never writes: it runs Step 0, the proposal of Step 1, Step 2, Step 2a, Step 2b, and Step 2c, and Step 3, then reports. Step 3 reports findings; it never auto-fixes them.
</constraint>

## Modes

| Invocation | Runs | Writes? |
|---|---|---|
| `agent-first-setup` (default) | Step 0 → Step 1 → Step 2 → Step 2a → Step 2b → Step 2c → Step 3 → Step 4 | only through the gates of Step 1, Step 2a, Step 2b, and Step 2c |
| `agent-first-setup audit` | Step 0 → Step 1 table → Step 2 → Step 2a proposal → Step 2b detection → Step 2c detection → Step 3 → Step 4 | never |

## Asking the user

Ask every question with the omp `ask` tool. This includes approval gates, owner choices, and missing build, test, or lint commands. The tool blocks until the user answers and records the answer in the transcript. A question in plain reply text does neither. Put all open questions for one gate into one call. An error, an empty result, or a default result is not approval: print the question, write nothing, and end the turn. If the `ask` tool is not available (for example, in a headless or print-mode run), print the questions, take no write, and end the turn.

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
| Set up or refresh the GitHub-issue plan workspace (`docs/AGENTS.md`, `docs/PLAN.md`) | `plan-workspace` |
| Fix a stale or invalid SKILL.md found by the check | `skill-maintenance` |
| Author a new skill | `write-skill` |

## Workflow

### Step 0 — Resolve root and detect state (read-only)

The read-only checks and the write gates of this skill are helpers of the `docks-kit agent-docs` command of the kit CLI. Run the detection from any folder inside the repository:

```bash
docks-kit agent-docs agent-first detect
```

The first line is the repository root. Run every later command from that root. Record the state; do not write. Each line names a fact, and the step that handles it:

- `root AGENTS.md: missing`, `legacy:`, and `personal:` lines: Step 1.
- `node:` lines: Step 2.
- `legacy skills`, `legacy agents`, `legacy settings`, `legacy other`, `legacy external`, and `not-a-symlink` lines: Step 2a.
- `verify skill:` and `verify unverified:` lines: Step 2b ([references/verify-skill-template.md](references/verify-skill-template.md)).
- `pull-request template:` lines: Step 2c ([references/pull-request-template.md](references/pull-request-template.md)).

Report each `ERROR` line. An error is not a missing item: an `ERROR` line of the template detection is not a missing template. After an `ERROR` line, the command exits with status 2 and its cause is on stderr; read every line that it printed.

Skip to Step 2b when Step 0 shows root `AGENTS.md` present, no `legacy:` or `personal:` line, no line of a `.claude` entry, and no `.claude` entry at the root (`test -e .claude || test -L .claude` fails). When a `.claude` entry is at the root, also when it holds only settings files or is empty, run Step 2a. Step 2b is a no-op when Step 0 shows `verify skill: present` and no `verify unverified:` or `ERROR` line. Step 2c is a no-op when Step 0 printed a usable `pull-request template:` line and no `pull-request template: none` line. A pass in Step 3 means the repo is already agent-first.

### Step 1 — Root `AGENTS.md` and legacy `CLAUDE.md`

A legacy file is each `CLAUDE.md` or `.claude/CLAUDE.md` of a `legacy:` line, root or nested. Its destination is the `AGENTS.md` at the same depth: `AGENTS.md` for the root files, `<dir>/AGENTS.md` for `<dir>/CLAUDE.md` and `<dir>/.claude/CLAUDE.md`.

1. **Table.** For each legacy file, give each `^#{1,3}` section one row: `File | Section | Class | Action`. A link to its `AGENTS.md`, or a file with only an `@AGENTS.md` line, has no content: its one row is `DELETE (no content)`. When `CLAUDE.md` and `.claude/CLAUDE.md` are in one folder, gate the union of their sections. Run the claim gate on each section, and split a section by claim when its claims have different classes. The action of each class: judgment → append verbatim to the destination; restates code → `DELETE`; history → `CHANGELOG`; enforceable → `CHECK` (name the enforcement level). A section about Claude Code tools, hooks, or settings has no effect in omp: propose `DELETE`.
2. **Root draft.** When Step 0 printed `root AGENTS.md: missing` and no legacy section goes to the root, fill [references/agents-md-template.md](references/agents-md-template.md) as its fill rules say, and run the claim gate on each filled line. Ask for a missing landing command.
3. **Approval.** Print the table, the root draft, and each destination path, and ask for approval. The user can change the action of each row. With no legacy file and a root `AGENTS.md` present, Step 1 is a no-op.
4. **Backup.** Before the first write, copy each existing file that the approved table changes or deletes to a folder outside the repository:

   ```bash
   b=$(mktemp -d "${TMPDIR:-/tmp}/agent-first-setup.XXXXXX") || exit 1
   for p in <each path the table changes or deletes>; do
     test -e "$p" || continue
     { mkdir -p "$b/$(dirname "$p")" && cp -p "$p" "$b/$p" && cmp -s "$p" "$b/$p"; } || { echo "backup failed: $p"; exit 1; }
   done
   echo "backup: $b"
   ```

   Continue only on `backup: <folder>`. On `backup failed: <path>`, report it, change nothing, and stop.
5. **Write.** Immediately before each write of an `AGENTS.md`, run the write gate with its path, and check that no entry is at a path you create. Write only when the gate prints nothing and exits 0. Append to an existing `AGENTS.md`; never overwrite it, and never write through a symlink. Write each approved `CHANGELOG` row into the changelog.

   ```bash
   docks-kit agent-docs verify-skill write-gate AGENTS.md
   ```

6. **Delete.** Last, delete each legacy file whose rows are all written or approved. Use `git rm` when git tracks the path, and `rm` otherwise; `rm` on a link removes the link only. Report the command for each path.

   ```bash
   if git ls-files --error-unmatch -- "$p" >/dev/null 2>&1; then git rm -q -- "$p"; else rm -- "$p"; fi
   ```

7. **Verification.** Run Step 0 again: it must print no `legacy:` line. Each section with an append or `CHANGELOG` action must be in its destination (`grep -F` its heading); a miss is content loss: restore from `$b` and stop. Each `CHECK` row goes to the report for `setup`.

Report each `personal:` line: omp does not load a `CLAUDE.local.md`. The user decides: list it in `contextFiles.extra`, move its content to `~/.omp/agent/AGENTS.md`, or keep it. Never change it.

In `audit` mode, run only items 1 and 2, and record the table and whether this step would create the root `AGENTS.md`.

### Step 2 — Nested nodes (report only)

This skill writes no nested node. List the `node:` lines of Step 0 and each nested `AGENTS.md` that Step 1 created in the report; `context-tree` owns their gate and their routing rows, and `setup` runs it.

### Step 2a — Clean up the `.claude/` folder

The target layout keeps skills only in `.agents/skills` and agents in `.omp/agents`. Step 1 already removed `.claude/CLAUDE.md`. This skill owns this cleanup, behind its own approval gate. Step 2a is a no-op when no `.claude` entry is at the root.

1. Run the Step 0 detection again, because Step 1 can change the folder. Its `.claude` lines are the inventory. For the `.claude/skills` entries, also run `ls -A .claude/skills` when no `legacy external` line names `.claude` or `.claude/skills`. On an `ERROR legacy entries:` line, report it and make no change in this step.
2. For each `legacy agents:` line, run the conversion. It only reads and prints the omp agent text on stdout:

   ```bash
   docks-kit agent-docs agent-first convert-agent <path>
   ```

   It converts only a simple agent, because omp adds its MCP, extension, and custom tools to every explicit `tools` list, and a Claude denial has no omp form. For any other agent, it prints one `ERROR convert-agent <path>: <reason>; port it by hand` line and exits 2.
3. Build one proposal table, one row for each entry, with the action of the rules below. Print the table, each converted agent text, and each refused agent with its frontmatter and its `ERROR` line. Then ask for approval in one `ask` call. The user can approve, skip, or change each row; a skipped row stays in place.
4. After approval, run the actions in this order: skills, agents, then the empty folder. Immediately before each skill move and each `.omp/agents` write, run the write gate with the destination path, and check that no entry is at that path:

   ```bash
   docks-kit agent-docs verify-skill write-gate <destination>
   test -e <destination> || test -L <destination>
   ```

   Move or write only when the gate prints nothing and exits 0, and the `test` command fails. For a `target occupied:` line or an existing entry, do not move or write that entry: report the line or the entry, and leave the source in place. Run the gate before you make a missing `.agents/skills` or `.omp/agents` folder. A move uses `git mv` when git tracks the source (`git ls-files -- <path>` prints a path), and a plain `mv` otherwise. A removal uses `git rm` when git tracks the entry, and `rm` otherwise; `rm` on a symlink removes the link only. Report the command that you used for each entry.
5. Run the Step 0 detection again and report each `legacy` line that is still there.

| Entry | Action |
|---|---|
| `.claude/skills` as a symlink to `.agents/skills`, or a `.claude/skills/<name>` symlink that resolves into `.agents/skills` | Remove the link. The skill stays in `.agents/skills`. |
| `.claude/skills/<name>` as a real folder (`not-a-symlink:`) | Move it to `.agents/skills/<name>/` (make `.agents/skills` first when it is missing). When `.agents/skills/<name>` exists, do not move: show both and ask which one stays. |
| `.claude/skills/<name>` as a broken symlink, or a link outside `.agents/skills` | Report it; the user removes or keeps it. |
| `.claude/agents/<name>.md` that `convert-agent` converted | Show the omp text with this note: omp gives the agent the listed tools and also its MCP, extension, and custom tools. After approval, write the printed text, unchanged, to `.omp/agents/<name>.md` (step 4 gates the write), then remove the Claude file. When `.omp/agents/<name>.md` exists, never overwrite it: show both files and ask. The user can also drop the agent: then remove the Claude file and write nothing. |
| `.claude/agents/<name>.md` that `convert-agent` refused | Report it with its frontmatter and the reason of the `ERROR` line, and leave it in place; the user ports it by hand, or drops it. |
| `.claude/settings.json`, `.claude/settings.local.json` | Report each file with this warning: omp reads `.claude/settings.json` as project settings, so each key in it can be an active omp setting. Leave both in place; the user moves or removes them. |
| `.claude/CLAUDE.md` | Step 1 owns it. If it is still there, report it and run Step 1 again. |
| `legacy other: .claude/<name>` (for example `.claude/commands`, `.claude/hooks`) | Report it and leave it in place; the user decides. |
| `legacy external: <path> -> <target>` | Report it with its target. Never move, remove, or follow it, and never change an entry below it; the user decides. |
| `.claude/skills`, `.claude/agents`, or `.claude/` itself when it is an empty folder after the actions | Remove the empty folder with `rmdir`. Never remove a folder that still holds an entry. |

In `audit` mode, run steps 1 to 3 without the question, and record the table. Write nothing.

### Step 2b — Create the project `verify` skill

A project `verify` skill tells an agent how to run the real product the way a user or another program does. This skill owns this write. Follow the Create or re-verify section of [references/verify-skill-template.md](references/verify-skill-template.md). It runs `docks-kit agent-docs verify-skill detect` again first, because Step 2a can move a skill into `.agents/skills`. Ask each question of that section with the `ask` tool (see "Asking the user"). If the tool is not available, end the turn and report Step 2b as blocked.

- When the section stops without a write, record its reason for the report, for example "no runnable surface" or an occupied `.agents/skills/verify`, and go to Step 2c.
- Step 2b is complete only when the section leaves the skill verified: each command ran and showed its expected result, and the skill holds no `not observed:` entry. A failed command stays in the report with its output.

In `audit` mode, use the Step 0 output and run only step 4 and step 5 of that section, which write nothing. Record whether the skill exists, each `verify unverified:` or `ERROR` line, or the surface that needs the skill.

### Step 2c — Offer the pull-request template

This skill owns this write, behind its own approval gate. Follow [references/pull-request-template.md](references/pull-request-template.md). Offer the template only when Step 0 printed `pull-request template: none`, and list each `unusable` line with it. On a usable template, make no change; on an `ERROR` line, report the error and write nothing. Fill in the check command from the root `AGENTS.md` (or `Checks pass` when it names none), print the draft and the path `.github/pull_request_template.md`, and ask with the `ask` tool. After approval, run the write gate of the reference, `docks-kit agent-docs pr-template gate`, and write only on `target free`. On `target occupied`, report the entry that occupies the path and write nothing; the user resolves it. Never write through a symlink. Tell the user that GitHub uses the template only after it is on the default branch. In `audit` mode, record the Step 0 lines only.

### Step 3 — Agent-first check (read-only)

Run the check from the repository root. It only reads.

```bash
docks-kit agent-docs agent-first check
```

Each line starts with its kind and its check id, for example `FAIL C2 node not routed from root: api/AGENTS.md`. `FAIL` is a contract break, `FINDING` is a risk or cleanup item that a human must judge, and `ERROR` is a check that could not run: report its message, never as a pass. No output means every check passed. After an `ERROR` line, the command exits with status 2 and the cause is on stderr; the other lines still count.

Read each `FINDING` line before you report it. Mark these `accepted`, with the reason:

- C1: a build, test, or lint command that the repository does not have, or that one gate covers.
- C4: a settings file that the user keeps.
- C5: a line anchor that the line-anchor rule of `../write-skill/references/durable-anchors.md` does not report, a count that is a stated policy threshold, a time phrase inside a quoted BAD example, and a value inside a dated record (a file or sentence that carries its own date, such as an incident note or "Measured <date>").
- C9: a missing `verify` skill in a repository with no runnable surface.
- C10: no pull-request template in a repository that wants none.

If the root `AGENTS.md` names a repository doc guard (a lint script for doc pointers), run it too and add its output to the report.

### Step 4 — Report

Print one table. `Result` is `pass`, `fail (<count>)`, `findings (<count>)`, or `error (<count>)`; copy the counts from the Step 3 output. A check with an `ERROR` line is `error`, never `pass`, also when it printed no other line. When a check printed lines of more than one kind, show each kind, for example `fail (1), error (1)`.

| Check | Result | Fix owner |
|---|---|---|
| C1 root AGENTS.md + commands | | this skill, Step 1; the user supplies the commands |
| C2 root routing ↔ nodes on disk | | `context-tree` (`init` / `refresh`) |
| C3 legacy context files | | this skill, Step 1 (moves the judgment sections, deletes the legacy files behind its gate); a `CLAUDE.md` link to its `AGENTS.md` has no content: remove the link |
| C4 legacy `.claude` entries | | this skill, Step 2a |
| C5 durable-doc findings | | this skill, Step 1, for the root; `context-tree audit` for nodes; `skill-maintenance` for skills |
| C6 skill descriptions | | `skill-maintenance` |
| C7 no eager `@path` imports | | `context-tree` (`audit` / `refresh`) |
| C8 node size (500-line kit policy) | | `context-tree` (`audit` / `refresh`; split the folder) |
| C9 project `verify` skill | | this skill, Step 2b |
| C10 pull-request template | | this skill, Step 2c |

Below the table, list: files written, moved, or removed by Step 1, Step 2a, Step 2b, and Step 2c (from their reports, with the `git mv`, `mv`, `git rm`, or `rm` command of each), each `.claude` entry left in place with its reason (a refused agent, a settings file, a skipped row, a `target occupied:` line, another entry, an entry outside the repository), each `CHECK` and `CHANGELOG` row of Step 1 that `setup` must still build or write, the `node:` lines of Step 2, the `verify` skill commands that failed or did not run in Step 2b, every open `FAIL` line, every `FINDING` with its accepted/defect decision, every `ERROR` line from Step 0 and Step 3 with the message above it, and blockers that stopped a step.

**Idempotency:** on a repository that is already agent-first, Step 1, Step 2a, Step 2b, and Step 2c are no-ops by their own contracts, Step 3 prints no `FAIL` line, no `ERROR` line, and no unaccepted `FINDING`, and no file is written. Any write on such a repository is a defect: report it.


## Common Traps

```text
BAD  — Step 1 appends every CLAUDE.md section to AGENTS.md.
GOOD — Run the claim gate on each section. Only judgment moves; the table
       shows each other section with its class, and the user approves.

BAD  — "Approve these changes? (yes/no)" as plain reply text.
GOOD — The same question through the `ask` tool, one call per gate.

BAD  — Copy .claude/agents/rev.md to .omp/agents/rev.md as it is.
GOOD — Run convert-agent, show its text with the extra-tools note, and
       write only that text, after approval, to a path with no entry.

BAD  — C5 reports a line anchor in a node, so the agent rewrites the node on the spot.
GOOD — Report it as FINDING with the fix owner; context-tree refresh makes
       the change behind its own gate.

BAD  — "All checks pass" after the Step 1 verification found a missing section.
GOOD — Restore from the backup and STOP; the report shows the step that failed.
```

| Trap | Wrong fix | Right fix |
|---|---|---|
| A Claude agent has `disallowedTools`, `permissionMode`, or a `Bash(...)` pattern | Drop the field and convert the rest | Without that field, the omp agent loses a limit of the Claude agent. Report the refusal and leave the file; the user ports it by hand |
| `audit` mode finds a fixable problem | Fix it in the same run | Report it; the user runs the default mode or the owning skill |
| The `verify` skill lists only the unit-test command | Accept it as verification | A unit test does not drive the product. Add a row that starts the surface, drives a main flow, and names the observable result |
| The `verify` skill waits with `sleep 5` | Raise the sleep until the run passes | Wait on a readiness signal: an open port, a health URL, or a log line |
| A `verify` command fails because a service or a dependency is not available | Remove the command from the skill, overwrite its expected result with the failure, ask the user while the server still runs, or on a later run rerun only the marked rows | Run Stop and cleanup first. Keep the command and mark it `not observed: expect <result>; got <first line of the failure>`; the commands after it keep their `expect` marks. Report the failure and ask the user for the fix. A later run first marks every result again, then reruns every command in order, because a flow can depend on an earlier flow. Step 2b stays open until each command shows its expected result |

## Anti-Hallucination Checks

- Report a check as `pass` only when you ran the Step 3 command in this session and it printed no line for that check.
- Do not claim Step 1 finished unless its verification ran and found no missing section.
- Do not claim "no writes" in idempotent runs without `git status --short` showing no path changed by this run.
- Do not write an `.omp/agents` file from your own reading of a Claude agent; write only the text that `convert-agent` printed in this session.
- Do not write an expected result into the `verify` skill without a `not observed:` mark unless you observed it in this session.

## References

- [references/claim-gate.md](references/claim-gate.md): the claim classes and the enforcement order (Step 1).
- [references/agents-md-template.md](references/agents-md-template.md) — the root `AGENTS.md` template (Step 1).
- [references/verify-skill-template.md](references/verify-skill-template.md) — the project `verify` skill template, surface recipes, and a worked example (Step 2b).
- `context-tree` — nested AGENTS.md nodes (Step 2).
- `setup`: the full agent-text pass: builds the `CHECK` rows and runs the ablation.
- `skill-maintenance` — fixes for C5 and C6 findings in SKILL.md files.
- omp docs: `context-files.md` (which context file loads at each depth), `skills.md` (project skills in `.agents/skills`), `task-agent-discovery.md` (project agents in `.omp/agents`, extra tools, project settings sources).

## Report a problem with this skill

When this skill gives a wrong, outdated, or unsafe instruction, or a script that it ships fails, report the problem in the public DocksDocks/docks-kit repository. Use the `report-skill-issue` skill of the docks-kit kit plugin for the report. If that skill is not installed, do not file anything: give the user a draft instead. The draft names this skill and the docks-kit version, quotes the instruction, and states what happened and what you expected. Leave out secrets and private names.
