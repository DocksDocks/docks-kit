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
| `claude-opus-5-5` | xhigh | v4.3.2 | 2026-09-29 | 56 | $3.46 | 80 | 136.30 |
| `claude-opus-5-5` | high | v4.3.2 | 2026-09-29 | 54 | $1.82 | 74 | 52.85 |
| `claude-opus-5-5` | medium | v4.3.2 | 2026-09-29 | 51 | $1.34 | 74 | 21.87 |
| `claude-opus-5-5` | low | v4.3.2 | 2026-09-29 | 42 | $0.55 | 74 | 12.49 |
| `claude-sonnet-5-5` | xhigh | v5.0.2 | 2026-12-07 | 50 | $4.09 | 140 | 26.92 |
| `claude-sonnet-5-5` | high | v5.0.2 | 2026-12-07 | 41 | $1.64 | 139 | 9.24 |
| `claude-fable-5-2` | xhigh | v5.0.1 | 2026-11-12 | 62 | $14.83 | 102 | 85.87 |
| `claude-fable-5-2` | high | v5.0.1 | 2026-11-12 | 62 | $9.08 | 97 | 27.98 |
| `claude-fable-5-2` | medium | v5.0.1 | 2026-11-12 | 56 | $3.80 | 93 | 11.23 |
| `gpt-6.2-sol` | xhigh | v5.0.1 | 2026-11-18 | 56 | $0.65 | 81 | 26.63 |
| `gpt-6.2-sol` | high | v5.0.1 | 2026-11-18 | 55 | $0.56 | 78 | 9.63 |
| `gpt-6.2-sol` | medium | v5.0.1 | 2026-11-18 | not captured | n/a | n/a | n/a |
| `gpt-6.2-astra` | xhigh | v5.0.1 | 2026-11-18 | 62 | $2.52 | 54 | 52.89 |
| `gpt-6.2-astra` | high | v5.0.1 | 2026-11-18 | 60 | $2.07 | 56 | 22.07 |
| `gpt-6.1-terra` | xhigh | v5.0.1 | 2026-11-05, speed 2026-11-18 | 45 | $0.40 | 65 | 30.33 |
| `gpt-6.1-terra` | high | v5.0.1 | 2026-11-05, speed 2026-11-18 | 42 | $0.26 | 65 | 10.50 |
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
2026-11-18. The values are the `indexScore` fields of the page data, on a 0
to 1 scale, with the mean cost and agent wall time per task.

| Harness and model | indexScore | Cost/task | Agent wall time s |
|---|---:|---:|---:|
| Codex - GPT-6.2 Astra (xhigh) | 0.5312 | $3.198 | 992.4 |
| Codex - GPT-6.2 Astra (high) | 0.5228 | $2.372 | 947.4 |
| Codex - GPT-6.2 Sol (xhigh) | 0.4979 | $0.898 | 755.8 |
| Codex - GPT-6.2 Sol (high) | 0.4746 | $0.764 | 635.4 |

The index measures harnesses, not omp roles.

## Role choices

- `retry.fallbackChains.default` is `[]`. After a provider error, the main
  session retries its own model and then reports the error. It does not move
  to a model of another vendor.
- The review benchmark chooses the model of each kit reviewer, not the AA
  figures (`.agents/skills/review-benchmark/results.md`).
- The reviewer fallback is Sonnet 5.5 `xhigh`, not Opus 5.5, so a failed
  review round does not draw on the Opus capacity of the main session and its
  `task` agents. Sonnet `xhigh` is the Sonnet level closest to Opus `high`.
- The `astra` and `fable` cycle stops fall back to each other, so each stop
  falls to the other vendor. Chain entries are concrete selectors, not role
  aliases, so the pair cannot recurse.
- `retry.fallbackChains.web` is an explicit list. An explicit chain replaces
  the built-in web order of omp as a whole, so a shorter list drops
  providers.
- Only the model switcher and the `fable` retry chain select Astra. No
  subagent selects it.
- The bundled `scout` and `sonic` agents run `@smol`. To move them, change
  `modelRoles.smol` or add a `task.agentModelOverrides` entry for the agent
  name.
- `SoT/.omp/models.yml` redefines the thinking ladder of `gpt-6.2-astra`.
  Verify a change to it in the model switcher and the in-session thinking
  control.

## Pin procedure

The pin procedure runs the release binary, so first check its checksum with
the chained command of the Pin bump section of `.agents/skills/verify/SKILL.md`.
That command runs the binary only after the checksum of that exact asset
matched.

Then read the model selectors from the bundled SDK catalog. Install
`cli/sdk-check` at the incoming release, and resolve `@oh-my-pi/pi-catalog`
from the installed `@oh-my-pi/pi-coding-agent`. Check that its version is the
incoming release. Check that the model of each non-web selector of
`modelRoles` and `retry.fallbackChains` is a row of its `getBundledModel`.
When the selector names an effort, check that the `getSupportedEfforts` of
the row holds that effort. This check needs no login and runs no second omp
release against a live home, which would rewrite the databases of that home.

Then
`bun cli/scripts/omp-qualify.ts --omp <binary> --omp-version <x.y.z> --checks config,rules,discovery,smoke`
(topic `toolchain`) checks the binary itself.

## OpenAI fast mode (`docks-kit --fast` and `--ultrafast`)

`docks-kit --fast` and `--ultrafast` toggle `tier.openai` (see
`docks-kit docs flags`). New sessions read it, and a running session changes
through `/fast`.

The four review agents inherit the live tier of the main session. In a new
session after a toggle, they run on the tier in `tier.openai`. A running
session keeps the tier that it started with.

The flags never change the Anthropic tier. In a session whose current model
is Anthropic, `/fast on` sets the Anthropic tier to `priority` for that
session, and the reviewers inherit it. Their review fallback, Sonnet 5.5
`xhigh`, then runs fast too. To keep Anthropic models on normal processing,
use `docks-kit --fast` or `--ultrafast` and a new session, not `/fast` in an
Opus session.

## Maintenance

- Refresh each row from the rendered metric table of a release comparison
  page, for example `/models/comparisons/gpt-6-2-sol-vs-gpt-6-1-terra`. Each
  page shows every level of both models.
- A comparison with a model that AA marks deprecated returns HTTP 404. Read
  such a model from the data of its model page, for example
  `/models/gpt-6-2-sol`. A model-page chart holds only about 20 models, so a
  missing value there does not mean that AA has not measured it.
- A role or chain change adds, in the same commit, the AA rows of each new
  model and level, with the index version and the capture date. The `omp SoT`
  tests of `cli/test/unit/repoRules.test.ts` check these rows.
- Refresh the Coding Agent Index from `/agents/coding-agents`.
