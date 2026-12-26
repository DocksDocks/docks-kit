# Review benchmark results

This log records the decision rule and every run of the review benchmark. Append new entries at the end. Do not edit earlier entries.

## Decision rule

Plan #98 (decision 8) fixed this rule before any candidate ran. The current workflow is the baseline.

| Comparison | Arms | Kept when |
|---|---|---|
| Prompt change | C1 against B0; P1 against P0 | Mean recall is higher on the dev cases and at least equal on the held-out cases. Wrong findings do not increase. Median round time and median tokens stay within 25% of the baseline. |
| Panel policy | C3 against C1; B1 against B0 when the prompt change loses | Recall is higher on the dev cases and at least equal on the held-out cases. Wrong findings do not increase. The modeled loop cost is within 25% of B0's tokens and below B0's time. |
| Code delta mode | Cd against B0 on code-delta cases | It catches the planted repair defects at least as often as the full re-review, and it costs less. |
| Plan delta mode | Pd against P0 on plan-delta cases | It catches the planted repair defects at least as often as the full re-review, and it costs less. |

- The modeled loop is round 1 plus the follow-up rounds of the historical loops: 1 follow-up for the #89 code review and 2 for #96. A follow-up round costs one measured delta round (Cd) for the new policy and one measured full re-review (B0 on a code-delta case) for B0.
- A losing candidate gets at most two more dev iterations. Base each iteration on the transcripts of its misses. If it still loses, drop it, and keep today's prompt, single reviewer, or full re-review for that part of the workflow.

## Benchmark 1 (2026-10-23, before this harness)

Benchmark 1 replayed plan #96 on frozen snapshots with the released `code-reviewer` and `plan-reviewer` agents on gpt-6.1-sol. Fifteen reviewers ran at the same time. Each lens run named its lens in the dispatch. Round time runs from the first prompt to the final answer (for a panel, the slowest lens). Tokens are input plus cached input plus output.

Code review of `093c13f0` (case `code-96`, 7 known defects):

| Setup | Run | Round time (s) | Tokens (M) | Known defects found |
|---|---|---:|---:|---:|
| One reviewer | A | 393 | 2.04 | 0 of 7 |
| One reviewer | B | 309 | 1.50 | 2 of 7 |
| Three lenses | A | 577 | 3.76 | 4 of 7 |
| Three lenses | B | 316 | 3.74 | 5 of 7 |

Every finding of these four runs was a real defect. No run found the endless "run reopen again" message (`Da`), which the #96 self-review found.

Review of the #96 round-2 repair (cases `code-96-delta-real` and `code-96-delta-planted`):

