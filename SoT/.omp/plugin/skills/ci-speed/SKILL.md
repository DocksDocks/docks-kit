---
name: ci-speed
description: "Use when CI or test runs are slow or costly, or a pull request needs its manual full CI gate before merge: queue time, routine runs, slow checkout or installs, cache misses, slow lint, type-check, or test jobs, sharding, affected-only feedback, pre-push hooks, or Checklane, Blacksmith, or other runners with a GitHub-hosted fallback. Measures queue, setup, and work. Not for writing tests (use test-coverage or tdd-workflow), lint rules (use code-guardrails), or CVEs (use dep-vuln-workflow)."
user-invocable: false
metadata:
  pattern: tool-wrapper
  updated: "2026-12-04"
  content_hash: "581d5833ffd7d6ea77e8abee4c879de838c2c3353f24b270a1e7f484cdde3688"
---

# CI Speed

This skill makes continuous integration (CI) runs faster and cheaper. It targets two numbers: the wall time of each pull request and the billed runner minutes. Measure both numbers before you change anything.

Pointers here name concepts, not coordinates — if a path or symbol moved, trust the stated purpose and re-locate it (grep the symbol) before acting.

<constraint>
The manual pull-request workflow of the full CI gate is mandatory before each merge, and it runs only on request. First update the branch until it is up to date with the base. Then a maintainer with push access reviews the changes to the workflows, to the commands that CI runs, and, for an affected-only required gate, to the selector configuration at that exact head and base, and marks the draft pull request ready for review. No full CI runs on open, push, update, label, or schedule, except the default-branch full run that an affected-only required gate needs, and its merge-queue run where a queue is used. A new head or a moved base makes the result stale. A re-run counts only in a repository whose owner opted in to re-runs of failed jobs; otherwise request again with a new ready transition. A missing, skipped, cancelled, timed-out, or failed result never permits a merge, and nobody bypasses the rule. Release workflows keep their own triggers.
</constraint>

<constraint>
Measure before and after each change. Measure each job, and split its time into queue, setup, and work. Compare several runs by the median and the 90th percentile (p90). One run is noise. The first run after a cache change is cold, so do not count it.
</constraint>

