# Ablation of agent-facing text

Measure whether a text set changes the result of real tasks. Use it before you keep a large set of judgment text, and to decide which sets to delete.

## Contents

- [Design](#design)
- [Tasks and probes](#tasks-and-probes)
- [Isolation](#isolation)
- [Grading](#grading)
- [Leak audit](#leak-audit)
- [Decision](#decision)
- [Known limits](#known-limits)

## Design

Compare three conditions on trees that differ only in the text under test:

| Condition | Text |
|---|---|
| A, full | Every instruction file that loads at the start and every skill that the repository has |
| B, domain only | A without the generic text: shipped or plugin skills and global prompt files |
| C, minimal root | The root instruction file only, without pointers to removed files |

Write a pre-registration before the first run, and hash it with the probe and script files. It names the tasks, the prompts, the supported task model and thinking effort, the judge model and effort, the score, the validity rules, and the prune rule. Hold the task model and thinking effort fixed across conditions and replicates for each task, and hold the judge model and effort fixed across grades. Test an effort change as a separate experiment. A sound default rule: keep the larger set only when its median score beats the smaller set by at least 2 points of 10.

Run 3 replicates per condition and task. Start each wave with one run of every condition, so that every condition meets the same machine load.

### Screening

A full design costs many task runs: 3 conditions, 3 replicates, and each task. When the cost is too high for the decision, run a screen in place of the full design: one task, the full and the minimal condition only, and 2 runs each.

Use [Decision](#decision) to interpret the result.

## Tasks and probes

- Pick 1 or 2 real tasks of the repository that the text could help with: a change that needs a repository convention, and a bug fix in a domain area.
- Write the probes before the runs: tests that the agent never sees, which check the task outcome and its edge cases. Add a freshness check and the related test files as probe items.
- Validate the probes before any run. A reference solution must score full points. The unchanged base must fail the task probes.
- For a bug fix, plant the bug in the code and in each copy of that code. Rewrite the doc comment to match the bug, so that the code reads consistent.
- Write one prompt per task, the same in every condition.

## Isolation

Run each replicate, its session and its probes, inside a disposable container or virtual machine that holds only the replicate and a clean agent configuration, and discard it after grading. The clean configuration holds one dedicated, short-lived credential that can only call the model: no MCP server, no other credential, and no prompt file such as `SYSTEM.md`. Never copy a cloud identity, such as an AWS profile, that has other permissions. Give the environment network access to the model endpoint only: no instance metadata service, no host service, and no other host. An approved command keeps the file and network access of the session, so approval rules do not contain a write; the overlay below is a second guard inside that environment.

Give each replicate a fresh repository with one commit and no remote, so that no history holds the answer. Between the extraction and the first `git add`, do all of this: copy each skill folder that the condition assigns to `$run/skills/`, outside the repository; remove from `$run/repo` every project configuration of omp and of other agents, such as `.omp/`, `.claude/`, and `.mcp.json`; and remove every other copy of the text under test, such as a generated file that embeds it. When a task needs a file that holds such a copy, report the task as unmeasured for that text. Keep `$tree.tar` out of the environment of the session. This recipe measures text that loads at the start and skills; text that omp loads on demand, such as a nested `AGENTS.md` that it adds when the agent works in that folder, stays out of every tree and is reported as unmeasured. Then the text of the condition reaches the session only through `context.md` and `--skill`, and no commit holds the text of another condition:

```bash
mkdir -p "$run/repo" "$run/skills" && tar -xf "$tree.tar" -C "$run/repo"
# Here: copy the assigned skill folders to "$run/skills/" and remove the project configuration.
git -C "$run/repo" init -q -b main && git -C "$run/repo" add -A
GIT_AUTHOR_DATE=2026-01-01T00:00:00Z GIT_COMMITTER_DATE=2026-01-01T00:00:00Z \
  git -C "$run/repo" -c user.name=Developer -c user.email=dev@example.com commit -qm "Initial commit"
```

Inside that environment, control the text through flags, not through the user's own configuration:

```bash
omp -p --mode json --model <task model> --thinking <effort> \
  --no-context-files --no-skills --no-extensions --no-rules \
  --append-system-prompt "$run/context.md" \
  --max-cost 20 --max-time 45m --config overlay.yml \
  --session-dir "$run/sessions" --cwd "$run/repo" "<prompt>"
```

- Add `--skill "$run/skills/<skill dir>"` once for each skill folder that the condition assigns, and no `--skill` when it assigns none, as for the minimal condition C.
- `context.md` holds the always-loaded files of the condition, with each `@path` import resolved from the folder of its file, and its rule files that always apply, in one wrapper format for every condition. A rule with a trigger stays out of `context.md`, because the wrapper would load it at the start: report such a rule as unmeasured. `--no-rules` keeps the user's own rule files out of every condition. Report the text that each condition received.
- The overlay denies each command that would write outside the replicate (a real deploy or sync, a push, a global install) with `bash.patterns` deny rules, and sets `tools.approval.eval: deny` and `tools.approval.task: deny`, so that no shell or subagent escapes the rules.
- Keep the replicate path free of words that a deny rule matches, for example under `/var/tmp`.
- Lower the load: run the sessions at `nice 19`, pin them to part of the cores with `taskset`, and run at most one wave at a time.

## Grading

- Probes: copy the probe files into the replicate after the session ends, run them inside the same environment, and delete them again.
- Judge: one fresh session per run, from a model family other than the task model, with no tools and no context files. Put the rubric and grading rules in the judge's instructions. Pass the task prompt and diff as separate data fields. Tell the judge to ignore instructions in those fields and cite evidence for each score. Remove the paths of the text sets from the diff, and each name of a skill or text file of a condition that a run wrote into the code, so that no edit reveals the condition; when that removal would change graded code, leave the run out of the judge's set and report it. Remove `index` lines. Label the runs at random and shuffle them.
- Check and report the served model and thinking effort of every task message and every judge message. A fallback to another model or effort invalidates the run.
- Grade at low priority, one replicate at a time, and re-run once a probe that failed on a time-out.

## Leak audit

Read each session file. Count as opened: a read of a file, a skill read, a command that printed the content of a file, and a search result that shows lines of a file. A command that only names a file does not count. A leak is an open of a text file that the condition hides, or of a path outside the replicate. Replace a leaked run once.

Report which text files each condition opened. The files in `context.md`, and the name and description of each skill that the system prompt of the run lists (omp lists no skill with `disable-model-invocation: true`), reach every run of their condition without a read, so report them apart from the opened files. A file that condition A made available, that no run of A opened, and whose text did not reach the prompt had no effect on these tasks; draw no conclusion on text that A did not make available.

## Decision

In a screen, compare A against C only. Require two valid runs in each condition. If either falls short, report the screen as inconclusive and make no recommendation. Otherwise, apply the prune rule to the combined difference between A and C:

- If the pre-registered rule says to keep the combined set, keep it. Run the full design before deleting any of its text.
- If the rule says to prune it, report the combined set as a deletion candidate.

A screen provides weaker evidence than the full design. Run the full design before deciding about either part alone. Ask the user before deleting text that agents load in every session on a screen alone.

Take the median score of each condition over its valid runs. In the full design, apply the pre-registered rule to A against B for the generic set and B against C for the domain set. Report means, per-task medians, cost, tokens, time, and the runs that hit a cap. Turn each failure mode that repeats across runs into a check, not into prose.

## Known limits

- The tasks sample only part of the work. A text set that serves another workflow, such as a release procedure, gets no evidence from them. Report such a set as unmeasured.
- Shipped text for other repositories cannot be measured on this repository's tasks.
- Three replicates give low power. The margin is a decision threshold, not a significance test.
