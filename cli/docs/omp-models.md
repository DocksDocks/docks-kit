# omp models

`SoT/.omp/config.yml` `modelRoles` and `retry.fallbackChains` point each omp
role at a model and a thinking level. This topic records the Artificial
Analysis (AA) measurements behind those choices and the procedure for an omp
pin change.

## AA rows for each role model

For each model that a role or a retry chain uses, this table keeps the AA
rows at `high` and `xhigh`, and a row at each other level that a role or a
chain uses. A configured level without AA figures has a row with the status
`not captured`, not the figures of another level. Compare a score only with
scores of the same Intelligence Index version: AA changes the index
composition between versions.

| Model | Level | Index version | Capture date | Index | Cost/task | Speed t/s | TTFT s |
|---|---|---|---|---:|---:|---:|---:|
| `claude-opus-5-6` | xhigh | v5.1 | 2026-12-22 | 62 | $3.48 | 130 | 23.88 |
| `claude-opus-5-6` | high | v5.1 | 2026-12-22 | 61 | $2.20 | 129 | 14.77 |
| `claude-opus-5-6` | medium | v5.1 | 2026-12-22 | 59 | $1.62 | 125 | 9.40 |
| `claude-opus-5-6` | low | v5.1 | 2026-12-22 | 59 | $1.44 | 122 | 8.21 |
| `claude-sonnet-5-6` | xhigh | v5.1 | 2026-12-22 | 57 | $2.83 | 162 | 39.05 |
| `claude-sonnet-5-6` | high | v5.1 | 2026-12-22 | 54 | $1.42 | 161 | 16.50 |
| `claude-fable-5-2` | xhigh | v5.0.1 | 2026-11-12 | 62 | $14.83 | 102 | 85.87 |
| `claude-fable-5-2` | high | v5.0.1 | 2026-11-12 | 62 | $9.08 | 97 | 27.98 |
| `claude-fable-5-2` | medium | v5.0.1 | 2026-11-12 | 56 | $3.80 | 93 | 11.23 |
| `gpt-6.2-sol` | xhigh | v5.0.1 | 2026-11-18 | 56 | $0.65 | 81 | 26.63 |
| `gpt-6.2-sol` | high | v5.0.1 | 2026-11-18 | 55 | $0.56 | 78 | 9.63 |
| `gpt-6.2-sol` | medium | v5.0.1 | 2026-11-18 | not captured | n/a | n/a | n/a |
| `gpt-6.3-astra` | xhigh | v5.0.2 | 2026-12-15 | 62 | $2.74 | 61 | 38.96 |
| `gpt-6.3-astra` | high | v5.0.2 | 2026-12-15 | 61 | $1.95 | 59 | 13.26 |
| `gpt-6.3-astra` | medium | v5.0.2 | 2026-12-15 | 57 | $1.01 | 60 | 3.18 |
| `gpt-6-luna` | xhigh | v4.3.2 | 2026-09-29 | 34 | $0.04 | 133 | 16.87 |
| `gpt-6-luna` | high | v4.3.2 | 2026-09-29 | 32 | $0.03 | 132 | 10.97 |
| `gpt-6-luna` | medium | v4.3.2 | 2026-09-29 | 29 | $0.02 | n/a | n/a |
| `gpt-6-luna` | low | v4.3.2 | 2026-09-29 | 21 | $0.0045 | 124 | 2.18 |

- **Index**: the AA Intelligence Index, a weighted aggregate of its
  evaluations.
- **Cost/task**: the mean USD cost of one index task, with input, cache,
  reasoning, and answer tokens.
- **Speed**: output tokens per second.
- **TTFT**: seconds to the first answer token, so reasoning time counts.

AA has not measured speed or latency for GPT-6 Luna `medium`. The 2026-11-18
capture of GPT-6.2 Sol kept the `max`, `xhigh`, and `high` rows only, so the
`medium` level of the `vision` retry chain has no figures. AA measures no web
search provider, so the `web` role has no row.

### Coding Agent Index v2.1

Source: `https://artificialanalysis.ai/agents/coding-agents`, read on
2026-11-18 for GPT-6.2 Sol and on 2026-12-15 for GPT-6.3 Astra. The values
are the `indexScore` fields of the page data, on a 0 to 1 scale, with the mean
cost and agent wall time per task.

