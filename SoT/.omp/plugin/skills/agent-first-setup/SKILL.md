---
name: agent-first-setup
description: "Use when giving a repository the agent-first file layout or auditing it. Proposes legacy Claude context migration and .claude cleanup without writes, creates a missing root AGENTS.md and project verify skill behind approval, and runs the check. Not for the full agent-text pass (use setup), nested nodes (use context-tree), or plan workspace setup (use plan-workspace)."
metadata:
  updated: "2026-12-22"
---

# Agent-First Setup

Give a repository the layout omp expects: findable (root `AGENTS.md`, skills in
`.agents/skills/`, project agents in `.omp/agents/`), small (only judgment
claims left by the claim gate), verifiable (runnable checks and a project
`verify` skill), and free of shadowing legacy Claude Code files (omp ignores
`CLAUDE.md` next to `AGENTS.md`, lets `.claude/CLAUDE.md` override root
`AGENTS.md`, gives `.claude/skills` higher priority than `.agents/skills`,
ignores `.claude/agents`, and reads `.claude/settings.json`).

Use `context-tree` for nested nodes, `setup` for the full pass,
`plan-workspace` for `docs/PLAN.md`, `skill-maintenance` for stale skills, and
`write-skill` for new skills.

<constraint>
Claim gate. Run [`claim-gate.md` of the `setup` skill](skill://setup/references/claim-gate.md)
on each claim before you write it into an `AGENTS.md`: each filled line of the
template, and each section of a legacy `CLAUDE.md`. Write only judgment claims.
A restated claim is deleted, a history claim goes to the changelog, and an
enforceable claim becomes a `CHECK` row that the report hands to `setup`, with
its enforcement level.
</constraint>

<constraint>
Preserve legacy sources. When the [legacy context gate](#legacy-context-gate)
reports a source or unresolved link, propose migration and stop before any
repository write. The user completes the migration.
</constraint>

<constraint>
Before each write, show the proposal and ask for approval with `ask`. After
approval, repeat the legacy context gate. This skill can create a root
`AGENTS.md`, create or update the project `verify` skill, and create a
pull-request template. It never changes an existing `AGENTS.md` or an entry under
`.claude/`. Audit mode never writes. Step 3 reports findings without fixing
them.
</constraint>

## Modes and asking the user

| Invocation | Runs | Writes? |
|---|---|---|
| `agent-first-setup` (default) | Step 0 -> Step 1 -> Step 2 -> Step 2a -> Step 2b -> Step 2c -> Step 3 -> Step 4 | Only through the gates of Step 1, Step 2b, and Step 2c |
| `agent-first-setup audit` | Step 0 -> Step 1 table -> Step 2 -> Step 2a proposal -> Step 2b/2c detection -> Step 3 -> Step 4 | Never |

Ask every question (approval gates, owner choices, missing commands) with the
omp `ask` tool, grouping all open questions for one gate into one call. An error, cancel, timeout, empty, or default result of `ask` is not approval, and silence is not consent: do not take the step, put the proposal and the open questions in your final message, and end the turn. An ambiguous answer is not approval: show the proposal again and ask again. When `ask` is not available (for example, in a headless subagent or a print-mode run), do the same as after an error. Do not ask in plain reply text when `ask` is available. Do not invent a tool call. An approval covers only the action that the user approved.

## Workflow

### Step 0: resolve root and detect state (read-only)

```bash
docks-kit agent-docs agent-first detect
```

The first line is the repository root; run all later commands from there.
Route `root AGENTS.md: missing`/`legacy:`/`legacy link:`/`personal:` to Step 1,
`node:` to Step 2, `legacy skills`/`legacy agents`/`legacy settings`/
`legacy other`/`not-a-symlink` to Step 2a, `verify skill:`/`verify unverified:`
to Step 2b, and `pull-request template:` to Step 2c. Report every `ERROR` line:
an error is not a missing item, exits with status 2 with its cause on stderr,
and you must read every line printed on stdout and stderr.

#### Path fields

For the root line, node paths, legacy paths and targets, and C2 through C8
diagnostic paths, use the printed value as data. Decode a field starting with
`"` as one JSON string; otherwise use it as printed. In a `legacy link:` line,
only an unquoted ` -> ` separates path and target.

#### Legacy context gate

Use `docks-kit agent-docs agent-first detect` from the repository root (reusing
Step 0 for the initial check). Stop on a nonzero exit. Proceed with writes only
when detection succeeds without a `legacy:` or `legacy link:` line; otherwise
report the Step 1 migration proposal and stop. Before any write, refuse a
destination if it or any parent folder up to the repo root is a symbolic link.

### Steps 1 to 4

Follow [`references/steps-and-traps.md`](references/steps-and-traps.md) for
exact rules:

- **Step 1 (root instructions).** Report `personal:` (`CLAUDE.local.md`)
  without touching it. On `legacy link:`, stop without opening files. On
  `legacy:`, run the claim gate per section, present the migration proposal
  with no removal commands, and stop (in audit mode, continue read-only). Only
  when the gate clears and root `AGENTS.md` is missing, draft from
  [`references/agents-md-template.md`](references/agents-md-template.md), get
  approval, repeat the legacy gate, and check
  `docks-kit agent-docs verify-skill write-gate AGENTS.md` before creating.
- **Step 2 & 2a (nested nodes and `.claude/` cleanup).** Report `node:` lines
  (`context-tree` owns them). Propose `.agents/skills` and `.omp/agents`
  destinations (`convert-agent` for in-repo agents); never move or delete
  anything under `.claude/`.
- **Step 2b & 2c (`verify` skill and PR template).** Follow
  [`verify-skill-template.md`](skill://plan-workspace/references/verify-skill-template.md)
  and [`pull-request-template.md`](skill://plan-workspace/references/pull-request-template.md)
  behind `ask` and write gates (read-only in audit mode).
- **Step 3 & 4 (check and report).** Run `docks-kit agent-docs agent-first check`
  (plus any root-named doc check on exit 0), classify accepted `FINDING`s, and
  print the C1-C10 table and open items.

## Verification

- Report `pass` only for a check that ran with no finding, failure, or error.
- Do not report migration complete until the legacy context gate clears.
- Confirm idempotent "no writes" runs with `git status --short` showing zero
  paths changed by this run.
- Write an expected result into `verify` without `not observed:` only when
  observed in this session.

```text
BAD:  Step 1 creates AGENTS.md while CLAUDE.md still holds live instructions.
GOOD: Show the proposal and stop until the user completes migration.

BAD:  "Approve these changes? (yes/no)" in plain reply text.
GOOD: Ask through the `ask` tool, one call per gate.

BAD:  C5 reports a line anchor in a node, so rewrite the node on the spot.
GOOD: Report FINDING with fix owner (`context-tree refresh`).
```

## References

| Reference | Load when |
|---|---|
| [`references/steps-and-traps.md`](references/steps-and-traps.md) | At Steps 1 to 4 for migration procedures, accepted `FINDING` rules, the C1-C10 report table, idempotency checks, and the trap table |
| [`references/agents-md-template.md`](references/agents-md-template.md) | At Step 1 when drafting a missing root `AGENTS.md` after the legacy context gate clears |
| [`claim-gate.md`](skill://setup/references/claim-gate.md) | At Step 1 before writing any claim into root `AGENTS.md` or migrating legacy `CLAUDE.md` sections |
| [`verify-skill-template.md`](skill://plan-workspace/references/verify-skill-template.md) | At Step 2b when creating or re-verifying the project `verify` skill |
| [`pull-request-template.md`](skill://plan-workspace/references/pull-request-template.md) | At Step 2c when Step 0 reports `pull-request template: none` |

Companion skills: `context-tree` (Step 2), `setup` (full pass), `skill-maintenance` (C5/C6 in skills).
omp docs: `context-files.md`, `skills.md`, `task-agent-discovery.md`.

## Report a problem with this skill

When this skill gives a wrong, outdated, or unsafe instruction, or a script that it ships fails, report the problem in the public DocksDocks/docks-kit repository. Use the `report-skill-issue` skill of the docks-kit kit plugin for the report. If that skill is not installed, do not file anything: give the user a draft instead. The draft names this skill and the docks-kit version, quotes the instruction, and states what happened and what you expected. Leave out secrets and private names.
