---
name: setup
description: "Use when setting up or auditing a repository so that agents maintain it with the least context: inventory the agent-facing text, turn enforceable claims into checks, delete restated and historical prose, keep only judgment rules, fix stale pointers, and measure the kept text with a blinded ablation. Not for one step alone: use the skill that the step names."
user-invocable: true
metadata:
  pattern: pipeline
  updated: "2026-12-10"
  content_hash: "0acddc59be1fd25f81d8787453864a7c5043fb27ace90ddc8adbe7d1161a07a2"
---

# Setup

Make a repository cheap and safe for agents. The right thing becomes the easy thing through code, types, lints, and tests. Text keeps only the judgment that no tool can decide. The pass measures what the remaining text is worth before it keeps it.

Read [`references/claim-gate.md`](references/claim-gate.md) before step 2. It holds the four claim classes and the enforcement order that routes each enforceable claim to a tool.

<constraint>
Deleting a user's text is destructive. Before step 5, show the user each file to delete or rewrite, with the class of its claims and the check that replaces each enforceable claim. Delete nothing that the user did not approve, and preserve each judgment claim verbatim when you move it to another file.
</constraint>

<constraint>
Keep a large set of judgment text only when the ablation of step 7 shows a gain, or when the user keeps it after you report it as unmeasured. "It might help" is no evidence.
</constraint>

<constraint>
A check replaces prose only when it fails on a planted violation. Plant one violation per new check, see the check fail with a message that names the fix, then revert the plant.
</constraint>

## Steps

| Step | Result | Skills |
|---|---|---|
| 1. Inventory | File bytes and exposure by session type and starting directory | none |
| 2. Classify | Each claim in one class of the claim gate, with evidence | none |
| 3. Plan | The deletion list and the check list, approved by the user | none |
| 4. Enforce | One check per enforceable claim, at the first level that holds it | The skills of that level in the claim gate |
| 5. Prune | Restated and historical prose deleted; root instructions at judgment only | `context-tree`, `write-skill`, `skill-maintenance` |
| 6. Layout | Root `AGENTS.md`, `.agents/skills/`, no `CLAUDE.md`, a verify skill | `agent-first-setup` |
| 7. Measure | An ablation scorecard for each kept text set | [`references/ablation.md`](references/ablation.md) |
| 8. Verify | The full gate passes once, after the last edit | the project verify skill |
| 9. Report | Bytes before and after, checks added, files never opened, unmeasured sets | none |

### 1. Inventory

Run the [legacy context gate](../agent-first-setup/SKILL.md#legacy-context-gate) before any repository write. If the gate stops, report its result and wait for it to clear.

List tracked instruction and reference files that still exist. Include `AGENTS.md`, skills, agent files, trigger rules, and architecture documents.

```bash
set -o pipefail
git ls-files -z -- '*.md' '*.mdc' |
  xargs -0 sh -c 'for f do if test -f "$f"; then printf "%s\0" "$f"; fi; done' sh |
  xargs -0 sh -c 'if test "$#" -gt 0; then wc -c -- "$@"; fi' sh |
  sort -n
```

Classify each exposed part of a file for the session type and starting directory that you measure. Mark exposure as unmeasured when you cannot observe it.

- At startup: text in the opening prompt, including any nested node that the runtime loads there. Count only loaded text. For a skill listing, count its visible description, not its body.
- Triggered or dispatched: text added after the matching rule or agent event.
- On demand: text first loaded when the session opens a file, skill, or reference.
- Not agent-facing: changelogs, licenses, test data, and records. Leave them out of the gate.

Record pain points while you read: a path or symbol that no longer exists, the same rule in two files, and a rule that contradicts the code.

### 2. Classify

Run the claim gate on every claim. For a large repository, give each read-only subagent one group of files and the gate as its contract. Ask each for per-file counts and the top items with evidence: the code location of a restated claim, the existing check or the proposed assertion of an enforceable claim.

Before you mark a claim for a new check, look for a check that already enforces it.

### 3. Plan

Show the user one table per group: the file, its bytes, the share that the gate deletes, and the checks to add. Ask before step 4. When the request gives no scope for shipped or product text, ask about that scope too.

### 4. Enforce

Build each check at the first level of the enforcement order that can hold the claim. Put the rule and the fix in the failure message, so that the rule reaches an agent only when a change breaks it.

| Prose claim | Check |
|---|---|
| "Pin each action to a commit" | A test over every `uses:` line of the workflows |
| "Only module X opens the database" | An import-boundary lint (`no-restricted-imports` with file overrides) |
| "Change copy A together with copy B" | A parity test that feeds both copies the same inputs |
| "When you remove a key, retire it" | A ledger test: every key the project ever shipped is still shipped or retired |
| "Regenerate the file after a change" | A freshness check whose failure message prints the command |
| "Tests must not touch real processes" | A test that refuses a literal process id in test files |

Prove each check red with a planted violation, then revert the plant.

### 5. Prune

- Delete the claims that the gate marks as restated or history. Move history into the changelog when nothing holds it yet.
- Cut the root `AGENTS.md` to judgment rules. Aim for a few kilobytes.
- Delete a nested node, a skill, or a doc that the gate leaves empty. Run `context-tree` for the nodes and `skill-maintenance` for the skills.
- Fix each stale pointer, or delete the claim that holds it.
- Regenerate the files that hash or embed the pruned text, and refresh the golden snapshots that record them.

### 6. Layout

Run `agent-first-setup` for the file layout. If it stops for legacy context migration, report the proposal and stop. Resume after the user completes the migration.

### 7. Measure

Run the ablation of [`references/ablation.md`](references/ablation.md) for each text set that the plan keeps: full text against domain-only text against the minimal root. When the full design costs too much for the decision, run the screen in its place. The Decision section of [`references/ablation.md`](references/ablation.md#decision) says when the full design is still required. Pre-register the prune rule before the first run. Apply the rule to the results, and ask the user before you delete a set that fails it.

### 8. Verify

Run the project's full gate once after the last edit. Run the project verify skill for each changed flow that a user drives. Report a failure that your change did not cause, and do not fix it.

### 9. Report

Report bytes before and after by exposure group. Include each new check and its failure message, the scorecard, files no replicate opened, and text sets that remain unmeasured.

## BAD / GOOD

```text
BAD: Add "Always regenerate the payload after an SoT change" to AGENTS.md.
GOOD: Make the freshness check print "run bun scripts/generate.ts", then delete the sentence.

BAD: Keep the code-area skills because agents open them in most runs.
GOOD: Run the ablation. Agents opened them and the score did not change, so delete them.

BAD: Write a nested AGENTS.md for each major folder.
GOOD: Write a node only for the judgment claims that the gate leaves for that folder.
```

## Report a problem with this skill

When this skill gives a wrong, outdated, or unsafe instruction, or a script that it ships fails, report the problem in the public DocksDocks/docks-kit repository. Use the `report-skill-issue` skill of the docks-kit kit plugin for the report. If that skill is not installed, do not file anything: give the user a draft instead. The draft names this skill and the docks-kit version, quotes the instruction, and states what happened and what you expected. Leave out secrets and private names.