| Harness and model | indexScore | Cost/task | Agent wall time s |
|---|---:|---:|---:|
| Codex - GPT-6.3 Astra (xhigh) | 0.5362 | $3.348 | 862.2 |
| Codex - GPT-6.3 Astra (high) | 0.5358 | $2.148 | 631.0 |
| Codex - GPT-6.3 Astra (medium) | 0.4996 | $1.054 | 483.7 |
| Codex - GPT-6.2 Sol (xhigh) | 0.4979 | $0.898 | 755.8 |
| Codex - GPT-6.2 Sol (high) | 0.4746 | $0.764 | 635.4 |

The index measures harnesses, not omp roles.

## Role choices

- `retry.fallbackChains.default` is `[]`. After a provider error, the main
  session retries its own model and then reports the error. It does not move
  to a model of another vendor.
- `code_reviewer` uses GPT-6.3 Astra `high`, while `reviewer` and
  `plan_reviewer` stay on GPT-6.3 Astra `medium`. The 3-run `dev-smoke-code-8`
  benchmark and the 2026-12-26 directional 1-run held-out confirmation across
  all 48 held-out code cases (`96/96` valid runs, `default` tier) in
  `.agents/skills/review-benchmark/results.md` both backed `high`: on held-out
  code, `high` found `104/142` known defects (`73.2%`, `W = 13.38`) vs
  `95/142` (`66.9%`, `W = 16.55`, 90% paired bootstrap CI `[0.80, 5.43]`,
  equal-case-weight `N = +2.86` worse for `medium`) and `2.19` vs `1.94` valid
  extra defects per run, at `1.89x` Stage 1 cost (`$124.32` vs `$65.81`) and
  `2.51x` median wall time (`353.6 s` vs `140.9 s`).
- `review_verifier` uses Claude Sonnet 5.6 `high`, with Claude Opus 5.6
  `medium` as fallback, for optional cross-family Stage 2 finding verification.
  Keeping `review_verifier` on Sonnet 5.6 `high` is a directional dev-only
  owner trade-off on `dev-smoke-16`, not a formal ship gate, and compares
  separate batches rather than a controlled arm: in the 2-run `dev-smoke-16`
  Wave 3 runs in `.agents/skills/review-benchmark/results.md`, Claude Opus 5.6
  `high` as verifier cost `$35.48` across 32 `main` runs (`~$1.11` per run,
  with 1 incomplete `P1` verifier stage) and `$32.29` across 32 PR #759 runs
  (`~$1.01` per run) while filtering 0 code findings and 3 wrong plan findings
  per arm, compared with `$9.86` across 16 like-for-like `gpt-6.3-astra:high`
  runs (`~$0.62` per run) for Sonnet 5.6 `high` in the earlier separate
  `dev-smoke-16` batch.
- The reviewer fallback is Sonnet 5.6 `high`, not Opus 5.6, so a failed
  review round does not draw on the Opus capacity of the main session and its
  `task` agents. Moving and keeping that fallback on Sonnet 5.6 `high` instead
  of `xhigh` is a directional owner cost-and-latency trade-off, not a formal
  ship gate. In the 2-run `dev-smoke-16` Wave 2 Claude comparison in
  `.agents/skills/review-benchmark/results.md`, Sonnet 5.6 `high` beat Sonnet
  5.6 `xhigh` on escaped defects per 50 known (`W` `30.00` vs `30.42`, `48` vs
  `47` known defects out of `120`), `C1` raw recall (`0.37` vs `0.33`), median
  wall time (`180.4 s` vs `388.1 s`), Stage 1 cost (`$32.21` vs `$56.77`),
  wrong findings (`3/32` vs `4/32`), and unknown ratings (`1/32` vs `4/32`).
  Against Opus 5.6 `high`, Sonnet 5.6 `high` cost less (`$32.21` vs `$57.26`),
  had higher `C1` raw recall (`0.37` vs `0.24`), and tied on shared-case `W`
  (`30.00` vs `30.00`), while running slower (`180.4 s` vs `148.6 s` median)
  and trailing on equal-case-weight `N` (`-3.70` vs `-6.74` against Opus 5.6
  `medium`). The subsequent 2026-12-26 directional 1-run held-out run across
  all 96 held-out code and plan cases (`182/192` recorded valid runs, `91` per
  config, `90` shared cases with known defects, `default`-tier judge
  transcript-verified on `77` Pass 3 shards / `915` fresh bundles and
  overlay-configured without retained transcripts on `197` reused Pass 1 and 2
  bundles) reversed `dev-smoke-16` on recall: `xhigh` found `198/260` known
  defects (`76.2%`, `W = 11.92`, shared `W = 11.82` vs `14.34`, 90% paired
  bootstrap CI `[-4.73, -0.39]`, `N = -1.14`) vs `185/259` (`71.4%`,
  `W = 14.29`) for `high` and `2.40` vs `2.12` valid extra defects per run, at
  `1.65x` valid-run Stage 1 cost (`$147.48` vs `$89.31`, so `high` is `39%`
  cheaper) and `2.18x` median wall time (`294.5 s` vs `135.2 s`). Even with
  that recall lift for `xhigh`, the owner chose to keep `retry.fallbackChains`
  on `claude-sonnet-5-6:high` for faster, cheaper fallback execution.