<constraint>
A speed change must not lose coverage. The required check must still report. The same test files and the same test count must still run. An affected-only required gate is the one exception: under [its rule](references/affected-and-hooks.md#affected-only-required-gate), the ready review of the exact head and base protects each required suite, the proof checklist compares the run reports of every job that the old and the new configuration schedule, on one tree with affected selection disabled, and the full runs catch the failures in the suites that they run. A suite that the gate must run must never be skipped while the required check reports green. Before you keep an isolation change or an affected-only change, prove that it still catches a known failure.
</constraint>

<constraint>
Speed and cost move separately, so report both for each change. A tool swap or a new runner vendor is a proposal with its measured gain. Make the swap only when the user asks. A third-party runner runs the repository code and receives its secrets, so the owner must approve the vendor.
</constraint>

## When to use

- Pull request checks take too long, or agents wait for CI between pushes.
- The GitHub Actions bill grows, or CI runs on events that nobody requested.
- You set up or operate the manual full CI gate, or a merge waits on it.
- Jobs wait for a runner before they start.
- Checkout, toolchain setup, or dependency installs take a large share of a job.
- Dependency caches miss.
- Format, lint, type check, or test jobs are slow.
- You plan test sharding, affected-only feedback, or a pre-push hook.
- You plan a move to Checklane, Blacksmith, or another runner vendor with a GitHub-hosted fallback.

## When not to use

| Task | Use instead |
|---|---|
| Write tests or add coverage | `test-coverage`, `tdd-workflow` |
| Design lint rules and strictness | `code-guardrails` |
| Suppression comments and the suppression hook | `lint-no-suppressions` |
| Security advisories for dependencies | `dep-vuln-workflow` |
| Effect code and Effect diagnostics | `effect-ts` |

## Workflow

1. **Measure.** Get queue, setup, and work seconds for each job over recent runs, with the failed, cancelled, and timed-out attempts. Get the billed minutes too. Follow [references/measure.md](references/measure.md).
2. **Scan the tooling of each phase.** Before any tuning, in any language:
   - List the tool, its pinned version, and the median time of each phase: install, format, lint, type check, test, and build.
   - Per phase, read the official docs and the release notes since the pinned version for a faster tool or mode. The lists in [references/js-toolchain.md](references/js-toolchain.md) and [references/tests.md](references/tests.md) are a starting point, not a complete set.
   - Propose a tool or mode only with a parity proof and an exact version pin: the same findings on one commit, or the same results on planted failures. Swap only when the user asks.
   - Record each option, its source, and its result (adopted, proposed, or rejected with the reason) in the Tooling scan table of the [report](references/measure.md#report-template). A later run does not research a rejected option again unless a newer release changes the reason.
3. **Map the critical path and what each job protects.**
   - Find the longest `needs:` chain. It sets the wall time of the run.
   - List the events that start each workflow, the required checks in the rulesets, and the branch protection of the default branch.
   - List the deploy and release jobs that depend on each job.
   - Find tests that parse the workflow files:

   ```bash
   grep -rln --exclude-dir=node_modules '\.github/workflows' <test-dir>
   ```

4. **Pick levers.** Start with the largest measured bucket on the critical path. Use the [bottleneck table](#bottleneck-to-lever).
5. **Change one lever at a time and prove it.** Put the reason in a YAML comment. Lint the workflow files with [`actionlint`](https://github.com/rhysd/actionlint). Run the proof from the table.
   - actionlint can reject keys that are newer than its release, for example `cache-mode` and in-job parallel steps.
   - If actionlint rejects a key, confirm the key on the [workflow syntax page](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax). Do not remove a valid key to satisfy the linter.
6. **Measure again and report.** Leave out the cold first run. Use the report template in [references/measure.md](references/measure.md).

A faster job off the critical path saves billed minutes only. It does not cut the wall time.

## Full CI gate

The manual gate is one workflow on `pull_request: types: [ready_for_review]`. Its aggregate job, `Full CI`, is the only required context. Under the [affected-only gate rule](references/affected-and-hooks.md#affected-only-required-gate), a second workflow with an unfiltered `push` trigger on the default branch runs the full suite, and with a merge queue its queue run also reports `Full CI`. GitHub can suppress a push run; the release check then blocks publication of that SHA ([suppressed push runs](references/affected-and-hooks.md#full-suite-workflow)). Workflow rules, fork settings, the ruleset, and the verification procedure are in [references/github-actions.md](references/github-actions.md#manual-full-ci-gate).

1. Keep the pull request a draft while it changes. If it is ready, convert it back: `gh pr ready --undo <pr>`.
2. Update the branch until it is up to date with the base.
3. Review the diff of `.github/workflows/`, composite actions, and each script or package script that CI runs, at that head and base. For an affected-only required gate, also review the selector configuration: ignore files, task-input declarations, and graph configuration. Record both SHAs. The gate runs the workflow file of the test merge commit, so an unreviewed change runs as the gate. For a pull request from a fork, also check the [fork settings](references/github-actions.md#fork-pull-requests).
4. Confirm that the head and the base still match the review. Then a maintainer with push access marks the pull request ready: `gh pr ready <pr>`. This also requests code owner reviews.
5. Verify before the merge: the ready event and its actor, the run event, attempt, and actors, each job result, the tested merge commit and its parents, and the `Full CI` check that GitHub evaluates. Follow [references/github-actions.md](references/github-actions.md#verify-a-gate-result).
6. After a push or a base update, always start again at step 1. After a failure, start again at step 1 too, and never re-run the gate: a re-run keeps the first authorization and earlier job results, so the default `Full CI` fails on every attempt after the first. The one exception is a repository whose owner opted in, when the run meets the rule of [Re-runs of failed jobs](references/github-actions.md#re-runs-of-failed-jobs).
7. Merge only when the merge box accepts that `Full CI` result on the current head. A local pass, a manual probe, an empty check list, a re-run without the opt-in, or an older run does not count.

For diagnostics, use a `workflow_dispatch` workflow with one runner and one test filter. GitHub does not count its checks as required pull request checks, so it can never unlock a merge. Do not change release workflows for this gate, except to add the release check that the [affected-only gate rule](references/affected-and-hooks.md#release-check) requires in each job that publishes, and its condition on each write step; keep their triggers.

## Bottleneck to lever

| Measured bottleneck | First lever | Proof | Reference |
|---|---|---|---|
| Queue time | Check the plan concurrency limit and the runner label. Then try an approved third-party runner: Checklane first for eligible private Linux x64 jobs. | Queue median and p90 per label fall | [references/measure.md](references/measure.md), [references/checklane.md](references/checklane.md), [references/blacksmith.md](references/blacksmith.md) |
| Routine or duplicate runs | Remove `push`, `schedule`, and every `pull_request` type except `ready_for_review` from CI, except the default-branch full run of an affected-only required gate and its merge-queue run. Diagnostics use `workflow_dispatch`. | The event inventory shows only ready-for-review and dispatch runs, plus the default-branch push full run of an affected-only gate and, where a merge queue is configured, its additional queue run; release triggers are unchanged | [references/github-actions.md](references/github-actions.md#triggers-and-concurrency) |
| Serial single job | Split independent checks into parallel jobs or in-job parallel steps | Critical path falls; billed minutes reported | [references/github-actions.md](references/github-actions.md) |
| Checkout | Keep `fetch-depth: 1`. If the job needs history, use `fetch-depth: 0` with `filter: blob:none`. | Checkout step falls; history commands still work | [references/github-actions.md](references/github-actions.md) |
| Install | Frozen install of only the packages that the job needs | Install step falls; lockfile unchanged | [references/js-toolchain.md](references/js-toolchain.md) |
| Cache misses | Key on the lockfile. Seed the default-branch cache with a manual dispatch on the default branch. | Hit rate on gate runs rises | [references/github-actions.md](references/github-actions.md#caching) |
| Format | If the formatter needs no install, run its check before the install | A known bad file still fails | [references/js-toolchain.md](references/js-toolchain.md) |
| Lint | Measure the rule cost: [`TIMING=all eslint .`](https://eslint.org/docs/latest/extend/custom-rules#profile-rule-performance) prints time per rule, and [`eslint --stats`](https://eslint.org/docs/latest/use/command-line-interface#--stats) adds statistics. Propose a faster linter with its measured gain; swap only on request. | Same findings on a commit with one planted violation per enabled rule family; rules that oxlint lacks stay in ESLint | [references/js-toolchain.md](references/js-toolchain.md) |
| Type check | TypeScript 7 `tsc` with one fixed `--checkers` value in every environment. `bun check` is faster but skips compiler plugins. One type checker per gate. | Same errors on a commit with a known type error, and on each plugin diagnostic that must fail | [references/js-toolchain.md](references/js-toolchain.md#type-check) |
| Unit tests | Read the phase breakdown. Cut setup and import time before you add shards. | Same test files and same test count | [references/tests.md](references/tests.md) |
| Browser tests | Shard by file. Install only the browsers that the suite uses. | Same test count over all shards | [references/tests.md](references/tests.md) |
| Slow feedback before the request | Affected-only tests locally: `vitest run --changed origin/main` for a branch, `vitest run --since-last-run` for repeated edits. The gate stays unfiltered unless the affected-only gate rule holds. | A planted change in each area selects its suite; the gate test count is unchanged | [references/affected-and-hooks.md](references/affected-and-hooks.md#changed-file-test-modes) |
| Full suite grows with every area of a monorepo | An affected-only required gate, only when its rule holds; without project boundaries, split the repository first | Planted changes select each area's suite and every dependent area; a change to each full-run trigger selects every target | [references/affected-and-hooks.md](references/affected-and-hooks.md#affected-only-required-gate) |
| Slow agent feedback loop | Pre-push hook for format, lint, and type check on changed files | Hook time; the full gate, or under the affected-only rule each unfiltered push run of the full-suite workflow, repeats a hook check on the tree that it tests only when its command runs that check, so add each hook check to that command | [references/affected-and-hooks.md](references/affected-and-hooks.md#pre-push-hooks) |
| Docker builds | Order layers by change rate. Cache layers per image. | Build step falls; CI tests the image that it publishes | [references/github-actions.md](references/github-actions.md#caching), [references/blacksmith.md](references/blacksmith.md) |

## Runner choice

| Runner class | Use it for | Limits |
|---|---|---|
| GitHub-hosted standard (`ubuntu-latest`, `ubuntu-24.04`, `ubuntu-24.04-arm`) | The default for every job | Specs differ for public and private repositories. Free in public repositories. |
| `ubuntu-slim` | Small gate jobs: aggregate checks, API-only jobs, small format checks | 1 vCPU, 15-minute job limit, unprivileged container, no Docker-in-Docker |
| GitHub larger runners | CPU-bound jobs on Team or Enterprise Cloud plans | Billed in public repositories too. Smaller pools can add queue time. |
| Checklane | Private Linux x64 jobs, evaluated first, after owner approval | Linux x64 only. Separate bill. The vendor runs your code with the job secrets. Public repositories stay on free GitHub-hosted runners. |
| Blacksmith and other vendors | Queue time or CPU time, after the owner approves the vendor | Separate bill. The vendor runs your code with your secrets. |

- If standard jobs queue for minutes, check the [concurrency limit of the plan](https://docs.github.com/en/actions/reference/limits) first.
- Read the specs in the [GitHub-hosted runner reference](https://docs.github.com/en/actions/reference/runners/github-hosted-runners) and the [larger runner reference](https://docs.github.com/en/actions/reference/runners/larger-runners).
- Read the per-minute rates on the [runner pricing page](https://docs.github.com/en/billing/reference/actions-runner-pricing).
- For Checklane, read [references/checklane.md](references/checklane.md). It does not replace macOS, Windows, or ARM runners, and release jobs stay on GitHub-hosted runners.
- For Blacksmith setup, read [references/blacksmith.md](references/blacksmith.md).
- For one workflow that runs on both runner types, read [references/runner-fallback.md](references/runner-fallback.md).

Rule: each `runs-on` that reads a variable keeps a literal GitHub-hosted fallback. Fork pull request runs get no configuration variables unless a private repository sends secrets and variables to fork workflows, which the gate forbids. An empty `runs-on` fails ([community discussion](https://github.com/orgs/community/discussions/44322)).

## BAD / GOOD

Snippets pin action majors. The release marked Latest can be an older major. So before you copy a snippet, read the highest release tag of each action:

```bash
git ls-remote --tags --refs https://github.com/<owner>/<repo> | sed 's|.*/||' | grep -E '^v[0-9]+(\.[0-9]+)*$' | sort -V | tail -1
```

Cache key ([dependency caching](https://docs.github.com/en/actions/reference/workflows-and-actions/dependency-caching)):

```yaml
# BAD: a new key on every commit, so every run misses and uploads a new entry
- uses: actions/cache@v6
  with:
    path: ~/.bun/install/cache
    key: deps-${{ github.sha }}
```

```yaml
# GOOD: the key changes only with the lockfile. A gate run writes only its pull request scope.
- id: deps
  uses: actions/cache/restore@v6
  with:
    path: ~/.bun/install/cache
    key: bun-${{ runner.os }}-${{ hashFiles('bun.lock') }}
    restore-keys: bun-${{ runner.os }}- # gate runs also restore the cache that a dispatch on main seeded
- run: bun ci
- if: steps.deps.outputs.cache-hit != 'true'
  uses: actions/cache/save@v6
  with: { path: ~/.bun/install/cache, key: "${{ steps.deps.outputs.cache-primary-key }}" }
```

Required check ([skipped but required checks](https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/troubleshooting-required-status-checks#handling-skipped-but-required-checks), [re-runs](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs)):

```yaml
# BAD: without the opt-in, "Re-run failed jobs" runs test again under the first authorization of request.
# The step passes when a job is missing from needs, skipped, or has no result.
  test:
    needs: request
  full-ci:
    needs: [request, test]
    if: always()
    steps:
      - if: contains(needs.*.result, 'failure') || contains(needs.*.result, 'cancelled')
        run: exit 1
```

```yaml
# GOOD: only the ready transition starts the gate. Each candidate job runs on attempt 1 only.
on:
  pull_request:
    types: [ready_for_review] # no opened, synchronize, labeled, push, or schedule runs; no workflow-level concurrency
permissions: { contents: read }
jobs:
  request:
    if: github.run_attempt == '1'
    runs-on: ubuntu-latest
    timeout-minutes: 2
    steps:
      - env:
          GH_TOKEN: ${{ github.token }}
          ACTORS: ${{ github.actor }} ${{ github.triggering_actor }}
          HEAD_SHA: ${{ github.event.pull_request.head.sha }}
          BASE_SHA: ${{ github.event.pull_request.base.sha }}
        run: | # the author can mark a pull request ready; the gate needs push access
          for actor in $ACTORS; do
            test "$(gh api "repos/$GITHUB_REPOSITORY/collaborators/$actor/permission" --jq .user.permissions.push)" = true
          done
          echo "Head $HEAD_SHA, base $BASE_SHA, tested merge $GITHUB_SHA"
  test:
    needs: request
    if: github.run_attempt == '1' # a partial re-run would otherwise reuse the old request
    runs-on: ubuntu-latest
    timeout-minutes: 20
    steps:
      - uses: actions/checkout@v7
        with: { persist-credentials: false }
      - run: <full test command, no affected-only filter> # the default; an eligible monorepo uses the affected job of references/affected-and-hooks.md
  full-ci:
    name: Full CI # one fixed name; the job never skips
    needs: [request, test] # every gating job
    if: always()
    permissions: {}
    runs-on: ubuntu-latest
    timeout-minutes: 2
    steps:
      - env: { RESULTS: "${{ toJSON(needs) }}" }
        run: | # name each job ID: a missing job or result is null, not success
          test "$GITHUB_RUN_ATTEMPT" = 1
          jq -e 'has("request") and has("test") and all(.[]; .result == "success")' <<< "$RESULTS"
```

When adding a job, add its ID to both `needs` and the required-ID check. The aggregate rejects a missing required ID or a non-success result from any dependency.

Runner variable ([`vars` context](https://docs.github.com/en/actions/reference/workflows-and-actions/contexts#vars-context)):

```yaml
# BAD: fork pull requests get no variables, so the job cannot start
runs-on: ${{ vars.CI_RUNNER_LINUX }}
```

```yaml
# GOOD: an unset or empty variable falls back to a GitHub-hosted label
runs-on: ${{ vars.CI_RUNNER_LINUX || 'ubuntu-latest' }}
```

## Gotchas

| Symptom | Cause | Fix |
|---|---|---|
| A push to a ready pull request starts no gate, and the merge box waits | Only `ready_for_review` starts the gate, and the strict rule needs a result on the current head | Convert to draft, update, review, and mark ready again, as in [Full CI gate](#full-ci-gate) |
| `Full CI` fails on a re-run | Candidate jobs run on attempt 1 only, because a re-run keeps the first actor's rights and earlier results | Request again with a new ready transition. With the owner opt-in, re-run the failed jobs only when the run meets the rule of [Re-runs of failed jobs](references/github-actions.md#re-runs-of-failed-jobs); prefer `--job` or `--failed`, because a full re-run runs every job again |
| The ready event runs no tests | The pull request author or another user without push access marked it ready | A maintainer converts it to draft and marks it ready |
| The merge box still waits after a passed gate | A new push or a base update made the head stale, a newer run of the workflow replaced the result, or the required context comes from another app | Request again. Require the context with `integration_id` 15368. |
| Gate runs miss caches that other pull requests saved | A pull request cache is scoped to `refs/pull/<N>/merge` ([docs](https://docs.github.com/en/actions/reference/workflows-and-actions/dependency-caching#restrictions-for-accessing-a-cache)) | Seed the default-branch cache with a manual dispatch on the default branch |
| `bun check` or `bun fmt` runs something unexpected | A `package.json` script with the same name runs instead ([check](https://bun.com/docs/runtime/check), [fmt](https://bun.com/docs/format)) | Use `bun check --no-script` and `bun fmt --no-script --check` |
| `bun lint` prints `Script not found "lint"` | Bun 1.4.5 has no native linter; `bun lint` only runs a `lint` script | Run the linter binary, for example `bun x --no-install oxlint` |
| An `ubuntu-slim` job fails at 15 minutes despite a higher `timeout-minutes` | `ubuntu-slim` terminates jobs at 15 minutes ([docs](https://docs.github.com/en/actions/reference/runners/github-hosted-runners#single-cpu-runners), [report](https://github.com/orgs/community/discussions/185983)) | Set `timeout-minutes: 15` or less, or move the job to `ubuntu-latest` |
| `oxlint --type-aware` reports thousands of findings in dependencies | No `.gitignore` covers `node_modules`, so oxlint lints it | Add `node_modules` and build output to `.gitignore`, or set `ignorePatterns` ([config](https://oxc.rs/docs/guide/usage/linter/config)) |
| A copied snippet pins an old action major | Doc examples lag behind action releases, and the release marked Latest can be an older major | Read the highest tag with the `git ls-remote` command in [BAD / GOOD](#bad--good) |
| A tool started with `bun x` or `npx` is a different program | When the tool is not installed, `bun x` and `npx` fetch the npm package whose name equals the binary name. That package is not always the tool you mean: the npm package named `tsc` is not TypeScript ([bun x](https://bun.com/docs/pm/bunx), [npx](https://docs.npmjs.com/cli/v11/commands/npx)). | Run tools through a package script (`bun run <script>`, `pnpm run <script>`), `pnpm exec <binary>`, or `bun x --no-install <binary>` |
| `filter: blob:none` gives no history | `filter` does not change `fetch-depth`, which stays 1 ([checkout](https://github.com/actions/checkout)) | Set `fetch-depth: 0` too |
| Bun packages download on every run | `oven-sh/setup-bun` caches only the Bun executable ([setup-bun](https://github.com/oven-sh/setup-bun)) | Restore and save `~/.bun/install/cache` with `actions/cache`, as in the GOOD cache key snippet |
| A job that waits for an absent runner does not fail | GitHub keeps the job queued until a matching runner comes online ([routing](https://docs.github.com/en/actions/reference/runners/self-hosted-runners#routing-precedence-for-self-hosted-runners)) | Use the literal fallback rule and the manual fallback in [references/runner-fallback.md](references/runner-fallback.md#manual-fallback-when-jobs-stay-queued) |

## References

- [references/measure.md](references/measure.md): queue, setup, and work per job; failures, timeouts, and cold runs; billed minutes and wall time; the report template.
- [references/github-actions.md](references/github-actions.md): the manual full CI gate, fork settings, its ruleset and verification, triggers, concurrency, path filters, job graph, checkout, caching, artifacts, timeouts, runner classes, and merge queue.
- [references/js-toolchain.md](references/js-toolchain.md): install, format, lint, and type check for JavaScript and TypeScript projects (Bun, pnpm, npm).
- [references/tests.md](references/tests.md): test runner speed, isolation, sharding, and proof that no test was lost.
- [references/affected-and-hooks.md](references/affected-and-hooks.md): affected-only feedback, the affected-only required gate, splitting a repository, changed-file test modes, skip-logic proof, and pre-push hooks.
- [references/checklane.md](references/checklane.md): Checklane runners, the first candidate for private Linux x64 jobs, with owner approval.
- [references/blacksmith.md](references/blacksmith.md): Blacksmith runners.
- [references/runner-fallback.md](references/runner-fallback.md): one workflow for a third-party runner (Checklane or Blacksmith) and GitHub-hosted runners, with a manual fallback.

Ideas restated, no text copied: enesgules `optimise-github-actions` (https://github.com/enesgules/stack/tree/main/skills/optimise-github-actions), Owen Gretzinger's CI post (https://x.com/owengretzinger/status/2117003552472355024), and Linear's CI post (https://linear.app/now/ci-bottleneck-reworked).

## Report a problem with this skill

When this skill gives a wrong, outdated, or unsafe instruction, or a script that it ships fails, report the problem in the public DocksDocks/docks-kit repository. Use the `report-skill-issue` skill of the docks-kit kit plugin for the report. If that skill is not installed, do not file anything: give the user a draft instead. The draft names this skill and the docks-kit version, quotes the instruction, and states what happened and what you expected. Leave out secrets and private names.
