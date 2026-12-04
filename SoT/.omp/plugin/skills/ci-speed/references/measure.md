# Measure CI time and cost

Measure each continuous integration (CI) job before you change it. Split each job into three buckets. Keep wall time and billed minutes apart.

## Contents

- [Three buckets per job](#three-buckets-per-job)
- [Commands](#commands)
- [Jobs with needs](#jobs-with-needs)
- [Insights pages](#insights-pages)
- [Wall time and billed minutes](#wall-time-and-billed-minutes)
- [Time inside a test run](#time-inside-a-test-run)
- [How many runs to compare](#how-many-runs-to-compare)
- [Failures, timeouts, and cold runs](#failures-timeouts-and-cold-runs)
- [Report template](#report-template)
- [Sources](#sources)

## Three buckets per job

| Bucket | What it holds | How to get it |
|---|---|---|
| Queue | The wait for a runner after GitHub creates the job | `started_at - created_at` of the job |
| Setup | `Set up job`, checkout, toolchain, cache restore, install, and post steps such as cache save | The sum of those step durations |
| Work | The steps that run the checks: format, lint, type check, tests, build | Job run time minus setup |

- If queue time is large, the lever is the runner or the plan concurrency limit.
- If setup is large, the levers are checkout, caching, and install.
- If work is large, the levers are the tool and the test configuration.

## Commands

These commands need `gh` with read access to the repository. The loops also need the standalone `jq` command only in the timing sample (the last 10 gate runs), which pipes saved pages through it; every other command uses `gh --jq`, which needs no standalone `jq`. Replace `OWNER/REPO`, `RUN_ID`, and `ci.yml`.

```bash
# Per-job queue and run seconds for one run (TSV: job, queue_s, run_s, labels)
gh api --paginate "repos/OWNER/REPO/actions/runs/RUN_ID/jobs?per_page=100" \
  --jq '.jobs[] | select(.completed_at != null)
        | [.name, ((.started_at|fromdate)-(.created_at|fromdate)),
           ((.completed_at|fromdate)-(.started_at|fromdate)), (.labels|join(","))] | @tsv'

# Per-step seconds for every job in the run (find the slow step)
gh api --paginate "repos/OWNER/REPO/actions/runs/RUN_ID/jobs?per_page=100" \
  --jq '.jobs[] | .name as $j | .steps[] | select(.completed_at != null)
        | [$j, .number, .name, ((.completed_at|fromdate)-(.started_at|fromdate))] | @tsv'

# Last 10 gate runs whose attempt 1 succeeded, timed on attempt 1 (TSV: run_id, job, queue_s, run_s).
# Select by attempt 1, not by the latest conclusion: a later attempt can be pending or failed, and
# a re-run carries forward the result and first times of each job that it does not select, so never mix it in.
# A run counts only when its job read is complete and the times of every job convert; any other read is a read error.
# A failed run list read prints a read failure and no sample.
if ids=$(gh run list -R OWNER/REPO -w ci.yml -e pull_request -L 100 --json databaseId -q '.[].databaseId'); then
  n=0 errors=0
  for id in $ids; do
    if ! c=$(gh api "repos/OWNER/REPO/actions/runs/$id/attempts/1" --jq .conclusion); then errors=$((errors + 1)); continue; fi
    test "$c" = success || continue
    if ! pages=$(gh api --paginate --slurp "repos/OWNER/REPO/actions/runs/$id/attempts/1/jobs?per_page=100") ||
      ! jq -e '([.[].jobs[]] | length) == .[0].total_count' <<<"$pages" >/dev/null ||
      ! rows=$(jq -er --arg id "$id" '.[].jobs[] | [$id, .name,
        ((.started_at|fromdate)-(.created_at|fromdate)), ((.completed_at|fromdate)-(.started_at|fromdate))] | @tsv' <<<"$pages"); then
      errors=$((errors + 1)); continue
    fi
    printf '%s\n' "$rows"
    n=$((n + 1)); test "$n" -lt 10 || break
  done
  echo "sample: $n runs (target 10); failed or partial reads: $errors" >&2
else
  echo "run list: read failed" >&2
fi

# Every attempt of every job in the last 50 runs, with its conclusion (TSV: run_id, job, conclusion, run_s).
# A failed read prints a read failure for its run, or for the run list.
if ids=$(gh run list -R OWNER/REPO -w ci.yml -L 50 --json databaseId -q '.[].databaseId'); then
  for id in $ids; do
    gh api --paginate "repos/OWNER/REPO/actions/runs/$id/jobs?per_page=100&filter=all" \
      --jq ".jobs[] | select(.completed_at != null) | [\"$id\", .name, .conclusion,
        ((.completed_at|fromdate)-(.started_at|fromdate))] | @tsv" || echo "run $id: read failed" >&2
  done
else
  echo "run list: read failed" >&2
fi
```

- `gh run view <run-id> --json jobs` has no job `createdAt` field. It cannot give queue time, so use `gh api`.
- Do not build on `GET /repos/{owner}/{repo}/actions/runs/{run_id}/timing`. GitHub documents it as closing down.
- Wall time of one run: the last job `completed_at` minus the first job `created_at`.

## Jobs with needs

In one observed public run, a job with `needs:` got its `created_at` when its upstream jobs finished. So its queue time excludes the `needs` wait. The docs do not state this. Check it on your repository:

```bash
# A downstream created_at close to the upstream completed_at confirms the behavior
gh api "repos/OWNER/REPO/actions/runs/RUN_ID/jobs?per_page=100" \
  --jq '.jobs[] | [.name, .created_at, .started_at, .completed_at] | @tsv' # if confirmed, read the needs wait from the critical path
```

## Insights pages

Open the repository or the organization, then open Insights.

| Page | Shows |
|---|---|
| Actions Usage Metrics | Minutes by workflow, job, repository, operating system, and runner type |
| Actions Performance Metrics | Average run time, average queue time, and failure rate per workflow and job |

- Both pages export comma-separated values (CSV) and leave out skipped and zero-minute runs. Organization owners grant access with the "View organization Actions metrics" custom role. If a page is missing for your plan, use the commands above.

## Wall time and billed minutes

| Number | Definition | Who waits or pays |
|---|---|---|
| Wall time | Run start to the end of the last job on the critical path | Pull request authors and agents |
| Billed minutes | Run time of each job, rounded up to a whole minute, at the rate of its runner class | The account owner |

- GitHub rounds each job up to the next whole minute. So many short jobs cost more than one merged job.
- Each runner class has its own per-minute rate. Read the rates on the [runner pricing page](https://docs.github.com/en/billing/reference/actions-runner-pricing). Do not use fixed multipliers between operating systems.
- Standard GitHub-hosted runners are free in public repositories. Larger runners are billed in public repositories too.
- GitHub lists self-hosted runner minutes as free. Before you compare vendors, read the [billing page](https://docs.github.com/en/billing/concepts/product-billing/github-actions) for self-hosted charges. A third-party runner vendor sends its own bill.
- Sharding and larger runners cut wall time and can raise billed minutes. Merged jobs cut billed minutes and can raise wall time.

## Time inside a test run

Read the per-phase and per-test timings of the runner before you change a test job. The probes for Vitest, Bun, Jest, and pytest are in [tests.md](tests.md), section Find the slow phase. If the `tests` phase is small next to import and setup, tune the configuration before you touch the tests.

## How many runs to compare

- Compare runs of the same workflow, event, and runner label. Gate runs (`pull_request`, `ready_for_review`) and manual `workflow_dispatch` runs use different cache scopes.
- Baseline: take at least 10 successful runs. For a cost audit, take at least two weeks of runs.
- After a change, leave out the first run after a cache key change. Then take as many runs as the baseline.
- Compare the median and the 90th percentile (p90) for each job and each bucket. Do not compare means or single runs.
- If the p90 values spread wide, add more runs before you decide.
- Mark each estimate that you did not measure as "unmeasured".

## Failures, timeouts, and cold runs

- Count every attempt: failed, cancelled, and timed out, re-runs too (add `filter=all` to the jobs query; the default is `latest`). Leave them out of the duration percentiles. Report their count and rate next to the percentiles. They bill minutes too. On the full gate, time attempt 1 only, because a re-run carries forward the result and the first start time of each job that it does not select.
- A timeout is a failure, not a fast pass. In observed runs, a job that reached `timeout-minutes` reported `cancelled`, with a run time at the limit. So treat a `cancelled` job whose run time is near its limit as a timeout.
- Example: one portable test job exceeded its 3-minute limit in 20 of 65 attempts. Raise the limit from the measured p90, as in [github-actions.md](github-actions.md#artifacts-and-timeouts). A retry hides the cause.
- Report cold and warm runs apart. A run is cold after a cache key change, on a new runner image, or when its pull request has no cache yet. Gate runs are rare, so many restore from the base branch only.
- Local command benchmarks: same inputs, one warm-up run left out, at least 3 warm samples, and the median. Run the commands one after another. Commands that run in parallel in CI need a CI wall-time measure too. A failed or timed-out sample is a failure, not a time.

## Report template

Give the parts in this order: where the time goes, why, the tooling scan, the changes, and what you did not do.

```markdown
## CI speed report: <workflow>
Baseline: <N> successful <event> runs. After: <N> runs, cold runs left out.
Failed, cancelled, or timed-out attempts: <n> of <N> before, <n> of <N> after.

### Where the time goes
| Job | On critical path | Queue median/p90 (s) | Setup median/p90 (s) | Work median/p90 (s) |
|---|---|---|---|---|
| <job> | <yes or no> | <median>/<p90> | <median>/<p90> | <median>/<p90> |

Why: <one line per slow bucket>

### Tooling scan
| Phase | Tool and pinned version | Median (s) | Option checked | Source | Result |
|---|---|---|---|---|---|
| <phase> | <tool> <version> | <median> | <faster tool or mode> | <docs or release-notes URL> | <adopted (parity proof, pin), proposed, or rejected: reason> |

### Changes
| Change | Wall time median before → after | Billed minutes per run before → after | Risk | Coverage proof |
|---|---|---|---|---|
| <change> | <before> → <after> | <before> → <after> | <risk> | <proof> |

### Not done
- <lever>: <reason, for example unmeasured, needs user approval, or out of scope>
```

## Sources

- Jobs and runs REST API: https://docs.github.com/en/rest/actions/workflow-jobs, https://docs.github.com/en/rest/actions/workflow-runs
- GitHub CLI: https://cli.github.com/manual/gh_run_view, https://cli.github.com/manual/gh_run_list
- Actions metrics: https://docs.github.com/en/actions/concepts/metrics, https://docs.github.com/en/actions/how-tos/administer/view-metrics
- Billing: https://docs.github.com/en/billing/reference/actions-runner-pricing, https://docs.github.com/en/billing/concepts/product-billing/github-actions