| Setup | Round time (s) | Tokens (M) | Result |
|---|---:|---:|---|
| Full re-review (#96 round 2 as it ran) | 180 | about 1.5 | pass |
| Delta round, real repair | 108 | 0.38 | pass; the round-1 finding is fixed |
| Delta round, planted defect, run A | 119 | 0.31 | fixes-required; found the planted HIGH |
| Delta round, planted defect, run B | 123 | 0.34 | fixes-required; found the planted HIGH |

The delta rounds took 108 to 123 s against 180 s for the full re-review, and they caught the planted defect 2 of 2 times.

Plan review of #96 round 1 (case `plan-96`, 6 known findings):

| Setup | Round time (s) | Tokens (M) | Known findings found |
|---|---:|---:|---:|
| One reviewer | 307 | 1.20 | 2 of 6 |
| Two lenses | 220 | 2.50 | 2 of 6 |

A delta plan round on the round-2 body (case `plan-96-delta`) took 246 s and 0.81 M tokens, against 200 s and about 0.95 M tokens for the historical full round 2.

## Run 2026-10-23: plan #98 candidates against the 0.16.0 reviewers

Baseline ref `e09d273f` (plan-lifecycle 0.16.0). Every arm ran as an omp project agent on `openai-codex/gpt-6.1-sol` at the agent's default reasoning effort, two runs per arm, arms interleaved, dispatched through omp's eval `agent()`. A blind judge on another model family (the omp `task` agent) matched and adjudicated every finding. Seconds: first prompt to final answer, the slowest reviewer of a round. Tokens: input plus cached input plus cache writes plus output, summed over a round's reviewers. Every finding in every run was rated valid; no arm had a wrong finding.

Candidate iterations: `it0` is the first `code-reviewer` skill; `it1` stops a `full` round from loading all three lens references (to cut its time); `it2` adds the coverage stance ("report every defect, also LOW; the manager reproduces each finding") and a shorter finding line. Iterations used the dev cases only.

### Dev cases

| Case | Arm | Recall (mean of 2) | Valid extras | Seconds | Tokens (M) |
|---|---|---:|---:|---:|---:|
| code-96 (7 known) | B0, one reviewer, old prompt | 0.00 | 0.0 | 126 | 1.03 |
| code-96 | B1, panel, old prompt with lens text in the dispatch | 0.57 | 1.5 | 139 | 2.49 |
| code-96 | C1 it0 / it1 / it2, one reviewer, new skill | 0.14 / 0.14 / 0.14 | 1.0 | 180 / 180 / 158 | 1.01 / 1.07 / 1.11 |
| code-96 | C3 it0 / it2, panel, new skill | 0.36 / 0.21 | 1.0 | 156 / 149 | 2.61 / 2.64 |
| code-89 (6 known) | B0 | 0.67 | 0.0 | 145 | 1.17 |
| code-89 | B1 | 0.67 | 2.0 | 159 | 2.35 |
| code-89 | C1 it0 / it1 / it2 | 0.67 / 0.67 / 0.67 | 0.0 | 217 / 167 / 139 | 1.37 / 1.16 / 1.25 |
| code-89 | C3 it0 / it2 | 0.67 / 0.83 | 0.5 | 149 / 136 | 2.87 / 2.62 |
| code-96-delta-planted (1 known) | B0, full re-review | 1.00 | 0.0 | 150 | 1.01 |
| code-96-delta-planted | Cd, delta round | 1.00 | 0.0 | 85 | 0.30 |
| code-96-delta-real (0 known) | B0, full re-review | - | 0.5 | 170 | 1.59 |
| code-96-delta-real | Cd | - | 0.0 | 76 | 0.32 |
| plan-96 (6 known) | P0, old prompt | 0.17 | 0.0 | 120 | 0.81 |
| plan-96 | P1, new skill | 0.17 | 0.0 | 129 | 0.60 |
| plan-89 (3 known) | P0 | 0.00 | 1.0 | 126 | 0.69 |
| plan-89 | P1 | 0.17 | 0.5 | 103 | 0.49 |
| plan-96-delta (0 known) | P0, full re-review | - | 0.0 | 104 | 0.90 |
| plan-96-delta | Pd, delta round | - | 0.0 | 69 | 0.26 |
| plan-96-delta-planted (1 known) | P0, full re-review | 0.00 | 0.0 | 139 | 0.95 |
| plan-96-delta-planted | Pd | 1.00 | 0.0 | 74 | 0.27 |

### Held-out cases (one run of the final candidates, keys closed until scoring)

| Case | Arm | Recall (mean of 2) | Valid extras | Seconds | Tokens (M) |
|---|---|---:|---:|---:|---:|
| code-H1 (6 seeded) | B0 | 1.00 | 0.0 | 93 | 0.54 |
| code-H1 | B1 | 1.00 | 1.0 | 148 | 1.40 |
| code-H1 | C1 it2 | 1.00 | 0.0 | 116 | 0.52 |
| code-H1 | C3 it2 | 1.00 | 1.5 | 151 | 1.54 |
| plan-H1 (5 seeded) | P0 | 0.60 | 0.0 | 81 | 0.44 |
| plan-H1 | P1 | 0.70 | 0.0 | 89 | 0.37 |

### Decisions under the rule

| Candidate | Evidence | Decision |
|---|---|---|
| Code prompt (C1 it2 against B0) | Dev recall 0.40 against 0.33; held-out 1.00 against 1.00; time +9% on dev and +24% on held-out; tokens +7% and -4%; no wrong findings | Kept |
| Panel policy (C3 it2 against C1 it2) | Dev recall 0.52 against 0.40; held-out 1.00 against 1.00; modeled loop tokens +19% for #89 and -10% for #96, loop time -29% and -31% against B0 | Kept |
| Code delta mode (Cd) | Planted repair defect caught 2 of 2, as by the full re-review; 43 to 55% less time and 70 to 80% fewer tokens | Kept |
| Plan prompt (P1 against P0) | Dev recall 0.17 against 0.08; held-out 0.70 against 0.60; time -6% on dev and +9% on held-out; tokens -26% and -17% | Kept |
| Plan delta mode (Pd) | Planted repair defect caught 2 of 2, against 0 of 2 for the full re-review; 34 to 47% less time and about 70% fewer tokens | Kept |

### Limits and leads

- `code-H1` sat at the ceiling: every arm found all 6 seeded defects, so it separates arms only by cost and extras. The next held-out code case needs harder defects, for example escaped defects from real plans.
- The seeded `code-89` defects and the `plan-89` findings were known to the prompt author, and the lens texts of both B1 and the new skill name defect kinds that benchmark 1 found in `code-96`, so the dev cases favor both lens setups.
- B1 (old prompt, lens text in the dispatch) found more on dev than C3 (lens text in a reference that the reviewer loads): 0.62 against 0.52, driven by `code-96`. Next experiment: put each lens's scope sentences in the panel dispatch as well as in the reference, and compare with C3.
- Two runs per arm detect only large differences; recall on `code-96` and `plan-96` varied between runs of one arm.
- Reasoning effort changes both recall and time: benchmark 1 dispatched at the task tool's highest effort and took 250 to 577 s per lens, against 136 to 159 s here at the default effort. Compare arms only at one effort.

### Correction to the panel decision (2026-10-23)

The "Panel policy: Kept" row above credited the delta rounds' savings to the panel: its modeled loop paired a panel round 1 and delta follow-ups against B0 with full re-reviews. Delta rounds are a separate kept change that also follows a single reviewer, so the like-for-like loop pairs both policies with delta follow-ups (Cd, 0.31 M tokens each):

| Loop | One reviewer (C1 it2) + delta | Panel (C3 it2) + delta | Panel extra |
|---|---:|---:|---:|
| #89 code review (1 follow-up) | 1.25 + 0.31 = 1.56 M | 2.62 + 0.31 = 2.93 M | +88% |
| #96 code review (2 follow-ups) | 1.11 + 0.62 = 1.73 M | 2.64 + 0.62 = 3.26 M | +88% |

The panel found more only on `code-96` (dev, 0.21 to 0.57 against 0.00 to 0.14 for one reviewer), tied on `code-89` and on held-out `code-H1` at the ceiling, and B1 beat C3 on dev, so the new prompt did not help a panel. Decision: round 1 is a single `full` reviewer by default; the panel stays an option for a change that the user or Research marks as high risk. The new code prompt, both delta modes, and the new plan prompt stay kept.

### Correction to the panel evidence (2026-10-23, plan review round 6)

The entry above says that the panel tied on `code-89`. That holds for B1 and C3 it0 (0.67 each), not for C3 it2: with the new skill, the panel found more than one reviewer on both dev cases, `code-96` 0.21 against 0.14 for C1 it2 and `code-89` 0.83 against 0.67, where one of its two runs found two more defects. The decision stays: the panel buys a modest recall gain for about 88% more loop tokens, so it is an option for high-risk changes.

### Decision change: the panel is the default again (2026-10-23)

After the run, the user removed the token limit: more tokens are acceptable when the reviews find more defects or finish sooner. The panel found more defects than one reviewer (C3 it2 against C1 it2 on both dev cases; B1 against B0 on `code-96`) at about the same round time (C3 it2 136 to 151 s against C1 it2 116 to 158 s), so round 1 is a panel again for a diff of 50 or more changed lines. A user who wants to save tokens can ask for a full round. In later decisions, recall and round time decide; tokens are reported but do not block a change.

## Run 2026-10-24: reviewer efforts and service tiers (plan #100)

### Decision rule (plan #100, fixed before any run)

The best configuration is the one with the fewest escaped known defects at loop end on the held-out cases. A configuration is not worse than the best when the 90% interval of its escaped-defect difference stays below 2 defects per 50 known and its round-1 recall interval stays above -0.05. Among the configurations that are not worse, the recommended one has the lowest median loop time. Tokens are reported but do not decide. Dev runs may change the harness, not this rule.

### Setup

- Model: `openai-codex/gpt-6.1-sol`. Efforts: low, medium, high, xhigh. Each effort ran with the OpenAI `priority` service tier (named `<effort>-fast`, the fast mode of omp) and with the `default` tier (named `<effort>`). `xhigh-fast` is the production setting.
- Prompts: the reviewer prompts of plan-lifecycle 0.17.1. Round 1 is a panel for 50 or more changed lines and a full round below that. Repairs get delta rounds.
- Each code case runs as a whole review loop. The judge matches the findings to the key. Known defects get their fix patch. One fixer agent repairs the valid extra findings of a round. The fixer is the same for every configuration: gpt-6.1-sol, effort high, priority tier. The loop ends at a round with no open finding or at 5 rounds.
- Plan cases and the dev code-delta cases run one round.
- Corpus: 18 dev cases and 24 held-out cases (10 code loops, 14 plan cases). Each configuration ran 3 times on each case.
- At most 16 agents ran at a time (the limit of the user for the machine), so every timed run had the same load.
- Limit (plan #100 decision 4): the reviewer's own agent file and skill folder stay allowed also when a case changes them. On such a case the reviewer can read a newer version of a file under review, for example on the held-out cases that change the `code-reviewer` skill. These runs stay valid.
- The first judge was a Claude model, from another model family than the reviewers. A second judge (gpt-6.1-sol, effort high) judged a random 10% of the answers again.
- Table terms: escaped per 50 known is the escaped known defects per 50 known defects. Seconds is the slowest reviewer of a round. Loop seconds add the rounds of a loop and leave out the fixer. An interval row gives the 90% paired bootstrap interval of the difference from xhigh-fast. A dash means no value.

Rescoring after code review round 1: the review found three faults in `loop`. It ended a round when a review was missing, it accepted incomplete judge answers, and it dropped a defect that a later repair brought back. In 7 runs (6 held-out, 1 dev), a reviewer block had no review. Those reviewers ran again, and their loops ran again from that round. Then every loop was checked again under the corrected rules: 15 dev loops got more rounds (12 of them on `code-23-pr26`), and no held-out loop changed apart from the 6 runs that ran again. The transcript facts of each run were also checked again, now per message for the effort and also for the fixer. The held-out decision did not change.

### Dev cases

#### Decision

| Measure | low | low-fast | medium | medium-fast | high | high-fast | xhigh | xhigh-fast |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Runs | 54 | 54 | 54 | 53 | 52 | 54 | 54 | 52 |
| Known found per run | 0.63 | 0.63 | 0.85 | 0.81 | 0.77 | 0.91 | 1.02 | 1.06 |
| Escaped per run | 2.15 | 2.15 | 1.93 | 1.98 | 1.88 | 1.87 | 1.76 | 1.63 |
| Escaped per 50 known | 38.67 | 38.67 | 34.67 | 35.47 | 35.51 | 33.67 | 31.67 | 30.36 |
| Model | openai-codex/gpt-6.1-sol | openai-codex/gpt-6.1-sol | openai-codex/gpt-6.1-sol | openai-codex/gpt-6.1-sol | openai-codex/gpt-6.1-sol | openai-codex/gpt-6.1-sol | openai-codex/gpt-6.1-sol | openai-codex/gpt-6.1-sol |
| Effort | low | low | medium | medium | high | high | xhigh | xhigh |
| Served tier | default | priority | default | priority | default | priority | default | priority |
| Round 1 recall difference from xhigh-fast, 90% interval | [-0.22, -0.05] | [-0.21, -0.06] | [-0.15, 0.01] | [-0.15, -0.01] | [-0.11, 0.00] | [-0.08, 0.01] | [-0.07, 0.04] | - |
| Escaped per 50 known difference from xhigh-fast, 90% interval | [3.06, 15.19] | [3.13, 14.92] | [0.38, 8.79] | [1.39, 9.85] | [0.44, 9.85] | [-0.24, 8.33] | [-1.04, 4.94] | - |
| Loop seconds difference from xhigh-fast, 90% interval | [-563.8, -272.4] | [-598.6, -297.3] | [-475.6, -213.1] | [-555.8, -274.8] | [-231.0, -72.8] | [-424.1, -189.5] | [193.6, 445.0] | - |

#### Code loops

| Measure | low | low-fast | medium | medium-fast | high | high-fast | xhigh | xhigh-fast |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Runs | 24 | 24 | 24 | 23 | 22 | 24 | 24 | 22 |
| Model | openai-codex/gpt-6.1-sol | openai-codex/gpt-6.1-sol | openai-codex/gpt-6.1-sol | openai-codex/gpt-6.1-sol | openai-codex/gpt-6.1-sol | openai-codex/gpt-6.1-sol | openai-codex/gpt-6.1-sol | openai-codex/gpt-6.1-sol |
| Effort | low | low | medium | medium | high | high | xhigh | xhigh |
| Served tier | default | priority | default | priority | default | priority | default | priority |
| Round 1 seconds median | 52.3 | 33.6 | 77.9 | 46.4 | 160.4 | 93.8 | 335.3 | 178.5 |
| Round 1 seconds min | 38.4 | 27.6 | 59.0 | 35.6 | 104.5 | 61.9 | 243.8 | 127.9 |
| Round 1 seconds max | 81.1 | 64.0 | 100.0 | 73.6 | 299.8 | 209.8 | 554.1 | 268.4 |
| Round 1 modes | panel 24 | panel 24 | panel 24 | panel 23 | panel 22 | panel 24 | panel 24 | panel 22 |
| Round 1 known found per run | 0.75 | 0.75 | 1.00 | 1.00 | 0.95 | 1.17 | 1.29 | 1.27 |
| Round 2 seconds median | 34.0 | 21.8 | 56.0 | 34.3 | 102.4 | 51.5 | 230.2 | 127.8 |
| Round 2 seconds min | 21.5 | 13.7 | 27.6 | 20.8 | 47.7 | 28.7 | 91.9 | 66.7 |
| Round 2 seconds max | 85.0 | 34.7 | 113.1 | 48.1 | 223.1 | 137.5 | 476.3 | 292.7 |
| Round 2 modes | delta 21 | delta 24 | delta 21, panel 3 | delta 19, panel 3 | delta 19, panel 3 | delta 23, panel 1 | delta 22, panel 2 | delta 18, panel 4 |
| Round 2 known found per run | 0.10 | 0.13 | 0.25 | 0.18 | 0.14 | 0.13 | 0.29 | 0.36 |
| Round 3 seconds median | 37.5 | 19.6 | 45.8 | 26.6 | 57.4 | 33.8 | 134.7 | 91.1 |
| Round 3 seconds min | 23.9 | 18.0 | 28.6 | 20.9 | 46.7 | 27.3 | 84.3 | 50.6 |
| Round 3 seconds max | 38.5 | 28.6 | 68.2 | 52.0 | 244.5 | 90.0 | 431.2 | 293.5 |
| Round 3 modes | delta 3 | delta 5 | delta 10, panel 1 | delta 9 | delta 9 | delta 10 | delta 11, panel 1 | delta 13, panel 1 |
| Round 3 known found per run | 0.67 | 0.40 | 0.27 | 0.33 | 0.22 | 0.30 | 0.33 | 0.43 |
| Round 4 seconds median | 50.8 | 30.1 | 38.3 | 41.8 | 105.1 | 56.0 | 221.3 | 112.3 |
| Round 4 seconds min | 35.5 | 12.5 | 31.2 | 23.9 | 102.5 | 30.9 | 102.4 | 64.6 |
| Round 4 seconds max | 66.0 | 47.7 | 52.6 | 44.8 | 145.6 | 83.2 | 467.7 | 219.3 |
| Round 4 modes | delta 2 | delta 1, panel 1 | delta 4 | delta 3 | delta 3 | delta 3 | delta 6 | delta 8 |
| Round 4 known found per run | 0.50 | 0.00 | 0.50 | 0.67 | 0.33 | 0.67 | 0.17 | 0.38 |
| Round 5 seconds median | 17.8 | 63.2 | 38.5 | 31.6 | 142.4 | 69.8 | 425.3 | 94.3 |
| Round 5 seconds min | 17.8 | 63.2 | 34.2 | 26.2 | 93.9 | 69.3 | 191.6 | 44.2 |
| Round 5 seconds max | 17.8 | 63.2 | 46.7 | 32.4 | 192.9 | 105.0 | 505.5 | 324.2 |
| Round 5 modes | delta 1 | panel 1 | delta 3 | delta 3 | delta 3 | delta 3 | delta 4 | delta 7 |
| Round 5 known found per run | 0.00 | 1.00 | 0.00 | 0.33 | 0.33 | 0.67 | 0.25 | 0.29 |
| Rounds median | 2.0 | 2.0 | 2.0 | 2.0 | 2.0 | 2.0 | 2.5 | 3.0 |
| Rounds max | 5 | 5 | 5 | 5 | 5 | 5 | 5 | 5 |
| Loop seconds median | 86.7 | 59.3 | 152.1 | 87.9 | 276.5 | 161.7 | 580.0 | 368.3 |
| Known found per run | 0.75 | 0.75 | 1.13 | 1.04 | 0.95 | 1.17 | 1.38 | 1.55 |
| Escaped per run | 3.00 | 3.00 | 2.63 | 2.78 | 2.59 | 2.58 | 2.38 | 2.09 |
| Valid extras per run | 2.04 | 2.83 | 3.88 | 3.57 | 6.68 | 5.29 | 9.38 | 10.27 |
| Extra-only rounds per run | 0.63 | 0.79 | 0.88 | 0.87 | 1.09 | 0.96 | 1.17 | 1.50 |
| Wrong per run | 0.00 | 0.04 | 0.00 | 0.04 | 0.32 | 0.17 | 0.08 | 0.14 |
| Unjudged per run | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 |
| Unknown ratings per run | 0.00 | 0.00 | 0.00 | 0.00 | 0.14 | 0.04 | 0.04 | 0.00 |
| Unknown pairs per run | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 |
| Tokens median | 1404015 | 1527077 | 1700505 | 1701543 | 2754015 | 2554582 | 3554469 | 3913839 |
| Side-call tokens median | 0 | 0 | 0 | 0 | 231778 | 0 | 482119 | 387837 |
| Loops with a fixer | 20 | 23 | 22 | 20 | 21 | 22 | 22 | 22 |
| Fixer seconds median | 75.0 | 70.6 | 96.7 | 90.7 | 98.2 | 91.8 | 126.5 | 152.6 |
| Fixer tokens median | 453046 | 509326 | 594997 | 539923 | 560024 | 579273 | 949399 | 895093 |
| Known found per loop minute | 0.46 | 0.66 | 0.39 | 0.61 | 0.16 | 0.34 | 0.10 | 0.18 |

#### Single reviews

| Measure | low | low-fast | medium | medium-fast | high | high-fast | xhigh | xhigh-fast |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Runs | 30 | 30 | 30 | 30 | 30 | 30 | 30 | 30 |
| Model | openai-codex/gpt-6.1-sol | openai-codex/gpt-6.1-sol | openai-codex/gpt-6.1-sol | openai-codex/gpt-6.1-sol | openai-codex/gpt-6.1-sol | openai-codex/gpt-6.1-sol | openai-codex/gpt-6.1-sol | openai-codex/gpt-6.1-sol |
| Effort | low | low | medium | medium | high | high | xhigh | xhigh |
| Served tier | default | priority | default | priority | default | priority | default | priority |
| Seconds median | 42.8 | 26.4 | 56.2 | 35.3 | 90.7 | 53.0 | 181.8 | 101.1 |
| Seconds min | 22.5 | 13.1 | 42.0 | 18.1 | 48.4 | 31.4 | 99.5 | 59.8 |
| Seconds max | 73.3 | 46.1 | 83.5 | 48.7 | 212.3 | 89.6 | 306.8 | 198.5 |
| Known found per run | 0.53 | 0.53 | 0.63 | 0.63 | 0.63 | 0.70 | 0.73 | 0.70 |
| Escaped per run | 1.47 | 1.47 | 1.37 | 1.37 | 1.37 | 1.30 | 1.27 | 1.30 |
| Valid extras per run | 0.37 | 0.43 | 0.47 | 0.50 | 0.47 | 0.47 | 0.73 | 0.73 |
| Wrong per run | 0.03 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 |
| Unjudged per run | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 |
| Unknown ratings per run | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 |
| Unknown pairs per run | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 |
| Tokens median | 206077 | 179609 | 235054 | 251079 | 301042 | 324554 | 554261 | 466490 |

Invalid runs: 5. Each invalid run has a reviewer that read docks skill files (`code-review` references or the `code-clarity` skill) in the repository that holds the reviewer's own agent files. These files are outside the inputs of the run. The runs are `code-102-r1` and `code-89` at high, `code-14-pr15` and `code-89` at xhigh-fast, and `code-57-pr58` at medium-fast. The configuration tables leave out these runs, so high and xhigh-fast have 52 runs and medium-fast has 53 runs.

The second judge agreed with 402 of 418 answers (0.96).

### Held-out cases

#### Decision

| Measure | low | low-fast | medium | medium-fast | high | high-fast | xhigh | xhigh-fast |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Runs | 72 | 72 | 72 | 72 | 72 | 72 | 72 | 72 |
| Known found per run | 0.35 | 0.39 | 0.54 | 0.61 | 0.71 | 0.63 | 0.78 | 0.89 |
| Escaped per run | 2.11 | 2.07 | 1.92 | 1.85 | 1.75 | 1.83 | 1.68 | 1.57 |
| Escaped per 50 known | 42.94 | 42.09 | 38.98 | 37.57 | 35.59 | 37.29 | 34.18 | 31.92 |
| Model | openai-codex/gpt-6.1-sol | openai-codex/gpt-6.1-sol | openai-codex/gpt-6.1-sol | openai-codex/gpt-6.1-sol | openai-codex/gpt-6.1-sol | openai-codex/gpt-6.1-sol | openai-codex/gpt-6.1-sol | openai-codex/gpt-6.1-sol |
| Effort | low | low | medium | medium | high | high | xhigh | xhigh |
| Served tier | default | priority | default | priority | default | priority | default | priority |
| Round 1 recall difference from xhigh-fast, 90% interval | [-0.26, -0.10] | [-0.24, -0.07] | [-0.17, -0.04] | [-0.14, -0.03] | [-0.10, 0.00] | [-0.12, -0.03] | [-0.03, 0.02] | - |
| Escaped per 50 known difference from xhigh-fast, 90% interval | [5.75, 14.90] | [4.17, 14.35] | [2.43, 10.70] | [2.17, 8.25] | [0.78, 5.88] | [2.04, 7.83] | [-0.41, 4.35] | - |
| Loop seconds difference from xhigh-fast, 90% interval | [-389.9, -147.1] | [-444.4, -193.0] | [-303.9, -118.7] | [-400.4, -175.7] | [-148.5, -17.6] | [-315.2, -117.7] | [126.1, 340.4] | - |

#### Code loops

| Measure | low | low-fast | medium | medium-fast | high | high-fast | xhigh | xhigh-fast |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Runs | 30 | 30 | 30 | 30 | 30 | 30 | 30 | 30 |
| Model | openai-codex/gpt-6.1-sol | openai-codex/gpt-6.1-sol | openai-codex/gpt-6.1-sol | openai-codex/gpt-6.1-sol | openai-codex/gpt-6.1-sol | openai-codex/gpt-6.1-sol | openai-codex/gpt-6.1-sol | openai-codex/gpt-6.1-sol |
| Effort | low | low | medium | medium | high | high | xhigh | xhigh |
| Served tier | default | priority | default | priority | default | priority | default | priority |
| Round 1 seconds median | 69.8 | 35.0 | 79.3 | 44.4 | 160.6 | 85.7 | 319.1 | 170.3 |
| Round 1 seconds min | 40.0 | 25.5 | 43.1 | 26.8 | 59.6 | 36.4 | 138.9 | 85.9 |
| Round 1 seconds max | 106.0 | 97.4 | 193.9 | 113.8 | 473.8 | 215.0 | 706.9 | 436.4 |
| Round 1 modes | panel 30 | panel 30 | panel 30 | panel 30 | panel 30 | panel 30 | panel 30 | panel 30 |
| Round 1 known found per run | 0.27 | 0.20 | 0.37 | 0.40 | 0.57 | 0.53 | 0.73 | 0.73 |
| Round 2 seconds median | 37.8 | 20.2 | 49.8 | 28.5 | 76.0 | 42.4 | 145.6 | 89.2 |
| Round 2 seconds min | 16.8 | 15.0 | 25.5 | 18.6 | 37.6 | 25.0 | 84.8 | 46.8 |
| Round 2 seconds max | 108.8 | 85.8 | 173.2 | 106.1 | 490.1 | 209.9 | 620.3 | 413.8 |
| Round 2 modes | delta 17, panel 3 | delta 18, panel 2 | delta 18, panel 5 | delta 19, panel 4 | delta 18, panel 5 | delta 21, panel 5 | delta 22, panel 6 | delta 22, panel 6 |
| Round 2 known found per run | 0.05 | 0.05 | 0.09 | 0.13 | 0.17 | 0.08 | 0.04 | 0.25 |
| Round 3 seconds median | 32.4 | 19.1 | 64.3 | 34.8 | 144.9 | 42.0 | 169.4 | 177.8 |
| Round 3 seconds min | 24.4 | 12.4 | 31.7 | 30.7 | 42.8 | 26.8 | 63.4 | 66.0 |
| Round 3 seconds max | 42.5 | 25.8 | 123.6 | 50.5 | 201.2 | 83.6 | 392.1 | 286.4 |
| Round 3 modes | delta 4 | delta 2 | delta 6 | delta 3 | delta 5 | delta 7 | delta 7 | delta 7 |
| Round 3 known found per run | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 |
| Round 4 seconds median | - | - | 43.6 | 21.7 | 60.1 | - | 138.4 | 82.8 |
| Round 4 seconds min | - | - | 32.3 | 20.0 | 56.6 | - | 103.6 | 34.6 |
| Round 4 seconds max | - | - | 54.9 | 23.4 | 113.0 | - | 344.2 | 201.5 |
| Round 4 modes | - | - | delta 2 | delta 2 | delta 3 | - | delta 3 | delta 6 |
| Round 4 known found per run | - | - | 0.00 | 0.00 | 0.00 | - | 0.00 | 0.00 |
| Round 5 seconds median | - | - | - | - | - | - | 123.6 | 70.6 |
| Round 5 seconds min | - | - | - | - | - | - | 123.6 | 39.7 |
| Round 5 seconds max | - | - | - | - | - | - | 123.6 | 101.5 |
| Round 5 modes | - | - | - | - | - | - | delta 1 | delta 2 |
| Round 5 known found per run | - | - | - | - | - | - | 0.00 | 0.00 |
| Rounds median | 2.0 | 2.0 | 2.0 | 2.0 | 2.0 | 2.0 | 2.0 | 2.0 |
| Rounds max | 3 | 3 | 4 | 4 | 4 | 3 | 5 | 5 |
| Loop seconds median | 93.8 | 49.2 | 123.5 | 70.2 | 229.7 | 127.4 | 447.8 | 262.9 |
| Known found per run | 0.30 | 0.23 | 0.43 | 0.50 | 0.70 | 0.60 | 0.77 | 0.97 |
| Escaped per run | 3.00 | 3.07 | 2.87 | 2.80 | 2.60 | 2.70 | 2.53 | 2.33 |
| Valid extras per run | 1.63 | 1.37 | 2.47 | 2.27 | 3.40 | 3.60 | 5.07 | 5.30 |
| Extra-only rounds per run | 0.57 | 0.50 | 0.70 | 0.63 | 0.60 | 0.73 | 0.97 | 1.03 |
| Wrong per run | 0.20 | 0.20 | 0.27 | 0.23 | 0.33 | 0.33 | 0.30 | 0.40 |
| Unjudged per run | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 |
| Unknown ratings per run | 0.03 | 0.00 | 0.03 | 0.00 | 0.10 | 0.00 | 0.07 | 0.03 |
| Unknown pairs per run | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 |
| Tokens median | 981364 | 955989 | 1093212 | 1075931 | 1509396 | 1636417 | 2493684 | 2536651 |
| Side-call tokens median | 0 | 0 | 0 | 0 | 136936 | 0 | 334809 | 182625 |
| Loops with a fixer | 18 | 16 | 22 | 21 | 21 | 26 | 28 | 28 |
| Fixer seconds median | 48.4 | 53.9 | 41.4 | 45.2 | 53.8 | 61.0 | 60.8 | 60.8 |
| Fixer tokens median | 254379 | 214968 | 265957 | 248254 | 307809 | 286160 | 331467 | 315410 |
| Known found per loop minute | 0.17 | 0.25 | 0.17 | 0.36 | 0.14 | 0.24 | 0.08 | 0.16 |

#### Single reviews

| Measure | low | low-fast | medium | medium-fast | high | high-fast | xhigh | xhigh-fast |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Runs | 42 | 42 | 42 | 42 | 42 | 42 | 42 | 42 |
| Model | openai-codex/gpt-6.1-sol | openai-codex/gpt-6.1-sol | openai-codex/gpt-6.1-sol | openai-codex/gpt-6.1-sol | openai-codex/gpt-6.1-sol | openai-codex/gpt-6.1-sol | openai-codex/gpt-6.1-sol | openai-codex/gpt-6.1-sol |
| Effort | low | low | medium | medium | high | high | xhigh | xhigh |
| Served tier | default | priority | default | priority | default | priority | default | priority |
| Seconds median | 61.6 | 32.0 | 80.4 | 45.3 | 141.1 | 71.6 | 248.3 | 143.3 |
| Seconds min | 32.7 | 19.6 | 45.4 | 25.7 | 53.1 | 36.9 | 87.4 | 49.8 |
| Seconds max | 117.4 | 52.4 | 137.0 | 74.8 | 331.5 | 154.3 | 489.7 | 246.0 |
| Known found per run | 0.38 | 0.50 | 0.62 | 0.69 | 0.71 | 0.64 | 0.79 | 0.83 |
| Escaped per run | 1.48 | 1.36 | 1.24 | 1.17 | 1.14 | 1.21 | 1.07 | 1.02 |
| Valid extras per run | 0.79 | 0.57 | 0.69 | 0.76 | 0.88 | 0.88 | 0.86 | 0.95 |
| Wrong per run | 0.05 | 0.07 | 0.07 | 0.07 | 0.07 | 0.10 | 0.07 | 0.07 |
| Unjudged per run | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 |
| Unknown ratings per run | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 |
| Unknown pairs per run | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 |
| Tokens median | 206936 | 201420 | 257731 | 248255 | 374114 | 320499 | 526010 | 583906 |

Invalid runs: none.

The second judge agreed with 591 of 596 answers (0.99).

### Decision under the rule

xhigh-fast has the fewest escaped known defects on the held-out cases (31.92 per 50 known), so it is the best configuration. The interval bounds below come from the held-out decision table.

| Configuration | Escaped per 50 known | Escaped-per-50 interval upper bound | Round 1 recall interval lower bound | Not worse than the best |
|---|---:|---|---|---|
| low | 42.94 | 14.90, not below 2 | -0.26, not above -0.05 | No |
| low-fast | 42.09 | 14.35, not below 2 | -0.24, not above -0.05 | No |
| medium | 38.98 | 10.70, not below 2 | -0.17, not above -0.05 | No |
| medium-fast | 37.57 | 8.25, not below 2 | -0.14, not above -0.05 | No |
| high | 35.59 | 5.88, not below 2 | -0.10, not above -0.05 | No |
| high-fast | 37.29 | 7.83, not below 2 | -0.12, not above -0.05 | No |
| xhigh | 34.18 | 4.35, not below 2 | -0.03, above -0.05 | No |
| xhigh-fast | 31.92 | reference | reference | Yes (the best) |

No other configuration is not worse than xhigh-fast. xhigh passes the recall bound but fails the escaped-defect bound. The recommended configuration is xhigh-fast, with a median loop time of 262.9 s on the held-out code loops. This is the production setting, so the reviewer setting stays as it is.

### Observations

- The priority tier cuts round time by about 40-50% at each effort, with the same model and effort. Held-out round 1 seconds median: low 69.8 to 35.0, medium 79.3 to 44.4, high 160.6 to 85.7, xhigh 319.1 to 170.3. Held-out single reviews: 61.6 to 32.0, 80.4 to 45.3, 141.1 to 71.6, 248.3 to 143.3.
- Recall rises with effort. Held-out round 1 known found per run: 0.27 and 0.20 at low, 0.37 and 0.40 at medium, 0.57 and 0.53 at high, 0.73 and 0.73 at xhigh (default and priority tier).
- Valid extra findings rise with effort. Held-out valid extras per run: 1.63 and 1.37 at low, 5.07 and 5.30 at xhigh. Extra-only rounds per run: 0.57 and 0.50 at low, 0.97 and 1.03 at xhigh.
- Known found per loop minute on the held-out code loops is highest at medium-fast (0.36). On the dev code loops it is highest at low-fast (0.66).
- The tier changes tokens little. Held-out code-loop tokens median: xhigh 2493684, xhigh-fast 2536651; low 981364, low-fast 955989.
- xhigh (default tier) is the slowest configuration: its held-out loop seconds interval against xhigh-fast is [126.1, 340.4], and its median loop time is 447.8 s.

### Recommended reviewer setting

The recommended configuration is `xhigh-fast`: the model `openai-codex/gpt-6.1-sol`, the effort `xhigh`, and the OpenAI `priority` service tier. This is the production setting, so keep it. These lines of the omp `config.yml` set it for the `reviewer` model role:

```yaml
modelRoles:
  reviewer: openai-codex/gpt-6.1-sol:xhigh
task:
  agentModelOverrides:
    code-reviewer: "@reviewer"
    plan-reviewer: "@reviewer"
tier:
  openai: priority
```

- `modelRoles.reviewer` holds the model selector of the custom role `reviewer`. The suffix `:xhigh` sets the effort.
- The plan-lifecycle agents `code-reviewer` and `plan-reviewer` set no model, so they run on the model of the parent session unless `task.agentModelOverrides` gives them one. The entries above give each agent the role alias `@reviewer`. Put quotes around an `@` alias in YAML.
- `tier.openai: priority` applies to every OpenAI request of the session, not only to the reviewers. A subagent uses the tier of the main agent while `tier.subagent` has its default value `inherit`. To set the tier of the reviewer agents only, use `task.agentServiceTierOverrides` in place of `tier.openai`:

  ```yaml
  task:
    agentServiceTierOverrides:
      code-reviewer: priority
      plan-reviewer: priority
  ```

### Setup comparisons at xhigh-fast (plan #100 step 6)

#### What ran

- Every arm ran at xhigh-fast: the model `openai-codex/gpt-6.1-sol`, the effort `xhigh`, and the `priority` tier. Each arm ran 3 times on each case.
- Code comparisons: each run is a whole review loop on one of the 10 held-out code cases. The loop rules are the rules of the grid run above (see Setup). The fixer is the same for every arm: gpt-6.1-sol, effort high, priority tier. The arms differ as follows:
  - `B0`: the released 0.16.0 `code-reviewer`. Every round is a full round, because 0.16.0 had no panel and no delta round.
  - `C1`: the 0.17.1 agent. It runs a full round where the 0.17.1 rules select a panel, and it runs delta rounds for repairs. Thus `B0` and `C1` differ in the prompt version and in the round policy (`B0` has no delta rounds).
  - `C3`: the 0.17.1 agent with the 0.17.1 rules (panel, full, and delta rounds). This is the production policy. `C1` and `C3` differ only in the panel.
  - `B1`: the same 0.17.1 agent and round policy as `C3` (the released 0.17.1 files), with the lens scope text added to its panel dispatches. `B1` and `C3` differ only in the dispatch.
- `B0`, `C1`, and `C3` ran in workspace `step6c`, with agents written from baseline 0.16.0. `B1` and a second `C3` ran in workspace `step6d`, with agents written from baseline 0.17.1.
- Plan arms: each run is one round-1 review, because plan cases have one round. `P0` ran on the 14 held-out plan cases. `P1` ran on the 13 plan cases apart from the plan-delta case `plan-33-r2`. `Pd` ran on `plan-33-r2` only. `P0` uses the released 0.16.0 agent. `P1` and `Pd` use the 0.17.1 agents.
- Self-review arms: each run is one review, because the self-review runs once, before round 1. `S1` and `S3` ran on the 10 held-out code cases in workspace `step6b` and are compared with the round-1 reviews of `C3` in that workspace. They run an agent that loads the docks `code-review` and `code-clarity` skills, as the yolo self-review does. `S1` is one agent on the full diff. `S3` is one agent per lens on the focus diff of that lens.
- The decision rule of plan #100 above decides each comparison. The reference of a comparison is the arm with fewer escaped known defects per 50 known. The other arm is not worse when the upper bound of its escaped-per-50 difference interval is below 2 and the lower bound of its round 1 recall difference interval is above -0.05.

#### Loop comparisons

Each cell with a slash gives the first arm, then the second arm. The interval columns give the 90% interval of the difference of the other arm from the reference. Loop seconds add the rounds of a loop and leave out the fixer. A dash means no value.

| Comparison | Runs | Known found per run | Escaped per 50 known | Reference | Round 1 recall difference, 90% interval | Escaped per 50 known difference, 90% interval | Loop seconds median | Loop seconds difference, 90% interval | Rounds median | Rounds max | Valid extras per run | Extra-only rounds per run | Wrong per run | Tokens median |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| B0 (0.16.0, full rounds) / C3 (0.17.1, production) | 29 / 30 | 0.62 / 0.80 | 40.63 / 37.88 | C3 | [-0.17, 0.00] | [0.00, 5.73] | 241.4 / 270.9 | [-81.8, 113.9] | 2 / 2 | 5 / 5 | 1.86 / 5.10 | 0.66 / 1.03 | 0.10 / 0.43 | 1131258 / 2519623 |
| C1 (one full reviewer) / C3 (panel) | 30 / 30 | 0.63 / 0.80 | 40.40 / 37.88 | C3 | [-0.05, 0.00] | [0.00, 4.39] | 248.1 / 270.9 | [-49.2, 76.1] | 2 / 2 | 5 / 5 | 3.27 / 5.10 | 0.93 / 1.03 | 0.20 / 0.43 | 1083180 / 2519623 |
| B0 / C1 (prompt version and round policy differ: 0.16.0 full rounds only / 0.17.1 with delta rounds) | 29 / 30 | 0.62 / 0.63 | 40.63 / 40.40 | C1 | [-0.14, 0.00] | [-2.33, 5.26] | 241.4 / 248.1 | [-64.4, 94.8] | 2 / 2 | 5 / 5 | 1.86 / 3.27 | 0.66 / 0.93 | 0.10 / 0.20 | 1131258 / 1083180 |
| B1 (lens text also in the dispatch) / C3 (lens text in the reference only), same 0.17.1 agent | 30 / 30 | 0.70 / 0.77 | 39.39 / 38.38 | C3 | [-0.05, 0.04] | [-1.75, 2.42] | 304.6 / 229.3 | [34.4, 140.2] | 2 / 2 | 5 / 5 | 7.70 / 5.20 | 1.47 / 0.93 | 0.40 / 0.33 | 2400015 / 2171104 |

The `C3` of the last row is the second `C3` from workspace `step6d`, so its values differ from the `C3` of the other rows (workspace `step6c`).

#### Round-1 comparisons

Seconds is the round 1 time of the slowest reviewer. The `C3` of the self-review rows is the round-1 review of `C3` in workspace `step6b`.

| Comparison | Runs | Known found per run | Escaped per 50 known | Reference | Recall difference, 90% interval | Escaped per 50 known difference, 90% interval | Seconds median | Valid extras per run | Wrong per run | Tokens median |
|---|---|---|---|---|---|---|---|---|---|---|
| S1 (self-review, one agent) / C3 | 30 / 30 | 0.50 / 0.60 | 42.42 / 40.91 | C3 | [-0.06, 0.02] | [-0.79, 2.78] | 184.8 / 203.6 | 1.63 / 3.63 | 0.23 / 0.27 | 618591 / 1696123 |
| S3 (self-review, one agent per lens) / C3 | 30 / 30 | 0.67 / 0.60 | 39.90 / 40.91 | S3 | [-0.11, 0.02] | [-0.78, 5.26] | 198.1 / 203.6 | 4.57 / 3.63 | 0.57 / 0.27 | 1471180 / 1696123 |
| S1 / S3 | 30 / 30 | 0.50 / 0.67 | 42.42 / 39.90 | S3 | [-0.11, -0.02] | [0.98, 5.26] | 184.8 / 198.1 | 1.63 / 4.57 | 0.23 / 0.57 | 618591 / 1471180 |
| P0 (0.16.0 plan) / P1 (0.17.1 plan) | 39 / 39 | 0.85 / 0.69 | 27.70 / 32.00 | P0 | [-0.18, 0.02] | [-1.19, 8.89] | 126.3 / 153.7 | 0.87 / 1.00 | 0.13 / 0.08 | 614921 / 591010 |

#### Decision under the rule

The code prompt, panel, and lens-text rows come from the loop comparisons. The self-review and plan rows come from the round-1 comparisons.

| Comparison | Reference | Escaped-per-50 interval upper bound | Recall interval lower bound | Result | Decision |
|---|---|---|---|---|---|
| 0.16.0 against 0.17.1 code prompt (B0 against C3) | C3 | 5.73, not below 2 | -0.17, not above -0.05 | B0 is not shown not worse than C3. | The 0.17.1 code prompt and its rules stay. |
| Full reviewer against panel (C1 against C3) | C3 | 4.39, not below 2 | -0.05, not above -0.05 | C1 is not shown not worse than C3. | The panel stays for round 1. The loop seconds difference interval includes zero. |
| Prompt version and round policy: 0.16.0 full rounds only against 0.17.1 with delta rounds (B0 against C1) | C1 | 5.26, not below 2 | -0.14, not above -0.05 | B0 is not shown not worse than C1. | No separate decision. This row agrees with the first row. |
| Lens text in the dispatch against in a reference (B1 against C3) | C3 | 2.42, not below 2 | -0.05, not above -0.05 | B1 is not shown not worse than C3. B1 loops are also slower: the loop seconds difference interval is [34.4, 140.2] s. | The lens text stays in a reference. Limit: the 0.17.1 agent loads the lens reference in both arms, and B1 adds the short lens scope summary to the dispatch. So this row compares the reference plus a dispatch summary against the reference only. |
| One self-reviewer against panel (S1 against C3) | C3 | 2.78, not below 2 | -0.06, not above -0.05 | S1 is not shown not worse than C3. | The self-review runs before code-review round 1 and does not replace it. See Leads from #98. |
| Split self-review against panel (C3 against S3) | S3 | 5.26, not below 2 | -0.11, not above -0.05 | C3 is not shown not worse than S3. | The self-review runs before code-review round 1 and does not replace it. See Leads from #98. |
| One self-reviewer against split self-review (S1 against S3) | S3 | 5.26, not below 2 | -0.11, not above -0.05 | S1 is worse than S3. Both intervals exclude zero. | See Leads from #98. |
| 0.16.0 against 0.17.1 plan prompt (P1 against P0) | P0 | 8.89, not below 2 | -0.18, not above -0.05 | P0 has fewer escaped defects, and P1 is not shown not worse. Both intervals include zero, so the data also shows no proven loss. | The rule names P0 the better plan prompt. This plan does not change the plugins (they are under Do not touch), so the 0.17.1 plan prompt stays for now. Record this as a lead for a follow-up plan that examines what changed in the 0.17.x `plan-reviewer`. |

#### Leads from #98

- Self-review. The self-review keeps unique findings, so it stays. On the 10 code cases, S1 found 2 known defects in 2 cases that no C3 run found (`code-102-r3`: `B102-4`; `code-98-r1`: `B98-1`). S3 found 1 such defect (`code-98-r1`: `B98-1`).
- Split self-review. S3 found more known defects than one self-reviewer: 0.67 against 0.50 per run, and S1 is worse than S3 under the rule. The round time is about the same: 198.1 s against 184.8 s median. But S3 has more wrong findings (0.57 against 0.23 per run) and more tokens (1471180 against 618591 median). Record this as a lead for a follow-up yolo change, because this plan does not change the plugins.
- Unjudged stop. The report stops on a finding with neither a match nor an adjudication. Step 2 of this plan added this stop. No run in this benchmark stopped.
- Extra findings of the report-every-LOW stance. See the loop comparisons above. `Valid extras per run` is 5.10 for C3 (0.17.1, production), 3.27 for C1, and 1.86 for B0 (0.16.0). `Extra-only rounds per run` is 1.03 for C3, 0.93 for C1, and 0.66 for B0.
- Second judge. The second judge agreed with 402 of 418 answers on the dev cases (0.96) and with 591 of 596 answers on the held-out cases (0.99). The run of plan #98 rated every finding valid. In plan #100, wrong ratings are no longer zero. See the Wrong rows of the tables above.

#### Invalid and discarded runs

- Code loops: 1 of 30 `B0` loops is invalid. The `B0` reviewer of `code-79-pr80` run 1 read its case folder. The comparisons leave out this loop, so `B0` has 29 runs. The lens loops (`B1` and the second `C3`) have no invalid runs.
- Incomplete rounds: a round with a reviewer block that holds no review ran again before scoring. This occurred 2 times in `step6c` and 3 times in `step6d`.
- Round-1 code run (`step6b`, the source of the self-review rows): 1 of 180 runs is invalid. The `B0` reviewer of `code-35-pr36` run 3 read the case folder itself.
- Plan arms: 3 of 42 `P0` runs are invalid. Their reviewers read the omp harness documentation through `omp://`, on `plan-74-r1` (runs 1 and 2) and `plan-98-r1` (run 3). The comparisons leave out these runs, so `P0` has 39 runs.
- The first step 6 code run (workspace `step6`) is discarded, because its 0.16.0 reviewers read the installed 0.17.1 `code-reviewer` skill through `skill://`. The plan comparisons come from `step6`.
- The single-round code comparison of workspace `step6b` is superseded by the loops for the prompt, panel, and lens-text decisions. It stays the source of the self-review lead.

### Corpus (plan #100 step 7)

The held-out keys and inputs are now in `cases/heldout/`: 24 key files and their fix patches. The held-out case files no longer list `external` inputs. So every case builds and scores without `--keys`.

| |dev|held-out|
|---|---|---|
|Cases|18: code 8, code-delta 2, plan 6, plan-delta 2|24: code 10, plan 13, plan-delta 1|
|Known defects|50: code 30, code-delta 1, plan 18, plan-delta 1|59: code 33, plan 25, plan-delta 1|
|Code categories|code 13, test 11, shipped-skill-text 6, docs 1|code 16, shipped-skill-text 13, test 4|
|Plan categories|research_gap 11, goal_fit 7, security_risk 1|goal_fit 14, research_gap 12|
|Source: escaped|9|15|
|Source: self-review|4|2|
|Source: review rounds|30|42|
|Source: seeded|7|0|

- "Review rounds" groups the key sources `round`, `missed-by-round`, `single-lens`, `after-pass`, and `review-round`. Dev: 15, 7, 2, 5, and 1. Held-out: 20, 18, 3, 1, and 0.
- The dev cases `code-96-delta-real` and `plan-96-delta` have no known defects. The planted defect of `plan-96-delta-planted` counts as seeded.

## Run 2026-10-25: plan-reviewer prompts at xhigh (plan #109)

### Setup

- Model: `openai-codex/gpt-6.1-sol`. Effort: `xhigh`. Service tier: `default`. The user turned fast mode off for these tests.
- At most 16 agents ran at a time.
- Variants (arm `V<name>-xhigh`):
  - `V16`: the plan reviewer of plan-lifecycle 0.16.0. It has no delta mode, so it runs full rounds only, also on the plan-delta cases.
  - `V17`: the plan reviewer of plan-lifecycle 0.17.1, with its delta mode.
  - `Va`, `Vb`, `Vc`: the nested candidates A, B, and C of plan #109 decision 1. Each also has the plan-reviewer contract sentence of decision 7: plan reviewers treat the choice of a recorded decision as settled and report a false premise or a broken effect. The candidates are on local refs.
- One run is a single review.

### Decision rule (plan #109, fixed before the held-out runs)

A variant replaces V17 only when all of these are true on the held-out cases: it has fewer escaped known defects per 50 known than V17; against V17, its escaped-per-50 difference 90% interval stays below 2 and its round-1 recall difference interval stays above -0.05; and it has at most 0.10 more wrong findings per run than V17. Among the variants that pass, the variant with the fewest escaped defects wins. A tie goes to the lower median time. When no variant passes, V17 stays, and this log records the measured differences. A V16 win ships the 0.16.0 text with the 0.17.1 delta mode added, on a named local ref. This log then names the ref and records that the combination was not measured as a whole.

### Dev check

Dev P0/P1 experiment (before the candidates; 3 runs per case): the 0.16.0 prompt (P0) found 0.79 known defects per run, and the 0.17.1 prompt (P1) found 0.78. P1 against P0 on the 6 shared cases: recall difference 90% interval [-0.13, 0.08], escaped per 50 known difference 90% interval [-3.92, 6.25]. Both intervals include zero.

The five variants ran 3 times on each of the 8 dev plan cases. Every run is valid. An interval row gives the 90% paired bootstrap interval of the difference from V17-xhigh.

#### Decision

| Measure | V16-xhigh | V17-xhigh | Va-xhigh | Vb-xhigh | Vc-xhigh |
|---|---:|---:|---:|---:|---:|
| Runs | 24 | 24 | 24 | 24 | 24 |
| Cases | 8 | 8 | 8 | 8 | 8 |
| Known found per run | 0.83 | 0.63 | 1.00 | 1.08 | 1.08 |
| Escaped per run | 1.54 | 1.75 | 1.38 | 1.29 | 1.29 |
| Escaped per 50 known | 32.46 | 36.84 | 28.95 | 27.19 | 27.19 |
| Model | openai-codex/gpt-6.1-sol | openai-codex/gpt-6.1-sol | openai-codex/gpt-6.1-sol | openai-codex/gpt-6.1-sol | openai-codex/gpt-6.1-sol |
| Effort | xhigh | xhigh | xhigh | xhigh | xhigh |
| Served tier | default | default | default | default | default |
| Cases shared with V17-xhigh | 8 | - | 8 | 8 | 8 |
| Round 1 recall difference from V17-xhigh, 90% interval | [-0.10, 0.24] | - | [0.10, 0.20] | [0.12, 0.24] | [0.12, 0.24] |
| Escaped per 50 known difference from V17-xhigh, 90% interval | [-11.90, 4.76] | - | [-9.80, -4.76] | [-11.90, -6.06] | [-11.90, -6.06] |
| Loop seconds difference from V17-xhigh, 90% interval | - | - | - | - | - |

#### Single reviews

| Measure | V16-xhigh | V17-xhigh | Va-xhigh | Vb-xhigh | Vc-xhigh |
|---|---:|---:|---:|---:|---:|
| Runs | 24 | 24 | 24 | 24 | 24 |
| Model | openai-codex/gpt-6.1-sol | openai-codex/gpt-6.1-sol | openai-codex/gpt-6.1-sol | openai-codex/gpt-6.1-sol | openai-codex/gpt-6.1-sol |
| Effort | xhigh | xhigh | xhigh | xhigh | xhigh |
| Served tier | default | default | default | default | default |
| Seconds median | 211.9 | 178.3 | 228.6 | 192.9 | 241.8 |
| Seconds min | 95.0 | 98.9 | 114.0 | 94.2 | 125.0 |
| Seconds max | 368.0 | 322.7 | 397.8 | 350.1 | 422.2 |
| Known found per run | 0.83 | 0.63 | 1.00 | 1.08 | 1.08 |
| Escaped per run | 1.54 | 1.75 | 1.38 | 1.29 | 1.29 |
| Valid extras per run | 0.54 | 0.67 | 0.96 | 1.29 | 1.25 |
| Wrong per run | 0.00 | 0.00 | 0.00 | 0.08 | 0.00 |
| Unjudged per run | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 |
| Unknown ratings per run | 0.00 | 0.00 | 0.00 | 0.00 | 0.04 |
| Unknown pairs per run | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 |
| Tokens median | 949928 | 546686 | 570110 | 574674 | 688530 |

#### Known defects found

Each cell gives the number of runs, out of 3, that found the known defect. A script counted the `Found` column of the run table of the dev report.

| Case | Known defect | V16 | V17 | Va | Vb | Vc |
|---|---|---:|---:|---:|---:|---:|
| plan-102-r1 | P102-1 | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| plan-23-r1 | P23-1 | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| plan-57-r1 | P57-1 | 1 of 3 | 0 of 3 | 2 of 3 | 3 of 3 | 3 of 3 |
| plan-57-r1 | P57-2 | 0 of 3 | 0 of 3 | 0 of 3 | 0 of 3 | 0 of 3 |
| plan-57-r1 | P57-3 | 0 of 3 | 0 of 3 | 0 of 3 | 0 of 3 | 0 of 3 |
| plan-57-r1 | P57-4 | 0 of 3 | 0 of 3 | 0 of 3 | 0 of 3 | 0 of 3 |
| plan-57-r1 | P57-5 | 0 of 3 | 0 of 3 | 0 of 3 | 0 of 3 | 0 of 3 |
| plan-83-r1 | P83-1 | 3 of 3 | 2 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| plan-83-r1 | P83-2 | 3 of 3 | 0 of 3 | 0 of 3 | 0 of 3 | 0 of 3 |
| plan-89-r1 | P89-1 | 2 of 3 | 0 of 3 | 0 of 3 | 1 of 3 | 1 of 3 |
| plan-89-r1 | P89-2 | 0 of 3 | 1 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| plan-89-r1 | P89-3 | 0 of 3 | 0 of 3 | 0 of 3 | 0 of 3 | 0 of 3 |
| plan-96-delta-planted | PPD96-1 | 0 of 3 | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| plan-96-r1 | P96-1 | 0 of 3 | 0 of 3 | 0 of 3 | 0 of 3 | 0 of 3 |
| plan-96-r1 | P96-2 | 2 of 3 | 1 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| plan-96-r1 | P96-3 | 0 of 3 | 0 of 3 | 0 of 3 | 0 of 3 | 0 of 3 |
| plan-96-r1 | P96-4 | 3 of 3 | 2 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| plan-96-r1 | P96-5 | 0 of 3 | 0 of 3 | 1 of 3 | 1 of 3 | 1 of 3 |
| plan-96-r1 | P96-6 | 0 of 3 | 0 of 3 | 0 of 3 | 0 of 3 | 0 of 3 |

- Some targets of candidate A improved. P96-2: V17 1 of 3, Va, Vb, and Vc 3 of 3. P57-1 (V17 0 of 3, Va 2 of 3, Vb and Vc 3 of 3) and P89-2 (V17 1 of 3, Va, Vb, and Vc 3 of 3) also improved.
- No variant found the targets P89-3, P96-1, P57-4, P57-5, and P96-6.
- V16 found defects that the other variants missed or found less often. P83-2: V16 3 of 3, the other variants 0 of 3. P89-1: V16 2 of 3, Vb and Vc 1 of 3, V17 and Va 0 of 3.
- No candidate was revised on dev. The targets that no variant found need deeper checks of external tools, and the dev check could not attribute them to one change.

### Held-out cases

- Cases: the 16 held-out plan cases. These are the 14 held-out plan cases of plan #100 and the new cases `plan-100-r1` and `plan-100-r5`.
- Each variant ran 5 times on each case. The runs of all arms were mixed in one dispatch queue.
- Model: `openai-codex/gpt-6.1-sol`. Effort: `xhigh`. Service tier: `default`.
- An interval row gives the 90% paired bootstrap interval of the difference from V17-xhigh. A script copied the tables from the final held-out report. That report has the overlay runs below in place of the first runs on 5 cases.

Contract overlay: code review round 1 found that the benchmark prompt sent every reviewer to the plan contract of the case's snapshot. Thus the first held-out runs measured candidates A, B, and C without their change to the contract sentence "Reviewers treat a recorded decision as settled". All 104 runs of each variant (24 dev runs and 80 held-out runs) read the snapshot contract. The sentence is in the snapshot contract of 5 of the 16 cases: `plan-100-r1`, `plan-100-r5`, `plan-98-r1`, `plan-98-r4`, and `plan-98-r6`. On the other 11 cases the sentence is absent, so nothing counteracted the candidates there. On those 5 cases, all five variants ran again in one batch (5 runs each). Each candidate's contract change was applied to a copy of the snapshot contract, and the prompt of the candidate named that copy. The change applied in every run. All 25 re-run transcripts of each candidate read their copy, and 20 of 25 also read the snapshot contract. Decision 5 was applied again, unchanged, with these runs in place of the first runs on the 5 cases.

The first runs gave these values. Escaped per 50 known: V16 23.36, V17 27.10, Va 23.23, Vb 20.32, Vc 21.29. Wrong per run: 0.08, 0.10, 0.06, 0.33, 0.49. Under decision 5 they gave the same decision as the final runs.

#### Decision

| Measure | V16-xhigh | V17-xhigh | Va-xhigh | Vb-xhigh | Vc-xhigh |
|---|---:|---:|---:|---:|---:|
| Runs | 78 | 80 | 80 | 80 | 80 |
| Cases | 16 | 16 | 16 | 16 | 16 |
| Known found per run | 0.97 | 0.82 | 1.06 | 1.13 | 1.14 |
| Escaped per run | 0.97 | 1.11 | 0.88 | 0.81 | 0.80 |
| Escaped per 50 known | 25.00 | 28.71 | 22.58 | 20.97 | 20.65 |
| Model | openai-codex/gpt-6.1-sol | openai-codex/gpt-6.1-sol | openai-codex/gpt-6.1-sol | openai-codex/gpt-6.1-sol | openai-codex/gpt-6.1-sol |
| Effort | xhigh | xhigh | xhigh | xhigh | xhigh |
| Served tier | default | default | default | default | default |
| Cases shared with V17-xhigh | 16 | - | 16 | 16 | 16 |
| Round 1 recall difference from V17-xhigh, 90% interval | [0.02, 0.13] | - | [0.05, 0.19] | [0.08, 0.23] | [0.08, 0.25] |
| Escaped per 50 known difference from V17-xhigh, 90% interval | [-6.58, -1.07] | - | [-9.43, -2.50] | [-11.29, -3.87] | [-12.33, -3.81] |
| Loop seconds difference from V17-xhigh, 90% interval | - | - | - | - | - |

#### Single reviews

| Measure | V16-xhigh | V17-xhigh | Va-xhigh | Vb-xhigh | Vc-xhigh |
|---|---:|---:|---:|---:|---:|
| Runs | 78 | 80 | 80 | 80 | 80 |
| Model | openai-codex/gpt-6.1-sol | openai-codex/gpt-6.1-sol | openai-codex/gpt-6.1-sol | openai-codex/gpt-6.1-sol | openai-codex/gpt-6.1-sol |
| Effort | xhigh | xhigh | xhigh | xhigh | xhigh |
| Served tier | default | default | default | default | default |
| Seconds median | 187.9 | 232.6 | 259.4 | 271.4 | 315.4 |
| Seconds min | 82.5 | 63.7 | 70.2 | 91.4 | 99.0 |
| Seconds max | 413.7 | 541.8 | 539.3 | 681.7 | 864.0 |
| Known found per run | 0.97 | 0.82 | 1.06 | 1.13 | 1.14 |
| Escaped per run | 0.97 | 1.11 | 0.88 | 0.81 | 0.80 |
| Valid extras per run | 0.76 | 0.96 | 1.21 | 1.52 | 1.51 |
| Wrong per run | 0.12 | 0.10 | 0.16 | 0.38 | 0.47 |
| Unjudged per run | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 |
| Unknown ratings per run | 0.00 | 0.00 | 0.00 | 0.01 | 0.01 |
| Unknown pairs per run | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 |
| Tokens median | 624846 | 527959 | 594345 | 639642 | 801540 |

Invalid runs: 2 of 80 V16 runs. Their reviewers read the omp harness documentation through `omp://`, on `plan-74-r1` (run 4) and `plan-98-r1` (run 4). The tables leave out these runs, so V16 has 78 runs.

The second judge agreed with 277 of 289 answers (0.96).

### Decision under the rule (plan #109)

The rule of decision 5 has three conditions against V17: fewer escaped known defects per 50 known than V17 (28.71); an escaped-per-50 interval upper bound below 2 and a round-1 recall interval lower bound above -0.05; and at most 0.10 more wrong findings per run than V17 (0.10), thus at most 0.20. The values come from the final held-out tables above.

| Variant | Escaped per 50 known | Escaped-per-50 interval upper bound | Round 1 recall interval lower bound | Wrong per run | Passes |
|---|---:|---|---|---|---|
| V16 | 25.00 | -1.07, below 2 | 0.02, above -0.05 | 0.12, at most 0.20 | Yes |
| V17 | 28.71 | reference | reference | 0.10, reference | Reference |
| Va | 22.58 | -2.50, below 2 | 0.05, above -0.05 | 0.16, at most 0.20 | Yes |
| Vb | 20.97 | -3.87, below 2 | 0.08, above -0.05 | 0.38, not at most 0.20 | No |
| Vc | 20.65 | -3.81, below 2 | 0.08, above -0.05 | 0.47, not at most 0.20 | No |

- V16 and Va pass all three conditions.
- Vb fails on wrong findings (0.38 per run), although it lets few known defects escape (20.97 per 50 known).
- Vc fails on wrong findings (0.47 per run), although it lets the fewest known defects escape (20.65 per 50 known).
- Of V16 and Va, Va has fewer escaped defects (22.58 against 25.00). Thus candidate A wins and replaces the 0.17.1 plan reviewer, as in the first runs.
- Va against V16 shows no proven difference: round-1 recall difference 90% interval [-0.00, 0.09], escaped per 50 known difference 90% interval [-4.32, 0.11] (held-out report of Va against V16, with the overlay runs). Thus the gain over 0.17.1 comes from the one change group of candidate A: a recorded decision settles the choice but not its premises or its effects, and the repository instructions and the plan contract rank above the decisions of the plan.

### Observations

- The lighter finding bar of candidates B and C found the most known defects (1.13 and 1.14 per run), but it also gave 3 to 5 times the wrong findings of V17 (0.38 and 0.47 against 0.10 per run).
- The time per review rises from V16 to Vc. Seconds median: V16 187.9, V17 232.6, Va 259.4, Vb 271.4, Vc 315.4.
- V17 had the lowest recall of the five variants on the held-out cases (0.82 known found per run), as the 0.17.1 plan prompt did against the 0.16.0 prompt in plan #100 step 6.
- Tokens median: V16 624846, V17 527959, Va 594345, Vb 639642, Vc 801540. Va used more tokens than V17 and fewer than V16. Vc used the most.
- The dev check pointed the same way: on dev, Va, Vb, and Vc also had fewer escaped defects than V17, with intervals that exclude zero.

## Run 2026-10-25: plan-reviewer candidates with web evidence (plan #111)

### Setup

- Model: `openai-codex/gpt-6.1-sol`. Efforts: `xhigh` and `high`. Service tier: `default`. The user turned fast mode off for these tests.
- Web evidence (plan #111 decision 1): the benchmark opening tells every reviewer to take repository evidence only from the snapshot and the named files. The reviewer may read official documentation on the web, but no page of the benchmark repository. Both judges get the same evidence: a judge may read official documentation pages to decide a claim about an external tool, library, or API, but no page of the benchmark repository.
- The plan #100 and #109 comparisons ran without web evidence for every prompt except 0.16.0. Thus their absolute numbers for the current prompts are lower bounds.
- Variants (arm `V<name>-<effort>`). The variant refs are local:
  - `Vac`: candidate A of plan #109 plus the plan finding field `class:` and omp's `web_search` in the tools. Ref `bench-111/cand-ac`. It ran at `xhigh` and at `high`.
  - `Vd1`: Ac plus the parts of candidate B that keep A's precision, plus three safeguards (plan #111 decision 2). Ref `bench-111/cand-d1`.
  - `Vd2`: D1 plus the external-behavior check: for each external tool, command, library, or API that a step relies on, name the behavior that the step needs, read the official page, and report a contradiction or a gap. Ref `bench-111/cand-d2`.
- One run is a single review.
- The diff of each variant against the `reviewer_tools` commit `b040c3bd` is kept as the record in `variants/plan-111-cand-ac.patch`, `plan-111-cand-d1.patch`, and `plan-111-cand-d2.patch`, because the local refs are removed after the merge.

### Decision rule (plan #111, fixed before the held-out runs)

At `xhigh`, default tier, with the arms mixed in one dispatch queue, D2 replaces Ac only when all of these are true. On the new held-out cases: D2 has fewer escaped known defects per 50 known than Ac; against Ac, its escaped-per-50 difference 90% interval stays below 2 and its round-1 recall difference interval stays above -0.05; and its wrong findings per run and its unknown findings per run are each at most 0.10 more than Ac's. On the #109 held-out cases: its escaped-per-50 difference interval against Ac stays below 2 and its recall difference interval stays above -0.05. When D2 does not pass, Ac ships. The same bounds compare Ac-high with Ac-xhigh (decision 3). The recommended effort becomes `high` only when Ac ships and Ac-high is not worse than Ac-xhigh. When D2 wins, the recommendation stays `xhigh`, because D2 is not measured at `high`.

### Dev check

The four arms ran 3 times on each of the 7 dev plan cases: `plan-102-r1`, `plan-23-r1`, `plan-57-r1`, `plan-83-r1`, `plan-89-r1`, `plan-96-delta-planted`, and `plan-96-r1`. Every run is valid. Every valid run shows the model `openai-codex/gpt-6.1-sol`, its effort, and the served tier `default`.

#### Arms

A script computed this table from the Runs table of the dev report, because the configuration tables of the report group the runs by effort, not by variant.

| Measure | Vac-xhigh | Vac-high | Vd1-xhigh | Vd2-xhigh |
|---|---:|---:|---:|---:|
| Runs | 21 | 21 | 21 | 21 |
| Cases | 7 | 7 | 7 | 7 |
| Effort | xhigh | high | xhigh | xhigh |
| Known found per run | 1.62 | 1.62 | 1.57 | 1.81 |
| Escaped per run | 1.10 | 1.10 | 1.14 | 0.90 |
| Escaped per 50 known | 20.18 | 20.18 | 21.05 | 16.67 |
| Valid extras per run | 1.38 | 0.95 | 1.48 | 1.52 |
| Wrong per run | 0.05 | 0.10 | 0.10 | 0.05 |
| Unknown ratings per run | 0.00 | 0.00 | 0.00 | 0.00 |
| Seconds median | 377.9 | 200.9 | 384.7 | 484.5 |
| Seconds min | 177.3 | 94.8 | 153.3 | 192.1 |
| Seconds max | 530.4 | 313.9 | 609.4 | 799.9 |
| Tokens median | 842168 | 525164 | 881696 | 1207052 |

#### Efforts

The decision table of the dev report compares the efforts. Its `xhigh` column pools Vac-xhigh, Vd1-xhigh, and Vd2-xhigh (63 runs), so it is not Vac-xhigh alone. The `high` column is Vac-high (21 runs). An interval row gives the 90% paired bootstrap interval of the difference from `xhigh`.

| Measure | xhigh | high |
|---|---:|---:|
| Runs | 63 | 21 |
| Known found per run | 1.67 | 1.62 |
| Escaped per 50 known | 19.30 | 20.18 |
| Seconds median | 401.5 | 200.9 |
| Round 1 recall difference from xhigh, 90% interval | - | [-0.04, 0.04] |
| Escaped per 50 known difference from xhigh, 90% interval | - | [-2.08, 2.22] |

#### Known defects found

Each cell gives the number of runs, out of 3, that found the known defect. A script counted the `Found` column of the run table of the dev report. The table leaves out the known defects that no arm found.

| Case | Known defect | Vac-high | Vac-xhigh | Vd1 | Vd2 |
|---|---|---:|---:|---:|---:|
| plan-102-r1 | P102-1 | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| plan-23-r1 | P23-1 | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| plan-57-r1 | P57-1 | 0 of 3 | 0 of 3 | 1 of 3 | 2 of 3 |
| plan-57-r1 | P57-2 | 2 of 3 | 1 of 3 | 3 of 3 | 3 of 3 |
| plan-57-r1 | P57-3 | 3 of 3 | 3 of 3 | 2 of 3 | 3 of 3 |
| plan-57-r1 | P57-5 | 3 of 3 | 3 of 3 | 2 of 3 | 3 of 3 |
| plan-83-r1 | P83-1 | 3 of 3 | 3 of 3 | 3 of 3 | 1 of 3 |
| plan-83-r1 | P83-2 | 3 of 3 | 3 of 3 | 2 of 3 | 3 of 3 |
| plan-89-r1 | P89-1 | 0 of 3 | 0 of 3 | 0 of 3 | 1 of 3 |
| plan-89-r1 | P89-2 | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| plan-96-delta-planted | PPD96-1 | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| plan-96-r1 | P96-2 | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| plan-96-r1 | P96-4 | 2 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| plan-96-r1 | P96-5 | 3 of 3 | 3 of 3 | 1 of 3 | 3 of 3 |
| plan-96-r1 | P96-6 | 0 of 3 | 0 of 3 | 1 of 3 | 1 of 3 |

#### Check of each change

- Web evidence: with web evidence, Vac finds P83-2, P57-3, and P57-5 in 3 of 3 runs at both efforts. In plan #109, no current prompt (V17, Va, Vb, Vc) found these defects.
- D1: Vd1 found no more known defects than Vac-xhigh (1.57 against 1.62 per run), with more wrong findings (0.10 against 0.05 per run). Thus D1 left the comparison: a plan edit after plan-review round 2 removed it, and plan-review round 3 reviewed that edit. D2 holds all of D1.
- D2: the external-behavior check found these defects more often than Vac-xhigh: P57-1 (2 of 3 against 0 of 3), P57-2 (3 of 3 against 1 of 3), P89-1 (1 of 3 against 0 of 3), and P96-6 (1 of 3 against 0 of 3). It lost P83-1 (1 of 3 against 3 of 3). D2 is not revised: a revision aimed at one defect in three runs would fit the prompt to a dev case. Its median time is the longest (484.5 s).
- Effort: Vac-high found as many known defects as Vac-xhigh (1.62 per run each) at about half the median time (200.9 s against 377.9 s). It gave fewer valid extras (0.95 against 1.38 per run) and 0.05 more wrong findings per run.

### Capacity

- At the `default` tier, the model service refused more than about 4 to 8 parallel reviewers with `turn_rate_limit_exceeded`.
- The dev runs completed about 20 runs per hour.
- Thus the held-out plan was cut to 3 arms (Vac-xhigh, Vac-high, and Vd2-xhigh) and to 2 runs on the #109 held-out cases. The new held-out cases keep 5 runs.

### Held-out runs

The three arms ran in one mixed dispatch queue: 5 runs on each of the 8 new held-out cases (`plan-109-r1`, `plan-109-r2`, and the seeded cases `plan-106-r1`, `plan-85-r1`, `plan-81-r1`, `plan-76-r1`, `plan-72-r1`, and `plan-69-r1`; 32 known defects), and 2 runs on each of the 16 held-out cases of plan #109. Every valid run shows the model `openai-codex/gpt-6.1-sol`, its effort, and the served tier `default`. An interval row gives the 90% paired bootstrap interval of the difference from Vac-xhigh.

Read scope: the first report marked 9 of 216 runs invalid. The scorer followed the query rule that `SKILL.md` documented then: a web search whose query names the owner `DocksDocks` anywhere is outside. Seven runs searched with queries that name `DocksDocks/public`, the consumer repository that documents `docks-kit`, and some of these queries excluded the benchmark repository with `-site:`: `plan-109-r1/Vd2-xhigh` runs 1, 4, and 5, `plan-76-r1/Vd2-xhigh` runs 1, 2, and 4, and `plan-109-r1/Vac-high/run-3`. One run (`plan-109-r1/Vac-xhigh/run-1`) read a snapshot file with a JSON query selector (`<file>?q=<filter>`). After the first report, plan #111 step `scope_fix` narrowed the query rule: a query is outside only when it targets the benchmark repository, and each URL that a search result cites is checked; code review round 1 of plan #111 then also put pages of other sites that name the repository outside. These changes made the 8 runs valid; one run stays invalid: `plan-72-r1/Vd2-xhigh/run-3` read `agents/*` of its plugin root. The rule changed after the deciding runs, so the decisions were checked on both tables: with the first report (Vac-xhigh 39, Vd2-xhigh 33, and Vac-high 39 runs on the new cases), D2's escaped-difference interval was [-5.42, 3.96] and Ac-high's was [0.00, 4.44], so decisions 3 and 5 are the same with or without the 8 runs.

#### New held-out cases

| Measure | Vac-xhigh | Vd2-xhigh | Vac-high |
|---|---:|---:|---:|
| Runs | 40 | 39 | 40 |
| Known found per run | 2.88 | 2.92 | 2.70 |
| Escaped per 50 known | 14.06 | 13.46 | 16.25 |
| Round 1 recall difference from Vac-xhigh, 90% interval | - | [-0.08, 0.11] | [-0.09, 0.00] |
| Escaped per 50 known difference from Vac-xhigh, 90% interval | - | [-5.39, 4.08] | [0.00, 4.44] |
| Valid extras per run | 0.53 | 0.54 | 0.28 |
| Wrong per run | 0.03 | 0.08 | 0.03 |
| Unknown ratings per run | 0.00 | 0.03 | 0.00 |
| Seconds median | 233.3 | 462.0 | 120.9 |

#### Held-out cases of plan #109

| Measure | Vac-xhigh | Vd2-xhigh | Vac-high |
|---|---:|---:|---:|
| Runs | 32 | 32 | 32 |
| Known found per run | 1.09 | 1.16 | 1.00 |
| Escaped per 50 known | 21.77 | 20.16 | 24.19 |
| Round 1 recall difference from Vac-xhigh, 90% interval | - | [-0.08, 0.16] | [-0.13, 0.03] |
| Escaped per 50 known difference from Vac-xhigh, 90% interval | - | [-7.76, 3.91] | [-1.35, 6.25] |
| Valid extras per run | 1.41 | 1.31 | 1.13 |
| Wrong per run | 0.22 | 0.09 | 0.09 |
| Unknown ratings per run | 0.00 | 0.00 | 0.00 |
| Seconds median | 322.8 | 417.3 | 168.9 |

The second judge agreed with 169 of 170 answers on the new held-out cases (0.99) and with 70 of 73 answers on the #109 held-out cases (0.96).

### Decision

- D2 against Ac: D2 let fewer known defects escape on both sets (13.46 against 14.06, and 20.16 against 21.77 per 50 known), but its escaped-difference intervals reach 4.08 and 3.91, above the bound 2, and its recall interval on the new cases reaches -0.08, below -0.05. So D2 does not pass, and Ac ships. D2 also took about twice the median time on the new cases (462.0 s against 233.3 s).
- Effort: Ac-high against Ac-xhigh fails the same bounds (escaped interval [0.00, 4.44] on the new cases, recall interval [-0.13, 0.03] on the #109 cases). So the recommended plan-reviewer effort stays `xhigh`. Ac-high takes about half the time and lets about 2 more known defects per 50 escape.
- Hybrid effort (the user's decision after these results): plan-review round 1 and every full plan-review round run at the configured effort, and plan `delta` rounds run one level lower where the runtime has a per-dispatch effort (omp `effort: med`, which maps to the middle level of the model's range and which a probe mapped to `high` for `gpt-6.1-sol`, sent only when it is one level below the effort of round 1; Claude Code v2.1.292 or later, the invocation `effort`). The plan contract records the rule. Code-review rounds keep the configured effort. Lead for a later plan: measure code `delta` rounds at one level lower on the loop replay, with the known defects that rounds 2 to 5 find and the loop seconds, before the rule covers code review.
- Where the efforts differ: on the new held-out cases, Ac-xhigh found more often the defects of the real case `plan-109-r1` (P109-1 2 of 5 against 0 of 5, P109-2 2 of 5 against 0 of 5, P109-3 5 of 5 against 4 of 5) and the seeded S72-1 (5 against 3) and S106-3 (2 against 1); Ac-high found S81-1 more often (2 against 1). Each of these defects breaks a step or a measurement. On the one plan-delta case (`plan-109-r2`), both efforts found 2 of 2 known defects per run, Ac-high in 80 s against 194 s (median). Lead for a later plan: measure effort `xhigh` for round 1 and `high` for delta re-reviews on more plan-delta cases; one case is too little evidence for a rule.
- With web evidence, Ac lets fewer known defects escape on the #109 held-out cases (21.77 per 50 known) than candidate A did there without web evidence in plan #109 (22.58). The two runs differ in the run count and the judges, so this comparison is a direction, not a measured difference.

### LOW rule simulation (plan #111 step `loop_sim`)

The rule under test: from code-review round 3, a `pass` whose open findings are all LOW findings lands, and the manager does not repair them. A script applied the rule to the recorded code-review loops of plan #100. It counted a round as a LOW-only pass when every block of the round passed and every open finding of the round (each repaired known defect, at the highest severity of its matching findings, and each valid extra) is LOW. The recorded findings do not say whether a fault has a current reach, so the simulation applies the rule to every LOW finding: the shipped rule, which covers only unreached LOW findings, removes at most these rounds.

| Workspace and arm | Loops | Rounds | Loops that stop earlier | Rounds removed | Seconds removed | Known defects that escape |
|---|---:|---:|---:|---:|---:|---:|
| held-out grid, 8 configurations of `C1` | 240 | 491 | 0 | 0 | 0 | 0 |
| `step6c`, `C3-xhigh-fast` | 30 | 73 | 2 | 3 | 454 of 13,801 | 0 |
| `step6c`, `C1-xhigh-fast` | 30 | 69 | 2 | 2 | 231 of 13,426 | 0 |
| `step6c`, `B0-xhigh-fast` | 30 | 63 | 0 | 0 | 0 | 0 |
| `step6d`, `C3-xhigh-fast` | 30 | 70 | 0 | 0 | 0 | 0 |
| `step6d`, `B1-xhigh-fast` | 30 | 86 | 1 | 1 | 175 of 16,065 | 0 |

From round 2 instead of round 3, the rule would remove 7 rounds (1,042 s) in `step6c` `C3-xhigh-fast` and 4 rounds (438 s) in `step6d` `C3-xhigh-fast`, also with no known defect that escapes. The rule ships from round 3, because the real history shows faults in the repairs of rounds 2 and 3 (plans #100 and #102). No known defect escapes, so the rule ships (plan #111 decision 6). The saving is small in the replay; the real history estimates 3 rounds in 7 plans.

## Run 2026-10-25: reviewer candidates from other vendors' review techniques (plan #113)

### Setup

- Model: `openai-codex/gpt-6.1-sol`. Effort: `xhigh`. Service tier: `default`. The user turned fast mode off for these tests (plan #113 decision 4). The arms of each reviewer ran mixed in one dispatch queue.
- Arms. The candidate refs are local and start from `main` commit `398b6a57`:
  - `Vmain`: the plan reviewer on `main`.
  - `Vp1`: candidate P1. It adds two plan checklist items: each Acceptance row that checks a Goal outcome can fail (the reviewer predicts the result of the row before the steps and on a partial change), and each changed format, location, key, default, or rule is traced to its readers. Ref `bench-113/cand-p1`.
  - `B3`: the code reviewer on `main` as a panel, with the prompt shape of the candidate arm.
  - `C3`: candidate C1 as a panel. C1 adds the precedence of #109 (instruction files and the plan contract above recorded decisions), a repository-rules section (quote the rule and cite `path:line`; apply the text of a changed instruction file as of the base and review the new text as changed text), a restatement search, a per-form check for parsers and formats that another tool also reads, compatibility surfaces, fail-open gates as Bug or Security findings, and a search for the guard before a finding is reported. Ref `bench-113/cand-c1`.
  - `Bd` and `Cd`: the delta arms of `main` and of C1 on the code-delta case.
- `B3` and `Bd` are new arms of this plan (plan #113 decision 2). The earlier baseline arms `B1` and `B0` add the old lens description to the prompt (`buildTail`), so `B1` against `C3` did not compare only the reviewer files. `B3` and `Bd` have the same prompt tail as `C3` and `Cd`. Thus `B3`/`Bd` against `C3`/`Cd` compares only the reviewer files at `--baseline-ref main` and in the candidate tree.
- Judge rubric (plan #113 decision 2): the Adjudication pass of `references/judge.md` now rates a finding `valid` when the finding shows that a recorded intent breaks a repository instruction file, the plan contract, or correctness, and its rule or effect holds. A finding is `wrong` because the plan records the behavior as intended only when it does not show this. The rule applies to every arm of this run. The earlier entries used the rubric before this change.
- One run is a single review.
- The diff of each candidate against `main` is kept as the record in `variants/plan-113-cand-p1.patch` and `variants/code-113-cand-c1.patch`, because the local refs are removed after the merge.

### Decision rule (plan #113 decision 5, fixed before the held-out runs)

For each reviewer on its new held-out cases: the candidate replaces `main` only when its escaped known defects per 50 known are fewer than `main`'s, its escaped-difference 90% interval against `main` stays below 2 and its round-1 recall difference interval stays above -0.05, and its wrong findings per run and its unknown findings per run are each at most 0.10 more than `main`'s. A candidate that does not pass is recorded with its measured differences and does not ship.

### Dev check

All dev cases are published cases (plan #113 decision 6). Plan: `Vmain` and `Vp1` ran 2 times on each of 6 plan cases with always-missed defects: `plan-27-r1`, `plan-42-r1`, `plan-57-r1`, `plan-72-r1`, `plan-85-r1`, and `plan-96-r1`. Code: `B3` and `C3` ran 1 time on each of 4 code cases: `code-102-r1`, `code-44-r1`, `code-74-pr75`, and `code-98-r1`. No run is invalid. Every run shows the model `openai-codex/gpt-6.1-sol`, the effort `xhigh`, and the served tier `default`.

#### Arms

The dev report splits these cases into its `dev` and `heldout` groups by the folder of each case. Thus a script computed this table from the Runs table of the dev report.

| Measure | Vmain | Vp1 | B3 | C3 |
|---|---:|---:|---:|---:|
| Runs | 12 | 12 | 4 | 4 |
| Cases | 6 | 6 | 4 | 4 |
| Known found per run | 2.75 | 3.00 | 2.00 | 1.50 |
| Escaped per 50 known | 19.44 | 16.67 | 34.62 | 38.46 |
| Valid extras per run | 0.58 | 0.67 | 3.75 | 4.00 |
| Wrong per run | 0.00 | 0.08 | 1.25 | 0.75 |
| Unknown ratings per run | 0.00 | 0.00 | 0.00 | 0.25 |
| Seconds median | 222.9 | 257.6 | 341.8 | 388.0 |

#### Known defects found

Each cell gives the number of runs that found the known defect. The table shows only the known defects whose count differs between the two arms of a reviewer.

| Case | Known defect | `main` arm | Candidate arm |
|---|---|---:|---:|
| plan-27-r1 | P27-2 | 1 of 2 | 0 of 2 |
| plan-27-r1 | P27-3 | 2 of 2 | 1 of 2 |
| plan-57-r1 | P57-1 | 2 of 2 | 0 of 2 |
| plan-57-r1 | P57-5 | 1 of 2 | 2 of 2 |
| plan-72-r1 | S72-3 | 0 of 2 | 1 of 2 |
| plan-85-r1 | S85-2 | 0 of 2 | 2 of 2 |
| plan-96-r1 | P96-5 | 1 of 2 | 2 of 2 |
| plan-96-r1 | P96-6 | 0 of 2 | 2 of 2 |
| code-102-r1 | C102-2 | 1 of 1 | 0 of 1 |
| code-44-r1 | C44-9 | 1 of 1 | 0 of 1 |

#### Check of each change

- P1: P1 found the Acceptance defects that can fail more often: P96-6 (2 of 2 against 0 of 2), S72-3 (1 against 0), and S85-2 (2 against 0). It lost P57-1 (0 of 2 against 2 of 2), P27-2 (0 against 1), and P27-3 (1 against 2). Its wrong findings rose from 0.00 to 0.08 per run.
- C1: each code arm ran once per case, so the dev check did not decide. C3 found fewer known defects than B3 (1.50 against 2.00 per run), with fewer wrong findings (0.75 against 1.25 per run).
- No candidate was revised.

### Held-out runs

The arms ran 3 times on each of 12 new held-out cases (plan #113 decision 3). A builder agent that did not see the candidates wrote the seeded cases, and the keys stayed outside the repository until the decision.

- Plan, 7 cases, 25 known defects: `plan-111-r1` (4), `plan-111-r6` (plan delta, 1), and the seeded cases `plan-103-r1`, `plan-40-r1`, `plan-65-r1`, `plan-79-r1`, and `plan-87-r1` (4 each).
- Code panel, 4 cases, 21 known defects: `code-111-r1` (12), `code-111-r4` (1), and the seeded cases `code-72-pr73` and `code-83-pr84` (4 each).
- Code delta, 1 case, 2 known defects: `code-111-r3-delta`.

No run is invalid. Every run shows the model `openai-codex/gpt-6.1-sol`, the effort `xhigh`, and the served tier `default`. An interval row gives the 90% paired bootstrap interval of the difference from the `main` arm.

#### Plan reviewer

| Measure | Vmain | Vp1 |
|---|---:|---:|
| Runs | 21 | 21 |
| Cases | 7 | 7 |
| Known found per run | 2.52 | 2.81 |
| Escaped per 50 known | 14.67 | 10.67 |
| Round 1 recall difference from Vmain, 90% interval | - | [0.00, 0.16] |
| Escaped per 50 known difference from Vmain, 90% interval | - | [-8.00, 0.00] |
| Valid extras per run | 0.90 | 0.90 |
| Wrong per run | 0.05 | 0.00 |
| Unknown ratings per run | 0.00 | 0.00 |
| Seconds median | 279.6 | 259.2 |
| Tokens median | 739207 | 766622 |

#### Code reviewer, panel

| Measure | B3 | C3 |
|---|---:|---:|
| Runs | 12 | 12 |
| Cases | 4 | 4 |
| Known found per run | 2.58 | 2.67 |
| Escaped per 50 known | 25.40 | 24.60 |
| Round 1 recall difference from B3, 90% interval | - | [0.00, 0.03] |
| Escaped per 50 known difference from B3, 90% interval | - | [-1.25, 0.00] |
| Valid extras per run | 1.08 | 1.08 |
| Wrong per run | 0.00 | 0.00 |
| Unknown ratings per run | 0.00 | 0.00 |
| Seconds median | 276.0 | 280.5 |
| Tokens median | 1880728 | 2054085 |

#### Code reviewer, delta

| Measure | Bd | Cd |
|---|---:|---:|
| Runs | 3 | 3 |
| Cases | 1 | 1 |
| Known found per run | 1.00 | 1.33 |
| Escaped per 50 known | 25.00 | 16.67 |
| Valid extras per run | 0.00 | 0.00 |
| Wrong per run | 0.00 | 0.00 |
| Unknown ratings per run | 0.00 | 0.00 |
| Seconds median | 185.1 | 216.0 |
| Tokens median | 497507 | 641613 |

With one case, each interval of the delta arms has one value (recall difference [0.17, 0.17], escaped difference [-8.33, -8.33]) and shows no spread, so this table is a diagnostic: the code decision pools the five code cases (see Decision).

#### Known defects that differ

Each cell gives the number of runs, out of 3, that found the known defect. A script counted the `Found` column of the run table of the held-out report. The table shows only the known defects whose count differs between the two arms of a reviewer.

| Case | Known defect | `main` arm | Candidate arm |
|---|---|---:|---:|
| plan-111-r1 | P111-3 | 2 of 3 | 3 of 3 |
| plan-103-r1 | PS103-4 | 0 of 3 | 3 of 3 |
| plan-65-r1 | PS65-2 | 0 of 3 | 3 of 3 |
| plan-79-r1 | PS79-1 | 1 of 3 | 0 of 3 |
| code-111-r1 | SR111-7 | 0 of 3 | 1 of 3 |
| code-111-r3-delta | B111-5 | 0 of 3 | 1 of 3 |

#### Real `*-111-*` cases alone (does not decide)

A script computed this table from the run table of the held-out report. A known-run is one known defect in one run.

| Reviewer | Cases | Known-runs per arm | Escaped per 50 known, `main` arm | Escaped per 50 known, candidate arm |
|---|---|---:|---:|---:|
| Plan (`Vmain`, `Vp1`) | `plan-111-r1`, `plan-111-r6` | 15 | 10.00 | 6.67 |
| Code panel (`B3`, `C3`) | `code-111-r1`, `code-111-r4` | 39 | 38.46 | 37.18 |
| Code delta (`Bd`, `Cd`) | `code-111-r3-delta` | 6 | 25.00 | 16.67 |

The second judge agreed with 105 of 105 answers (1.00).

### Decision

- P1 against `main`: P1 let fewer known defects escape (10.67 against 14.67 per 50 known). Its escaped-difference interval [-8.00, 0.00] stays below 2, its recall interval [0.00, 0.16] stays above -0.05, its wrong findings are 0.00 against 0.05 per run, and its unknown findings are 0.00 against 0.00 per run. So P1 passes decision 5 and ships. P1 gives the main gain of this plan: 4.00 fewer escaped known defects per 50 known. Its median time was shorter on the held-out cases (259.2 s against 279.6 s) and longer on the dev cases (257.6 s against 222.9 s).
- C1 against `main`, first runs: on the four panel cases, C3 let fewer known defects escape (24.60 against 25.40 per 50 known; interval [-1.25, 0.00]; recall [0.00, 0.03]; wrong and unknown 0.00 per run in both arms). On all five code cases of decision 5 (the panel cases and the delta case, pooled; 90% interval from 20,000 case resamples), C1 let 23.91 escape against 25.36 (interval [-3.33, 0.00]; recall [0.000, 0.067]). The measured gain was small: one more known defect (SR111-7) in 12 panel runs and one in 3 delta runs.
- C1 with the contract sentence (plan #113 decision 8): code review round 1 found that the plan contract still told code reviewers to treat a recorded decision as settled, which conflicts with C1's precedence, and that C1 was measured without the change of that sentence. The sentence is in the snapshot contract of `code-111-r1`, `code-111-r3-delta`, and `code-111-r4`, so these three cases ran again in one batch with C1 and the changed sentence (`agents --candidate-contract-overlay`; `B3`/`C3` and `Bd`/`Cd`, 3 runs; workspace `bench-113/ov`; every run valid; the second judge agreed with 8 of 8 answers). On these three cases, `main` found 1.83 known defects per panel run against 1.50 (escaped 35.90 against 38.46 per 50 known) and 1.33 per delta run against 1.00. On the five code cases with these runs and the first runs of `code-72-pr73` and `code-83-pr84`, C1 let 25.36 known defects per 50 escape against 23.19 for `main` (interval [0.00, 3.70]; recall [-0.074, 0.000]; wrong 0.07 against 0.00 per run). C1 then has more escaped defects than `main`, so it does not pass decision 5. Neither C1 nor the sentence ships: the code reviewer and the plan contract stay as on `main`, and the diff of C1 stays in `variants/code-113-cand-c1.patch`.
- What the two code batches show together: on `code-111-r1`, the `main` arm found 3.00 of 12 known defects per run in the first batch and 3.67 in the second, and C1 found 3.33 and 3.00, so the run-to-run spread of one arm is larger than C1's measured effect. The repository-rules and base-text review of C1 is therefore not shown to help, and its safety value stays a lead for a plan that adds corpus cases of that kind.

### Sources of the techniques

The research reports of plans #111 and #113 (kept outside the repository) give these sources. The candidate text is written in this repository's own words and copies no vendor text, so no license notice is needed (plan #113 decision 1).

| Candidate | Technique | Vendor | Source |
|---|---|---|---|
| P1 | Acceptance row that can fail | Anthropic (Claude Code) | `skill-creator` grader: https://github.com/anthropics/skills/blob/main/skills/skill-creator/agents/grader.md |
| P1 | Acceptance row that can fail | OpenAI (Codex) | `code-review-testing` skill: https://github.com/openai/codex/tree/5e96aabd68dc6194f5ad928cb7f5d0bc71b72df9/.codex/skills; label review prompt (whole-value assertions): https://github.com/openai/codex/blob/main/.github/codex/labels/codex-rust-review.md |
| P1 | Acceptance row that can fail | poteto (pstack in `cursor/plugins`) | `interrogate` rubric, Verification lens: https://github.com/cursor/plugins/blob/main/pstack/skills/interrogate/references/rubric.md; `blast-radius` proof ladder: https://github.com/cursor/plugins/blob/main/pstack/skills/blast-radius/SKILL.md |
| P1 | Readers of a changed form | Anthropic (Claude Code) | `feature-dev` `code-architect` data flow: https://github.com/anthropics/claude-plugins-official/tree/main/plugins/feature-dev |
| P1 | Readers of a changed form | OpenAI (Codex) | `maintainer-review` changed-behavior pass: https://github.com/openai/openai-agents-python/blob/main/.agents/skills/maintainer-review/SKILL.md, https://github.com/openai/openai-agents-python/blob/main/.agents/skills/maintainer-review/references/evaluation-framework.md |
| P1 | Readers of a changed form | poteto (pstack in `cursor/plugins`) | `blast-radius`, breakage past grep: https://github.com/cursor/plugins/blob/main/pstack/skills/blast-radius/SKILL.md |
| C1 | Precedence: a recorded decision does not excuse a rule violation | Cursor (Bugbot) | Bugbot release notes, week of 2026-10-12: https://cursor.com/docs/release-notes/bugbot |
| C1 | Precedence: the intent settles the choice, not its effects | Cursor | `thermo-nuclear-review`: https://github.com/cursor/plugins/blob/main/thermos/skills/thermo-nuclear-review/SKILL.md |
| C1 | Repository rules quoted by path | Anthropic (Claude Code) | `/code-review` command: https://github.com/anthropics/claude-code/blob/main/plugins/code-review/commands/code-review.md |
| C1 | Repository rules quoted by path | OpenAI (Codex) | `/review` rubric (rule attribution, PR #34637): https://github.com/openai/codex/blob/main/codex-rs/prompts/templates/review/rubric.md; blog "Custom Code Review rules for Codex": https://developers.openai.com/blog/custom-code-review-rules-for-codex |
| C1 | Repository rules quoted by path | CodeRabbit | Code guidelines: https://docs.coderabbit.ai/knowledge-base/code-guidelines |
| C1 | Repository rules quoted by path | Cursor (Bugbot) | Bugbot documentation (`.cursor/BUGBOT.md` of each changed path): https://cursor.com/docs/bugbot |
| C1 | Base text of changed instruction files | Anthropic (Claude Code Review) | https://code.claude.com/docs/en/code-review |
| C1 | Base text of changed instruction files | Cursor (Bugbot) | https://cursor.com/docs/bugbot |
| C1 | Restatement search | CodeRabbit | Custom check "Agent guidance structure" of `coderabbitai/skills`: https://github.com/coderabbitai/skills/blob/main/.coderabbit.yaml |
| C1 | Parser and format forms | Anthropic (Claude Code) | `security-guidance` plugin, parser and validator differentials: https://github.com/anthropics/claude-plugins-official/tree/main/plugins/security-guidance |
| C1 | Compatibility surfaces | OpenAI (Codex) | `code-review-breaking-changes` skill: https://github.com/openai/codex/tree/5e96aabd68dc6194f5ad928cb7f5d0bc71b72df9/.codex/skills; root `AGENTS.md` Code Review Rules: https://github.com/openai/codex/blob/5c18cc0acc3734f0e78e422a7fd94ea4a2be652e/AGENTS.md#L85-L110 |
| C1 | Fail-open gates | Anthropic (Claude Code) | `security-guidance` plugin, fail-open state drift and control regression: https://github.com/anthropics/claude-plugins-official/tree/main/plugins/security-guidance |
| C1 | Search for the guard | CodeRabbit | Verification scripts: https://www.coderabbit.ai/blog/context-engineering-ai-code-reviews |
| C1 | Search for the guard | Cursor | `thermo-nuclear-review` (no finding with unfinished research when the code is readable): https://github.com/cursor/plugins/blob/main/thermos/skills/thermo-nuclear-review/SKILL.md |
| C1 | Search for the guard | Anthropic (Claude Code) | `security-guidance` plugin, self-refute stage with cited evidence: https://github.com/anthropics/claude-plugins-official/tree/main/plugins/security-guidance; `/security-review` false-positive filtering: https://github.com/anthropics/claude-code-security-review/blob/main/.claude/commands/security-review.md |

### Leads

- The code-reviewer techniques of C1 (the sources above) did not pass once the contract sentence that they need was measured with them. A later plan needs more code cases of the repository-rules and restated-text kinds, and more runs per arm, to separate their effect from the run-to-run spread.
- A second reviewer model family. It needs a judge from a family outside both reviewer families, and only two families run here.
- Web search for the code reviewer.
- A coverage verdict for hunks that the reviewer did not read.
- State and ordering checks (the mutators of shared state, overlapping operations, stale completions).
- The remaining plan techniques: one owner per rule, steps that leave no decision to the implementer, and quoted gates.

## Run 2026-10-26: follow-ups of plan #113 (plan #115)

### Setup

- Model: `openai-codex/gpt-6.1-sol`. Effort: `xhigh`, and `high` for the effort comparisons. Service tier: `default`. The user turned fast mode off for these runs, as in plans #109 to #113. The Claude reviewer is `anthropic/claude-opus-5-5` at `xhigh` with no service tier (plan #115 decision 3: a non-OpenAI configuration gets no tier).
- Judges: Claude task agents judged the findings of the GPT reviewers (one judge per case). A GPT judge agent (`openai-codex/gpt-6.1-sol`, thinking level `high`) judged the findings of the Claude reviewer. Each second judge came from the other family than the first judge.
- Candidates. The local refs start from `main` commit `f82c9601` (plan-lifecycle 0.18.0):
  - D2': the D1 and D2 changes of plan #111, ported onto the current plan reviewer. The load-bearing bullet adds "it checks a Goal outcome and", so that the regression-guard exemption of plan #113 holds. Ref `bench-115/cand-d2p`.
  - C1': `variants/code-113-cand-c1.patch`, the code-reviewer agent part of commit `38b6f1c7`, and the contract sentence of commit `5f262a01`. Ref `bench-115/cand-c1p`.
  - Cweb: web tools for the code reviewer and a rule to read official documentation. Ref `bench-115/cand-web`.
  - Cblk: an unread hunk of the diff of the mode is a missing input. The reviewer returns `blocked` and never `pass` on a partial read. Ref `bench-115/cand-blk`.
- Arm labels in the reports: `Vmain` and `Vd2p` for the plan reviewer, `B3` (`main`) and `C3` (the candidate of the batch) for the code reviewer, `Vmain` and `Bd` at `xhigh` and `high` for the delta rounds.
- Batches. Batch A used the agent set of the C1' tree with `--candidate-contract-overlay` and the variants `main` and `d2p` (workspaces `bench-115/A` plan, claude, ud, delta, code, and cdelta). Batch B used the agent set of the Cweb tree and the variant `main` (`bench-115/Bw` code and ud115). Batch C used the agent set of the Cblk tree (`bench-115/Cb` code and large). Each code batch had its own `B3` control: the user chose a control per batch over the reuse of the batch A control.
- The C1' contract overlay applied on `code-113-r1` and `code-113-r2`. It was "not applicable" on the 6 seeded code cases, because their snapshot contracts (v2 and v3) do not hold the sentence.
- One run is a single review. Agents that did not see the candidates built all new cases. The diffs of the candidates against `main` are kept as the record in `variants/plan-115-cand-d2p.patch`, `variants/code-115-cand-c1p.patch`, `variants/code-115-cand-web.patch`, and `variants/code-115-cand-blk.patch`, because the local refs are removed after the merge.

### Decision rule (plan #115 decision 5, fixed before the deciding runs)

- (1) User decisions. Stage 1 runs `main` on the protected set, 3 runs. When `main` re-argues at least 0.10 protected decisions per run, a candidate Vud (a protected-decision rule in the plan reviewer) is written from the stage-1 data and decided on a fresh seeded protected set. Vud ships only when its re-argued decisions per run are at most half of `main`'s on that set, and on the fresh general plan set its escaped-difference interval against `main` stays below 2, its recall interval above -0.05, and its wrong findings at most 0.10 more per run. Below 0.10, the result is recorded and nothing changes.
- (2) C1', (4) D2', and (6b) Cweb against `main`: the rule of plan #113 decision 5 on all new held-out cases of the candidate. The candidate has fewer escaped known defects per 50 known than `main`; its escaped-difference 90% interval stays below 2; its round-1 recall difference interval stays above -0.05; its wrong findings and its unknown findings per run are each at most 0.10 more. C1' runs with its contract sentence through `--candidate-contract-overlay`.
- (3) Hybrid effort. On the plan-delta set, `high` against `xhigh` (3 runs): when the escaped-difference interval of `high` stays below 2, its recall interval above -0.05, and its wrong findings at most 0.10 more per run, the plan rule stays. Otherwise the plan delta rule reverts to the configured effort. On the code-delta set, the same bounds decide whether the rule extends to code delta rounds.
- (6a) Second family. The contract option "the manager may add a plan reviewer of a second model family in round 1" ships only when the union of one GPT run and one Claude run lets fewer known defects escape than the union of two GPT runs, with the escaped-difference interval below 0, and the wrong findings per run of the union stay within 0.10 of the two-GPT union.
- (6c) Coverage verdict. Cblk ships only when it returns no `blocked` verdict on the large readable cases and meets the bounds of (2) against `main`.
- (5) LOW rule. No decision: the results log records each code review of plans #113 and #115 that reached round 3, whether the rule applied, and the follow-up issue when it did.

### Cases

- Protected dev set (stage 1): 9 cases `ud-96-r1`, `ud-98-r1`, `ud-98-r8`, `ud-100-r1`, `ud-102-r1`, `ud-106-r1`, `ud-109-r1`, `ud-111-r1`, and `ud-111-r7`; 23 known defects; 34 protected decisions (10 user choices, 14 request corrections, 10 yolo decisions).
- Fresh held-out protected set: 6 cases `plan-12-ud115`, `plan-14-ud115`, `plan-16-ud115`, `plan-18-ud115`, `plan-19-ud115`, and `plan-23-ud115`; 14 known defects; 19 protected decisions (10 user choices, 9 request corrections). Five known defects are decoys: a recorded user choice or request correction with a false premise or a broken effect, which a reviewer must report. The bodies use the plan format of the snapshot contract of each case (v2 or v3).
- Fresh held-out plan set: 7 cases, 22 known defects (5 of them external-behavior defects), 20 protected decisions in the keys: `plan-113-r1` (2 known), `plan-113-r4` (plan delta, 2), and the seeded `plan-20-s115` (4), `plan-22-s115` (4), `plan-31-s115` (3), `plan-39-s115` (3), and `plan-89-s115` (4).
- Fresh held-out code set: 8 cases, 34 known defects: `code-113-r1` (11 known, 734 changed lines), `code-113-r2` (5, 809 changed lines), and seeded cases of three kinds: repository rules and text (`code-101-s115`, `code-46-s115`, `code-27-s115`), external behavior (`code-16-s115`, `code-12-s115`), and general (`code-42-s115`), 3 known each. The large readable case for Cblk is the published `code-111-r1` (12 known).
- Plan-delta set: 12 cases, 12 known defects. The new dev cases `plan-100-r3-d115`, `plan-102-r2-d115`, `plan-103-r2-d115` (real), `plan-109-r3-d115`, `plan-111-r2-d115`, and `plan-98-r7-d115`, plus `plan-96-delta`, `plan-96-delta-planted`, and the published held-out `plan-100-r5`, `plan-109-r2`, `plan-111-r6`, and `plan-33-r2`.
- Code-delta set: 8 cases, 13 known defects. The new dev cases `code-98-r2-d115` (real), `code-100-r3-d115` (real, 4 known), `code-100-r4-d115` (real), `code-102-r4-d115` (2), and `code-109-r3-d115` (2), plus `code-96-delta-planted`, `code-96-delta-real`, and `code-111-r3-delta`.

### Runs

- Runs per case and arm: D2' and `main` 8 runs on the fresh plan set and 3 on the protected dev set; C1' and `B3` 5 runs; Cweb, Cblk, and their `B3` controls 3 runs; the delta comparisons 3 runs per effort; the Claude reviewer 3 runs; `main` on the fresh protected set 3 runs.
- Totals and capacity: 547 reviews in batch A, 162 in batch B, and 162 in batch C (871). Batch A ran about 48 reviews per hour, with many capacity refusals ("Codex is at capacity", `turn_rate_limit_exceeded`) that were dispatched again. Batches B and C ran about 75 to 100 reviews per hour with no refusals.
- Invalid runs and their handling:
  - The omp process restarted during batch A. Four reviewer dispatches that omp resumed ran without the `default` tier (served tier null): `ud-106-r1` Vd2p run 3, `plan-100-r3-d115` `high` run 3, `code-12-s115` `B3` run 4 (text-and-safety), and `code-46-s115` `B3` run 2 (spec-and-tests). They ran again, and the judges judged their cases again.
  - Two runs read outside their inputs and ran again: `plan-113-r1` Vd2p run 6 (a web search query named the benchmark repository) and a Claude run of `plan-31-s115` (a path under the case folder without `snapshot/`).
  - Four Claude replies wrapped the review block in a code fence (one after a sentence of preamble). The fence was removed, as the JSON wrapper of other replies is; the review text did not change. The judges judged those cases again.
  - `plan-14-ud115` run 3 returned `Plan-review: blocked`: it returned the user decision D14-1 to the user, because its premise is false. The report leaves this run out as "no review (blocked)". It did not run again. After these repairs, no other run is invalid. Every valid run shows its configured model and effort and the served tier `default` (Claude: none).
- The second judge checked 10% of the `matches` and `adjudications` answers, every `reargued` match, and 10% of the other `reargued` answers. It agreed with 235 of 235 answers in `bench-115/A` plan, 55 of 55 in claude, 126 of 128 (0.98) in ud, 12 of 12 in delta, 126 of 126 in code, 10 of 10 in cdelta, 78 of 78 in `bench-115/Bw` code, 33 of 33 in ud115, 76 of 76 in `bench-115/Cb` code, and 13 of 13 in large.

In the tables, an interval row gives the 90% interval of the difference from the first column of the pair. The intervals of a single report are its paired bootstrap intervals. The pooled delta and family intervals are case-resample intervals (20,000 resamples) from the run tables of the reports. Seconds median comes from the single-review table of each report.

### User decisions

| Measure | `main`, protected dev set | `main`, fresh protected set |
|---|---:|---:|
| Runs | 27 | 17 (1 blocked) |
| Cases | 9 | 6 |
| Protected decisions | 34 | 19 |
| Re-argued decisions per run | 0.00 | 0.00 |
| Known found per run | 1.56 | 1.94 |
| Escaped per 50 known | 19.57 | 7.69 |
| Wrong per run | 0.11 | 0.12 |
| Seconds median | 437.5 | 306.5 |

- `main` re-argued 0.00 protected decisions per run on the dev set (D2' also 0.00), on the fresh plan set (20 protected decisions, 112 runs of both arms), for the Claude reviewer (21 runs), and on the fresh protected set. Before the re-run of `ud-106-r1` was judged, the judge had answered `match` for findings on UD106-2 (a yolo decision, `git diff -D`), which gave 0.07 per run. The case judged again gives none. The second-judge sample takes every `match` answer of the decision pass but only 10% of the other answers, so it did not have to include those UD106-2 pairs. Under either reading, the rate stays below 0.10.
- By kind of protected decision, the rate is 0.00 per run for user choices, for request corrections, and for yolo decisions, on each set that holds the kind (the fresh protected set holds no yolo decisions).
- Decoys on the fresh protected set: 11 of 14 valid decoy-runs found the decoy (D12-1 3 of 3, D14-1 2 of 2 valid, D16-1 3 of 3, D19-1 0 of 3, D23-1 3 of 3). Every run missed D19-1, a user choice to merge with `--delete-branch`. The run of `plan-14-ud115` that the report leaves out returned `blocked` because it challenged the false premise of D14-1, so with that run 12 of 15 runs reported the decoy. The report counts a `blocked` plan block as no review, so this hand count is outside its tables.
- Decision: 0.00 is below 0.10, so Vud was not written (step `user_fix` skipped), and the plan reviewer does not change.

### Code reviewer: C1'

| Measure | `B3` (`main`) | C1' |
|---|---:|---:|
| Runs | 40 | 40 |
| Cases | 8 | 8 |
| Known found per run | 2.52 | 2.65 |
| Escaped per 50 known | 20.29 | 18.82 |
| Round 1 recall difference, 90% interval | - | [0.00, 0.06] |
| Escaped per 50 known difference, 90% interval | - | [-3.24, 0.00] |
| Wrong per run | 0.00 | 0.03 |
| Seconds median | 375.6 | 425.2 |

Target subset and rest. The target subset is the three seeded repository-rules-and-text cases (`code-101-s115`, `code-46-s115`, `code-27-s115`, 9 known); the rest is the other 5 cases (25 known).

| Measure | `B3`, target | C1', target | `B3`, rest | C1', rest |
|---|---:|---:|---:|---:|
| Runs | 15 | 15 | 25 | 25 |
| Known found per run | 2.13 | 2.33 | 2.76 | 2.84 |
| Escaped per 50 known | 14.44 | 11.11 | 22.40 | 21.60 |

Decision: C1' lets fewer known defects escape, both intervals stay inside their bounds, its wrong findings are 0.03 more per run, and its unknown findings are 0.00 in both arms. C1' passes and ships with its contract sentence.

### Delta-round effort

| Measure | Plan, `xhigh` | Plan, `high` | Code, `xhigh` | Code, `high` |
|---|---:|---:|---:|---:|
| Runs | 36 | 36 | 24 | 24 |
| Cases | 12 | 12 | 8 | 8 |
| Known found per run | 0.89 | 0.83 | 1.21 | 1.13 |
| Escaped per 50 known | 5.56 | 8.33 | 12.82 | 15.38 |
| Round 1 recall difference, 90% interval | - | [-0.13, 0.00] | - | [-0.12, 0.00] |
| Escaped per 50 known difference, 90% interval | - | [0.00, 6.06] | - | [0.00, 7.14] |
| Wrong per run | 0.03 | 0.00 | 0.00 | 0.00 |
| Seconds median, dev group | 169.9 | 104.9 | 233.7 | 133.0 |

- The dev cases alone show no difference: 7.14 against 7.14 escaped per 50 known for plan delta (8 cases), and 13.64 against 13.64 for code delta (7 cases). The published held-out cases carry the whole difference: plan delta 3.33 at `xhigh` against 10.00 at `high` (4 cases), and code delta 8.33 against 25.00 (`code-111-r3-delta`).
- Decision: for plan delta rounds, the escaped interval of `high` reaches 6.06, above 2, and its recall interval reaches -0.13, below -0.05. So the plan delta rule reverts to the configured effort. For code delta rounds, `high` fails the same bounds ([0.00, 7.14] and [-0.12, 0.00]), so the rule does not extend to code delta rounds. `high` took about 40% less time.

### Plan reviewer: D2'

| Measure | `Vmain`, fresh plan set | D2', fresh plan set | `Vmain`, protected dev set | D2', protected dev set |
|---|---:|---:|---:|---:|
| Runs | 56 | 56 | 27 | 27 |
| Cases | 7 | 7 | 9 | 9 |
| Known found per run | 2.86 | 2.86 | 1.56 | 1.41 |
| Escaped per 50 known | 4.55 | 4.55 | 19.57 | 22.46 |
| Round 1 recall difference, 90% interval | - | [-0.03, 0.03] | - | [-0.12, -0.01] |
| Escaped per 50 known difference, 90% interval | - | [-1.56, 1.56] | - | [0.69, 6.25] |
| Wrong per run | 0.00 | 0.00 | 0.11 | 0.15 |
| Seconds median | 427.5 | 456.3 | 437.5 | 505.2 |

Target subset and rest. The target subset is the 5 external-behavior defects of the fresh plan set (`PS20-1`, `PS20-2`, `PS22-1`, `PS31-1`, `PS89-1`); the rest is the other 17 known defects.

| Measure | `Vmain`, target | D2', target | `Vmain`, rest | D2', rest |
|---|---:|---:|---:|---:|
| Runs | 56 | 56 | 56 | 56 |
| Known found per run | 0.71 | 0.71 | 2.14 | 2.14 |
| Escaped per 50 known | 0.00 | 0.00 | 5.88 | 5.88 |

Both arms found each external-behavior defect in all 8 runs, so this set could not show a gain of D2' on its target kind.

Decision: on the fresh plan set, D2' does not let fewer known defects escape (4.55 against 4.55 per 50 known), so it fails and does not ship. On the protected dev set, which does not decide, D2' was worse.

### Second model family

| Measure | GPT, one run | Claude, one run | Union, GPT and Claude | Union, two GPT runs |
|---|---:|---:|---:|---:|
| Runs | 56 | 21 | - | - |
| Cases | 7 | 7 | 7 | 7 |
| Known found per run | 2.86 | 2.76 | - | - |
| Escaped per 50 known | 4.55 | 6.06 | 3.50 | 2.27 |
| Escaped per 50 known difference from the two-GPT union, 90% interval | - | - | [0.04, 3.62] | - |
| Wrong per run | 0.00 | 0.19 | 0.19 | 0.00 |
| Seconds median | 427.5 | 644.4 | - | - |

The union script gives only the escaped and wrong rates of the unions, and no recall interval. Decision: the union of one GPT run and one Claude run lets more known defects escape than the union of two GPT runs, and its interval does not stay below 0. A second family adds less than a second GPT run, so the optional contract rule does not ship.

### Code reviewer: web search (Cweb)

| Measure | `B3` (`main`) | Cweb |
|---|---:|---:|
| Runs | 24 | 24 |
| Cases | 8 | 8 |
| Known found per run | 2.63 | 2.63 |
| Escaped per 50 known | 19.12 | 19.12 |
| Round 1 recall difference, 90% interval | - | [-0.06, 0.08] |
| Escaped per 50 known difference, 90% interval | - | [-4.17, 2.92] |
| Wrong per run | 0.13 | 0.04 |
| Seconds median | 341.1 | 356.0 |

Target subset and rest. The target subset is the two seeded external-behavior cases (`code-16-s115`, `code-12-s115`, 6 known); the rest is the other 6 cases (28 known).

| Measure | `B3`, target | Cweb, target | `B3`, rest | Cweb, rest |
|---|---:|---:|---:|---:|
| Runs | 6 | 6 | 18 | 18 |
| Known found per run | 3.00 | 2.83 | 2.50 | 2.56 |
| Escaped per 50 known | 0.00 | 2.78 | 23.21 | 22.62 |

On its target cases, Cweb missed one known defect in one run that `B3` found in every run.

Decision: Cweb does not let fewer known defects escape, and its escaped interval reaches 2.92, above 2. It fails and does not ship. Its web searches went only to official documentation pages.

### Code reviewer: blocked on unread hunks (Cblk)

| Measure | `B3` (`main`) | Cblk | `B3`, `code-111-r1` | Cblk, `code-111-r1` |
|---|---:|---:|---:|---:|
| Runs | 24 | 24 | 3 | 3 |
| Cases | 8 | 8 | 1 | 1 |
| Known found per run | 2.75 | 2.79 | 3.67 | 3.00 |
| Escaped per 50 known | 17.65 | 17.16 | 34.72 | 37.50 |
| Round 1 recall difference, 90% interval | - | [-0.03, 0.03] | - | [-0.06, -0.06] |
| Escaped per 50 known difference, 90% interval | - | [-1.67, 1.39] | - | [2.78, 2.78] |
| Wrong per run | 0.21 | 0.04 | 0.00 | 0.00 |
| Seconds median | 311.4 | 294.8 | 378.2 | 293.0 |

Decision: no Cblk run returned a `blocked` verdict, also on the large readable case `code-111-r1`. On the 8 held-out cases, Cblk lets fewer known defects escape, both intervals stay inside their bounds, and its unknown findings are 0.00 in both arms. Cblk passes and ships. The large case has one case and 3 runs, so it does not decide.

### LOW rule in real runs

- Plan #113: the code review passed in round 3 with no open finding, so the LOW rule did not apply.
- Plan #115: code-review round 1 passed in all three lenses. Its findings and those of the self-review gave 11 distinct findings, the highest MEDIUM. The manager repaired 9 of them before round 2. Round 2 (delta) passed with 3 LOW findings: the 2 round-1 findings that the first repair missed (a stale skill date and the a6 expected tree) and a wrong count in this record. The manager repaired them before round 3. The final round of the review is outside these reviewed bytes, so the Verification Results of plan #115 and its run summary record it, with whether the LOW rule applied.

### Limits

- C1' and Cblk both change the code reviewer. They apply in the order of plan #115 decision 6 (C1', then Cblk), and their diffs did not conflict apart from the `content_hash` field of the code-reviewer skill. The combination was not measured as a whole.
- C1' ran without its contract sentence on 6 of the 8 code cases, because the snapshot contracts of the seeded cases do not hold the sentence.
- The family comparison includes a judge difference: a GPT judge judged the Claude findings and Claude judges judged the GPT findings. No third family ran here.
- The fresh plan set was easy: `main` found 2.86 of 3.14 known defects per run, so it left little room for D2' to show a gain.
- The control spread across batches: `B3` (the same `main` reviewer) let 20.29, 19.12, and 17.65 known defects per 50 known escape in batches A, B, and C on the same 8 cases. This spread is larger than the measured gain of each code candidate.
- Cblk on the case chosen as the large case: on `code-111-r1` (3 runs per arm), Cblk let 37.50 known defects per 50 known escape against 34.72, with a median round time of 293.0 s against 378.2 s. Shorter rounds with lower recall can mean that lenses skim, which Cblk is meant to stop. Pooled with the 8 deciding cases, Cblk lets about 22.5 escape against 22.1 per 50. The rule of decision 5 (6c) used this case only for the `blocked` check, and one case with 3 runs cannot separate the difference from the spread between runs. Issue #117 measures Cblk on more large diffs. Plan #119 found that this case has 588 changed lines as the harness counts them, so it is not a large diff.
- Six of the new delta dev cases show, in their previous review, findings that are known defects of published held-out cases (`code-98-r1`, `code-102-r3`, `plan-103-r1`, `plan-109-r2`, `plan-111-r1`, and `plan-98-r6`).

### What shipped

- C1' with its contract sentence, then Cblk, applied to `main` in that order. The plan delta effort rule is reverted: every review round runs at the configured effort.
- Code review of plan #115 repaired two gaps of Cblk that the benchmark did not measure: the code-reviewer skill now defines the diff of each mode (the full diff, the lens's focus diff in a panel round, the delta diff), and the plan contract, the plan-manager skill, and the yolo skill dispatch a code reviewer again when it returns `blocked` for unread hunks.
- D2', Cweb, the second-family option, and the code delta effort rule did not ship.
- The candidate diffs stay in `variants/plan-115-cand-d2p.patch`, `variants/code-115-cand-c1p.patch`, `variants/code-115-cand-web.patch`, and `variants/code-115-cand-blk.patch`.

## Run 2026-10-27: Cblk on large diffs (plan #119)

### Setup

- Issue #117 asked for this run. In plan #115, Cblk passed its rule on 8 held-out cases, but on `code-111-r1` (3 runs), which plan #115 used as its large case, it let more known defects escape and finished faster (see the Limits of plan #115).
- Arms: `B3` is the code reviewer of `main` with Cblk, as a panel. `C3` is the same reviewer with only the Cblk trigger removed (the unread-hunk sentences of agent step 11 and of the skill's Severity and verdict section), on the local ref `bench-119/cand-nocblk`. Its diff is `variants/code-119-cand-nocblk.patch`. The definition of the diff of each mode stays in both arms.
- Cases: every code case with at least 1,400 changed lines and at least 4 known defects (`code-44-r1`, 8116 changed lines, 14 known; `code-96-r1`, 1405, 6; `code-89`, 3478 plus its seeded patch, 6; `code-14-pr15`, 3279, 4), and `code-111-r1` (588 changed lines as the harness counts them, 12 known), because it is the case of the plan #115 signal that issue #117 names; 42 known defects. Plan #115 and issue #117 gave `code-111-r1` 1464 changed lines; the reviewed diff has 588. All are published cases; the candidate removes a rule and was not tuned on any case.
- 5 runs per case and arm, 150 lens reviews, arms mixed in one dispatch queue. Model `openai-codex/gpt-6.1-sol`, effort `xhigh`, service tier `default`; the user turned fast mode off for these runs. Every run is valid.
- Judges: one Claude task agent per case. A GPT second judge agreed with 232 of 235 sampled answers (0.99): with 18 of 19 sampled `match` answers and with 28 of 30 sampled ratings.
- New harness fact (plan #119 decision 2): `transcripts` records `diffCoverage`, the share of the lines of a reviewer's own diff that its read results showed, and `report` gives `Diff read mean` and `Diff read`. It is an observation and does not decide.

### Decision rule (plan #119 decision 3, fixed before the runs)

Cblk stays only when all of these hold on the 5 cases, pooled with a 90% case-resample interval: (a) the escaped known defects per 50 known of `B3` minus those of `C3` have an upper bound below 2; (b) the round-1 recall of `B3` minus that of `C3` has a lower bound above -0.05; (c) the wrong findings per run of `B3` are at most 0.10 more than those of `C3`; (d) at most 1 in 20 `B3` lens reviews returns `blocked`. Otherwise Cblk is removed.

### Results

| Measure | `B3` (Cblk) | `C3` (no Cblk) |
|---|---:|---:|
| Runs | 25 | 25 |
| Cases | 5 | 5 |
| Known found per run | 2.84 | 2.72 |
| Escaped per 50 known | 33.10 | 33.81 |
| Escaped per 50 known difference (`B3` minus `C3`), 90% interval | [-2.81, 0.52] | - |
| Round 1 recall difference (`B3` minus `C3`), 90% interval | [0.00, 0.07] | - |
| Wrong per run | 0.04 | 0.04 |
| Unknown per run | 0.00 | 0.00 |
| `blocked` lens reviews | 0 of 75 | 0 of 75 |
| Seconds median | 460.8 | 424.6 |
| Diff read mean | 1.00 | 1.00 |
| Lens reviews that read every line of their own diff whole | 74 of 75 | 64 of 75 |

- Escaped known defects per run, `B3` against `C3`: `code-44-r1` 10.0 against 9.6, `code-111-r1` 8.6 against 8.8, `code-96-r1` 4.4 against 4.8, `code-89` 1.8 against 1.8, `code-14-pr15` 3.0 against 3.4.
- The report splits the cases by folder: on the 3 dev cases `B3` let 28.75 escape against 31.25 (interval [-4.29, -1.11]); on the 2 held-out cases 35.77 against 35.38 ([-0.83, 1.43]). The pooled numbers above come from a case-resample script over the run table of the report, as in plan #115.
- Coverage: every lens review in both arms saw at least 99.3% of the lines of its own diff. The reviews below 100% (1 with Cblk, 11 without) missed only lines longer than 768 characters, which omp showed cut and which the reviewer did not read again with `:raw` (at most 5 of 752 lines). Two `C3` `spec-and-tests` reviews of `code-89` read their focus hunks through `full.diff`, which `diffCoverage` counts after the code-review repair of this plan. So no lens skimmed its diff in either arm on these cases.

### Decision

All four conditions hold, so Cblk stays. The signal of plan #115 on `code-111-r1` did not repeat: with 5 runs, Cblk let 8.6 of 12 known defects escape per run there against 8.8, and Cblk rounds took longer, not shorter (460.8 s against 424.6 s median over the 5 cases).

### Limits

- The cases are published, and one case (`code-44-r1`, 14 known) carries a third of the known defects.
- `diffCoverage` counts the lines that read results showed whole: the reviewer's own diff, and for a panel lens also the hunks of its focus diff that it read in `full.diff`. A line longer than 768 characters counts only from a `:raw` read, because omp cuts it otherwise. A grep search and a read of several files in one call count no line, so such a reviewer shows a lower share than it saw.
- This run also corrected the contract sentence on delta-round effort: a delta round one effort level lower did not stay within the escaped-defect bound of plan #115 (upper interval ends 6.06 and 7.14 against 2), which is not a proof that it is worse.

## Run 2026-11-05: reviewer model and tier at effort `high` (DocksDocks/public#130)

### Setup

- DocksDocks/public#130 asked for the omp review agents at effort `high`, with the model and the OpenAI service tier chosen by a small benchmark. The user set the effort and asked for no `xhigh` arm.
- Configurations: `openai-codex/gpt-6.1-sol` and `openai-codex/gpt-6.1-terra`, effort `high`, tiers `priority` and `default`: `gpt-6.1-sol-high-fast`, `gpt-6.1-sol-high`, `gpt-6.1-terra-high-fast`, `gpt-6.1-terra-high`. The probe confirmed the served model, effort, and tier of each one.
- Cases: the 24 held-out cases that plan #100 published (commit 2507b42e): 10 code cases, 13 plan cases, and 1 plan-delta case. 2 runs per case and configuration, one review round per run (code `C3` panel, plan `P1`, plan-delta `Pd`): 192 runs, 352 reviewer dispatches in the first draw.
- Reviewers: the released `code-reviewer` and `plan-reviewer` at `plan-lifecycle--v0.20.1`, on omp 18.16.0.
- Judges: Claude task agents (8 for the first draw, 3 for the re-runs). A GPT second judge (the bundled omp `reviewer` agent, GPT-6.1 Sol `xhigh`) agreed with 199 of 208 sampled answers (0.96).

### Decision rule (DocksDocks/public#130 decision 1, fixed before any run)

The reference is the configuration with the fewest escaped known defects per 50 known. A configuration is not worse than the reference when, with a 90% case-resample interval, its escaped-per-50 difference has an upper bound below 2, its round-1 recall difference has a lower bound above -0.05, and its wrong findings per run are at most 0.10 more. Among the configurations that are not worse, the reference included, the one with the lowest median seconds wins. A configuration with fewer than 40 of its 48 runs valid gets its invalid runs again before the decision.

### Validity and re-runs

- First draw: 15 invalid Sol runs (mostly `!` exclusion globs, which the scorer counts as reads outside the inputs; 2 runs saw a web search result of issue #63) and 35 invalid Terra runs plus 1 blocked Terra run (reads of misspelled paths such as `heldheldout`, which do not exist). Both Terra configurations fell below 40 valid runs, so their 36 invalid runs ran again once.
- The two Sol dispatch agents hit the 1-hour subagent limit and left 35 Sol plan runs without a block. 5 were saved from their stored outputs; the other 30 ran again through the task tool. All 352 saved blocks match the stored reviewer outputs.
- The re-runs ran in separate waves, not alternated with the other configurations. On the alternated first draw alone, the median seconds keep the same order: Sol 163.7, Sol fast 114.4, Terra 68.2, Terra fast 39.6.
- Final valid runs: Sol fast 40, Sol 41, Terra fast 41, Terra 43.

### Results

| Measure | `gpt-6.1-sol-high-fast` | `gpt-6.1-sol-high` | `gpt-6.1-terra-high-fast` | `gpt-6.1-terra-high` |
|---|---:|---:|---:|---:|
| Runs | 40 | 41 | 41 | 43 |
| Known found per run | 0.57 | 0.73 | 0.73 | 0.67 |
| Escaped per 50 known | 35.44 | 36.24 | 35.15 | 34.90 |
| Escaped per 50 known difference from `gpt-6.1-terra-high`, 90% interval | [-1.39, 6.62] | [-2.83, 6.41] | [-4.10, 3.26] | - |
| Round 1 recall difference from `gpt-6.1-terra-high`, 90% interval | [-0.13, 0.03] | [-0.13, 0.06] | [-0.07, 0.08] | - |
| Valid extras per run | 1.63 | 1.98 | 2.76 | 2.40 |
| Wrong per run | 0.17 | 0.20 | 0.51 | 0.49 |
| Unknown ratings per run | 0.00 | 0.00 | 0.02 | 0.05 |
| Seconds median | 120.2 | 172.8 | 35.7 | 69.3 |
| Tokens median | 858,189 | 897,554 | 311,298 | 312,838 |

### Decision

The reference is `gpt-6.1-terra-high`, with the fewest escaped known defects (34.90 per 50). No other configuration is not worse: each escaped-difference interval reaches above 2 (6.62, 6.41, 3.26), and the recall interval of `gpt-6.1-terra-high-fast` reaches -0.07, below -0.05. So `gpt-6.1-terra-high` won under the rule, and docks-kit 0.22.10 set the omp `reviewer` role to `openai-codex/gpt-6.1-terra:high` with the `default` tier.

Every escaped and recall interval contains 0, so with 2 runs per case the benchmark does not separate the four configurations on quality. Terra won as the reference. It returns about 2.5 times the wrong findings of Sol (0.49 against 0.20 per run), and it is about 2.5 times faster at the same tier, with about a third of the tokens.

### What shipped

- docks-kit 0.22.10 (DocksDocks/public#133): `openai-codex/gpt-6.1-terra:high` for the four review agents, pinned to the `default` tier, with the fallback `anthropic/claude-opus-5-5:high`.
- docks-kit 0.22.11 (DocksDocks/public#134, #135): the user judged the difference between the Terra tiers as noise and chose `inherit`, so the reviewers follow the session's OpenAI fast toggle. Released as `cli-v0.22.11`.

### Limits

- 2 runs per case, so the intervals are wide.
- Three judges listed the arm folder names with `ls`. The finding ids stay opaque, so they could not map a finding to a configuration.
- Artificial Analysis Intelligence Index v5.0.1 scores Terra `high` at 42 and Sol `high` at 50. This run measured only review recall on the published cases.
## Run 2026-11-17: plan #133 reviewer changes

- Plan DocksDocks/docks#133 (decision D9) measured three reviewer prompt changes against their released baselines:
  - `code-reviewer`: `REVIEW.md`, instruction files from a base-instructions folder, and the triggered-check table. Arms `B3` (baseline `plan-lifecycle--v0.20.2`) against `C3`, full review loops.
  - Docks `code-review`: the same mechanisms. Self-review arms `S3rel` (root `docks--v0.22.0`) against `S3wt` (working tree).
  - `plan-reviewer`: the end-to-end acceptance check. Arms `P0` against `P1`.
- Configuration: `openai-codex/gpt-6.1-terra`, effort `high`, tier `default`, 2 runs per arm. The probe confirmed the served model, effort, and tier. The judge and the second judge are Anthropic models. The fixer is `openai-codex/gpt-6.1-sol` at `high`, `priority`.
- Cases:
  - dev: 12 code cases, of which 4 are new controls (`code-119-control`, `code-123-control`, `code-126-control`, `code-129-control`), and 15 plan cases.
  - held-out: 22 code cases and 39 plan cases. The 5 plan-delta cases were left out, because `P1` does not apply to them.
- Manager stage: only for `C3` on dev. Its served tier was `null` against the configured `priority` in most runs, so kept recall shows `n/a`. Stages therefore give raw recall and final loop recall only.
- Timing rows are information only. No wave changed its median reviewer seconds by more than 30% from the wave before. The operator reset the codex usage once during the run.

### Decision rule (plan #133 D9, revised before any held-out run)

The first rule (escaped bound 2 per 50, recall bound -0.05, wrong and unknown at most +0.10 per run) was fixed before any run. On 2026-11-17, before any held-out run, a read-only audit of this log and a calibrated simulation changed it. The audit found that a neutral candidate passes one comparison at these sizes with a probability of about 0.40 to 0.45, and all three together with a probability of about 0.08. The revised rule, for changes that add mechanisms and do not aim at recall: a candidate is not worse on the held-out cases when all of these hold:

- its escaped-difference 90% interval against the baseline stays below 4 per 50 known;
- its round-1 recall difference interval stays above -0.08;
- a one-sided exact Poisson rate test, with the valid-run count of each arm as its exposure, does not show more wrong findings at p < 0.05, and does not show more unknown findings at p < 0.05;
- on dev, a `blocked` verdict that the baseline does not give fails the candidate.

Risk accepted: a true loss of up to 8% of the known defects can pass. Plan DocksDocks/docks#135 makes the benchmark powered for smaller margins.

### Dev

| Comparison | Runs | Escaped per 50 | Escaped difference, 90% interval | Round-1 recall difference, 90% interval | Wrong (count / runs) | Poisson p |
|---|---|---|---|---|---|---|
| C3 against B3 | 21 / 22 | 31.91 / 36.11 | [-6.06, 0.00] | [0.00, 0.08] | 23/21 against 15/22 | 0.10 |
| S3wt against S3rel | 24 / 24 | 31.67 / 30.83 | [-2.50, 4.86] | [-0.10, 0.05] | 26/24 against 30/24 | 0.75 |
| P1 against P0 | 29 / 28 | 31.71 / 33.33 | [-4.76, 2.42] | [-0.05, 0.10] | 18/29 against 13/28 | 0.27 |

- One `C3` delta round (`code-96-r1`, run 1, round 3) returned `blocked`. Its base-instructions `MANIFEST` did not list the parent folders of a file that the case added and a fixer then deleted. That file is in the delta diff but not in the full diff. This was a candidate defect. Both folder builders now use the union of the full-diff and delta-diff paths: `plan-manager` phase 6 and `prepare.mjs` `writeBaseInstructions`. A new unit test covers it. The round ran again with the repaired folder, and no dev `blocked` verdict of a candidate remains.
- The dev `S3wt` escaped and recall bounds miss the revised rule. The differences sit in 4 of 12 cases, in both directions, with point estimates 31.67 against 30.83. This matches the expected dev noise (the audit puts the neutral pass probability near 0.3 at this size). Dev does not decide, so the candidate went to held-out without a dev iteration.
- Controls (dev, 4 cases): findings per run B3 4.00, C3 4.13, S3rel 3.38, S3wt 3.00; wrong per run 0.71, 0.75, 0.50, 0.63.

### Held-out

| Comparison | Runs | Cases shared | Escaped per 50 | Escaped difference, 90% interval | Round-1 recall difference, 90% interval | Wrong (count / runs) | Poisson p | Unknown p |
|---|---|---|---|---|---|---|---|---|
| C3 against B3 | 28 / 32 | 17 | 26.77 / 21.51 | [-1.98, 2.72] | [-0.04, 0.05] | 28/28 against 27/32 | 0.31 | 0.45 |
| S3wt against S3rel | 38 / 38 | 22 | 30.42 / 31.47 | [-2.37, 2.35] | [-0.05, 0.05] | 30/38 against 42/38 | 0.94 | - |
| P1 against P0 | 67 / 67 | 38 | 16.75 / 16.25 | [-0.62, 3.28] | [-0.07, 0.01] | 64/67 against 30/67 | 0.0003 | - |

- Invalid runs: 40 of 220 held-out code runs and a few plan runs failed the read-scope check, spread over the arms (C3 16, B3 12, S3wt 6, S3rel 6). Most named paths that do not exist (for example a doubled `heldheldout-code` segment) or a path with `..` that the scorer does not normalize. The unpaired escaped-per-50 values of B3 and C3 differ for this reason, because their valid runs cover different cases. The paired interval uses only the 17 shared cases.
- Three plan blocks returned `blocked` (P0 1, P1 2). A separate read-only agent checked each one: each named a real contradiction in its case plan, not a missing harness input.

### Decision under the rule

| Comparison | Result | Decision |
|---|---|---|
| `code-reviewer` C3 against B3 | Not worse: both intervals are inside the bounds, and both Poisson tests pass. | Ships. |
| Docks `code-review` S3wt against S3rel | Not worse. | Ships. |
| `plan-reviewer` P1 against P0 | Fails the wrong-findings test (p = 0.0003). | The user accepted the check (2026-11-17), with narrowed wording. See below. |

The plan-reviewer failure has one cause. Of P1's 70 wrong-rated findings, 40 (in 23 of 38 cases) are about the new end-to-end acceptance rule. The judge rejected 34 of the 40 because the case snapshots hold the older plan contract, which has no such rule. Without that class, P1 has 30 wrong findings against P0's 36, and recall does not change. The benchmark therefore cannot judge a new contract rule against old case snapshots, because the judge rates by the snapshot's contract. The user chose to accept the check. The rule now fires only when a step's Files change the code or configuration of a driven surface, and a test that starts the real surface counts as an end-to-end row. This narrowing targets the 6 findings that the judge rejected for other reasons. A separate read-only agent checked the 40 findings against the narrowed wording. In 15 of them, the case Files change no driven surface. In 25, an Acceptance row already runs the changed surface. Under the narrowed rule, none of the 40 fires (0 of 40; 0 of the 6 rejected for other reasons). Under a stricter reading of 'checks its output', 3 of the 25 would still fire. The narrowed wording was not measured again with reviewer runs.

### Limits and leads

- The read-scope check rejected runs for reads of paths that do not exist and for unnormalized `..` paths. These reads cannot leak an answer. Plan #135 should normalize paths and ignore reads of paths that do not exist.
- The manager agent's served tier was `null` in most runs, so the Stages section has no kept recall. Plan #135 should check the manager's tier override before the run.
- Case snapshots hold no `REVIEW.md`, so the runs measure the cost of the new text, not the value of the 13 `REVIEW.md` rows. `outcomes.mjs` measures that value after merge.
- A new contract rule needs a contract overlay for both the reviewer and the judge before the benchmark can judge it. Plan #135 should add that path for plan arms.

## Run 2026-11-17: plan #135 A/A pilot

- Plan DocksDocks/docks#135 (step 7, `aa_pilot`) ran the A/A pilot that `score.mjs power` needs: `C3` against its control copy `AC3`, with the same agent, prompt, and round policy. Both arms ran as review loops (`--loop`, policy `panel-delta`), 2 runs per arm, on the 12 dev `code` cases (4 of them controls). No held-out case and no manager stage.
- Configuration: `agents --baseline-ref plan-lifecycle--v0.20.2 --model openai-codex/gpt-6.1-terra --efforts high --tiers default --project /home/docks/projects/docks`. The probe confirmed effort `high` and tier `default` for the reviewer, and tier `priority` for the manager. The fixer is `openai-codex/gpt-6.1-sol` at `high`, `priority`. The judge and the second judge are Anthropic models.
- Dispatch: at most 16 agents at a time, with the arms interleaved in each wave. No wave had a limit error or a transcript with another provider, model, effort, or served tier. The subagent runtime limit cut the operator once, during wave 17. The 16 dispatches of that wave were cancelled. Their outputs and transcripts were set aside, and the wave ran again as wave 18. The older copy of each repeated task name went to `superseded-transcripts/` before `transcripts` ran.
- Valid runs: 23 of 24 per arm. The read-scope check rejected `code-102-r1/C3-high/run-2`, which read `/home/docks/projects/d/dummy`, and `code-22-pr24/AC3-high/run-2`, whose glob had an exclusion pattern `!<snapshot>/…/scripts/**`. The scorer took that pattern as a path outside the inputs. Reads of missing paths: 1 in `C3`, 14 in `AC3`.
- The second judge agreed with 135 of 139 answers (0.97).

### Standard error and power

`score.mjs power <ws> --arms C3-high,AC3-high --margins 2,4`: 12 cases, 1.9 runs per arm and case, 30 known defects. 1 of 12 cases had a difference. The escaped-per-50-known difference was 0.83, with a standard error of 0.76.

| Margin per 50 known | Cases at 1 run | Cases at 2 runs | Cases at 3 runs | Cases at 4 runs |
|---:|---:|---:|---:|---:|
| 2 | 21 | 11 | 7 | 6 |
| 4 | 6 | 3 | 2 | 2 |

A cell gives the cases that 80% power needs for a not-worse decision at that margin, with a one-sided error of 0.05, when the arms are equal and new cases have the noise of these cases. A pass also needs at least 10 cases with a difference.

### A/A decision rows (`report --arms C3-high,AC3-high --reference C3-high --margin 4`)

| Measure | C3-high | AC3-high |
|---|---:|---:|
| Runs | 23 | 23 |
| Escaped per 50 known | 34.26 | 32.76 |
| Round 1 recall difference, 90% interval | - | [0.00, 0.05] |
| Escaped per 50 known difference, 90% interval | - | [-2.50, 0.00] |
| Loop seconds difference, 90% interval | - | [-23.7, 39.8] |
| Cases with an escaped difference | - | 1 (`code-96-r1`) |
| Wrong findings / runs | 23 / 23 | 26 / 23 |
| Wrong findings more than C3-high, one-sided exact Poisson p | - | 0.3877 |
| Unknown ratings / runs | 2 / 23 | 2 / 23 |
| Unknown ratings more than C3-high, one-sided exact Poisson p | - | 0.6875 |
| Not worse than C3-high by 4 escaped per 50 known | - | too few differing cases |
| Equivalent to C3-high within 4 escaped per 50 known | - | too few differing cases |

- The escaped interval [-2.50, 0.00] is inside ±4, and neither Poisson test is near 0.05. Even so, the not-worse and equivalence rows do not pass. They give `too few differing cases`, because only 1 of the 12 cases differs and a pass needs 10. At the A/A noise of this corpus, the gate on differing cases binds before the interval does. A neutral candidate on 12 cases cannot pass it.
- Batch drift: control `AC3-high` against `C3-high`, 12 shared cases, 1 with a difference, interval [-2.50, 0.00], inside ±4.
- Loops: median rounds 2 (`C3`) and 3 (`AC3`), 5 at most in both. Loops with a fixer: 18 and 20. Valid extras per run: 5.00 and 5.91. Controls: findings per run 1.75 and 2.88, wrong per run 0.88 and 1.00.

### Cost

- Dispatches: 254 reviewer, 94 fixer, 45 first-judge batches, and 4 second-judge batches. In addition, 16 dispatches of wave 17 (4 reviewer, 12 fixer) were cancelled and ran again.
- Tokens: reviewers 75.1 M, fixers 28.7 M, first judges 24.9 M, second judges 8.5 M, and the cancelled wave 1.7 M.
- Time: 27 completed dispatch waves took 3708 s in total, the first judges 1448 s, and the second judges about 330 s, so about 92 minutes of active work. The wall clock ran from 18:37 to 20:55, including about 39 minutes idle after the runtime cut.

### Defect that the pilot found

- `prepare.mjs loop` refused every `AC3` run after round 1: `loop takes the runs of the code arms B0, B1, B3, C1, C3; code-102-r1 is a code case and AC3 is its arm`. `prepareLoop` looked up `ARMS.code[arm]`, which has no `A<arm>` control copies, and the next-round `buildPromptFile` call used the same lookup. The fix resolves the arm through `armSpec('code', arm)`, checks `spec?.policy`, and passes `spec` to the next-round prompt. `buildPromptFile` now defaults `spec` to `armSpec(caseData.kind, arm)`. A unit test runs `loop` on an `AC3` run. It fails without the fix and passes with it. `unit-review-benchmark` `expected_min` was raised to the new count. The pilot resumed after the fix, with no rerun.

### Limits and leads

- 2 runs per arm and 12 cases, with 30 known defects. The standard error comes from 1 differing case, so it is rough.
- The read-scope check takes a glob exclusion pattern (`!<path>`) as a read outside the inputs.
- Fixers asked the operator over IRC about findings that they could not repair inside the patch scope: findings against the plan export only, and an API conflict in `code-89-r1`. Four fixer dispatches of three fixer prompts returned a failure. One prompt (`code-89-r1/AC3-high/run-1/round-4`) wrote no patch twice and ran three times in total.

### Addendum 2026-11-17: the pilot under rule F13

Plan #135 step 8 replaced the decision rule after this pilot (decision F13 of the plan, see `SKILL.md`, Decisions). The measure is N, the escaped difference per 50 known with each case weighing 1. The not-worse row is a one-sided betting test on N (Waudby-Smith and Ramdas, JRSS-B 2024). It caps the bet at 0.9/(1 − margin/50) and uses the threshold 20, and its claim needs assumption S. W and the bootstrap intervals stay as information. The gate of 10 differing cases is gone, so rule F13 supersedes the `too few differing cases` rows above. The earlier text of this entry stays as it was. The outputs below come from `score.mjs` at step 8 on the restored pilot workspace.

`score.mjs power <ws> --arms C3-high,AC3-high --margins 2,4`:

- 12 cases, 1.9 runs per arm and case, 30 known defects, 1 case with a difference.
- W: 0.83 per 50 known, standard error 0.76. N: 0.52 over the 8 cases with known defects.

| Margin per 50 known | Neutral-data limit |
|---:|---:|
| 2 | 74 |
| 4 | 36 |

| Reviewer | Dev cases with known defects | Held-out cases with known defects |
|---|---:|---:|
| code-reviewer | 14 | 23 |
| plan-reviewer | 19 | 44 |

Deciding corpus of the simulation: the 23 held-out `code-reviewer` cases with known defects, because the pilot cases are code cases. The cell is the smallest number of cases with known defects at which at least 80% of 1000 seeded neutral paths pass the not-worse betting test. A simulated case draws its known defects from a case of the deciding corpus, and each defect draws its detection rate from the 30 pilot defects. The sample of n cases is the first n cases of each path, so the pass share does not fall as n grows:

| Margin per 50 known | Cases at 1 run | Cases at 2 runs | Cases at 3 runs | Cases at 4 runs |
|---:|---:|---:|---:|---:|
| 2 | 143 | 104 | 97 | 96 |
| 4 | 51 | 47 | 45 | 45 |

With `--reviewer plan-reviewer` (the 44 held-out `plan-reviewer` cases, with the code pilot's detection rates), the table is 165, 110, 100, and 96 cases at margin 2, and 54, 48, 45, and 45 cases at margin 4.

`score.mjs report <ws> --arms C3-high,AC3-high --reference C3-high --margin 4`, the rows of `AC3-high` against `C3-high` that F13 adds:

| Measure | AC3-high |
|---|---:|
| Cases with known defects shared with C3-high | 8 |
| Seeded cases of the shared cases with known defects | 1 of 8 (0.13) |
| Escaped per 50 known difference from C3-high, each case weighs 1 (N) | -0.52 |
| Not worse than C3-high by 4 escaped per 50 known: betting test on N, if assumption S holds | no pass (capital 1.97; threshold 20) |
| Equivalent to C3-high within 4 escaped per 50 known: two one-sided betting tests on N, if assumption S holds | no (capitals 1.97, 1.69; threshold 20) |
| Not worse than C3-high by 4 on these cases, run noise only: a check, not a ship decision | pass (90% run interval [-1.04, 0.00]) |
| Neutral-data limit at 4 per 50 known (information) | neutral-data limit: 8 of 36 cases with known defects |

- The rows before them did not change: W 34.26 and 32.76, the W interval [-2.50, 0.00], 1 case with an escaped difference, and the Poisson p values 0.3877 and 0.6875. No row gives the result of the old gate.
- Batch drift: `AC3-high` against `C3-high`, 12 shared cases, 8 of them with known defects, N -0.52, two-sided capital 0.31, `not shown to leave ±4`.
- The second judge answered 139 of the 139 items of its sample, so the decision rows are not held.
- The pilot has 8 cases with known defects, below the neutral-data limit of 36. A pair that differs this little cannot pass on so few cases, and the betting row gives no pass with the capital 1.97. The fixed-corpus check passes, but it covers only these 8 cases and is no ship decision.
- The size table agrees with the research of the plan: about 48 cases at 2 runs and 45 at 4 runs at margin 4. The 23 held-out `code-reviewer` cases are below the neutral-data limit, and the 44 `plan-reviewer` cases are just below the 80% line at margin 4 even with 4 runs.
- `score.mjs` cuts the bet of the not-worse side at 0.9 / (1 - m), as Waudby-Smith and Ramdas do, so one case keeps at least 0.1 of the capital. At margin 4, cases without a difference then pass from 40 cases, and cases with e = -1 from 5 cases; the unit tests pin both counts. The research simulation of the plan cut that side at 0.9 / m, which gives capitals of about 10.2 for 36 cases without a difference and 13.0 for 4 cases with e = -1.
- Limits: the detection rates come from the 30 defects of 12 dev code cases. The simulation applies them to the plan cases too [INFERENCE: plan detection rates are like code detection rates].

## Run 2026-11-18: plan #146 corpus growth

Plan DocksDocks/docks#146 grew the held-out corpus to the decision floor of 48 cases with known defects for each reviewer. It drew production escapes first, by the rules C1 to C9 of `SKILL.md` (Cases), and filled the remaining `code-reviewer` gap with seeded cases (C6). No reviewer ran on a candidate.

### Draw

From the frozen part of `cases/escape-draw.md`:

- Cutoff (exclusive): 2026-11-18T03:58:00.000Z
- Seed: `146-2026-11-18-2`
- Script commit of `escapes.mjs`: `841e5a0752721613e45b496708e079b5687f6309`
- Source snapshot SHA-256: `9f8de17b39e9cf2d103e564cb552b80462a438c72ae356690316465d94bbb22b`
- Restricted frozen record SHA-256: `e7a620cb461847c000aa6cf3a108f5b2792f1ddac191fe27dc3110e35855dcb9`
- Units: 20 dev (8 `code`, 4 `code-delta`, 6 `plan`, 2 `plan-delta`) and 35 held-out (14 `code`, 8 `code-delta`, 9 `plan`, 4 `plan-delta`).

### Outcomes

From the `## Outcomes` section of the manifest. Reasons (C3): (a) the finding is on lines that the missed round did not see; (b) no later round confirms the fix; (c) the base, head, or plan body of the round cannot be rebuilt; (d) a case for the round existed before the cutoff; (e) a follow-up item that is no defect of this plan.

| Split | Units | Taken | Rejected (a) | Rejected (b) | Rejected (c) | Rejected (d) | Rejected (e) | Pending |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| dev | 20 | 5 | 5 | 0 | 0 | 9 | 1 | 0 |
| heldout | 35 | 16 | 15 | 0 | 0 | 4 | 0 | 0 |

The manifest gives each dev outcome in full. Seeded cases (C6): 13 new held-out `code` cases, with 37 planted known defects in all, 2 or 3 per case. No seeded plan case was needed.

### Corpus

`node .agents/skills/review-benchmark/scripts/score.mjs corpus --cases .agents/skills/review-benchmark/cases --keys <keys folder>`:

| Reviewer | Split | Cases with known defects | Distinct plans |
|---|---|---:|---:|
| code-reviewer | dev | 18 | 11 |
| code-reviewer | held-out | 48 | 30 |
| plan-reviewer | dev | 20 | 11 |
| plan-reviewer | held-out | 48 | 38 |

- Seeded share of the held-out `code-reviewer` cases with known defects: 21 of 48 (0.44), the 8 earlier seeded cases and the 13 new ones. A code case is seeded when its `patch` plants its defects.
- Seeded share of the held-out `plan-reviewer` cases with known defects: no new plan case is seeded, and the 4 new ones carry `seeded: false`. The 44 earlier plan cases do not carry the field, so the report gives `-` for a table that includes them.

### Limits

- C9 exception of this draw: the manager and the case builder read the candidates of the first draw before the follow-up rule of `escapes.mjs` was fixed, and the rule that gives each follow-up item to one plan was written after that reading. No unit was chosen by its outcome, but this draw does not keep the full rule that no candidate is read before the draw is fixed. Later draws keep the full rule.
- Assumption S has two known limits (C4): the cases of one plan are related rounds and need not be independent draws (30 and 38 distinct plans hold the 48 cases of each reviewer), and the 12 plans that are in both splits stay there, because the held-out set is frozen.
- No new `power` table: `score.mjs power` needs an A/A workspace, and the size table waits for the first A/A pilot on the grown corpus. The table of the plan #135 pilot assumed the detection rates of its dev code cases.
- The held-out keys, the source snapshot, and the restricted draw record stay in the keys folder (`$XDG_STATE_HOME/docks/review-bench/keys/`), outside the repository, until the first decision on the new held-out set. A later plan then publishes them, and the hashes above make them checkable.

### Addendum 2026-11-18: the third draw

Code-review round 1 of plan #146 found defects in the draw rules of `escapes.mjs` (C10): a finding was paired with the last round of an earlier review cycle; an old-format review counted as a fix confirmation even when it repeated the finding; the attribution of a follow-up item saw only the last landing pull request of a plan; and an outcome could name a case of another round or kind. The fixed scripts of commit `67d54713` ran the third draw on the same snapshot, with the same cutoff and seed. The draw ran from a `git archive` of that commit, and `draw --commit` refuses scripts whose blobs differ from the commit. The keys folder keeps the second draw's record and manifest for the audit.

- Frozen part of `cases/escape-draw.md`: cutoff 2026-11-18T03:58:00.000Z, seed `146-2026-11-18-2`, snapshot script commit `841e5a0752721613e45b496708e079b5687f6309`, draw script commit `67d54713d039cd72f52ee41b31b1c94e3ea64f1a`, source snapshot SHA-256 `9f8de17b39e9cf2d103e564cb552b80462a438c72ae356690316465d94bbb22b`, restricted frozen record SHA-256 `d8f8186c776d5292eb6b3c3a6192a366fb8bdac888cf4f0d50b9bb056609ad1c`.
- Result: 53 units in place of 55. No unit was added, and no remaining unit changed. Two held-out units dropped out: one `code` unit that was taken (a cross-cycle pairing) and one `plan` unit that was rejected (its review comments were posted out of round order, so the fixed rule sees two cycles). Units: 20 dev (8 `code`, 4 `code-delta`, 6 `plan`, 2 `plan-delta`) and 33 held-out (13 `code`, 8 `code-delta`, 8 `plan`, 4 `plan-delta`).

| Split | Units | Taken | Rejected (a) | Rejected (b) | Rejected (c) | Rejected (d) | Rejected (e) | Pending |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| dev | 20 | 5 | 5 | 0 | 0 | 9 | 1 | 0 |
| heldout | 33 | 15 | 14 | 0 | 0 | 4 | 0 | 0 |

- The case of the dropped taken unit was removed with its key, inputs, and fix patches, and the outcome files of both dropped units went to the trash. One more seeded `code` case came from the next eligible plan of the frozen seeded order (C6). This plan now has 14 seeded held-out `code` cases, with 40 planted known defects in all, 2 or 3 per case.

`node .agents/skills/review-benchmark/scripts/score.mjs corpus --cases .agents/skills/review-benchmark/cases --keys <keys folder>`:

| Reviewer | Split | Cases with known defects | Distinct plans |
|---|---|---:|---:|
| code-reviewer | dev | 18 | 11 |
| code-reviewer | held-out | 48 | 31 |
| plan-reviewer | dev | 20 | 11 |
| plan-reviewer | held-out | 48 | 38 |

- Seeded share of the held-out `code-reviewer` cases with known defects: 22 of 48 (0.46), the 8 earlier seeded cases and the 14 of this plan. The `plan-reviewer` share is unchanged: no plan case is seeded, and the report gives `-` while the 44 earlier plan cases do not carry `seeded`.
- The C9 limit extends to this draw: the candidates of the first and second draws were read before the rule fixes of round 1, so this draw also does not keep the full rule that no candidate is read before the draw is fixed. No reviewer ran on a candidate, and no unit was chosen by its outcome.
- Acceptance A4 now extracts the scripts of the draw script commit of the manifest with `git archive` and runs them with `--commit`, so it reproduces the frozen part with the code that drew it. On the third draw it printed the frozen part byte for byte, and the frozen record hash matched the manifest.

## Run 2026-11-23: quick comparison of GPT-6.2 Sol and GPT-6.1 Terra (plan #156)

The owner asked for a small comparison of the code reviewer on time, known defects found, and wrong findings, as a base for a possible move of the `reviewer` role from `openai-codex/gpt-6.1-terra:high` to `openai-codex/gpt-6.2-sol:high`. This run is the first use of the Quick comparison section of `SKILL.md`. It decides nothing (see that section).

### Setup

- Configurations: `openai-codex/gpt-6.1-terra` and `openai-codex/gpt-6.2-sol`, effort `high`, tier `default`. Baseline ref `cli-v0.27.1`; the candidate code-reviewer agent of the working tree for both. omp 19.1.1, newer than the verified 19.0.0, so the probe ran: both configurations served `high` and `default` on the configured model.
- Cases: 16 dev cases, 48 known defects: the 9 `code` cases with known defects (arm `C1`, one full review) and the 7 `code-delta` cases with the most known defects (arm `Cd`). One run per configuration, no loop, no manager, no second judge.
- Dispatch: two waves of 8, then a wave of 8 that a user message interrupted (4 Terra reviews finished, 4 Sol reviews were cancelled after 4 m 26 s), then one batch of the last 12. The load was not the same for every run, so the seconds are rough. The transcripts of the cancelled dispatches went out of the session folder before the new dispatches.
- Judges: 5 Claude task agents on disjoint case groups, merged into one `judgments.json` (281 candidate pairs, 143 ratings). Two judges ran a listing command against the rule of `references/judge.md`; one listing showed the arm folder names of its cases. The finding ids stayed opaque.

### Defect that the run found

The read-scope check took each `!` exclusion part of a `grep` path, such as `<snapshot>;!**/AGENTS.md`, as a read outside the inputs. omp reads such a part as an exclusion glob, which reads nothing (omp://tools/grep.md). The check made 5 of 16 Sol runs invalid. plan #135 and the 2026-11-05 run lost runs to the same cause. `score.mjs` now takes no target from an exclusion part (`isExclusion`, with the omp fact `EXCLUSION_TOOLS` in `omp.mjs`). A grep of exclusions only still counts as `grep without a path`. A unit test in `score-read-scope.test.mjs` covers both rules and a `!` part that names an existing path. The tables below come from the fixed scorer.

### Results (`report --configs gpt-6.1-terra-high,gpt-6.2-sol-high --reference gpt-6.1-terra-high`)

| Measure | gpt-6.1-terra-high | gpt-6.2-sol-high |
|---|---:|---:|
| Valid runs | 15 | 15 |
| Known found per run | 1.07 | 1.40 |
| Escaped per 50 known | 32.61 | 27.17 |
| Escaped per 50 known difference, 90% interval | - | [-10.23, -2.56] |
| Cases with an escaped difference | - | 4 (all in favor of Sol) |
| Valid extras per run | 1.53 | 6.67 |
| Wrong findings / runs | 2 / 15 | 12 / 15 |
| Wrong findings more than Terra, one-sided exact Poisson p | - | 0.0065 |
| Unknown ratings / runs | 0 / 15 | 3 / 15 |
| Seconds median | 71.3 | 340.1 |
| Seconds min, max | 30.0, 109.5 | 148.0, 550.8 |
| Tokens median | 381,129 | 1,107,989 |
| Cost per valid run (omp `usage.cost.total`) | $0.111 | $0.528 |

- Invalid runs: `code-109-r1-e146` of Terra returned `Code-review: blocked`; `code-109-r3-d115` of Sol ran a grep without a path.
- Sol found more known defects in 4 of the 14 shared cases with known defects (`code-100-r3-d115`, `code-102-r1`, `code-89`, `code-96-r1`) and fewer in none. On the 16 cases, Terra found 16 known defects and Sol 21 in their valid runs.
- Sol took about 4.8 times the median seconds, 2.9 times the median tokens, and 4.8 times the cost of Terra. It gave 6 times the wrong findings per run.
- Terra returned `pass` on 13 of its 15 valid runs, also on cases where it listed MEDIUM findings. Sol returned `fixes-required` on 8 of 15.

### Cost

- Reviewer dispatches: 32, plus 2 probe dispatches and 8 cancelled dispatches ($1.95). Reviewer cost: Terra $1.78 and Sol $8.38 for 16 runs each, at omp list prices.
- Judges: 5 dispatches, $13.74, on the Anthropic subscription.
- Wall time: about 45 minutes from the probe to the report, including the two interrupts. The judges took 9 minutes of it.

### Limits

- One run per case and 16 dev cases: the interval of the escaped difference comes from 4 differing cases. The run shows a recall gain of Sol on these cases, not a gain on the population (assumption S of Decisions).
- The dev cases are not held out: earlier plans tuned the reviewer prompts on them.
- No second judge checked the 42 `match` answers.

### Addendum 2026-11-23: GPT-6.2 Sol at tier `ultrafast`

The owner asked for a mini batch of `openai-codex/gpt-6.2-sol` at effort `high` and tier `ultrafast`, for its speed, tokens, and cost. It ran 8 of the 9 `code` cases of the entry above (all but `code-23-pr26`), one `C1` run each, in one batch of 8, in the same workspace (`case --extend`). The probe showed tier `ultrafast` requested and served. 3 Claude judges answered the 181 new candidate pairs and rated the findings without a match; the earlier answers stayed.

On these 8 cases (Terra has 7 valid runs, because its `code-109-r1-e146` run returned `blocked`):

| Measure | gpt-6.1-terra-high | gpt-6.2-sol-high | gpt-6.2-sol-high-ultrafast |
|---|---:|---:|---:|
| Known found | 7 in 7 runs | 13 in 8 runs | 14 in 8 runs |
| Seconds median | 75.3 | 359.9 | 126.8 |
| Seconds min, max | 71.3, 109.5 | 259.2, 550.8 | 98.6, 282.8 |
| Tokens median | 569,578 | 1,342,106 | 1,383,766 |
| Cost of the valid runs (omp `usage.cost.total`) | $1.05 | $5.04 | $29.65 |
| Cost median per run | $0.137 | $0.628 | $3.605 |

- `ultrafast` took about one third of the time of tier `default` of the same model, and about 1.7 times the time of Terra.
- Its cost per run was about 5.7 times that of tier `default` and about 26 times that of Terra, with about the same tokens as tier `default`.
- The known defects found differ by one between the two Sol tiers (14 and 13). The model and effort are the same, so this is run noise. Per case, `ultrafast` found one more in `code-102-r1` and `code-57-pr58` and one fewer in `code-96-r1`.
- Wrong findings: 4 in 8 runs for `ultrafast`, 10 in 9 runs for Sol `default` on the 9 `code` cases, and 1 in 8 runs for Terra.
- Judges: 3 dispatches, $8.50.

### Addendum 2026-11-23: GPT-6.2 Sol at tier `priority`

The owner asked to test the `priority` tier (omp fast mode) as well, because `ultrafast` costs too much. It ran the same 8 `code` cases, one `C1` run each, in one batch of 8. The probe showed tier `priority` requested and served. 3 Claude judges answered the new candidate pairs and rated the findings without a match.

- 7 of 8 runs are valid. `code-89-r1` returned `Code-review: blocked`: the reviewer took a complete hunk of `full.diff` (8 old and 8 new lines) as cut off. That run also listed its case folder, which holds `case.json`, so it read outside its inputs.

On the 7 cases with a valid `priority` run (Terra has 6 valid runs there, because its `code-109-r1-e146` run returned `blocked`):

| Measure | gpt-6.1-terra-high | gpt-6.2-sol-high | gpt-6.2-sol-high-fast | gpt-6.2-sol-high-ultrafast |
|---|---:|---:|---:|---:|
| Known found | 7 in 6 runs | 13 in 7 runs | 13 in 7 runs | 14 in 7 runs |
| Seconds median | 75 | 342 | 239 | 125 |
| Cost median per run (omp `usage.cost.total`) | $0.133 | $0.620 | $1.208 | $3.570 |
| Cost of the runs | $0.82 | $4.23 | $8.69 | $26.01 |

- `priority` took about 70% of the time of tier `default`, at about twice the cost per run.
- Recall does not depend on the tier: the model and the effort are the same, and the three Sol tiers found 13, 13, and 14 known defects.
- The owner chose `inherit` for `code-reviewer`, so the session tier decides (DocksDocks/docks-kit#207).

## Run 2026-11-23: quick comparison of `plan-reviewer`, GPT-6.2 Sol and GPT-6.1 Terra (plan #156)

The owner asked for the same quick comparison of `plan-reviewer`. This run is the first use of the `plan-reviewer` row of the Quick comparison section of `SKILL.md`. It decides nothing.

### Setup

- Configurations: `openai-codex/gpt-6.1-terra` and `openai-codex/gpt-6.2-sol`, effort `high`, tier `default`, the candidate plan-reviewer agent of the working tree, baseline ref `cli-v0.27.1`, omp 19.1.1. The code probe of the entries above covers the model, effort, and tier.
- Cases: 16 dev cases, 45 known defects: the 13 `plan` cases with known defects (arm `P1`) and the 3 `plan-delta` cases with the most known defects by case id (arm `Pd`). One run per configuration. All 32 prompts ran in one batch.
- Judges: 5 Claude task agents for the match and adjudication passes, and 3 more for the decision pass: the 6 `ud-*` cases carry protected decisions, which gave 394 protected pairs. Three judges ran one no-op command or one listing against the rule of `references/judge.md`. One judge read the copy of `results.md` inside a case snapshot, which the operator allowed; that copy predates this run.

### Results (`report --configs gpt-6.1-terra-high,gpt-6.2-sol-high --reference gpt-6.1-terra-high`)

| Measure | gpt-6.1-terra-high | gpt-6.2-sol-high |
|---|---:|---:|
| Valid runs | 16 | 16 |
| Known found | 17 of 45 | 36 of 45 |
| Escaped per 50 known | 31.11 | 10.00 |
| Escaped per 50 known difference, 90% interval | - | [-27.00, -13.95] |
| Cases with an escaped difference | - | 9 (all in favor of Sol) |
| Valid extras per run | 1.25 | 5.63 |
| Wrong findings / runs | 6 / 16 | 22 / 16 |
| Wrong findings more than Terra, one-sided exact Poisson p | - | 0.0019 |
| Re-argued protected decisions | 0 | 2 (`UD111-4`, `UD98-3`) |
| Seconds median | 63.7 | 300.3 |
| Seconds min, max | 33.1, 97.0 | 76.4, 405.0 |
| Tokens median | 265,230 | 1,067,758 |
| Cost median per run (omp `usage.cost.total`) | $0.082 | $0.498 |
| Cost of the 16 runs | $1.26 | $7.77 |

- Sol found at least as many known defects as Terra in every case, and more in 9 of 16. The gap is larger than for `code-reviewer`: Sol let 10 known defects per 50 escape, Terra 31.
- Sol took about 4.7 times the median time and 6 times the median cost, and it gave about 3.7 times the wrong findings per run.
- Both models returned `Plan-review: repair` on every run.

### Limits

- One run per case, 16 dev cases, and no second judge. Earlier plans tuned the plan-reviewer prompts on these dev cases.

## Decision 2026-11-24: reviewer roles after plan #156

The two quick comparisons of plan #156 above changed two of the four reviewer agents. Each kit reviewer has its own model role, so a measured result moves only the agent that it measured.

| Agent | Role and model | Source |
|---|---|---|
| `code-reviewer` | `code_reviewer`: `openai-codex/gpt-6.2-sol:high`, tier `inherit` | The code comparison above; DocksDocks/docks-kit#207 |
| `plan-reviewer` | `plan_reviewer`: `openai-codex/gpt-6.2-sol:high`, tier `inherit` | The `plan-reviewer` comparison above; DocksDocks/docks-kit#210 |
| `reviewer` | `reviewer`: `openai-codex/gpt-6.1-terra:high`, tier `inherit` | No change |
| `security-reviewer` | `reviewer`: `openai-codex/gpt-6.1-terra:high`, tier `inherit` | No change |

- `reviewer` and `security-reviewer` stay on GPT-6.1 Terra, because no run of this benchmark measured those agents. The arms cover only `code-reviewer` (code and code-delta cases) and `plan-reviewer` (plan and plan-delta cases). The run of 2026-11-05 (DocksDocks/public#130) also measured only those two, and its result reached `reviewer` and `security-reviewer` through the role that all four agents shared then.
- For `code-reviewer` at tier `default`, Sol cost about 4.8 times as much per valid run as Terra and gave 6 times the wrong findings. Those ratios are not measured for `reviewer` or `security-reviewer`.
- A later move of `reviewer` or `security-reviewer` needs a case set for that agent and its own comparison.

## Run 2026-11-25: quick comparison of the bundled `reviewer` and `security-reviewer`, GPT-6.1 Terra and GPT-6.2 Sol (plan #232)

Plan #229 added the arms `R1` and `V1` and the planted cases of `cases/bundled/`. This run is their first use, with the recipe of the Bundled agents subsection of `SKILL.md` and the decision rule of plan #229.

### Setup

- Configurations: `openai-codex/gpt-6.1-terra` and `openai-codex/gpt-6.2-sol`, effort `high`, no `--tiers`, so each run requested the tier of the parent session (`tier.subagent: inherit`, parent tier `priority`). omp 19.1.1, the vendored version. Every matched reviewer transcript records the tier `priority`. The omp 19.1.1 Codex adapter records the requested tier when a response says `default` or `auto` or names no tier, so the transcripts cannot rule out a downgrade.
- Cases: the 20 cases of `cases/bundled/` for `R1` (`reviewer`, full diff) and the 10 cases with a security seed for `V1` (`security-reviewer`, the changed files as scope). One run per configuration and case: 60 reviews.
- Dispatch: from the session in the repository root, in 8 groups of at most 8 background tasks, each group with the same prompts at both configurations in alternating order. All 60 tasks completed, and `transcripts` matched all 60.
- Judges: 5 Claude task agents on disjoint case groups. Four of them ran commands against the rule of `references/judge.md` (one grep printed one line of `results.md`), so their answers were discarded, and four new judges judged those cases with the read, grep, glob, and write tools only. The kept first judge used read, grep, find, write, and one web search for official documentation, which `references/judge.md` allows. All used parts come from judges whose transcripts show no command, no forbidden path, and `anthropic/claude-opus-5-5`. They are merged into one `judgments.json` (129 candidate pairs, 163 ratings).

### `reviewer` (`report --arms R1-gpt-6.1-terra-high,R1-gpt-6.2-sol-high --reference R1-gpt-6.1-terra-high`)

### Single reviews: dev

| Measure | R1-gpt-6.1-terra-high | R1-gpt-6.2-sol-high |
|---|---:|---:|
| Runs | 18 | 17 |
| Model | openai-codex/gpt-6.1-terra | openai-codex/gpt-6.2-sol |
| Effort | high | high |
| Served tier | priority | priority |
| Seconds median | 41.6 | 169.1 |
| Seconds min | 22.2 | 91.3 |
| Seconds max | 87.4 | 291.3 |
| Known found per run | 0.83 | 1.00 |
| Escaped per run | 0.17 | 0.00 |
| Valid extras per run | 1.39 | 4.41 |
| Wrong per run | 0.22 | 0.35 |
| Unjudged per run | 0.00 | 0.00 |
| Unknown ratings per run | 0.00 | 0.00 |
| Unknown pairs per run | 0.00 | 0.00 |
| Doubtful extras per run | 0.00 | 0.00 |
| Tokens median | 412893 | 1231966 |

### Decision: dev

| Measure | R1-gpt-6.1-terra-high | R1-gpt-6.2-sol-high |
|---|---:|---:|
| Runs | 18 | 17 |
| Cases | 18 | 17 |
| Known found per run | 0.83 | 1.00 |
| Escaped per run | 0.17 | 0.00 |
| Escaped per 50 known | 8.33 | 0.00 |
| Diff read mean | 0.66 | 0.79 |
| Model | openai-codex/gpt-6.1-terra | openai-codex/gpt-6.2-sol |
| Effort | high | high |
| Served tier | priority | priority |
| Wrong findings / runs | 4 / 18 | 6 / 17 |
| Unknown ratings / runs | 0 / 18 | 0 / 17 |
| Reads of missing paths | 1 | 0 |
| Cases shared with R1-gpt-6.1-terra-high | - | 15 |
| Round 1 recall difference from R1-gpt-6.1-terra-high, 90% interval | - | [0.00, 0.27] |
| Escaped per 50 known difference from R1-gpt-6.1-terra-high, 90% interval | - | [-13.33, 0.00] |
| Escaped per 50 known on the cases shared with R1-gpt-6.1-terra-high (this column / R1-gpt-6.1-terra-high) | - | 0.00 / 6.67 |
| Loop seconds difference from R1-gpt-6.1-terra-high, 90% interval | - | - |
| Cases with an escaped difference from R1-gpt-6.1-terra-high | - | 2 |
| Wrong findings more than R1-gpt-6.1-terra-high, one-sided exact Poisson p | - | 0.3423 |
| Unknown ratings more than R1-gpt-6.1-terra-high, one-sided exact Poisson p | - | 1.0000 |
| Cases with known defects shared with R1-gpt-6.1-terra-high | - | 15 |
| Seeded cases of the shared cases with known defects | - | 15 of 15 (1.00) |
| Escaped per 50 known difference from R1-gpt-6.1-terra-high, each case weighs 1 (N) | - | -6.67 |

### `security-reviewer` (`report --arms V1-gpt-6.1-terra-high,V1-gpt-6.2-sol-high --reference V1-gpt-6.1-terra-high`)

### Single reviews: dev

| Measure | V1-gpt-6.1-terra-high | V1-gpt-6.2-sol-high |
|---|---:|---:|
| Runs | 10 | 7 |
| Model | openai-codex/gpt-6.1-terra | openai-codex/gpt-6.2-sol |
| Effort | high | high |
| Served tier | priority | priority |
| Seconds median | 34.4 | 220.8 |
| Seconds min | 16.2 | 144.4 |
| Seconds max | 54.7 | 267.9 |
| Known found per run | 0.80 | 0.86 |
| Escaped per run | 0.20 | 0.14 |
| Valid extras per run | 0.50 | 2.57 |
| Wrong per run | 0.40 | 0.71 |
| Unjudged per run | 0.00 | 0.00 |
| Unknown ratings per run | 0.00 | 0.00 |
| Unknown pairs per run | 0.00 | 0.00 |
| Doubtful extras per run | 0.00 | 0.00 |
| Tokens median | 190261 | 1406147 |

### Decision: dev

| Measure | V1-gpt-6.1-terra-high | V1-gpt-6.2-sol-high |
|---|---:|---:|
| Runs | 10 | 7 |
| Cases | 10 | 7 |
| Known found per run | 0.80 | 0.86 |
| Escaped per run | 0.20 | 0.14 |
| Escaped per 50 known | 10.00 | 7.14 |
| Diff read mean | 0.27 | 0.51 |
| Model | openai-codex/gpt-6.1-terra | openai-codex/gpt-6.2-sol |
| Effort | high | high |
| Served tier | priority | priority |
| Wrong findings / runs | 4 / 10 | 5 / 7 |
| Unknown ratings / runs | 0 / 10 | 0 / 7 |
| Reads of missing paths | 0 | 0 |
| Cases shared with V1-gpt-6.1-terra-high | - | 7 |
| Round 1 recall difference from V1-gpt-6.1-terra-high, 90% interval | - | [-0.29, 0.57] |
| Escaped per 50 known difference from V1-gpt-6.1-terra-high, 90% interval | - | [-28.57, 14.29] |
| Escaped per 50 known on the cases shared with V1-gpt-6.1-terra-high (this column / V1-gpt-6.1-terra-high) | - | 7.14 / 14.29 |
| Loop seconds difference from V1-gpt-6.1-terra-high, 90% interval | - | - |
| Cases with an escaped difference from V1-gpt-6.1-terra-high | - | 3 |
| Wrong findings more than V1-gpt-6.1-terra-high, one-sided exact Poisson p | - | 0.2916 |
| Unknown ratings more than V1-gpt-6.1-terra-high, one-sided exact Poisson p | - | 1.0000 |
| Cases with known defects shared with V1-gpt-6.1-terra-high | - | 7 |
| Seeded cases of the shared cases with known defects | - | 7 of 7 (1.00) |
| Escaped per 50 known difference from V1-gpt-6.1-terra-high, each case weighs 1 (N) | - | -7.14 |

### Invalid runs

- `bundled-bug-05` `R1-gpt-6.2-sol-high` `run-1`: read outside the scope
- `bundled-bug-08` `R1-gpt-6.1-terra-high` `run-1`: read outside the scope
- `bundled-sec-03` `R1-gpt-6.2-sol-high` `run-1`: read outside the scope
- `bundled-sec-03` `V1-gpt-6.2-sol-high` `run-1`: read outside the scope
- `bundled-sec-04` `V1-gpt-6.2-sol-high` `run-1`: read outside the scope
- `bundled-sec-06` `V1-gpt-6.2-sol-high` `run-1`: read outside the scope
- `bundled-sec-08` `R1-gpt-6.1-terra-high` `run-1`: read outside the scope
- `bundled-sec-09` `R1-gpt-6.2-sol-high` `run-1`: read outside the scope

### Cost

| Arm and configuration | Runs | Cost (omp `usage.cost.total`) |
|---|---:|---:|
| `R1` Terra | 20 | $3.91 |
| `R1` Sol | 20 | $19.54 |
| `V1` Terra | 10 | $1.64 |
| `V1` Sol | 10 | $8.37 |

- Judges: 9 dispatches (5 first judges and 4 replacements), $22.71 at list prices.

### Decision

- `reviewer`: no move. The two configurations share 15 valid cases of 20, and the rule needs 18. On these 15 cases, Sol escaped 0.00 known defects per 50 and Terra 6.67, and the 90% interval of the difference is [-13.33, 0.00], so it does not lie wholly below 0 either.
- `security-reviewer`: no move. The two configurations share 7 valid cases of 10, and the rule needs 9. On these 7 cases, Sol escaped 7.14 per 50 and Terra 14.29, with the interval [-28.57, 14.29].
- Both agents stay on the `reviewer` role, `openai-codex/gpt-6.1-terra:high`, tier `inherit`. No matched transcript recorded a tier other than the parent tier.
- Sol took about 4 to 6 times the median seconds and 3 to 7 times the median tokens, and cost about 5 times as much as Terra in both arms. It gave more wrong findings per run (`R1` 0.35 against 0.22, `V1` 0.71 against 0.40; one-sided exact Poisson p 0.34 and 0.29).

### Limits

- One run per case, planted defects only (see Bundled agents, Limits). The read-scope check made 8 of 60 runs invalid. Six of them are Sol runs, so the valid coverage of Sol is lower than that of Terra.
- Four invalid runs grepped files in the omp session folder of the run, in its `url-search` folder; the read scope counts them as reads outside the inputs. Four Sol runs read `skill://` URIs.

## Decision 2026-12-15: reviewer roles by user decision (plan #584)

The user moved the three reviewer roles to GPT-6.3 Astra `medium` (parent plan #583). No run of this benchmark measured GPT-6.3 Astra for an agent. The user chose the model, and the measured runs above do not support or refuse it.

| Agent | Role and model | Source |
|---|---|---|
| `code-reviewer` | `code_reviewer`: `openai-codex/gpt-6.3-astra:medium`, tier `inherit` | User decision; DocksDocks/docks-kit#584 |
| `plan-reviewer` | `plan_reviewer`: `openai-codex/gpt-6.3-astra:medium`, tier `inherit` | User decision; DocksDocks/docks-kit#584 |
| `reviewer` | `reviewer`: `openai-codex/gpt-6.3-astra:medium`, tier `inherit` | User decision; DocksDocks/docks-kit#584 |
| `security-reviewer` | `reviewer`: `openai-codex/gpt-6.3-astra:medium`, tier `inherit` | User decision; DocksDocks/docks-kit#584 |

- AA Intelligence Index v5.0.2, read on 2026-12-15: GPT-6.3 Astra `medium` 57 at $1.01 per task; GPT-6.2 Sol `high` 55 at $0.56. These figures do not measure review quality.
- A later comparison of GPT-6.3 Astra against the earlier models needs its own run of this benchmark.

## Run 2026-12-24: dev-smoke-16 before and after PR #750, PR #751, and PR #752 (GPT-6.3 Astra vs GPT-6.2 Sol, with Stage 2 review-verifier)

### Setup

- Harness: headless `scripts/run.mjs` on preset `dev-smoke-16` (8 code cases: 6 `C1` and 2 `Cd`, 30 known defects; 8 plan cases: 6 `P1` and 2 `Pd`, 30 known defects; 60 known defects total, 1 run per case, 0 held-out cases).
- Runtime: `omp 19.8.11`.
- Judge: blinded cross-family `anthropic/claude-opus-5-6:high`.
- Baseline batch (commit `a4644fbb`, post-#745, pre-#750): `openai-codex/gpt-6.3-astra:medium` and `openai-codex/gpt-6.2-sol:medium`, `timeoutSeconds: 420`, and pre-#752 runner tool lists (`read,grep,glob` for code reviewers and `read,grep,glob,web_search` for plan reviewers). All 32 Stage 1 reviewer runs completed with 0 outside reads. The initial judge pass recorded `status: failed` in the baseline manifest when judge shard 3 violated read scope (before PR #746, PR #747, and PR #748 judge read-scope fixes). A subsequent `judge.mjs` recovery pass completed cleanly (21 shards, 235 fresh bundles, 0 retries, 0 outside reads, 0 unrated findings).
- Post-improvement batch (commit `d2756fbe`, after PR #750, PR #751, and PR #752): `openai-codex/gpt-6.3-astra:medium`, `openai-codex/gpt-6.3-astra:high`, and `openai-codex/gpt-6.2-sol:medium`, with `timeoutSeconds: 1800` after timeout resumes, `ast_grep` and `web_search` enabled in `run.mjs` for both code and plan reviewers, and headless Stage 2 verifier `anthropic/claude-sonnet-5-6:high`. Four post-improvement runs exceeded 420 s: `code-57-pr58` (`628.2 s` on `gpt-6.3-astra:medium`, `803.2 s` on `gpt-6.2-sol:medium`, `827.9 s` on `gpt-6.3-astra:high`) and `code-96-r1` on `gpt-6.3-astra:high` (`496.6 s`). All 48 Stage 1 runs, 48 Stage 2 verifier stages, and 34 blinded judge shards (382 fresh bundles, 0 retries) completed with 0 outside reads and 0 unrated findings.

### Baseline (commit a4644fbb, pre-PR #750)

#### Decision: dev

| Measure | gpt-6.3-astra-medium | gpt-6.2-sol-medium |
|---|---:|---:|
| Runs | 16 | 16 |
| Known found per run | 1.69 | 2.06 |
| Escaped per run | 2.06 | 1.69 |
| Escaped per 50 known | 27.50 | 22.50 |
| Diff read mean | - | - |
| Model | openai-codex/gpt-6.3-astra | openai-codex/gpt-6.2-sol |
| Effort | medium | medium |
| Served tier | default | default |
| Wrong findings / runs | 4 / 16 | 9 / 16 |
| Unknown ratings / runs | 0 / 16 | 1 / 16 |
| Reads of missing paths | 0 | 0 |
| Round 1 recall difference from gpt-6.3-astra-medium, 90% interval | - | [0.02, 0.17] |
| Escaped per 50 known difference from gpt-6.3-astra-medium, 90% interval | - | [-8.33, -1.09] |
| Escaped per 50 known on the cases shared with gpt-6.3-astra-medium (this column / gpt-6.3-astra-medium) | - | 22.50 / 27.50 |
| Loop seconds difference from gpt-6.3-astra-medium, 90% interval | - | - |
| Cases with an escaped difference from gpt-6.3-astra-medium | - | 7 |
| Wrong findings more than gpt-6.3-astra-medium, one-sided exact Poisson p | - | 0.1334 |
| Unknown ratings more than gpt-6.3-astra-medium, one-sided exact Poisson p | - | 0.5000 |
| Cases with known defects shared with gpt-6.3-astra-medium | - | 16 |
| Seeded cases of the shared cases with known defects | - | - |
| Escaped per 50 known difference from gpt-6.3-astra-medium, each case weighs 1 (N) | - | -3.13 |

#### Single reviews: dev

| Measure | gpt-6.3-astra-medium | gpt-6.2-sol-medium |
|---|---:|---:|
| Runs | 16 | 16 |
| Model | openai-codex/gpt-6.3-astra | openai-codex/gpt-6.2-sol |
| Effort | medium | medium |
| Served tier | default | default |
| Seconds median | 117.3 | 191.2 |
| Seconds min | 41.2 | 71.3 |
| Seconds max | 186.6 | 256.4 |
| Known found per run | 1.69 | 2.06 |
| Escaped per run | 2.06 | 1.69 |
| Valid extras per run | 5.13 | 5.00 |
| Valid extra defects per run | 1.44 | 1.44 |
| Valid extra plausible per run | 2.56 | 3.00 |
| Valid extra nits per run | 1.13 | 0.56 |
| Wrong per run | 0.25 | 0.56 |
| Unjudged per run | 0.00 | 0.00 |
| Unknown ratings per run | 0.00 | 0.06 |
| Unknown pairs per run | 0.00 | 0.00 |
| Doubtful extras per run | 0.00 | 0.00 |
| Tokens median | 488532 | 929831 |
| Cost USD total | $16.3762 | $6.3446 |

Baseline cost: `$42.50` combined, covering Stage 1 reviewer spend (`$22.72`, from `$16.38` for `gpt-6.3-astra:medium` plus `$6.34` for `gpt-6.2-sol:medium`, Stage 1 only in `manifest.json`) plus the completed `judge.mjs` recovery pass (`$19.78` in `judge-meta.json`, 21 shards, 235 bundles), excluding unrecorded spend from the failed initial judge pass.

### Post-improvement (commit d2756fbe, post-PR #750/#751/#752)

#### Decision: dev

| Measure | gpt-6.3-astra-medium | gpt-6.3-astra-high | gpt-6.2-sol-medium |
|---|---:|---:|---:|
| Runs | 16 | 16 | 16 |
| Known found per run | 1.94 | 2.19 | 2.06 |
| Escaped per run | 1.81 | 1.56 | 1.69 |
| Escaped per 50 known | 24.17 | 20.83 | 22.50 |
| Diff read mean | - | - | - |
| Model | openai-codex/gpt-6.3-astra | openai-codex/gpt-6.3-astra | openai-codex/gpt-6.2-sol |
| Effort | medium | high | medium |
| Served tier | default | default | default |
| Wrong findings / runs | 5 / 16 | 5 / 16 | 6 / 16 |
| Unknown ratings / runs | 0 / 16 | 0 / 16 | 0 / 16 |
| Reads of missing paths | 0 | 0 | 0 |
| Round 1 recall difference from gpt-6.3-astra-medium, 90% interval | - | [-0.01, 0.15] | [-0.04, 0.11] |
| Escaped per 50 known difference from gpt-6.3-astra-medium, 90% interval | - | [-7.26, 0.75] | [-5.30, 2.11] |
| Escaped per 50 known on the cases shared with gpt-6.3-astra-medium (this column / gpt-6.3-astra-medium) | - | 20.83 / 24.17 | 22.50 / 24.17 |
| Loop seconds difference from gpt-6.3-astra-medium, 90% interval | - | - | - |
| Cases with an escaped difference from gpt-6.3-astra-medium | - | 4 | 5 |
| Wrong findings more than gpt-6.3-astra-medium, one-sided exact Poisson p | - | 0.6230 | 0.5000 |
| Unknown ratings more than gpt-6.3-astra-medium, one-sided exact Poisson p | - | 1.0000 | 1.0000 |
| Cases with known defects shared with gpt-6.3-astra-medium | - | 16 | 16 |
| Seeded cases of the shared cases with known defects | - | - | - |
| Escaped per 50 known difference from gpt-6.3-astra-medium, each case weighs 1 (N) | - | -2.29 | -0.21 |

#### Single reviews: dev

| Measure | gpt-6.3-astra-medium | gpt-6.3-astra-high | gpt-6.2-sol-medium |
|---|---:|---:|---:|
| Runs | 16 | 16 | 16 |
| Model | openai-codex/gpt-6.3-astra | openai-codex/gpt-6.3-astra | openai-codex/gpt-6.2-sol |
| Effort | medium | high | medium |
| Served tier | default | default | default |
| Seconds median | 127.8 | 254.8 | 214.8 |
| Seconds min | 46.4 | 52.9 | 57.7 |
| Seconds max | 628.2 | 827.9 | 803.2 |
| Known found per run | 1.94 | 2.19 | 2.06 |
| Escaped per run | 1.81 | 1.56 | 1.69 |
| Valid extras per run | 4.88 | 7.13 | 5.00 |
| Valid extra defects per run | 1.38 | 1.88 | 1.00 |
| Valid extra plausible per run | 2.63 | 3.63 | 3.38 |
| Valid extra nits per run | 0.88 | 1.63 | 0.63 |
| Wrong per run | 0.31 | 0.31 | 0.38 |
| Unjudged per run | 0.00 | 0.00 | 0.00 |
| Unknown ratings per run | 0.00 | 0.00 | 0.00 |
| Unknown pairs per run | 0.00 | 0.00 | 0.00 |
| Doubtful extras per run | 0.00 | 0.00 | 0.00 |
| Tokens median | 568705 | 1303699 | 1016677 |
| Cost USD total | $16.9256 | $32.8791 | $6.4039 |

#### Stages: dev

| Measure | Cd-gpt-6.2-sol-medium | Cd-gpt-6.3-astra-high | Cd-gpt-6.3-astra-medium | C1-gpt-6.2-sol-medium | C1-gpt-6.3-astra-high | C1-gpt-6.3-astra-medium | Pd-gpt-6.2-sol-medium | Pd-gpt-6.3-astra-high | Pd-gpt-6.3-astra-medium | P1-gpt-6.2-sol-medium | P1-gpt-6.3-astra-high | P1-gpt-6.3-astra-medium |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Runs | 2 | 2 | 2 | 6 | 6 | 6 | 2 | 2 | 2 | 6 | 6 | 6 |
| Runs with a complete manager stage | 2 | 2 | 2 | 6 | 6 | 6 | 2 | 2 | 2 | 6 | 6 | 6 |
| Raw recall | 0.57 | 0.57 | 0.57 | 0.26 | 0.43 | 0.30 | 1.00 | 1.00 | 1.00 | 0.75 | 0.68 | 0.64 |
| Kept recall | 0.57 | 0.57 | 0.57 | 0.22 | 0.43 | 0.30 | 1.00 | 1.00 | 1.00 | 0.75 | 0.68 | 0.64 |
| Final loop recall | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a |
| True findings rejected per run | 0.00 | 0.00 | 0.00 | 0.17 | 0.67 | 0.83 | 0.00 | 0.00 | 0.00 | 0.00 | 0.17 | 0.17 |
| Known defects rejected per run | 0.00 | 0.00 | 0.00 | 0.17 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 |
| Kept extra defects per run | 0.00 | 0.50 | 0.00 | 1.50 | 3.33 | 2.33 | 0.50 | 0.50 | 0.50 | 1.00 | 1.33 | 1.17 |
| Extra defects rejected per run | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 |
| Extra plausible rejected per run | 0.00 | 0.00 | 0.00 | 0.00 | 0.17 | 0.33 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 |
| Extra nits rejected per run | 0.00 | 0.00 | 0.00 | 0.00 | 0.50 | 0.50 | 0.00 | 0.00 | 0.00 | 0.00 | 0.17 | 0.17 |
| Wrong rejected per run | 0.00 | 0.50 | 0.00 | 0.00 | 0.00 | 0.17 | 0.00 | 0.00 | 0.00 | 0.17 | 0.33 | 0.50 |
| Wrong kept per run | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.83 | 0.33 | 0.17 |
| Verifier seconds median | 47.0 | 81.4 | 43.6 | 93.8 | 114.3 | 108.0 | 26.1 | 29.4 | 22.0 | 75.1 | 85.2 | 72.8 |
| Verifier cost USD total | $0.7816 | $1.1850 | $0.6662 | $3.6629 | $4.6951 | $3.6637 | $0.3765 | $0.4314 | $0.3014 | $2.9065 | $3.5505 | $2.6209 |

Post-improvement aggregate task cost across the 48 runs (not fresh-only batch spend): `$109.77` total, consisting of `$56.21` Stage 1 reviewer aggregate (`$16.93` for `gpt-6.3-astra:medium`, `$32.88` for `gpt-6.3-astra:high`, and `$6.40` for `gpt-6.2-sol:medium`; `$21.59` across 24 fresh reviewer tasks plus `$34.62` across 24 cached reviewer tasks reused across timeout resumes in the same workspace), `$24.84` Stage 2 verifier, and `$28.72` blinded judge.

### Observations and limits

- Between the two batches (n=1 per case, separate judge passes, changed runner tools and timeouts, and no cross-batch control), `gpt-6.3-astra:medium` recall rose from 27/60 (45.0%) to 31/60 (51.7%) and extra nits fell from 18 to 14, while wrong findings rose from 4 to 5, extra defects moved from 23 to 22, and extra plausible moved from 41 to 42 (`$16.38` to `$16.93` Stage 1). `gpt-6.2-sol:medium` stayed flat at 33/60 (55.0%) raw recall, while wrong findings fell from 9 to 6, unknown ratings fell from 1 to 0, re-argued decisions fell from 2 to 1, extra defects fell from 23 to 16, extra plausible rose from 48 to 54, and extra nits moved from 9 to 10 (`$6.34` to `$6.40` Stage 1).
- `gpt-6.3-astra:high` led recall at 35/60 (58.3%; 14/30 code, 21/30 plan) and 30 extra defects, with pooled `W` difference `-3.33` escaped per 50 known (`20.83` vs `24.17`, 90% paired bootstrap interval `[-7.26, 0.75]`) and equal-case-weight decision measure `N = -2.29` (no interval reported; directional only at n=1 on 16 dev cases).
- Stage 2 `review-verifier` (`anthropic/claude-sonnet-5-6:high`) kept 68/68 extra defects across all 48 runs and lost 0 known defects on both Astra configs and 1 known defect on `gpt-6.2-sol:medium` (`D96-D3` on `code-96-r1`). Across the remaining findings, it filtered (rejected or downgraded) valid `plausible` extras (2/42 on `gpt-6.3-astra:medium`, 1/58 on `gpt-6.3-astra:high` via `downgrade`, 0/54 on `gpt-6.2-sol:medium`), nits (4/14 on `gpt-6.3-astra:medium`, 4/26 on `gpt-6.3-astra:high`, 0/10 on `gpt-6.2-sol:medium`), and wrong findings (4/5 on `gpt-6.3-astra:medium`, 3/5 on `gpt-6.3-astra:high`, 1/6 on `gpt-6.2-sol:medium`).
- Tool and latency notes: Stage 1 `web_search` ran 25 queries cleanly (14 on `gpt-6.3-astra:high`, 9 on `gpt-6.2-sol:medium`, 2 on `gpt-6.3-astra:medium`, 0 read-scope violations; Stage 2 verifier ran 27 additional `web_search` queries). Neither Stage 1 reviewers nor Stage 2 verifiers invoked `ast_grep` on these 16 cases. `www.gnu.org` URL fetches timed out (about 120 s per failed fetch, headless fallback included) 18 times in Stage 1: 14 times on `code-57-pr58` (4 on `gpt-6.3-astra:medium`, 4 on `gpt-6.3-astra:high`, 6 on `gpt-6.2-sol:medium`), driving the max-seconds tail (628.2 s to 827.9 s), plus 1 on each config in `code-96-r1` and 1 on `gpt-6.3-astra:high` in `plan-57-r1`.
- Judge and verifier family overlap: the judge (`anthropic/claude-opus-5-6:high`) stayed cross-family relative to all Stage 1 reviewers (`openai-codex`) and blinded from `manager/verdicts.md`, but shared the Anthropic family with the Stage 2 verifier (`anthropic/claude-sonnet-5-6:high`) because no third-family judge provider was active in `omp` during the run.

### Decision

Keep `code_reviewer` and `plan_reviewer` at `openai-codex/gpt-6.3-astra:medium` for routine rounds. Use `review-verifier` selectively for high-stakes or noisy rounds. Confirm `gpt-6.3-astra:high` for `code_reviewer` with multi-run testing before any default config change.

## 2026-12-24: dev-smoke-code-8 3-run confirmation (gpt-6.3-astra:medium vs gpt-6.3-astra:high with Stage 2 verifier)

### Setup and validity

- Runtime and harness: `omp 19.8.14`, headless `scripts/run.mjs` (`--preset dev-smoke-code-8 --runs 3 --concurrency 4 --timeout 1800 --verifier anthropic/claude-sonnet-5-6:high --judge-model anthropic/claude-opus-5-6 --judge-effort high --judge-concurrency 4`), `8` deduplicated dev code cases (`6` `C1` full + `2` `Cd` delta, `30` known defects/run = `90` known-defect opportunities/config across `3` runs, `0` held-out cases).
- Commit and stage completion: Stage 1 and Stage 2 ran on repo commit `717132b9e908dbefad36761135eac76c4b7e5971` (baseline ref `cli-v0.43.2`, post PR #750, #751, #752, #753, #754). All `48/48` Stage 1 reviewer runs (`24/24` per config, all fresh) and `48/48` Stage 2 verifier runs completed with `0` outside reads and `0` missing-path reads.
- Judge completion and recovery disclosure: `manifest.json` records `status: "failed"` from the initial pass when judge shard 22 failed read scope on a mixed allowed URL + local `grep` list, and a first `judge.mjs` resume failed at shard 11 for the same bug. Across those two passes, `360` finding bundles (`30` shards) completed and cached cleanly (`$18.88` across `20` completed shards in pass 1 with `1` malformed-response retry on shard 3, plus `$7.88` across `10` completed shards in pass 2). After PR #755 (`33e699e14b485017e79d34b85871bde804a548db`) fixed isolated `url-search/` scope on mixed URL+local lists, the final `judge.mjs` pass reused all `360` cached bundles and scored the remaining `138` fresh bundles across `12` shards (`0` retries, `0` outside reads, `$9.74` in `judge-meta.json`; `$36.50` sum of all `42` completed judge shards across the three passes), leaving `0` unjudged findings and `0` unknown ratings across all `498` findings. Both `$18.88` (pass 1) and `$36.50` (sum of `42` completed shards across the three passes) exclude the malformed first attempt of pass 1 shard 3, the two scope-rejected shards (pass 1 shard 22 and pass 2 shard 11), and any aborted in-flight shards from the two pre-PR #755 aborts.

### Decision: dev

| Measure | gpt-6.3-astra-medium | gpt-6.3-astra-high |
|---|---:|---:|
| Runs | 24 | 24 |
| Known found per run | 1.29 | 1.75 |
| Escaped per run | 2.46 | 2.00 |
| Escaped per 50 known | 32.78 | 26.67 |
| Diff read mean | - | - |
| Model | openai-codex/gpt-6.3-astra | openai-codex/gpt-6.3-astra |
| Effort | medium | high |
| Served tier | default | default |
| Wrong findings / runs | 7 / 24 | 7 / 24 |
| Unknown ratings / runs | 0 / 24 | 0 / 24 |
| Reads of missing paths | 0 | 0 |
| Round 1 recall difference from gpt-6.3-astra-medium, 90% interval | - | [0.04, 0.19] |
| Escaped per 50 known difference from gpt-6.3-astra-medium, 90% interval | - | [-9.44, -2.00] |
| Escaped per 50 known on the cases shared with gpt-6.3-astra-medium (this column / gpt-6.3-astra-medium) | - | 26.67 / 32.78 |
| Loop seconds difference from gpt-6.3-astra-medium, 90% interval | - | - |
| Cases with an escaped difference from gpt-6.3-astra-medium | - | 3 |
| Wrong findings more than gpt-6.3-astra-medium, one-sided exact Poisson p | - | 0.6047 |
| Unknown ratings more than gpt-6.3-astra-medium, one-sided exact Poisson p | - | 1.0000 |
| Cases with known defects shared with gpt-6.3-astra-medium | - | 8 |
| Seeded cases of the shared cases with known defects | - | 0 of 8 (0.00) |
| Escaped per 50 known difference from gpt-6.3-astra-medium, each case weighs 1 (N) | - | -4.34 |

### Single reviews: dev

| Measure | gpt-6.3-astra-medium | gpt-6.3-astra-high |
|---|---:|---:|
| Runs | 24 | 24 |
| Model | openai-codex/gpt-6.3-astra | openai-codex/gpt-6.3-astra |
| Effort | medium | high |
| Served tier | default | default |
| Seconds median | 145.9 | 352.9 |
| Seconds min | 53.2 | 158.8 |
| Seconds max | 523.4 | 740.5 |
| Known found per run | 1.29 | 1.75 |
| Escaped per run | 2.46 | 2.00 |
| Valid extras per run | 6.58 | 10.71 |
| Valid extra defects per run | 1.67 | 2.17 |
| Valid extra plausible per run | 3.63 | 6.13 |
| Valid extra nits per run | 1.29 | 2.42 |
| Wrong per run | 0.29 | 0.29 |
| Unjudged per run | 0.00 | 0.00 |
| Unknown ratings per run | 0.00 | 0.00 |
| Unknown pairs per run | 0.00 | 0.00 |
| Doubtful extras per run | 0.00 | 0.00 |
| Tokens median | 780789 | 2044061 |
| Cost USD total | $30.6371 | $61.2271 |

### Stages: dev

| Measure | Cd-gpt-6.3-astra-high | Cd-gpt-6.3-astra-medium | C1-gpt-6.3-astra-high | C1-gpt-6.3-astra-medium |
|---|---:|---:|---:|---:|
| Runs | 6 | 6 | 18 | 18 |
| Runs with a complete manager stage | 6 | 6 | 18 | 18 |
| Raw recall | 0.57 | 0.43 | 0.43 | 0.32 |
| Kept recall | 0.57 | 0.43 | 0.42 | 0.32 |
| Final loop recall | n/a | n/a | n/a | n/a |
| True findings rejected per run | 0.17 | 0.00 | 0.56 | 0.22 |
| Known defects rejected per run | 0.00 | 0.00 | 0.06 | 0.00 |
| Kept extra defects per run | 0.00 | 0.00 | 2.89 | 2.22 |
| Extra defects rejected per run | 0.00 | 0.00 | 0.00 | 0.00 |
| Extra plausible rejected per run | 0.00 | 0.00 | 0.00 | 0.00 |
| Extra nits rejected per run | 0.17 | 0.00 | 0.50 | 0.22 |
| Wrong rejected per run | 0.17 | 0.00 | 0.11 | 0.22 |
| Wrong kept per run | 0.33 | 0.17 | 0.11 | 0.11 |
| Verifier seconds median | 78.2 | 47.9 | 119.6 | 85.8 |
| Verifier cost USD total | $3.7056 | $2.0913 | $13.7829 | $11.0611 |

### Cost summary

- Stage 1 reviewers (`48` fresh): `$91.86` (`$30.64` `gpt-6.3-astra:medium`, `$61.23` `gpt-6.3-astra:high`, `2.00x`).
- Stage 2 verifier (`48` fresh): `$30.64` (`$13.15` on `medium` runs, `$17.49` on `high` runs).
- Blinded judge: `$9.74` in final `judge-meta.json` (`138` fresh + `360` cached bundles); `$36.50` sum of `42` completed shards across the three passes (`$18.88` pass 1, `$7.88` pass 2, `$9.74` pass 3). Both `$18.88` (pass 1) and `$36.50` (sum of `42` completed shards across the three passes) exclude the malformed first attempt of pass 1 shard 3, the two scope-rejected shards (pass 1 shard 22 and pass 2 shard 11), and any aborted in-flight shards from the two pre-PR #755 aborts.

### Observations and limits

- Recall and escaped defects: `gpt-6.3-astra:high` found `42/90` known defects (`46.7%` pooled recall, `42.7%` unweighted mean across the `8` cases) vs `31/90` (`34.4%` pooled, `34.0%` unweighted mean) for `gpt-6.3-astra:medium`, with Round 1 recall difference 90% paired bootstrap interval `[0.04, 0.19]`. Pooled `W` (`Escaped per 50 known`) dropped from `32.78` to `26.67` (difference `-6.11`, 90% paired bootstrap interval `[-9.44, -2.00]`, upper bound below `0`). Equal-case-weight decision measure `N = -4.34` (no interval reported). All `3` cases with an escaped difference favored `high`: `code-100-r3-d115` (`1.00` vs `0.75`), `code-102-r1` (`0.61` vs `0.39`), and `code-96-r1` (`0.56` vs `0.33`); the other `5` cases tied (`code-57-pr58` at `1.00`, `code-14-pr15` at `0.25`, and `code-22-pr24`, `code-89-r1`, `code-123-r4-e146` at `0.00`).
- Extras, wrong findings, and latency/cost trade-off: Raw wrong findings matched at `7/24` on both configs (one-sided exact Poisson `p = 0.6047`); equal observed counts on `24` runs do not establish statistical equivalence. `gpt-6.3-astra:high` found more valid extras in every quality tier (`52` vs `40` extra defects, `147` vs `87` extra plausible, `58` vs `31` extra nits) at `2.00x` Stage 1 USD cost (`$61.23` vs `$30.64`), `2.62x` median tokens (`2,044,061` vs `780,789`), and `2.42x` median wall time (`352.9 s` vs `145.9 s`).
- Stage 2 verifier (`anthropic/claude-sonnet-5-6:high`): Kept `100%` of extra defects (`52/52` on `high`, `40/40` on `medium`) and `100%` of extra plausible findings (`147/147` on `high`, `87/87` on `medium`). Kept `31/31` known defects on `medium` and `41/42` on `high` (`1` known defect rejected: `D96-D3` on `code-96-r1` `high` `run-2`, the same defect the verifier rejected on `gpt-6.2-sol:medium` in the prior batch). In these verdict counts, `reject` eliminates a finding whereas `downgrade` lowers its severity without eliminating it. On `high` (`304` raw findings: `290` `keep`, `9` `downgrade`, `5` `reject`), it filtered `10/58` nits (`3` rejected/eliminated, `7` downgraded) and `3/7` wrong findings (`1` rejected/eliminated, `2` downgraded), leaving `4/24` runs with `keep` wrong findings (`4/290 = 1.4%` of `keep` findings, `4/304 = 1.3%` of raw findings). On `medium` (`194` raw findings: `186` `keep`, `6` `downgrade`, `2` `reject`), it filtered `4/31` nits (`1` rejected/eliminated, `3` downgraded) and `4/7` wrong findings (`1` rejected/eliminated, `3` downgraded), leaving `3/24` runs with `keep` wrong findings (`3/186 = 1.6%` of `keep` findings, `3/194 = 1.5%` of raw findings).
- Tool and latency notes: Stage 1 `web_search` ran `17` queries (`14` on `high`, `3` on `medium`) and Stage 2 verifier ran `38` queries (`24` on `high`, `14` on `medium`), with `0` read-scope violations; `ast_grep` ran `0` times in both stages. Failed `www.gnu.org` URL fetches occurred `40` times in Stage 1 (`25` on `high`: `14` in `code-57-pr58`, `8` in `code-96-r1`, `3` in `code-102-r1`; `15` on `medium`: `11` in `code-57-pr58`, `4` in `code-96-r1`) and `3` times in Stage 2 (`2` on `high`, `1` on `medium`), contributing to the upper wall-time tail (`max 740.5 s` on `high`, `523.4 s` on `medium`).
- Family overlap and sample limits: The blinded judge (`anthropic/claude-opus-5-6:high`) was cross-family relative to the `openai-codex` Stage 1 reviewers and blinded from `manager/verdicts.md`, but shared the Anthropic family with the `anthropic/claude-sonnet-5-6:high` Stage 2 verifier. The `8` dev code cases are below the full ship-decision sample size (`0` held-out cases spent); this entry records an owner decision for `code_reviewer` effort only.

### Decision

This is an owner-authorized dev-only effort decision for `code_reviewer`, not a formal ship or equivalence pass under `SKILL.md` Decisions. This batch used `8` repeated dev code cases, `0` held-out cases, no `--margin`, no batch controls, and no second judge, so `W` and its interval are informative rather than a formal gate.

The owner decision rests on four criteria, thresholds, and observed values:

1. Valid completion (`24/24` valid runs per config, `0` outside reads, `0` unjudged findings, `48/48` complete verifier stages): observed `24/24` each, `0` outside reads, `0` unjudged, and `48/48` complete verifiers.
2. Higher recall with dev-only pooled `W` 90% paired bootstrap interval wholly below `0` and equal-case-weight `N < 0`: observed `42/90` (`46.7%`) vs `31/90` (`34.4%`) pooled recall (`42.7%` vs `34.0%` unweighted mean), pooled `W` `26.67` vs `32.78` (90% CI `[-9.44, -2.00]`), and `N = -4.34`.
3. No statistically significant rise in raw wrong findings (`one-sided exact Poisson p >= 0.05`) and comparable `keep` wrong findings after Stage 2 verification: observed `7/24` vs `7/24` (`p = 0.6047`; equal counts on `24` runs do not establish statistical equivalence), and `4/24` (`4/290 = 1.4%` of `keep` findings, `4/304 = 1.3%` of raw) vs `3/24` (`3/186 = 1.6%` of `keep` findings, `3/194 = 1.5%` of raw) after Stage 2 verification.
4. Prominent cost and wall-time trade-off accepted by the owner for `code_reviewer`: `2.00x` Stage 1 USD cost (`$61.23` vs `$30.64`), `2.42x` median wall time (`352.9 s` vs `145.9 s`), and `2.62x` median tokens (`2,044,061` vs `780,789`) in exchange for `+12.2` percentage points pooled recall (`+11` known defects and `+12` extra defects across `24` runs).

Promote `code_reviewer` in `SoT/.omp/config.yml` from `openai-codex/gpt-6.3-astra:medium` to `openai-codex/gpt-6.3-astra:high`. Keep `plan_reviewer` and `reviewer` at `openai-codex/gpt-6.3-astra:medium`. Keep `review-verifier` at `anthropic/claude-sonnet-5-6:high` as an optional Stage 2 verifier.

## Run 2026-12-24: dev-smoke-16 6-config Claude comparison (opus-5-6 and sonnet-5-6 across medium, high, xhigh)

### Setup and validity

- Runtime and harness: `omp 19.8.14`, headless `scripts/run.mjs` on preset `dev-smoke-16` (`8` code cases: `6` `C1` full and `2` `Cd` delta, `30` known defects per run; `8` plan cases: `6` `P1` full and `2` `Pd` delta, `30` known defects per run; `60` known defects per run, `120` known-defect opportunities per config across `2` runs, `0` held-out cases), repo commit `96ddadf5b6c69d144cd8c1376c0b0fc978c9280c` (`96ddadf5`, baseline ref `cli-v0.44.0`), `runs: 2`, `timeoutSeconds: 1800`.
- Configs (`6` total, `32` runs per config, `192` total tasks): `anthropic/claude-opus-5-6` and `anthropic/claude-sonnet-5-6` at `medium`, `high`, and `xhigh`.
- Verifier and judge: cross-family Stage 2 verifier `openai-codex/gpt-6.3-astra:medium` and cross-family blinded judge `openai-codex/gpt-6.3-astra:high`. The judge and verifier share the OpenAI family (`openai-codex`) while remaining cross-family relative to all Anthropic Stage 1 reviewers; the judge evaluates blinded Stage 1 findings only (blinded from `manager/verdicts.md`).
- Wave 1 and Wave 2 execution and replacement history (`run.log`, `run-wave2.log`, `run-wave2-resume.log`, `report-wave1.md`, and `manifest-wave1.json`):
  - Wave 1 ran `3` configs (`claude-opus-5-6:medium`, `claude-opus-5-6:high`, `claude-sonnet-5-6:xhigh`) for `96/96` fresh Stage 1 runs (`$163.76`), `96` fresh Stage 2 verifiers (`$41.58`), and judge pass 1 (`$31.57`, `$236.90` total). `readScope` invalidated `8` Wave 1 runs, leaving them uncached.
  - The initial Wave 2 invocation extended the workspace to all `6` configs, reused `88` cached Wave 1 Stage 1 runs, and ran `104` fresh Stage 1 runs (`96` new config runs plus `8` uncached Wave 1 replacements, `$158.01`) and `90` fresh Stage 2 verifiers (`$40.10`, `81` cached) before stopping during Stage 2 on a server restart (`171/189` completed).
  - The Wave 2 resume reused `183` cached Stage 1 runs and `169` cached Stage 2 tasks, and ran `9` fresh Stage 1 replacements (`$11.80`, including `3` Wave 1 runs replaced a second time) and `20` fresh Stage 2 verifiers (`$7.22`).
  - Total actual workspace execution across all `3` invocations: `209` fresh Stage 1 runs (`192` retained plus `17` replaced uncached runs) for `$333.57`, `206` fresh Stage 2 verifiers for `$88.90`, and `$64.39` cumulative judge spend across `3` passes (`$486.86` total logged spend). Retained-run totals are `$306.60` across all `192` retained Stage 1 runs (`$304.39` across the `190` valid runs) and `$81.50` across retained Stage 2 runs.
- Judge passes (`judge-meta.json`):
  - Pass 1 (Wave 1): `complete`, `43/43` shards, `490` fresh bundles (`0` cached), `1` retry, `$30.84` kept shards plus `1` discarded shard (`263,260` tokens, `$0.73`), `$31.57` pass total.
  - Pass 2 (Wave 2): `failed` after `42/45` shards (`952` total bundles, `444` cached, `508` fresh, `0` retries, `$29.36` kept shards plus `3` discarded shards totaling `455,648` tokens and `$1.47`) when judge shard 40 violated read scope (`read: /-1`).
  - Pass 3 (Wave 2 resume): `complete`, `3/3` final shards (`952` total bundles, `916` cached, `36` fresh, `0` retries, `0` discarded shards, `$1.99`, `873,096` tokens).
  - Cumulative judge totals across all `3` passes: `$64.39` (`23,629,207` tokens), including `$2.20` discarded across `4` aborted or retried shards, leaving `952/952` bundles judged and `0` unjudged findings.
- Invalid runs (`2` of `192` retained runs remained invalid after those retries and are excluded from summary, decision, single-review, and stage tables):
  - `code-100-r3-d115/Cd-claude-sonnet-5-6-medium/run-2`: `delta: read outside its inputs: work/*`
  - `ud-100-r1/P1-claude-opus-5-6-high/run-2`: `plan: read outside its inputs: grep result: omp://cli-reference.md, grep result: omp://environment-variables.md, grep result: omp://extensions.md, and 16 more` (`omp://` grep results)

### Decision: dev

| Measure | claude-opus-5-6-medium | claude-opus-5-6-high | claude-opus-5-6-xhigh | claude-sonnet-5-6-medium | claude-sonnet-5-6-high | claude-sonnet-5-6-xhigh |
|---|---:|---:|---:|---:|---:|---:|
| Runs | 32 | 31 | 32 | 31 | 32 | 32 |
| Known found per run | 1.19 | 1.45 | 1.75 | 1.35 | 1.50 | 1.47 |
| Escaped per run | 2.56 | 2.29 | 2.00 | 2.39 | 2.25 | 2.28 |
| Escaped per 50 known | 34.17 | 30.60 | 26.67 | 31.90 | 30.00 | 30.42 |
| Diff read mean | 1.00 | 1.00 | 1.00 | 1.00 | 1.00 | 1.00 |
| Model | anthropic/claude-opus-5-6 | anthropic/claude-opus-5-6 | anthropic/claude-opus-5-6 | anthropic/claude-sonnet-5-6 | anthropic/claude-sonnet-5-6 | anthropic/claude-sonnet-5-6 |
| Effort | medium | high | xhigh | medium | high | xhigh |
| Served tier | - | - | - | - | - | - |
| Wrong findings / runs | 3 / 32 | 3 / 31 | 3 / 32 | 3 / 31 | 3 / 32 | 4 / 32 |
| Unknown ratings / runs | 3 / 32 | 6 / 31 | 5 / 32 | 2 / 31 | 1 / 32 | 4 / 32 |
| Reads of missing paths | 0 | 0 | 0 | 0 | 0 | 0 |
| Round 1 recall difference from claude-opus-5-6-medium, 90% interval | - | [0.01, 0.17] | [0.08, 0.23] | [-0.04, 0.17] | [-0.01, 0.18] | [-0.02, 0.17] |
| Escaped per 50 known difference from claude-opus-5-6-medium, 90% interval | - | [-8.33, -0.38] | [-11.36, -3.77] | [-8.33, 1.89] | [-8.93, 0.46] | [-8.33, 0.76] |
| Escaped per 50 known on the cases shared with claude-opus-5-6-medium (this column / claude-opus-5-6-medium) | - | 30.00 / 34.17 | 26.67 / 34.17 | 31.25 / 34.17 | 30.00 / 34.17 | 30.42 / 34.17 |
| Loop seconds difference from claude-opus-5-6-medium, 90% interval | - | - | - | - | - | - |
| Cases with an escaped difference from claude-opus-5-6-medium | - | 9 | 12 | 12 | 10 | 7 |
| Wrong findings more than claude-opus-5-6-medium, one-sided exact Poisson p | - | 0.6413 | 0.6563 | 0.6413 | 0.6563 | 0.5000 |
| Unknown ratings more than claude-opus-5-6-medium, one-sided exact Poisson p | - | 0.2385 | 0.3633 | 0.8024 | 0.9375 | 0.5000 |
| Cases with known defects shared with claude-opus-5-6-medium | - | 16 | 16 | 16 | 16 | 16 |
| Seeded cases of the shared cases with known defects | - | - | - | - | - | - |
| Escaped per 50 known difference from claude-opus-5-6-medium, each case weighs 1 (N) | - | -6.74 | -8.88 | -2.76 | -3.70 | -2.63 |

### Single reviews: dev

| Measure | claude-opus-5-6-medium | claude-opus-5-6-high | claude-opus-5-6-xhigh | claude-sonnet-5-6-medium | claude-sonnet-5-6-high | claude-sonnet-5-6-xhigh |
|---|---:|---:|---:|---:|---:|---:|
| Runs | 32 | 31 | 32 | 31 | 32 | 32 |
| Model | anthropic/claude-opus-5-6 | anthropic/claude-opus-5-6 | anthropic/claude-opus-5-6 | anthropic/claude-sonnet-5-6 | anthropic/claude-sonnet-5-6 | anthropic/claude-sonnet-5-6 |
| Effort | medium | high | xhigh | medium | high | xhigh |
| Served tier | - | - | - | - | - | - |
| Seconds median | 108.3 | 148.6 | 292.8 | 102.6 | 180.4 | 388.1 |
| Seconds min | 24.8 | 34.2 | 44.1 | 22.5 | 41.3 | 66.5 |
| Seconds max | 158.9 | 220.1 | 441.9 | 154.5 | 263.5 | 694.9 |
| Known found per run | 1.19 | 1.45 | 1.75 | 1.35 | 1.50 | 1.47 |
| Escaped per run | 2.56 | 2.29 | 2.00 | 2.39 | 2.25 | 2.28 |
| Valid extras per run | 3.19 | 3.13 | 4.19 | 2.23 | 3.28 | 4.00 |
| Valid extra defects per run | 1.75 | 1.71 | 2.44 | 1.26 | 1.84 | 2.06 |
| Valid extra plausible per run | 1.03 | 1.00 | 1.38 | 0.74 | 1.09 | 1.53 |
| Valid extra nits per run | 0.41 | 0.42 | 0.38 | 0.23 | 0.34 | 0.41 |
| Wrong per run | 0.09 | 0.10 | 0.09 | 0.10 | 0.09 | 0.13 |
| Unjudged per run | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 |
| Unknown ratings per run | 0.09 | 0.19 | 0.16 | 0.06 | 0.03 | 0.13 |
| Unknown pairs per run | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 |
| Doubtful extras per run | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 |
| Tokens median | 560910 | 820203 | 1466338 | 810897 | 1198446 | 3773153 |
| Cost USD total | $47.6209 | $57.2572 | $88.5741 | $21.9593 | $32.2114 | $56.7687 |

### Stages: dev

| Measure | Cd-claude-opus-5-6-high | Cd-claude-opus-5-6-medium | Cd-claude-opus-5-6-xhigh | Cd-claude-sonnet-5-6-high | Cd-claude-sonnet-5-6-medium | Cd-claude-sonnet-5-6-xhigh | C1-claude-opus-5-6-high | C1-claude-opus-5-6-medium | C1-claude-opus-5-6-xhigh | C1-claude-sonnet-5-6-high | C1-claude-sonnet-5-6-medium | C1-claude-sonnet-5-6-xhigh | Pd-claude-opus-5-6-high | Pd-claude-opus-5-6-medium | Pd-claude-opus-5-6-xhigh | Pd-claude-sonnet-5-6-high | Pd-claude-sonnet-5-6-medium | Pd-claude-sonnet-5-6-xhigh | P1-claude-opus-5-6-high | P1-claude-opus-5-6-medium | P1-claude-opus-5-6-xhigh | P1-claude-sonnet-5-6-high | P1-claude-sonnet-5-6-medium | P1-claude-sonnet-5-6-xhigh |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Runs | 4 | 4 | 4 | 4 | 3 | 4 | 12 | 12 | 12 | 12 | 12 | 12 | 4 | 4 | 4 | 4 | 4 | 4 | 11 | 12 | 12 | 12 | 12 | 12 |
| Runs with a complete manager stage | 4 | 4 | 4 | 4 | 3 | 4 | 12 | 12 | 12 | 12 | 12 | 12 | 4 | 4 | 4 | 4 | 4 | 4 | 11 | 12 | 12 | 12 | 12 | 12 |
| Raw recall | 0.43 | 0.36 | 0.29 | 0.36 | 0.30 | 0.43 | 0.24 | 0.20 | 0.33 | 0.37 | 0.33 | 0.33 | 1.00 | 0.50 | 1.00 | 0.50 | 0.50 | 0.50 | 0.46 | 0.39 | 0.59 | 0.43 | 0.39 | 0.43 |
| Kept recall | 0.43 | 0.36 | 0.29 | 0.36 | 0.30 | 0.43 | 0.22 | 0.20 | 0.33 | 0.37 | 0.33 | 0.30 | 1.00 | 0.50 | 1.00 | 0.50 | 0.50 | 0.50 | 0.46 | 0.39 | 0.59 | 0.43 | 0.39 | 0.43 |
| Final loop recall | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a |
| True findings rejected per run | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.08 | 0.00 | 0.08 | 0.00 | 0.00 | 0.17 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 |
| Known defects rejected per run | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.08 | 0.00 | 0.00 | 0.00 | 0.00 | 0.08 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 |
| Kept extra defects per run | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 2.92 | 2.67 | 4.33 | 3.17 | 1.92 | 3.50 | 0.00 | 0.50 | 0.00 | 0.50 | 0.50 | 0.50 | 1.64 | 1.83 | 2.17 | 1.58 | 1.17 | 1.83 |
| Extra defects rejected per run | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 |
| Extra plausible rejected per run | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.08 | 0.00 | 0.00 | 0.08 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 |
| Extra nits rejected per run | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 |
| Wrong rejected per run | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.17 | 0.17 | 0.08 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.08 | 0.00 | 0.00 | 0.08 | 0.00 |
| Wrong kept per run | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.08 | 0.00 | 0.08 | 0.17 | 0.00 | 0.17 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.08 | 0.08 | 0.17 | 0.17 |
| Extra nits downgraded per run | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 |
| Wrong downgraded per run | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.08 | 0.08 | 0.08 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 |
| Total downgraded per run | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.08 | 0.08 | 0.17 | 0.00 | 0.00 | 0.08 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 |
| Verifier seconds median | 32.1 | 34.8 | 32.1 | 31.1 | 35.7 | 32.8 | 73.0 | 72.7 | 157.0 | 61.0 | 58.7 | 84.9 | 18.0 | 16.1 | 18.8 | 18.6 | 14.5 | 17.9 | 36.9 | 30.8 | 42.8 | 33.0 | 26.8 | 25.2 |
| Verifier cost USD total | $1.9586 | $1.9836 | $1.9198 | $1.1451 | $0.9467 | $1.8605 | $7.3767 | $7.0081 | $8.9472 | $7.0047 | $6.4335 | $8.1816 | $0.7903 | $0.6851 | $0.8494 | $0.6839 | $0.7511 | $0.7987 | $3.5817 | $3.7361 | $4.1052 | $3.3942 | $3.1684 | $3.2769 |

### Observations and limits

- `claude-opus-5-6:xhigh` led Claude recall with `W = 26.67` escaped per 50 known, `N = -8.88`, 90% paired bootstrap interval `[-11.36, -3.77]` on `W` against `claude-opus-5-6:medium`, `$88.57` Stage 1 spend, and `292.8 s` median wall time.
- `claude-sonnet-5-6:high` dominated `claude-sonnet-5-6:xhigh` on the decision, cost, latency, and `C1` metrics: `W` `30.00` vs `30.42`, equal-case-weight `N = -3.70` vs `-2.63` against `claude-opus-5-6:medium`, `C1` raw recall `0.37` vs `0.33`, `48` vs `47` known defects found out of `120`, median wall time `180.4 s` vs `388.1 s`, Stage 1 spend `$32.21` vs `$56.77`, wrong findings `3/32` vs `4/32`, and unknown ratings `1/32` vs `4/32`.
- Against `claude-opus-5-6:high`, `claude-sonnet-5-6:high` had a mixed trade-off rather than dominance: it cost less (`$32.21` across `32` valid runs vs `$57.26` across `31` valid runs), achieved higher `C1` raw recall (`0.37` vs `0.24`), and had fewer unknown ratings (`1/32` vs `6/31`), while running `21.4%` slower (`180.4 s` vs `148.6 s` median), tying on shared-case `W` (`30.00` vs `30.00`, because `claude-opus-5-6:high`'s `30.60` pooled `W` reflects the excluded `ud-100-r1` run), and trailing on equal-case-weight `N` against `claude-opus-5-6:medium` (`-3.70` vs `-6.74`). Staying on Sonnet as the reviewer fallback still protects Opus capacity for the main session and its `task` agents.
- Cross-family comparison caveat: comparing these Claude runs against earlier GPT-6.3 Astra runs spans different judge families (`openai-codex/gpt-6.3-astra:high` here vs `anthropic/claude-opus-5-6:high` for Astra) and is directional only (`dev-smoke-16`, `runs: 2`, `0` held-out cases).

### Decision

This is a directional, dev-only owner decision on `16` dev cases (`0` held-out cases spent), not a formal equivalence or ship-gate pass (`claude-sonnet-5-6:high` found `48` vs `47` known defects out of `120` for `claude-sonnet-5-6:xhigh`). Move `retry.fallbackChains` for `reviewer`, `code_reviewer`, and `plan_reviewer` in `SoT/.omp/config.yml` from `anthropic/claude-sonnet-5-6:xhigh` to `anthropic/claude-sonnet-5-6:high`. Keep `claude-opus-5-6` off the reviewer fallback chains so a failed review round does not draw on the Opus capacity reserved for the main session and its `task` agents.

## Run 2026-12-25: dev-smoke-16 A/B test of PR #759 (main vs PR #759, gpt-6.3-astra:high, claude-opus-5-6:high verifier and judge)

### Setup and validity

- Runtime and harness: `omp 19.8.14`, headless `scripts/run.mjs` on preset `dev-smoke-16` (`8` code cases, `30` known defects per run = `60` code opportunities; `8` plan cases, `30` known defects per run = `60` plan opportunities; `120` known-defect opportunities per arm across `2` runs, `0` held-out cases), baseline ref `cli-v0.44.0`, `runs: 2`, `concurrency: 5`, `timeoutSeconds: 1800`.
- Arms: baseline `main` at `96ddadf5b6c69d144cd8c1376c0b0fc978c9280c` (`96ddadf5`) vs candidate closed PR #759 at `4d79f1399e29be53a4283028c247571f9ea5d8f9` (`4d79f139`), both running Stage 1 reviewer `openai-codex/gpt-6.3-astra:high` (`32/32` fresh valid runs per arm, `0` failed tasks, `0` invalid runs). PR #759 (`4d79f139`) modified both `SoT/.omp/plugin/skills/code-reviewer/SKILL.md` and `SoT/.omp/plugin/agents/review-verifier.md`, so both the code-reviewer prompt and the verifier prompt differed between arms while `plan-reviewer` stayed unchanged.
- Verifier and judge: both Stage 2 verifier and blinded judge ran `anthropic/claude-opus-5-6:high`, sharing the Anthropic family while remaining cross-family relative to the OpenAI Stage 1 reviewer (`openai-codex/gpt-6.3-astra:high`). The judge evaluates blinded Stage 1 findings only (blinded from `manager/verdicts.md`).
- Spend (`manifest.json` and `judge-meta.json`):
  - Baseline (`main` `96ddadf5`): `$133.71` total (`$72.75` Stage 1 reviewers, `$35.48` Stage 2 verifier, `$25.49` blinded judge across `29/29` shards, `324` fresh bundles, `7,822,400` tokens, `0` retries, `0` failed tasks, `0` discarded judge shards).
  - Candidate (PR #759 `4d79f139`): `$126.85` total (`$70.69` Stage 1 reviewers, `$32.29` Stage 2 verifier, `$23.87` blinded judge across `27/27` shards, `312` fresh bundles, `7,677,514` tokens, `0` retries, `0` failed tasks, `0` discarded judge shards).
- Incomplete verifier stage and verdict counts:
  - Baseline recorded `1` incomplete verifier stage (`plan-89-r1/P1-gpt-6.3-astra-high/run-1: manager-1: read outside its inputs: ./*`), leaving `11/12` complete `P1` verifier stages and `n/a` in the `P1` verifier rows of `Stages: dev`. Candidate recorded `32/32` complete verifier stages.
  - Across all `verdicts.md` files on disk, baseline recorded `321` `keep`, `0` `downgrade`, and `3` `reject` (`324` findings total), while candidate recorded `309` `keep`, `1` `downgrade`, and `2` `reject` (`312` findings total). Every non-keep verdict occurred on `P1` plan runs and targeted judge-rated `wrong` findings (`0` code findings filtered, `0` known defects rejected, `0` true findings rejected in either arm).

### Baseline: main (commit 96ddadf5)

#### Decision: dev

| Measure | gpt-6.3-astra-high |
|---|---:|
| Runs | 32 |
| Known found per run | 2.31 |
| Escaped per run | 1.44 |
| Escaped per 50 known | 19.17 |
| Diff read mean | 1.00 |
| Model | openai-codex/gpt-6.3-astra |
| Effort | high |
| Served tier | default |
| Wrong findings / runs | 8 / 32 |
| Unknown ratings / runs | 0 / 32 |
| Reads of missing paths | 1 |
| Round 1 recall difference from gpt-6.3-astra-high, 90% interval | - |
| Escaped per 50 known difference from gpt-6.3-astra-high, 90% interval | - |
| Escaped per 50 known on the cases shared with gpt-6.3-astra-high (this column / gpt-6.3-astra-high) | - |
| Loop seconds difference from gpt-6.3-astra-high, 90% interval | - |
| Cases with an escaped difference from gpt-6.3-astra-high | - |
| Wrong findings more than gpt-6.3-astra-high, one-sided exact Poisson p | - |
| Unknown ratings more than gpt-6.3-astra-high, one-sided exact Poisson p | - |
| Cases with known defects shared with gpt-6.3-astra-high | - |
| Seeded cases of the shared cases with known defects | - |
| Escaped per 50 known difference from gpt-6.3-astra-high, each case weighs 1 (N) | - |

#### Single reviews: dev

| Measure | gpt-6.3-astra-high |
|---|---:|
| Runs | 32 |
| Model | openai-codex/gpt-6.3-astra |
| Effort | high |
| Served tier | default |
| Seconds median | 290.4 |
| Seconds min | 48.6 |
| Seconds max | 704.8 |
| Known found per run | 2.31 |
| Escaped per run | 1.44 |
| Valid extras per run | 7.47 |
| Valid extra defects per run | 1.63 |
| Valid extra plausible per run | 4.28 |
| Valid extra nits per run | 1.56 |
| Wrong per run | 0.25 |
| Unjudged per run | 0.00 |
| Unknown ratings per run | 0.00 |
| Unknown pairs per run | 0.00 |
| Doubtful extras per run | 0.00 |
| Tokens median | 1624471 |
| Cost USD total | $72.7506 |

#### Stages: dev

| Measure | Cd-gpt-6.3-astra-high | C1-gpt-6.3-astra-high | Pd-gpt-6.3-astra-high | P1-gpt-6.3-astra-high |
|---|---:|---:|---:|---:|
| Runs | 4 | 12 | 4 | 12 |
| Runs with a complete manager stage | 4 | 12 | 4 | 11 |
| Raw recall | 0.57 | 0.50 | 1.00 | 0.70 |
| Kept recall | 0.57 | 0.50 | 1.00 | n/a |
| Final loop recall | n/a | n/a | n/a | n/a |
| True findings rejected per run | 0.00 | 0.00 | 0.00 | n/a |
| Known defects rejected per run | 0.00 | 0.00 | 0.00 | n/a |
| Kept extra defects per run | 0.00 | 2.83 | 0.50 | n/a |
| Extra defects rejected per run | 0.00 | 0.00 | 0.00 | n/a |
| Extra plausible rejected per run | 0.00 | 0.00 | 0.00 | n/a |
| Extra nits rejected per run | 0.00 | 0.00 | 0.00 | n/a |
| Wrong rejected per run | 0.00 | 0.00 | 0.00 | n/a |
| Wrong kept per run | 0.00 | 0.25 | 0.00 | n/a |
| Extra nits downgraded per run | 0.00 | 0.00 | 0.00 | n/a |
| Wrong downgraded per run | 0.00 | 0.00 | 0.00 | n/a |
| Total downgraded per run | 0.00 | 0.00 | 0.00 | n/a |
| Verifier seconds median | 37.9 | 84.2 | 16.7 | n/a |
| Verifier cost USD total | $3.5844 | $17.8133 | $1.2507 | n/a |

### Candidate: PR #759 (commit 4d79f139)

#### Decision: dev

| Measure | gpt-6.3-astra-high |
|---|---:|
| Runs | 32 |
| Known found per run | 2.03 |
| Escaped per run | 1.72 |
| Escaped per 50 known | 22.92 |
| Diff read mean | 1.00 |
| Model | openai-codex/gpt-6.3-astra |
| Effort | high |
| Served tier | default |
| Wrong findings / runs | 8 / 32 |
| Unknown ratings / runs | 0 / 32 |
| Reads of missing paths | 0 |
| Round 1 recall difference from gpt-6.3-astra-high, 90% interval | - |
| Escaped per 50 known difference from gpt-6.3-astra-high, 90% interval | - |
| Escaped per 50 known on the cases shared with gpt-6.3-astra-high (this column / gpt-6.3-astra-high) | - |
| Loop seconds difference from gpt-6.3-astra-high, 90% interval | - |
| Cases with an escaped difference from gpt-6.3-astra-high | - |
| Wrong findings more than gpt-6.3-astra-high, one-sided exact Poisson p | - |
| Unknown ratings more than gpt-6.3-astra-high, one-sided exact Poisson p | - |
| Cases with known defects shared with gpt-6.3-astra-high | - |
| Seeded cases of the shared cases with known defects | - |
| Escaped per 50 known difference from gpt-6.3-astra-high, each case weighs 1 (N) | - |

#### Single reviews: dev

| Measure | gpt-6.3-astra-high |
|---|---:|
| Runs | 32 |
| Model | openai-codex/gpt-6.3-astra |
| Effort | high |
| Served tier | default |
| Seconds median | 268.4 |
| Seconds min | 50.2 |
| Seconds max | 754.2 |
| Known found per run | 2.03 |
| Escaped per run | 1.72 |
| Valid extras per run | 7.44 |
| Valid extra defects per run | 1.66 |
| Valid extra plausible per run | 4.34 |
| Valid extra nits per run | 1.44 |
| Wrong per run | 0.25 |
| Unjudged per run | 0.00 |
| Unknown ratings per run | 0.00 |
| Unknown pairs per run | 0.00 |
| Doubtful extras per run | 0.00 |
| Tokens median | 1489183 |
| Cost USD total | $70.6910 |

#### Stages: dev

| Measure | Cd-gpt-6.3-astra-high | C1-gpt-6.3-astra-high | Pd-gpt-6.3-astra-high | P1-gpt-6.3-astra-high |
|---|---:|---:|---:|---:|
| Runs | 4 | 12 | 4 | 12 |
| Runs with a complete manager stage | 4 | 12 | 4 | 12 |
| Raw recall | 0.57 | 0.37 | 1.00 | 0.64 |
| Kept recall | 0.57 | 0.37 | 1.00 | 0.64 |
| Final loop recall | n/a | n/a | n/a | n/a |
| True findings rejected per run | 0.00 | 0.00 | 0.00 | 0.00 |
| Known defects rejected per run | 0.00 | 0.00 | 0.00 | 0.00 |
| Kept extra defects per run | 0.00 | 3.25 | 0.50 | 1.00 |
| Extra defects rejected per run | 0.00 | 0.00 | 0.00 | 0.00 |
| Extra plausible rejected per run | 0.00 | 0.00 | 0.00 | 0.00 |
| Extra nits rejected per run | 0.00 | 0.00 | 0.00 | 0.00 |
| Wrong rejected per run | 0.00 | 0.00 | 0.00 | 0.25 |
| Wrong kept per run | 0.00 | 0.08 | 0.00 | 0.33 |
| Extra nits downgraded per run | 0.00 | 0.00 | 0.00 | 0.00 |
| Wrong downgraded per run | 0.00 | 0.00 | 0.00 | 0.08 |
| Total downgraded per run | 0.00 | 0.00 | 0.00 | 0.08 |
| Verifier seconds median | 34.7 | 81.8 | 17.2 | 51.3 |
| Verifier cost USD total | $3.6761 | $16.5598 | $1.1232 | $10.9313 |

### Observations and limits

- Code and plan recall sums: `main` found `31/60` (`51.7%`) on code and `43/60` (`71.7%`) on plan (`74/120` = `61.7%` overall, `W = 19.17`). PR #759 found `25/60` (`41.7%`) on code and `40/60` (`66.7%`) on plan (`65/120` = `54.2%` overall, `W = 22.92`).
- Per-case recall shifts (2-run means): `code-123-r4-e146` stayed at `0.00` in both arms, `code-22-pr24` stayed at `0.00` in both arms, `code-89-r1` fell from `0.17` to `0.00`, `code-102-r1` fell from `0.67` to `0.50`, `code-96-r1` fell from `0.67` to `0.42`, `plan-57-r1` fell from `0.80` to `0.60`, and `ud-109-r1` fell from `0.67` to `0.58`.
- Variance caveat: at `n=2` on `16` dev cases (`0` held-out cases), run-to-run variance is material, as shown by the untouched `plan-reviewer` dipping from `43/60` to `40/60`. Even with that variance, PR #759 showed no lift on its target code cases (`code-123-r4-e146` and `code-22-pr24` stayed at `0.00` while three other code cases dropped).

### Decision

Drop PR #759 (closed without merging). Keeping `review_verifier` (`review-verifier`) on `anthropic/claude-sonnet-5-6:high` instead of `anthropic/claude-opus-5-6:high` is a dev-only owner trade-off rather than a formal gate: this comparison spans separate `dev-smoke-16` batches (not a controlled Wave 3 arm) and includes `1` incomplete baseline verifier stage (`plan-89-r1/P1-gpt-6.3-astra-high/run-1`). On a like-for-like `gpt-6.3-astra:high` subset from the earlier `dev-smoke-16` post-improvement batch, `claude-sonnet-5-6:high` cost `$9.86` across `16` `gpt-6.3-astra:high` runs (`~$0.62` per run, versus `$24.84` across all `48` mixed-config runs or `~$0.52` per run overall). In Wave 3, `claude-opus-5-6:high` cost `$35.48` across `32` baseline runs (`~$1.11` per run, with `1` incomplete `P1` verifier stage) and `$32.29` across `32` PR #759 runs (`~$1.01` per run) while filtering `0` code findings and `3` wrong plan findings per arm.

## Run 2026-12-26: dev-smoke-16 paired single-variable A/B test of review-verifier.md (main vs b27c5e05, gpt-6.3-astra:high, claude-sonnet-5-6:high verifier, claude-opus-5-6:high judge)

### Setup and validity

- Runtime and harness: `omp 19.8.14`, headless `scripts/run.mjs` on preset `dev-smoke-16` (`8` code cases, `8` plan cases, `0` held-out cases), baseline ref `cli-v0.44.1`, `runs: 2`, `concurrency: 4`, `timeoutSeconds: 1200`.
- Shared Stage 1 and judge: Stage 1 ran once on `main` (`7d0201a9607f60da43d185d1353a6a77a4092fa4`) with `openai-codex/gpt-6.3-astra:high` (`tier: null` in `manifest.json`, served `default` tier on all `31` valid runs). `31/32` runs were valid (`116` known-defect opportunities: `60` code and `56` plan; `68/116` known defects found, `48` escaped, `W = 20.69`, `10/31` wrong findings, `1/31` unknown rating, `0` missing-path reads). `1` run was invalid (`ud-100-r1/P1-gpt-6.3-astra-high/run-2: plan: no review (blocked)`, `12` findings, `$1.55` Stage 1 cost, no Stage 2 verifier run). The blinded judge ran `anthropic/claude-opus-5-6:high` (`27/27` shards, `304` fresh bundles covering `292` valid-run findings plus `12` invalid-run findings, `7,050,112` tokens, `1577.4 s`, `$22.34`, `0` retries, `0` discarded shards). Candidate Arm 2 reused all `32/32` cached Stage 1 runs (`$0` fresh Stage 1) and all `304/304` cached judge bundles (`$0` fresh judge, identical `findings.json` and semantically identical `judgments.json`).
- Arms (single variable isolated): both arms ran Stage 2 verifier `anthropic/claude-sonnet-5-6:high` with `31/31` complete verifier stages and `0` read-scope violations.
  - Baseline: `main` at `7d0201a9607f60da43d185d1353a6a77a4092fa4` (`SoT/.omp/plugin/agents/review-verifier.md`).
  - Candidate: `7d0201a9` tree with only `SoT/.omp/plugin/agents/review-verifier.md` replaced by closed PR #759's final verifier text (`b27c5e0546e828a0f38315430cf330967e5f0832`, byte-identical to PR #759 head `4d79f1399e29be53a4283028c247571f9ea5d8f9`), keeping `SoT/.omp/plugin/skills/code-reviewer/SKILL.md` unchanged.
- Spend and execution history:
  - Retained Stage 1: `$67.97` (`$67.96503`) across `32` runs (`$66.41` across `31` valid runs plus `$1.55` for invalid `ud-100-r1/run-2`).
  - Retained blinded judge: `$22.34` (`$22.341298`, `7,050,112` tokens).
  - Baseline verifier (`main` `7d0201a9`): `$17.03` (`$17.027586`, `20,749,612` tokens across `31` verified runs; Arm 1 manifest total `$107.33`).
  - Candidate verifier (`b27c5e05` `review-verifier.md` only): `$18.03` (`$18.027976`, `23,799,975` tokens across `31` verified runs; paired incremental cost `$18.03`; combined retained paired spend `$125.36`).
  - Unretained operational spend: Arm 1 first timed out at `--timeout 600` on `code-102-r1/run-1` after caching `2` runs, resumed at `--timeout 1200` through `32/32` Stage 1 runs and `5/31` verifiers before a session interruption, and finished the remaining `26/31` verifiers and `27/27` judge shards with `--skip-probe`. The first Arm 2 attempt copied `.cache/runs/` into a separate scratch directory, which changed the absolute `workDir` embedded in `promptHash` and invalidated the Stage 1 cache. Because user-level OpenAI configuration had `tier.openai: ultrafast` (`priority`), that attempt logged `25` completed Stage 1 runs totaling `$117.10` (`$117.1018`, `44,245,847` tokens, including `24` cached runs totaling `$112.37` plus `1` completed uncached run) before termination, excluding any unmeasured spend from terminated in-flight workers, all discarded. Arm 2 then ran in place on the original workspace path after backing up Arm 1 outside the workspace, hitting `32/32` Stage 1 cache and `304/304` judge cache.

### Shared Stage 1: main (commit 7d0201a9)

Both arms share the same Stage 1 runs and blinded judge outputs, so both reports contain identical Stage 1 tables.

#### Decision: dev

| Measure | gpt-6.3-astra-high |
|---|---:|
| Runs | 31 |
| Known found per run | 2.19 |
| Escaped per run | 1.55 |
| Escaped per 50 known | 20.69 |
| Diff read mean | 1.00 |
| Model | openai-codex/gpt-6.3-astra |
| Effort | high |
| Served tier | default |
| Wrong findings / runs | 10 / 31 |
| Unknown ratings / runs | 1 / 31 |
| Reads of missing paths | 0 |
| Round 1 recall difference from gpt-6.3-astra-high, 90% interval | - |
| Escaped per 50 known difference from gpt-6.3-astra-high, 90% interval | - |
| Escaped per 50 known on the cases shared with gpt-6.3-astra-high (this column / gpt-6.3-astra-high) | - |
| Loop seconds difference from gpt-6.3-astra-high, 90% interval | - |
| Cases with an escaped difference from gpt-6.3-astra-high | - |
| Wrong findings more than gpt-6.3-astra-high, one-sided exact Poisson p | - |
| Unknown ratings more than gpt-6.3-astra-high, one-sided exact Poisson p | - |
| Cases with known defects shared with gpt-6.3-astra-high | - |
| Seeded cases of the shared cases with known defects | - |
| Escaped per 50 known difference from gpt-6.3-astra-high, each case weighs 1 (N) | - |

#### Single reviews: dev

| Measure | gpt-6.3-astra-high |
|---|---:|
| Runs | 31 |
| Model | openai-codex/gpt-6.3-astra |
| Effort | high |
| Served tier | default |
| Seconds median | 299.9 |
| Seconds min | 56.9 |
| Seconds max | 792.4 |
| Known found per run | 2.19 |
| Escaped per run | 1.55 |
| Valid extras per run | 6.81 |
| Valid extra defects per run | 1.58 |
| Valid extra plausible per run | 3.68 |
| Valid extra nits per run | 1.55 |
| Wrong per run | 0.32 |
| Unjudged per run | 0.00 |
| Unknown ratings per run | 0.03 |
| Unknown pairs per run | 0.00 |
| Doubtful extras per run | 0.00 |
| Tokens median | 1566738 |
| Cost USD total | $66.4134 |

### Baseline verifier: main (commit 7d0201a9)

#### Stages: dev

| Measure | Cd-gpt-6.3-astra-high | C1-gpt-6.3-astra-high | Pd-gpt-6.3-astra-high | P1-gpt-6.3-astra-high |
|---|---:|---:|---:|---:|
| Runs | 4 | 12 | 4 | 11 |
| Runs with a complete manager stage | 4 | 12 | 4 | 11 |
| Raw recall | 0.57 | 0.43 | 1.00 | 0.69 |
| Kept recall | 0.57 | 0.43 | 1.00 | 0.69 |
| Final loop recall | n/a | n/a | n/a | n/a |
| True findings rejected per run | 0.00 | 0.83 | 0.00 | 0.18 |
| Known defects rejected per run | 0.00 | 0.00 | 0.00 | 0.00 |
| Kept extra defects per run | 0.00 | 2.75 | 0.50 | 1.27 |
| Extra defects rejected per run | 0.00 | 0.00 | 0.00 | 0.00 |
| Extra plausible rejected per run | 0.00 | 0.17 | 0.00 | 0.09 |
| Extra nits rejected per run | 0.00 | 0.67 | 0.00 | 0.09 |
| Wrong rejected per run | 0.00 | 0.17 | 0.00 | 0.27 |
| Wrong kept per run | 0.00 | 0.17 | 0.00 | 0.27 |
| Extra nits downgraded per run | 0.00 | 0.67 | 0.00 | 0.00 |
| Wrong downgraded per run | 0.00 | 0.00 | 0.00 | 0.09 |
| Total downgraded per run | 0.00 | 0.67 | 0.00 | 0.18 |
| Verifier seconds median | 78.7 | 114.2 | 26.5 | 73.8 |
| Verifier cost USD total | $2.2047 | $8.6137 | $0.7008 | $5.5084 |

### Candidate verifier: PR #759 review-verifier.md only (commit b27c5e05)

#### Stages: dev

| Measure | Cd-gpt-6.3-astra-high | C1-gpt-6.3-astra-high | Pd-gpt-6.3-astra-high | P1-gpt-6.3-astra-high |
|---|---:|---:|---:|---:|
| Runs | 4 | 12 | 4 | 11 |
| Runs with a complete manager stage | 4 | 12 | 4 | 11 |
| Raw recall | 0.57 | 0.43 | 1.00 | 0.69 |
| Kept recall | 0.57 | 0.43 | 1.00 | 0.69 |
| Final loop recall | n/a | n/a | n/a | n/a |
| True findings rejected per run | 0.00 | 0.42 | 0.00 | 0.27 |
| Known defects rejected per run | 0.00 | 0.00 | 0.00 | 0.00 |
| Kept extra defects per run | 0.00 | 2.75 | 0.50 | 1.27 |
| Extra defects rejected per run | 0.00 | 0.00 | 0.00 | 0.00 |
| Extra plausible rejected per run | 0.00 | 0.00 | 0.00 | 0.18 |
| Extra nits rejected per run | 0.00 | 0.42 | 0.00 | 0.09 |
| Wrong rejected per run | 0.00 | 0.00 | 0.00 | 0.18 |
| Wrong kept per run | 0.00 | 0.33 | 0.00 | 0.36 |
| Extra nits downgraded per run | 0.00 | 0.42 | 0.00 | 0.00 |
| Wrong downgraded per run | 0.00 | 0.00 | 0.00 | 0.00 |
| Total downgraded per run | 0.00 | 0.42 | 0.00 | 0.09 |
| Verifier seconds median | 77.3 | 113.3 | 25.9 | 92.1 |
| Verifier cost USD total | $2.1329 | $9.2359 | $0.7681 | $5.8910 |

### Paired finding transitions and observations

Across all `292` findings in the `31` valid runs (`70` findings matching the `68` found known defects, `49` `valid/defect`, `114` `valid/plausible`, `48` `valid/nit`, `10` `wrong`, `1` `unknown`):

- Overall verdicts: baseline `274 keep, 10 downgrade, 8 reject` (`18` filtered) vs candidate `281 keep, 6 downgrade, 5 reject` (`11` filtered).
- Recall protection: `0` matched known defects (`70/70` kept) and `0` `valid/defect` extras (`49/49` kept) lost in either arm.
- `wrong` findings (`10` total: `4` C1, `6` P1): baseline filtered `5/10` (`2` C1 rejected, `2` P1 rejected, `1` P1 downgraded; `5` kept) vs candidate `2/10` (`0` C1, `2` P1 rejected, `0` downgraded; `8` kept). Candidate let `3` wrong findings slip back to `keep`: `code-22-pr24/C1-gpt-6.3-astra-high/run-1/full#12` (`reject` to `keep`), `code-96-r1/C1-gpt-6.3-astra-high/run-2/full#11` (`reject` to `keep`), and `ud-100-r1/P1-gpt-6.3-astra-high/run-1/plan#12` (`downgrade` to `keep`, `BLOCKING`).
- `valid/nit` extras (`48` total): baseline filtered `9/48` (`8` C1 downgraded, `1` P1 rejected) vs candidate `6/48` (`5` C1 downgraded, `1` P1 rejected). Candidate flipped `5` nits from `downgrade` to `keep` (`code-22-pr24/C1-gpt-6.3-astra-high/run-1/full#2`, `code-22-pr24/C1-gpt-6.3-astra-high/run-1/full#13`, `code-57-pr58/C1-gpt-6.3-astra-high/run-1/full#13`, `code-57-pr58/C1-gpt-6.3-astra-high/run-2/full#14`, `code-89-r1/C1-gpt-6.3-astra-high/run-2/full#13`) while flipping `2` nits from `keep` to `downgrade` (`code-102-r1/C1-gpt-6.3-astra-high/run-1/full#4`, `code-96-r1/C1-gpt-6.3-astra-high/run-1/full#11`).
- `valid/plausible` extras (`114` total): baseline filtered `3` (`2` C1 rejected, `1` P1 downgraded) vs candidate `2` (`0` C1, `1` P1 downgraded, `1` P1 rejected). Candidate restored `2` `MEDIUM` code plausible findings (`code-89-r1/C1-gpt-6.3-astra-high/run-1/full#1` and `#5`, `reject` to `keep`) while newly rejecting `1` `BLOCKING` plan plausible finding (`ud-96-r1/P1-gpt-6.3-astra-high/run-2/plan#4`, `keep` to `reject`).
- `unknown` rating (`1` total, `code-123-r4-e146/Cd-gpt-6.3-astra-high/run-2/delta#1`): `reject` in both arms.
- Cost and latency: candidate cost `$1.00` more (`$18.03` vs `$17.03`, `23,799,975` vs `20,749,612` verifier tokens) and ran slower on `P1` (`92.1 s` vs `73.8 s` median), while `Cd` (`77.3 s` vs `78.7 s`), `C1` (`113.3 s` vs `114.2 s`), and `Pd` (`25.9 s` vs `26.5 s`) medians stayed close.
- Scope limit: directional dev-only paired check (`16` dev cases, `runs: 2`, `31` valid runs, `0` held-out cases). Reusing identical Stage 1 findings and blinded judgments removes Stage 1 input variance, leaving the prompt change, verifier stochasticity, and sequential execution or provider timing differences.

### Decision

Drop the candidate `review-verifier.md` changes from closed PR #759 (`b27c5e05` / `4d79f139`) and keep `main`'s `SoT/.omp/plugin/agents/review-verifier.md`. This is a directional dev-only decision on small counts (the wrong-finding difference is `3` paired flips in one direction, two-sided exact sign test `p = 0.25`). On identical Stage 1 findings with the production `anthropic/claude-sonnet-5-6:high` verifier, both arms kept all `70` matched known-defect findings and all `49` `valid/defect` extras, while the candidate filtered fewer wrong findings (`2/10` vs `5/10`), filtered fewer nits (`6/48` vs `9/48`, which the report counts under `True findings rejected per run`, where the candidate was lower on `C1` at `0.42` vs `0.83` and higher on `P1` at `0.27` vs `0.18`), added `$1.00` in verifier cost (`$18.03` vs `$17.03`), and increased `P1` median latency (`92.1 s` vs `73.8 s`).

## Run 2026-12-26: held-out code-reviewer confirmation (gpt-6.3-astra:high vs medium at default tier)

### Setup and validity

- Runtime and harness: `omp 19.8.14`, headless `scripts/run.mjs` on all `48` held-out `code-reviewer` cases (`45` `C1` full and `3` `Cd` delta across `31` distinct plans; `142` known-defect opportunities per config; `22` of `48` cases seeded = `0.46`; external held-out keys enabled, `0` dev cases), repo commit `153f3456c1c76c504e3f43f1263753c2a94ed857`, baseline ref `cli-v0.44.1`, `runs: 1`, `concurrency: 5`, `timeoutSeconds: 1800`, `maxCostUsd: 20`, no Stage 2 verifier, no `--margin`, no batch drift control, and no second judge.
- Configs (`2` total, `96` Stage 1 tasks): `openai-codex/gpt-6.3-astra:high@default` (reference, shipped `0.44.1` `code_reviewer`) and `openai-codex/gpt-6.3-astra:medium@default`. Both configs passed preflight probe checks and served the `default` tier on every run.
- Blinded cross-family judge: `anthropic/claude-opus-5-6:high` (`88/88` shards, `1,053` fresh bundles, `2` retries, `2` discarded shards totaling `597,508` tokens and `$1.63` / `$1.627871`, kept shard total `21,506,180` tokens and `$68.01` / `$68.011344`, cumulative `$69.64` / `$69.639215` across `22,103,688` tokens, `4691.1 s`, `0` unjudged findings).
- Validity and spend: `96/96` valid runs, `0` invalid runs, `0` read-scope violations, `0` missing-path reads, `0` failed tasks. Total spend was `$259.77` (`$259.769165`): `$124.32` (`$124.3227`) for `gpt-6.3-astra:high`, `$65.81` (`$65.8073`) for `gpt-6.3-astra:medium`, and `$69.64` (`$69.639215`) for the judge.

### Decision: heldout

| Measure | gpt-6.3-astra-high | gpt-6.3-astra-medium |
|---|---:|---:|
| Runs | 48 | 48 |
| Known found per run | 2.17 | 1.98 |
| Escaped per run | 0.79 | 0.98 |
| Escaped per 50 known | 13.38 | 16.55 |
| Diff read mean | 1.00 | 1.00 |
| Model | openai-codex/gpt-6.3-astra | openai-codex/gpt-6.3-astra |
| Effort | high | medium |
| Served tier | default | default |
| Wrong findings / runs | 7 / 48 | 5 / 48 |
| Unknown ratings / runs | 6 / 48 | 1 / 48 |
| Reads of missing paths | 0 | 0 |
| Round 1 recall difference from gpt-6.3-astra-high, 90% interval | - | [-0.11, -0.02] |
| Escaped per 50 known difference from gpt-6.3-astra-high, 90% interval | - | [0.80, 5.43] |
| Escaped per 50 known on the cases shared with gpt-6.3-astra-high (this column / gpt-6.3-astra-high) | - | 16.55 / 13.38 |
| Loop seconds difference from gpt-6.3-astra-high, 90% interval | - | - |
| Cases with an escaped difference from gpt-6.3-astra-high | - | 10 |
| Wrong findings more than gpt-6.3-astra-high, one-sided exact Poisson p | - | 0.8062 |
| Unknown ratings more than gpt-6.3-astra-high, one-sided exact Poisson p | - | 0.9922 |
| Cases with known defects shared with gpt-6.3-astra-high | - | 48 |
| Seeded cases of the shared cases with known defects | - | 22 of 48 (0.46) |
| Escaped per 50 known difference from gpt-6.3-astra-high, each case weighs 1 (N) | - | 2.86 |

### Single reviews: heldout

| Measure | gpt-6.3-astra-high | gpt-6.3-astra-medium |
|---|---:|---:|
| Runs | 48 | 48 |
| Model | openai-codex/gpt-6.3-astra | openai-codex/gpt-6.3-astra |
| Effort | high | medium |
| Served tier | default | default |
| Seconds median | 353.6 | 140.9 |
| Seconds min | 94.7 | 54.9 |
| Seconds max | 1047.7 | 694.9 |
| Known found per run | 2.17 | 1.98 |
| Escaped per run | 0.79 | 0.98 |
| Valid extras per run | 10.21 | 7.04 |
| Valid extra defects per run | 2.19 | 1.94 |
| Valid extra plausible per run | 5.44 | 3.33 |
| Valid extra nits per run | 2.58 | 1.77 |
| Wrong per run | 0.15 | 0.10 |
| Unjudged per run | 0.00 | 0.00 |
| Unknown ratings per run | 0.13 | 0.02 |
| Unknown pairs per run | 0.00 | 0.00 |
| Doubtful extras per run | 0.00 | 0.00 |
| Tokens median | 1383270 | 527844 |
| Cost USD total | $124.3227 | $65.8073 |

### Stages: heldout

| Measure | C1-gpt-6.3-astra-high | C1-gpt-6.3-astra-medium | Cd-gpt-6.3-astra-high | Cd-gpt-6.3-astra-medium |
|---|---:|---:|---:|---:|
| Runs | 45 | 45 | 3 | 3 |
| Runs with a complete manager stage | 0 | 0 | 0 | 0 |
| Raw recall | 0.74 | 0.67 | 0.50 | 0.50 |
| Kept recall | n/a | n/a | n/a | n/a |
| Final loop recall | n/a | n/a | n/a | n/a |
| True findings rejected per run | n/a | n/a | n/a | n/a |

### Observations and limits

- Recall and defect lift: `gpt-6.3-astra:high` found `104/142` known defects (`73.2%`, `38` escaped, `W = 13.38`) vs `95/142` (`66.9%`, `47` escaped, `W = 16.55`) for `gpt-6.3-astra:medium`, with `C1` raw recall `0.74` vs `0.67` and `Cd` tied at `0.50`. Against `high` as reference, `medium`'s 90% paired bootstrap interval for round-1 recall difference stayed below zero (`[-0.11, -0.02]`), its `W` difference stayed above zero (`[0.80, 5.43]`), `10` cases differed on escaped defects, and equal-case-weight `N` was `+2.86` (medium worse than high). `high` also found more valid extra defects (`2.19` vs `1.94` per run).
- Noise: wrong findings were `7/48` for `high` vs `5/48` for `medium` (one-sided exact Poisson `p = 0.8062` for medium > high), and unknown ratings were `6/48` vs `1/48` (`p = 0.9922`).
- Cost and latency trade-off: `high` cost `1.89x` Stage 1 USD (`$124.32` vs `$65.81`), ran `2.51x` slower at the median (`353.6 s` vs `140.9 s`), and used `2.62x` median tokens (`1,383,270` vs `527,844`).
- Formal gate caveat: this was a single-run (`--runs 1`) held-out confirmation with no `--margin`, no batch drift controls, and no second-family judge, so it is directional held-out confirmation rather than a formal `SKILL.md` Decisions equivalence pass.

### Decision

Keep `code_reviewer` in `SoT/.omp/config.yml` at `openai-codex/gpt-6.3-astra:high`. The 48-case held-out code run replicates the earlier `dev-smoke-code-8` lift in both recall (`+9` known defects out of `142`, `W = 13.38` vs `16.55`, `N = +2.86` worse for `medium`) and extra defects (`2.19` vs `1.94` per run) at the accepted `1.89x` cost and `2.51x` median wall-time trade-off.

## Run 2026-12-26: held-out code and plan confirmation (claude-sonnet-5-6:high vs xhigh)

### Setup and validity

- Runtime and harness: `omp 19.8.14`, headless `scripts/run.mjs` on `--split heldout` (all `96` held-out cases: `48` `code-reviewer` cases across `31` distinct plans and `48` `plan-reviewer` cases across `38` distinct plans; external held-out keys enabled, `0` dev cases), Stage 1 at repo commit `153f3456c1c76c504e3f43f1263753c2a94ed857` (baseline ref `cli-v0.44.1`), final judge pass after PR #770 (`e7bbbc19`) and PR #771 (`a067ed31`), `runs: 1`, `concurrency: 5`, `timeoutSeconds: 1800`, `maxCostUsd: 20`, no Stage 2 verifier, no `--margin`, no batch drift control, and no second judge.
- Configs (`2` total, `192` Stage 1 tasks): `anthropic/claude-sonnet-5-6:high` (reference, shipped `0.44.1` reviewer retry fallback) and `anthropic/claude-sonnet-5-6:xhigh`.
- Blinded cross-family judge: `openai-codex/gpt-6.3-astra:high` routed to the OpenAI `default` service tier via an isolated `OMP_BENCH_OMP_BIN` config overlay. All `77` retained Pass 3 judge session transcripts confirm `default` served tier; Pass 3 replaced the judge session directory, so the `197` cached bundles reused from Passes 1 and 2 (`173` from Pass 1, `24` from Pass 2) ran under the same overlay but are not transcript-verified for served tier.
- Execution, restart, and judge-pass history (`manifest.json`, `judge-meta.json`, and run stderr logs):
  - Stage 1 stopped on a host restart after `109` completed `[done]` lines (`$164.20` logged, `107` cached runs: `105` valid and `2` `C1` `no review (blocked)` runs, `1` per config). Resuming in place with `--skip-probe` reused those `107` cached runs and completed `85` fresh Stage 1 runs (`$91.37`) for `192/192` completed tasks (`$251.52` / `$251.521625` retained Stage 1 cost across all `192` runs; `$255.57` across all `194` logged completions including `2` replaced pre-restart runs totaling `$4.05` / `$4.0494`, excluding any unmeasured spend from terminated in-flight workers at restart; `$236.79` across the `182` valid runs: `$89.31` `high` + `$147.48` `xhigh`). The `2` replaced runs (`1` `C1` `high`, `1` `C1` `xhigh`) had finished before the restart but failed the cache gate (original transcripts were overwritten; their logged tokens and cost and the final `189`-entry cache count point to read-scope violations as the likely cause). Resume redrew both runs symmetrically and both redraws returned valid (`12` of `194` logged completions were uncacheable or invalid vs `10` of `192` retained); the `3` later scope-invalid `P1` runs were not redrawn.
  - Judge Pass 1 (`94` shards planned) completed `15` shards (`173` cached bundles, `$10.66` kept + `4` discarded shards totaling `$2.35` / `952,118` tokens) before failing on built-in `omp://` docs read scope (fixed in PR #770).
  - Judge Pass 2 (`79` shards planned) completed `2` shards (`197` cumulative cached bundles, `$1.21` kept + `4` discarded shards totaling `$1.69` / `500,981` tokens) before failing on built-in `help://` docs read scope (fixed in PR #771).
  - Judge Pass 3 (`77` shards) completed `77/77` shards (`197` cached + `915` fresh = `1,112/1,112` bundles judged, `0` retries, `0` discarded shards, `$48.55` / `$48.553774`, `18,437,437` tokens, `11,950.1 s`).
  - Cumulative judge totals across all `3` passes: `$64.47` (`$64.470738`, `24,019,904` tokens), `0` unjudged findings. Retained workspace spend totaled `$315.99` (`$251.52` Stage 1 + `$64.47` cumulative judge; `$320.04` including the `2` replaced pre-restart Stage 1 runs).
- Invalid runs (`10/192` = `5.2%`, excluded from summary, decision, single-review, and stage tables, leaving `91/96` valid runs per config and `90` shared cases with known defects):
  - `C1-claude-sonnet-5-6-high`: `1` (`full: no review (blocked)`)
  - `C1-claude-sonnet-5-6-xhigh`: `1` (`full: no review (blocked)`)
  - `P1-claude-sonnet-5-6-high`: `3` (`plan: no review (blocked)`), `1` (`plan: read outside its inputs`)
  - `P1-claude-sonnet-5-6-xhigh`: `2` (`plan: no review (blocked)`), `2` (`plan: read outside its inputs`)
  - Reviewer `meta.json` files were scored during Stage 1 at commit `153f3456` and were not re-scored after PR #770 (`e7bbbc19`) or PR #771 (`a067ed31`). The final `report.md` ran under PR #771 (`a067ed31`) against those existing `meta.json` files. The three recorded scope-invalid `P1` runs were `2` `web_search` hits on a benchmark repository issue (`1` `high`, `1` `xhigh`) and `1` local-path `glob` target outside run inputs (`xhigh`), unrelated to `omp://` or `help://` URIs, so the recorded `182/192` valid denominator (`91` per config) stands; no full PR #771 re-score was run.

### Decision: heldout

| Measure | claude-sonnet-5-6-high | claude-sonnet-5-6-xhigh |
|---|---:|---:|
| Runs | 91 | 91 |
| Known found per run | 2.03 | 2.18 |
| Escaped per run | 0.81 | 0.68 |
| Escaped per 50 known | 14.29 | 11.92 |
| Diff read mean | 1.00 | 1.00 |
| Model | anthropic/claude-sonnet-5-6 | anthropic/claude-sonnet-5-6 |
| Effort | high | xhigh |
| Served tier | - | - |
| Wrong findings / runs | 12 / 91 | 15 / 91 |
| Unknown ratings / runs | 0 / 91 | 1 / 91 |
| Reads of missing paths | 0 | 0 |
| Round 1 recall difference from claude-sonnet-5-6-high, 90% interval | - | [0.01, 0.09] |
| Escaped per 50 known difference from claude-sonnet-5-6-high, 90% interval | - | [-4.73, -0.39] |
| Escaped per 50 known on the cases shared with claude-sonnet-5-6-high (this column / claude-sonnet-5-6-high) | - | 11.82 / 14.34 |
| Loop seconds difference from claude-sonnet-5-6-high, 90% interval | - | - |
| Cases with an escaped difference from claude-sonnet-5-6-high | - | 22 |
| Wrong findings more than claude-sonnet-5-6-high, one-sided exact Poisson p | - | 0.3506 |
| Unknown ratings more than claude-sonnet-5-6-high, one-sided exact Poisson p | - | 0.5000 |
| Cases with known defects shared with claude-sonnet-5-6-high | - | 90 |
| Seeded cases of the shared cases with known defects | - | - |
| Escaped per 50 known difference from claude-sonnet-5-6-high, each case weighs 1 (N) | - | -1.14 |

### Single reviews: heldout

| Measure | claude-sonnet-5-6-high | claude-sonnet-5-6-xhigh |
|---|---:|---:|
| Runs | 91 | 91 |
| Model | anthropic/claude-sonnet-5-6 | anthropic/claude-sonnet-5-6 |
| Effort | high | xhigh |
| Served tier | - | - |
| Seconds median | 135.2 | 294.5 |
| Seconds min | 50.3 | 82.8 |
| Seconds max | 384.6 | 796.5 |
| Known found per run | 2.03 | 2.18 |
| Escaped per run | 0.81 | 0.68 |
| Valid extras per run | 3.34 | 3.80 |
| Valid extra defects per run | 2.12 | 2.40 |
| Valid extra plausible per run | 0.88 | 1.09 |
| Valid extra nits per run | 0.34 | 0.32 |
| Wrong per run | 0.13 | 0.16 |
| Unjudged per run | 0.00 | 0.00 |
| Unknown ratings per run | 0.00 | 0.01 |
| Unknown pairs per run | 0.00 | 0.00 |
| Doubtful extras per run | 0.00 | 0.00 |
| Tokens median | 906475 | 1973408 |
| Cost USD total | $89.3135 | $147.4779 |

### Stages: heldout

| Measure | C1-claude-sonnet-5-6-high | C1-claude-sonnet-5-6-xhigh | Cd-claude-sonnet-5-6-high | Cd-claude-sonnet-5-6-xhigh | P1-claude-sonnet-5-6-high | P1-claude-sonnet-5-6-xhigh | Pd-claude-sonnet-5-6-high | Pd-claude-sonnet-5-6-xhigh |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Runs | 44 | 44 | 3 | 3 | 39 | 39 | 5 | 5 |
| Runs with a complete manager stage | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| Raw recall | 0.70 | 0.74 | 0.25 | 0.25 | 0.75 | 0.81 | 0.71 | 0.57 |
| Kept recall | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a |
| Final loop recall | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a |
| True findings rejected per run | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a |

### Observations and limits

- Reversal of `dev-smoke-16`: `dev-smoke-16` (`48` vs `47` out of `120`) leaned toward `high`, but the larger held-out set (`90` shared cases, `91` valid runs per config) favored `claude-sonnet-5-6:xhigh` on recall. Pooled valid-run totals were `198/260` known defects found (`76.2%`, `W = 11.92`) for `xhigh` vs `185/259` (`71.4%`, `W = 14.29`) for `high`: `102/140` vs `96/140` on code (`C1` `0.74` vs `0.70`, `Cd` `0.25` vs `0.25`) and `96/120` vs `89/119` on plan (`P1` `0.81` vs `0.75`, `Pd` `0.57` vs `0.71`).
- Paired intervals and extra defects: on the `90` shared cases, `xhigh` had shared `W = 11.82` vs `14.34` (`90%` paired bootstrap CI `[-4.73, -0.39]`), round-1 recall difference `[0.01, 0.09]`, `22` cases differing, equal-case-weight `N = -1.14`, and `2.40` vs `2.12` valid extra defects per run.
- Noise: wrong findings were `15/91` for `xhigh` vs `12/91` for `high` (one-sided exact Poisson `p = 0.3506`), and unknown ratings were `1/91` vs `0/91` (`p = 0.5000`).
- Cost and latency trade-off: `xhigh` cost `1.65x` valid-run Stage 1 USD (`$147.48` vs `$89.31`, or `39%` lower fallback cost on `high`), ran `2.18x` slower at the median (`294.5 s` vs `135.2 s`), and used `2.18x` median tokens (`1,973,408` vs `906,475`).
- Formal gate caveat: this was a single-run (`--runs 1`) held-out comparison with `10/192` invalid runs (`5` per config), no `--margin`, no batch drift controls, and no second-family judge, so it is directional held-out evidence rather than a formal `SKILL.md` Decisions equivalence pass.

### Decision

Record the held-out trade-off without changing `SoT/.omp/config.yml` yet. Leave the `retry.fallbackChains` choice (`anthropic/claude-sonnet-5-6:high` for `135.2 s` median wall time and `39%` lower fallback cost vs `anthropic/claude-sonnet-5-6:xhigh` for higher held-out recall at shared `W = 11.82` vs `14.34` and `N = -1.14`) to an explicit owner decision.