- `task.capEffortAtParent` is `false`. Since omp 19.8.5, omp caps each
  subagent's thinking effort at the parent session's level by default; 19.8.7
  added this setting. Turning that ceiling off keeps the omp 19.7.1 behavior,
  so subagents and their retry fallbacks run at their configured levels even
  when the main session drops to a lower effort.
- The `astra` and `fable` cycle stops fall back to each other, so each stop
  falls to the other vendor. Chain entries are concrete selectors, not role
  aliases, so the pair cannot recurse.
- `retry.fallbackChains.web` is an explicit list. An explicit chain replaces
  the built-in web order of omp as a whole, so a shorter list drops
  providers.
- The model switcher, the `fable` retry chain, and the three reviewer roles
  select Astra. No other subagent selects it.
- The bundled `scout` and `sonic` agents run `@smol`. To move them, change
  `modelRoles.smol` or add a `task.agentModelOverrides` entry for the agent
  name.
- `SoT/.omp/models.yml` sets the default level `xhigh` of `gpt-6.3-astra`
  and keeps its catalog ladder, with the opt-in `persistent` level. The verify
  skill checks the ladder that omp loads in flow V7.

## Pin procedure

The pin procedure is the Pin bump section of `.agents/skills/verify/SKILL.md`.
Follow it in its order. Its chained command runs the release binary only after
the attestation, the tag commit, and the checksum of that exact asset matched.
Then `sdk-lock-verify.ts` verifies each changed `cli/sdk-check` lock entry
against the upstream provenance. Copy only its verified `package.json` and
`bun.lock` into `cli/sdk-check/`, and then run `bun run check:sdk`. Its
catalog step finds the model and the effort of each non-web selector of
`modelRoles` and `retry.fallbackChains` in the bundled catalog of that release.

Then
`bun cli/scripts/omp-qualify.ts --omp <binary> --omp-version <x.y.z>`
(topic `toolchain`) checks the binary itself.

## OpenAI fast mode (`docks-kit --fast` and `--ultrafast`)

`docks-kit --fast` and `--ultrafast` toggle `tier.openai` (see
`docks-kit docs flags`). New sessions read it, and a running session changes
through `/fast`.

The four review agents inherit the live tier of the main session. In a new
session after a toggle, they request the tier of `tier.openai`. GPT-6.3 Astra
serves Fast but not Ultrafast, so under `ultrafast` omp 19.8.14 sends their
GPT-6.3 Astra requests at `priority`. A running session keeps the tier that it
started with.

The flags never change the Anthropic tier. In a session whose current model
is Anthropic, `/fast on` sets the Anthropic tier to `priority` for that
session, and the reviewers inherit it. Their review fallback, Sonnet 5.6
`high`, then runs fast too. To keep Anthropic models on normal processing,
use `docks-kit --fast` or `--ultrafast` and a new session, not `/fast` in an
Opus session.

## Maintenance

- Refresh each row from the rendered metric table of a release comparison
  page, for example `/models/comparisons/gpt-6-3-astra-vs-gpt-6-2-sol`. Each
  page shows every level of both models.
- A comparison with a model that AA marks deprecated returns HTTP 404. Read
  such a model from the data of its model page, for example
  `/models/gpt-6-2-sol`. A model-page chart holds only about 20 models, so a
  missing value there does not mean that AA has not measured it.
- A role or chain change adds, in the same commit, the AA rows of each new
  model and level, with the index version and the capture date. The `omp SoT`
  tests of `cli/test/unit/repoRules.test.ts` check these rows.
- Refresh the Coding Agent Index from `/agents/coding-agents`.
