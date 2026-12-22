# Agent-first setup steps, check interpretation, and traps

Detailed procedures for Steps 1 through 4, accepted `FINDING` rules, the C1-C10
report table, and common traps for `SKILL.md`.

## Contents

- [Step 1: root instructions and legacy migration](#step-1-root-instructions-and-legacy-migration)
- [Step 2 and 2a: nested nodes and .claude cleanup](#step-2-and-2a-nested-nodes-and-claude-cleanup)
- [Step 2b and 2c: verify skill and pull-request template](#step-2b-and-2c-verify-skill-and-pull-request-template)
- [Step 3: agent-first check and accepted findings](#step-3-agent-first-check-and-accepted-findings)
- [Step 4: report table and idempotency](#step-4-report-table-and-idempotency)
- [Common traps](#common-traps)

## Step 1: root instructions and legacy migration

Report each `personal:` line. omp does not load `CLAUDE.local.md`; the user
decides whether to add it to `contextFiles.extra`, move its content, or keep
it. Never change it.

When detection prints any `legacy link:` line, report each link and its target.
Stop without opening other files and give no removal commands; only the user
resolves the links.

When detection prints a `legacy:` line with no `legacy link:` line:

1. List every section of each regular legacy file, including text before the
   first heading as `(preamble)`. For a source through a link, report path and
   link target without following it; keep migration pending until the user
   supplies its text or verifies a readable in-repository target.
2. Apply [`claim-gate.md` of the `setup` skill](skill://setup/references/claim-gate.md).
   Show each section's source, proposed action, and destination, using the
   `AGENTS.md` at the same folder depth for judgment. Include the proposed text
   of each destination edit and each replacement check.
3. Give the user the proposal, not removal commands. Require verified
   replacement checks before any write that shadows a source. Before removal,
   require verified replacement checks, review of proposed edits, and review of
   instructions depending on the source path.
4. In default mode, stop before any repository write (including cleanup) and
   resume only after the legacy context gate clears. In audit mode, continue
   with read-only checks.

When the legacy context gate clears and root `AGENTS.md` is missing, fill
[`agents-md-template.md`](agents-md-template.md) and apply the claim gate.
Print the draft. In audit mode, stop this step. Otherwise ask for approval via
`ask`. After approval, repeat the legacy context gate and run
`docks-kit agent-docs verify-skill write-gate AGENTS.md`. Create the file only
when the legacy gate clears, the write gate exits 0 without output, and the
path still has no file or link. Leave an existing root file unchanged.

## Step 2 and 2a: nested nodes and .claude cleanup

**Step 2 (report only).** Write no nested node here. List the `node:` lines of
Step 0 in the report; `context-tree` owns their gate and routing rows.

**Step 2a (propose `.claude/` cleanup).** From the Step 0 inventory:
- List immediate entries of a `legacy skills:` folder only when it resolves
  inside the repository. Propose destinations in `.agents/skills` and
  `.omp/agents`, reporting occupied destinations instead of proposing overwrites.
- When a `legacy agents:` file resolves inside the repository, run
  `docks-kit agent-docs agent-first convert-agent <path>` and show the
  converted text or error. Note that omp adds its MCP tools, extension tools,
  and custom tools to an explicit tool list.
- Report settings files and external links without following links (omp can
  read `.claude/settings.json` as project settings). Do not move or remove
  anything under `.claude/`, including folders and links, and give no removal
  command; the user checks path dependents and cleans up.

## Step 2b and 2c: verify skill and pull-request template

**Step 2b (project `verify` skill).** Follow Create or re-verify in
[`verify-skill-template.md` of the `plan-workspace` skill](skill://plan-workspace/references/verify-skill-template.md).
Ask each question with `ask`; if unavailable, report Step 2b blocked and stop.
- If the section stops without writing, record its reason (e.g. "no runnable
  surface" or occupied `.agents/skills/verify`) and go to Step 2c.
- Step 2b is complete only when each command ran and showed its expected result
  with no `not observed:` entry left. Keep any failed command in the report
  with its output.
- In `audit` mode, use Step 0 output and run only steps 4 and 5 (read-only),
  recording whether the skill exists, each `verify unverified:` or `ERROR`
  line, or the surface needing the skill.

**Step 2c (pull-request template).** Follow
[`pull-request-template.md` of the `plan-workspace` skill](skill://plan-workspace/references/pull-request-template.md).
Offer the template only when Step 0 printed `pull-request template: none`,
listing any `unusable` lines. Make no change on a usable template; report an
`ERROR` line without writing. Fill the check command from root `AGENTS.md` (or
`Checks pass` if none), print the draft and `.github/pull_request_template.md`,
and ask via `ask`. After approval, run `docks-kit agent-docs pr-template gate`
and write only on `target free` (never through a symlink); on `target occupied`,
report the occupying entry and stop. Tell the user GitHub uses the template
only once it is on the default branch. In `audit` mode, record Step 0 lines
only.

## Step 3: agent-first check and accepted findings

Run from the repository root (read-only):

```bash
docks-kit agent-docs agent-first check
```

`FAIL` is a contract break, `FINDING` needs a human decision, and `ERROR` means
a check did not run (exits 2). If unresolved links stopped the command, mark
remaining checks `not run`. No output with exit 0 means every check passed.
C3 reports a legacy source that omp's exact lookup cannot reach as a file; link
findings show the target without reading through it.

Read every `FINDING` line before reporting and mark these `accepted` with
reason:

- **C1**: build, test, or lint command the repository does not have, or that
  one gate already covers.
- **C4**: settings file the user chooses to keep.
- **C5**: line anchor not reported by
  `skill://write-skill/references/durable-anchors.md`, a stated policy
  threshold count, a time phrase inside a quoted BAD example, or a value in a
  dated record (e.g. incident note or "Measured <date>").
- **C9**: missing `verify` skill in a repository with no runnable surface.
- **C10**: no pull-request template in a repository that wants none.

When Step 3 exits 0 and root `AGENTS.md` names a documentation check, run it
and report its output.

## Step 4: report table and idempotency

Print one table using `pass`, `fail (<count>)`, `findings (<count>)`,
`error (<count>)`, or `not run` (showing every kind if a check emits multiple):

| Check | Result | Fix owner |
|---|---|---|
| C1 root AGENTS.md + commands | | this skill, Step 1; user supplies commands |
| C2 root routing <-> nodes on disk | | `context-tree` (`init` / `refresh`) |
| C3 legacy context files | | Step 1 proposes migration; user completes before setup resumes |
| C4 legacy `.claude` entries | | this skill, Step 2a |
| C5 durable-doc findings | | `setup` (root), `context-tree audit` (nodes), `skill-maintenance` (skills) |
| C6 skill descriptions | | `skill-maintenance` |
| C7 no eager `@path` imports | | `context-tree` (`audit` / `refresh`) |
| C8 node size (500-line kit policy) | | `context-tree` (`audit` / `refresh`; split folder) |
| C9 project `verify` skill | | this skill, Step 2b |
| C10 pull-request template | | this skill, Step 2c |

List migration proposals, changed paths and commands, remaining `.claude`
entries with reasons, Step 2 nodes, unverified project commands, and open
findings/failures/errors.

**Idempotency.** On an already agent-first repository, Steps 1, 2a, 2b, and 2c
are no-ops, Step 3 emits no `FAIL`, `ERROR`, or unaccepted `FINDING`, and no
file is written (verify with `git status --short`). Any write is a defect.

## Common traps

```text
BAD:  Move a .claude folder when the scan found no legacy context.
GOOD: Report the cleanup proposal. The user checks dependents and moves files.
```

| Trap | Wrong fix | Right fix |
|---|---|---|
| Claude agent has `disallowedTools`, `permissionMode`, or `Bash(...)` pattern | Drop the field and convert the rest | Report refusal and leave file; user ports by hand so limits are not lost |
| `audit` mode finds a fixable problem | Fix it in the same run | Report it; user runs default mode or owning skill |
| `verify` skill lists only unit tests | Accept as verification | Add a row that starts the real surface, drives a main flow, and checks observable output |
| `verify` skill waits with `sleep 5` | Raise the sleep | Wait on a readiness signal: open port, health URL, or log line |
| A `verify` command fails due to missing service/dependency | Delete row, overwrite expected with failure, ask while server runs, or rerun only marked rows later | Run Stop and cleanup first; keep command marked `not observed: expect <result>; got <first line>`; later rerun marks all rows again and runs every command in order until all pass |
