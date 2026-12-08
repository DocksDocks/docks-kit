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
| A, full | Every instruction file and skill that the repository has |
| B, domain only | A without the generic text: shipped or plugin skills and global prompt files |
| C, minimal root | The root instruction file only, without pointers to removed files |

Write a pre-registration before the first run, and hash it with the probe and script files. It names the tasks, the prompts, the score, the validity rules, and the prune rule. A sound default rule: keep the larger set only when its median score beats the smaller set by at least 2 points of 10.

Run 3 replicates per condition and task. Start each wave with one run of every condition, so that every condition meets the same machine load.

### Screening

A full design costs many task runs: 3 conditions, 3 replicates, and each task. When the cost is too high for the decision, screen first: one task, the full and the minimal condition only, and 2 runs each.

- When the minimal condition scores lower by the margin of the prune rule, keep the set, and run the full design before any later deletion.
- Otherwise, report the set as a deletion candidate from a screen. A screen finds only a large effect, so its result is weaker evidence than the full design.
- Ask the user before you delete a set that agents load in every session on a screen alone.

## Tasks and probes

- Pick 1 or 2 real tasks of the repository that the text could help with: a change that needs a repository convention, and a bug fix in a domain area.
- Write the probes before the runs: tests that the agent never sees, which check the task outcome and its edge cases. Add a freshness check and the related test files as probe items.
- Validate the probes before any run. A reference solution must score full points. The unchanged base must fail the task probes.
- For a bug fix, plant the bug in the code and in each copy of that code. Rewrite the doc comment to match the bug, so that the code reads consistent.
- Write one prompt per task, the same in every condition.

## Isolation

Give each replicate a fresh repository with one commit and no remote, so that no history holds the answer:

```bash
mkdir -p "$run/repo" && tar -xf "$tree.tar" -C "$run/repo"
git -C "$run/repo" init -q -b main && git -C "$run/repo" add -A
GIT_AUTHOR_DATE=2026-01-01T00:00:00Z GIT_COMMITTER_DATE=2026-01-01T00:00:00Z \
  git -C "$run/repo" -c user.name=Developer -c user.email=dev@example.com commit -qm "Initial commit"
```

Control the text through flags, not through the user's own configuration:

```bash
omp -p --mode json --model <task model> --thinking high \
  --no-context-files --no-skills --no-extensions \
  --append-system-prompt "$run/context.md" --skill "$run/repo/<skill dir>" \
  --max-cost 20 --max-time 45m --config overlay.yml \
  --session-dir "$run/sessions" --cwd "$run/repo" "<prompt>"
```

- `context.md` holds the always-loaded files of the condition in one wrapper format for every condition.
- The overlay denies each command that writes outside the replicate (a real deploy or sync, a push, a global install) with `bash.patterns` deny rules, and sets `tools.approval.eval: deny` and `tools.approval.task: deny`, so that no shell or subagent escapes the rules.
- Keep the replicate path free of words that a deny rule matches, for example under `/var/tmp`.
- Lower the load: run the sessions at `nice 19`, pin them to part of the cores with `taskset`, and run at most one wave at a time.
- Hash the user's agent configuration before the first run and compare after the last run.

## Grading

- Probes: copy the probe files into the replicate after the session ends, run them, and delete them again.
- Judge: one fresh session per run, from a model family other than the task model, with no tools and no context files. Give it the rubric, the prompt, and the run's diff. Remove the paths of the text sets from the diff, so that no edit reveals the condition. Remove `index` lines. Label the runs at random and shuffle them.
- Check the served model of every task message and every judge message. A fallback to another model invalidates the run.
- Grade at low priority, one replicate at a time, and re-run once a probe that failed on a time-out.

## Leak audit

Read each session file. Count as opened: a read of a file, a skill read, a command that printed the content of a file, and a search result that shows lines of a file. A command that only names a file does not count. A leak is an open of a text file that the condition hides, or of a path outside the replicate. Replace a leaked run once.

Report which text files each condition opened. A file that no run of the full condition opened had no effect on these tasks.

## Decision

Take the median score of each condition over all its valid runs. Apply the pre-registered rule to each pair: A against B for the generic set, B against C for the domain set. Report means, per-task medians, cost, tokens, time, and the runs that hit a cap. Turn each failure mode that repeats across runs into a check, not into prose.

## Known limits

- The tasks sample only part of the work. A text set that serves another workflow, such as a release procedure, gets no evidence from them. Report such a set as unmeasured.
- Shipped text for other repositories cannot be measured on this repository's tasks.
- Three replicates give low power. The margin is a decision threshold, not a significance test.
