# GitHub Actions levers

## Contents

- [Manual full CI gate](#manual-full-ci-gate)
- [Fork pull requests](#fork-pull-requests)
- [Required ruleset](#required-ruleset)
- [Verify a gate result](#verify-a-gate-result)
- [Re-runs of failed jobs](#re-runs-of-failed-jobs)
- [Triggers and concurrency](#triggers-and-concurrency)
- [Path filters and required checks](#path-filters-and-required-checks)
- [Job graph](#job-graph)
- [Checkout](#checkout)
- [Caching](#caching)
- [Artifacts and timeouts](#artifacts-and-timeouts)
- [Runner classes and merge queue](#runner-classes-and-merge-queue)

Snippets pin action majors. The release marked Latest can be an older major. So read the highest release tag of each action before you copy a snippet: `git ls-remote --tags --refs https://github.com/<owner>/<repo> | sed 's|.*/||' | grep -E '^v[0-9]+(\.[0-9]+)*$' | sort -V | tail -1`.

## Manual full CI gate

The manual pull-request workflow of the full gate runs only when a maintainer marks a draft pull request ready for review. One aggregate job, `Full CI`, is the required context. Under the [affected-only gate rule](affected-and-hooks.md#affected-only-required-gate), a separate full run on default-branch pushes, and on merge-queue entries where a queue is used, is also required, and so is the check that refuses [CI-skip directives](affected-and-hooks.md#ci-skip-directives); see [Triggers and concurrency](#triggers-and-concurrency). The operating procedure is in SKILL.md, section Full CI gate.

- Trigger on `pull_request: types: [ready_for_review]` only. Opening, pushing, synchronizing, labeling, or reviewing a pull request then creates no run and no check suite for the workflow, so no unrelated event can replace the gate result ([`pull_request`](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#pull_request)). A pull request opened as ready never starts the gate: convert it to draft first ([stages](https://docs.github.com/en/pull-requests/how-tos/create-pull-requests/changing-the-stage-of-a-pull-request)). Drafts must be available on the plan of the repository ([`gh pr ready`](https://cli.github.com/manual/gh_pr_ready)).
- The run checks out the test merge commit (`GITHUB_SHA`, the merge of the head into the base) and runs the workflow file of that commit. A pull request that changes a workflow, a composite action, or a script that CI runs changes the gate. The maintainer reviews those files at the exact head and base before the ready event.
- The pull request author can mark it ready without push access. Each time the first job runs, it fails unless the initial actor (`github.actor`, the ready actor) and a different triggering actor (`github.triggering_actor`) have push access.
- A re-run uses the privileges of the original actor and the same `GITHUB_SHA`. A re-run carries forward the result of each job that it does not select from the previous attempt ([re-runs](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs)). So by default every job that runs candidate code has `if: github.run_attempt == '1'`.
- A job that `if:` skips reports "Success" to a required check. So the aggregate has one fixed name and `if: always()`, and it runs on every attempt. By default it fails on any attempt after the first, and it requires `success` for each gating job by its ID, so a missing job or result fails.
- Do not set workflow-level `concurrency`: in a shared group, a newer run replaces or cancels the requested gate.

The workflow sketch is the required-check GOOD example in SKILL.md, section BAD / GOOD.

## Fork pull requests

- Never run tests under `pull_request_target` or with write permissions: that event runs with the rights of the base repository.
- Public repository: a fork pull request run gets a read-only `GITHUB_TOKEN` and no other secrets. A first-time contributor's run can need approval ([forks](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#workflows-in-forked-repositories)).
- Private repository: fork pull request workflows run only when an administrator enables them. Separate settings can then send a write token and the secrets and variables to fork runs ([fork policy](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/enabling-features-for-your-repository/managing-github-actions-settings-for-a-repository#enabling-workflows-for-forks-of-private-repositories)). A setting that the organization turns off stays off in its repositories. Do not assume the defaults: read the settings before the gate runs fork code, and again before a vendor runner does.

```bash
# The second and third values must be false. For an organization repository, read orgs/ORG/actions/... too.
gh api repos/OWNER/REPO/actions/permissions/fork-pr-workflows-private-repos \
  --jq '[.run_workflows_from_fork_pull_requests, .send_write_tokens_to_workflows, .send_secrets_and_variables] | @tsv'
```

- The endpoint needs the Administration read permission ([REST](https://docs.github.com/en/rest/actions/permissions#get-private-repo-fork-pr-workflow-settings-for-a-repository), [permissions](https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens#repository-permissions-for-administration)). Without it, get a dated readback from the owner. If a write token or secrets reach fork runs, or nobody can read the settings, do not run the fork pull request through the gate.

## Required ruleset

- Make one ruleset that targets only the default branch: `conditions.ref_name.include: ["refs/heads/main"]`, `exclude: []`, `bypass_actors: []`, and `enforcement: active`. Keep the other rules of the repository as they are.
- Rules: `pull_request`, and `required_status_checks` with `strict_required_status_checks_policy: true` and `{ "context": "Full CI", "integration_id": 15368 }`. The ID 15368 is the GitHub Actions app, so a status from another source cannot satisfy the check.
- The strict policy needs a head that is up to date with the base. When the base moves, update the branch: the new head needs a new ready transition.
- GitHub does not count `workflow_dispatch` checks as required pull request checks ([required checks](https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/troubleshooting-required-status-checks)). A manual probe cannot unlock a merge.
- Read the result back: `gh api repos/OWNER/REPO/rulesets/<id>` and `gh api repos/OWNER/REPO/rules/branches/main`. If you rename the aggregate, update the ruleset in the same change.

## Verify a gate result

Run this procedure before the merge, and again after any change. Record the head and base SHAs at the review, and the run ID of the ready event. A local pass, a probe run, an empty check list, a re-run without the owner opt-in, or an older run does not unlock the merge. Strict mode verifies attempt 1. With the owner opt-in, read [Re-runs of failed jobs](#re-runs-of-failed-jobs) first, and verify the latest attempt.

```bash
# Needs gh and the standalone jq. Set REPO (owner/name), PR, RUN, TESTED_MERGE (from the request job),
# BASE_BRANCH, and ATTEMPT (1 in strict mode; with the opt-in, the latest run_attempt, which step 2 prints).
: "${REPO:?}" "${PR:?}" "${RUN:?}" "${TESTED_MERGE:?}" "${BASE_BRANCH:?}" "${ATTEMPT:?}"
repo=$REPO pr=$PR run=$RUN attempt=$ATTEMPT
# 1. The latest ready event: login and time. The login needs push access.
ready=$(gh api --paginate "repos/$repo/issues/$pr/timeline" \
  --jq '.[] | select(.event == "ready_for_review") | [.actor.login, .created_at] | @tsv' | tail -n 1)
printf '%s\n' "$ready"
gh api "repos/$repo/collaborators/${ready%%[[:space:]]*}/permission" --jq .user.permissions.push
# 2. The run: pull_request, its attempt and status, the ready login as actor, the triggering login, the reviewed head, success
gh api "repos/$repo/actions/runs/$run" \
  --jq '[.event, .run_attempt, .status, .actor.login, .triggering_actor.login, .created_at, .path, .head_sha, .check_suite_id, .conclusion] | @tsv'
# 3. Each job of the verified attempt. Note the job ID of Full CI.
gh api --paginate "repos/$repo/actions/runs/$run/attempts/$attempt/jobs?per_page=100" --jq '.jobs[] | [.id, .name, .conclusion] | @tsv'
# 3b. Opt-in only: for each attempt from 1 to ATTEMPT, print the triggering actor and its push access,
#     because a carried-forward result can come from any attempt. A failed read or a missing actor
#     prints "unverified".
for k in $(seq 1 "$attempt"); do
  if who=$(gh api "repos/$repo/actions/runs/$run/attempts/$k" --jq '.triggering_actor.login // empty') && test -n "$who" &&
    push=$(gh api "repos/$repo/collaborators/$who/permission" --jq .user.permissions.push); then
    printf 'attempt %s: triggering actor %s, push %s\n' "$k" "$who" "$push"
  else
    echo "attempt $k: unverified (triggering actor or its permission not read)"
  fi
done
# 3c. Opt-in only: for each attempt from 1 to ATTEMPT, read every job, then print each job that did not
#     pass, with its runner, its started steps, and its class from the job record: "no-runner" (runner_id 0,
#     runner_name "", runner_group_id 0, runner_group_name "", steps []), "got-runner" (positive runner_id),
#     else "unverified". A failed or partial read prints "unverified".
for k in $(seq 1 "$attempt"); do
  if pages=$(gh api --paginate --slurp "repos/$repo/actions/runs/$run/attempts/$k/jobs?per_page=100") &&
    out=$(jq -r --argjson k "$k" '[.[].jobs[]] as $jobs
      | if ($jobs | length) != .[0].total_count then "attempt \($k): unverified (\($jobs | length) of \(.[0].total_count) jobs)"
        else "attempt \($k): \($jobs | length) jobs read", ($jobs[] | select(.conclusion != "success")
          | [$k, .id, .name, .conclusion, .runner_name, ([.steps[]? | select(.started_at != null)] | length),
            (if (.runner_id | type) == "number" and .runner_id > 0 then "got-runner"
              elif .runner_id == 0 and .runner_name == "" and .runner_group_id == 0 and .runner_group_name == "" and .steps == [] then "no-runner" else "unverified" end)] | @tsv) end' <<<"$pages"); then
    printf '%s\n' "$out"
  else
    echo "attempt $k: unverified (read failed)"
  fi
done
# 4. The parents of the tested merge commit (printed by the request job), then the base tip
gh api "repos/$repo/commits/$TESTED_MERGE" --jq '[.parents[].sha] | @tsv'
gh api "repos/$repo/git/ref/heads/$BASE_BRANCH" --jq .object.sha
# 5. What GitHub evaluates now: the head, and the test merge commit if it has checks
state=$(gh pr view "$pr" -R "$repo" --json isDraft,headRefOid,potentialMergeCommit,mergeStateStatus)
printf '%s\n' "$state"
for sha in $(jq -r '[.headRefOid,.potentialMergeCommit.oid] | .[] | select(. != null)' <<<"$state"); do
  gh api "repos/$repo/commits/$sha/check-runs?per_page=1" --jq '.total_count'
  gh api "repos/$repo/commits/$sha/status?per_page=1" --jq '.total_count'
  gh api -X GET "repos/$repo/commits/$sha/check-runs" -f check_name='Full CI' \
    --jq '.check_runs[] | [.id, .app.id, .check_suite.id, .conclusion] | @tsv'
done
```

Each fact must hold. Otherwise request the gate again or leave the pull request open.

- The run belongs to the full workflow. Its event is `pull_request`, and it was created no earlier than the ready event. The ready actor has push access, and the run `actor` is that login.
- In both modes, the triggering actor of attempt 1 is the ready actor: in strict mode, step 2 prints it; with the opt-in, the `attempt 1` line of step 3b prints it. Strict mode: the attempt is 1. With the opt-in: the attempt is the latest `run_attempt` and its status is `completed`. Step 3b printed a triggering actor with push `true` for every attempt from 1 to the verified attempt, because a carried-forward result can come from any attempt; an `unverified` actor line leaves the result unverified. Step 3c printed `jobs read` for every attempt from 1 to the verified attempt; an `unverified` attempt leaves the result unverified, never free of failures. Each failed job that step 3c lists for an earlier attempt, gating or not, shows `no-runner` and has its record under the rule of [Re-runs of failed jobs](#re-runs-of-failed-jobs), except a failed `Full CI` aggregate, which is exempt only under the exemption of that rule. On the verified attempt, the aggregate must pass like every other job. A non-exempt job that step 3c shows as `got-runner` or `unverified` fails this check, and a failed request job always fails it, even when a later attempt passed.
- The run `head_sha` is the reviewed head and the current `headRefOid`. The pull request is not a draft.
- Every job of the verified attempt has the result `success`, the `Full CI` job too. A carried-forward job keeps its first start time.
- The tested merge commit has two parents: the reviewed base, which is still the base tip, and the head.
- Check the commit GitHub evaluates. If the current test merge commit has checks or commit statuses, use its result; otherwise use the head. On that commit require the latest `Full CI` from the requested run and attempt: match job ID, GitHub Actions app ID 15368, suite ID and `success`. Do not require a second copy on the other commit. A matching name alone is insufficient ([head and merge commit](https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/troubleshooting-required-status-checks#conflicts-between-head-commit-and-test-merge-commit)).
- Read `mergeStateStatus` for diagnosis, not as a substitute for required checks. `BEHIND` calls for an update and a new request. An optional failure can show `UNSTABLE` even when required checks pass. Check the repository's merge policy separately. Merge only when the merge box accepts the correlated required result and the repository permits the merge.

## Re-runs of failed jobs

The strict gate above is the default. A repository owner can opt in to re-runs of failed jobs, so that a job that got no runner runs again without a new request. Only the owner makes this choice, because it weakens the guard.

- The trade: a re-run tests the same `GITHUB_SHA` with the workflow file of that commit. It uses the privileges of the ready actor, and `github.actor` stays that actor. A re-run carries forward the result and outputs of each job that it does not select from the previous attempt, so a flaky job can pass on a later attempt ([re-runs](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs), [contexts](https://docs.github.com/en/actions/reference/workflows-and-actions/contexts)).
- The workflow change: remove `if: github.run_attempt == '1'` from every job, the request job too, and remove the attempt test from the aggregate. Keep the request job in the required IDs. Do not keep the attempt `if` on the request job: on a later attempt the request job then reports `skipped` to the jobs that need it, so a selected job skips and `Full CI` fails on every partial re-run. The request job runs each time that its job runs: on attempt 1, on `Re-run all jobs`, and on a re-run that selects it. Each time it runs, it checks push access of the initial actor (`github.actor`) and of a different triggering actor (`github.triggering_actor`). A re-run carries forward the result of each job that it does not select from the previous attempt, the request job too; the gate accepts only `success`. So the verifier checks the push access of the triggering actor of every attempt (step 3b of [Verify a gate result](#verify-a-gate-result)). A request job that failed still takes the new-request path of the rule below.
- Who can re-run: a person with the Write, Maintain, or Admin role ([organization roles](https://docs.github.com/en/organizations/managing-user-access-to-your-organizations-repositories/managing-repository-roles/repository-roles-for-an-organization); collaborators on a [personal repository](https://docs.github.com/en/account-and-profile/reference/permission-levels-for-a-personal-account-repository) can push). An API token or a GitHub App with the Actions repository permission `write` can also request a re-run, without push access to the repository ([fine-grained tokens](https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens), [GitHub Apps](https://docs.github.com/en/rest/authentication/permissions-required-for-github-apps)). So a re-run does not prove that its actor has push access; the verifier checks it.
- The rule: re-run only when every failed job of the run got no runner. A job got no runner only when every field that GitHub's scheduler writes agrees: `runner_id` 0, `runner_name` `""`, `runner_group_id` 0, `runner_group_name` `""`, and `steps` `[]`, the exact values that GitHub returns for such a job. Step 3c of [Verify a gate result](#verify-a-gate-result) prints `no-runner` for such a job, `got-runner` when `runner_id` is a positive number, and `unverified` for any other record (a missing field, null, a reported step, a group, or a name); an `unverified` job takes the new-request path. A job that got a runner and then failed, timed out, or was cancelled takes the fix or new-request path, also after a runner loss: the data that GitHub writes cannot tell a lost runner from a candidate failure, and a step of the candidate can write log lines and annotations ([workflow commands](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-commands)). Classify every failed job of the run, gating or not. The aggregate is exempt from classification only when a producer failed in the same attempt, and the aggregate checks out no code and decides only from the `needs` results, as in the SKILL.md sketch: no step of the candidate runs in it, so its failure cannot hide a candidate failure. Without that exemption, the aggregate is classified like any other job. Apart from classification: a re-run of a job, a passing job too, also re-runs each job that depends on it, so a producer re-run also re-runs the aggregate ([re-runs](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs)). If a classified job got a runner or is `unverified` and failed, or the request job failed, take the fix or new-request path for the whole run, and re-run nothing. Wait until the run completes, and confirm that the head and the base still match the review.
  - Classify every failed job of the run, not only the jobs that you intend to re-run.
  - Record each failed job: its name, its conclusion, its runner, its started steps, and its class. Step 3c of [Verify a gate result](#verify-a-gate-result) prints them for each attempt from 1 to `ATTEMPT`. Before a re-run request, set `ATTEMPT` to the latest attempt, the `run_attempt` that step 2 prints, so that steps 3b and 3c read only attempts that exist. Only the class from the job record is evidence; log lines, annotations, and step data are not. Before any re-run request, also save the attempt-specific `databaseId` of each job, whatever its conclusion, and the current `run_attempt`: `gh run view <run-id> --attempt <n> --json jobs`. The job list of a later attempt can lack the ID ([list jobs](https://docs.github.com/en/rest/actions/workflow-jobs#list-jobs-for-a-workflow-run)).
  - One job: `gh run rerun --job <databaseId>`.
  - Several jobs: `gh run rerun <run-id> --failed`. It re-runs every failed job and the jobs that depend on them, not a list of IDs, so use it only when every failed job of the run is eligible.
  - `gh run rerun` returns after the request. A rejected request prints a gh error and leaves `run_attempt` unchanged; an accepted one raises it. Wait until an attempt higher than the saved `run_attempt` is `completed`; only that attempt shows whether `--failed` left a leg out. Before any further `--job` request, run step 3c on that completed attempt and apply the rule above to it. Re-run the left-out leg with the `--job` form and its saved ID only when step 3c read every job of the attempt and every failed job of the attempt qualifies: it is `no-runner`, or it is the `Full CI` aggregate under the same-attempt exemption. A failed `request` job never qualifies. Otherwise take the new-request path for the whole run and re-run nothing more.
  - `Re-run all jobs` runs every job again, the request job too, so it is slower than the `--job` and `--failed` forms. Use it only under the same rule.
- The verifier change in [Verify a gate result](#verify-a-gate-result): verify the latest completed attempt, not attempt 1. Correlate the ready event with `github.actor` (`.actor.login` of the run) on every attempt, and with the triggering actor of attempt 1 (step 3b). Require push access for the triggering actor of every attempt from 1 to the verified attempt (step 3b), because a carried-forward result can come from any attempt; a failed read or a missing actor leaves the result unverified. Before you accept or adopt the result, also when another maintainer started the re-run, and when you reuse an existing run for the same reviewed head and base, require a complete read of each attempt (step 3c), and require that every failed job of an earlier attempt, gating or not, meets the rule above and has its record. The `Full CI` aggregate needs no record only under the exemption of the rule above. A re-run of a job that passed, for example an acceptance test of this path, recovers no failure and needs no such record.

## Triggers and concurrency

| Workflow | Triggers |
|---|---|
| Full gate (the manual pull-request workflow) | `pull_request: types: [ready_for_review]` only |
| Full run of an affected-only required gate | `push` to the default branch, plus `merge_group` where a merge queue is used, in its own [full-suite workflow](affected-and-hooks.md#full-suite-workflow). Only under the [affected-only gate rule](affected-and-hooks.md#affected-only-required-gate). |
| CI-skip directive check of an affected-only required gate | `pull_request: types: [opened, edited, reopened, synchronize]`, plus `merge_group` where a merge queue is used. It reads only the title, the body, and the commit messages ([its rule](affected-and-hooks.md#ci-skip-directives)). |
| Diagnostics (one runner, one test filter) | `workflow_dispatch` only. It never gates. |
| Release | Its tag `push` and `workflow_dispatch`. Do not change them for a CI-speed change. An affected-only required gate only adds the [release check](affected-and-hooks.md#release-check) to each job that publishes, as its last step before the write, and makes each write step run only when that check succeeded. |

- Remove `push` (all branches, also the default branch), the default `pull_request` types (`opened`, `synchronize`, `reopened`), `labeled`, and `schedule` from CI workflows, except the full run and the CI-skip directive check of an affected-only required gate in the table above ([events](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows)). Bot and `schedule` runs use the same minutes: find them in the usage metrics first.
- An affected-only required gate keeps its unfiltered full run on each push to the default branch, plus a merge-queue run where a queue is used: an addition, never a replacement, because the release check reads only push runs ([its rule](affected-and-hooks.md#affected-only-required-gate)); every other rule here stays. A CI-skip directive in a landed commit message also stops that push run, with or without a queue, so the gate needs the [CI-skip directive check](affected-and-hooks.md#ci-skip-directives) in both variants.
- With the strict up-to-date rule, the tree that merges is the tree that the gate tested. On one repository, 33 of 35 default-branch pushes had the tree of a tested pull request head, so a push run repeats a passed run.
- A diagnostics workflow can cancel its own stale runs per ref. Keep `github.workflow` in the group: without it, two workflows cancel each other. A group can use only the `github`, `inputs`, and `vars` contexts ([concurrency](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#concurrency)). In one group, GitHub replaces an older pending run with the newer one, even with `cancel-in-progress: false`, so the full gate never joins a group.

```yaml
concurrency: # diagnostics only; never on the full gate
  group: ${{ github.workflow }}-${{ github.ref }}
  cancel-in-progress: true
```

## Path filters and required checks

| Skip type | Required check result |
|---|---|
| Workflow skipped by `paths`, `branches`, or a commit-message filter | "Pending". The pull request cannot merge. |
| Job skipped by `if:` | "Success" |
| Job skipped because a needed job failed | It may not block the merge |

- The full gate has no `paths` filter and no job that a change can skip. Every job in it runs on each request, and the aggregate accepts only `success` ([skipped but required checks](https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/troubleshooting-required-status-checks#handling-skipped-but-required-checks)). Affected-only selection is feedback before the request, except under the [affected-only gate rule](affected-and-hooks.md#affected-only-required-gate), inside a job that never skips.

## Job graph

- Wall time equals the critical path: the longest `needs:` chain. Independent jobs run in parallel up to the plan concurrency limit.
- Each job pays queue, runner start, checkout, and install again. Move work that gates nothing (reports, coverage uploads) off the critical path.
- Merge tiny jobs that are mostly setup. This cuts billed minutes, because each job rounds up to a whole minute. It can raise wall time.
- In-job parallel steps (`background: true`, `wait`, `wait-all`, `cancel`, `parallel:` groups) run several checks in one job with one setup. At most 10 background steps run at the same time in one job; more wait in a queue. Composite actions cannot contain them, and their outputs appear only after `wait` ([parallel steps](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#jobsjob_idstepsparallel)).
- Run Windows and macOS legs only for code that depends on the platform. Their per-minute rates are higher ([pricing](https://docs.github.com/en/billing/reference/actions-runner-pricing)).

## Checkout

| The job needs | Setting ([`actions/checkout`](https://github.com/actions/checkout)) |
|---|---|
| Files at the tip commit | The default `fetch-depth: 1` |
| History for a merge base (affected runs, changelogs) | `fetch-depth: 0` with `filter: blob:none`, or `filter: tree:0` for diff-only jobs |
| A few directories (gate jobs) | `sparse-checkout: <patterns>` |
| No files (aggregate or API-only jobs) | No checkout step |

- `filter` does not change `fetch-depth`. With the default depth, `filter: blob:none` is still a shallow clone. `filter` overrides `sparse-checkout`.
- In a blobless clone, `git log -- <path>` uses the local commits and trees, but `git blame` and patch output (`git log -p`) fetch file contents over the network. Treeless clones work poorly with submodules ([partial clones](https://github.blog/open-source/git/get-up-to-speed-with-partial-clone-and-shallow-clone/)).
- If no later step runs git against the remote, set `persist-credentials: false`. Pair it with `permissions: { contents: read }` at the workflow level. Keep the default credentials when a later step fetches, for example a partial clone that fetches missing objects on demand. `lfs` is off by default; turn it on only in jobs that read the large files.

## Caching

- A run restores caches from its own ref and the default branch. A `pull_request` run also restores from its base branch ([dependency caching](https://docs.github.com/en/actions/reference/workflows-and-actions/dependency-caching)).
- A gate run saves its cache to `refs/pull/<N>/merge`. Only later requests on the same pull request restore it, so a gate run cannot poison the cache of another branch.
- Only `push`, `workflow_dispatch`, `repository_dispatch`, `delete`, `registry_package`, `page_build`, and `schedule` write default-branch caches. Other triggers, such as `pull_request_target`, get read-only access. Without routine push runs, a maintainer seeds the default-branch cache with a dispatch-only workflow: `gh workflow run <seed>.yml --ref main`. A denied save logs a warning and does not fail.
- The `cache-mode:` key (workflow or job level) takes `read`, `write`, `write-only`, or `none`. The job value wins. Warning: `cache-mode: write` on a low-trust trigger brings back the cache-poisoning risk.

```yaml
- id: deps
  uses: actions/cache/restore@v6
  with:
    path: ~/.bun/install/cache
    key: bun-${{ runner.os }}-${{ hashFiles('bun.lock') }}
    restore-keys: bun-${{ runner.os }}-
- run: bun ci
- if: steps.deps.outputs.cache-hit != 'true' # a gate run writes its pull request scope; a dispatch on main writes the shared scope
  uses: actions/cache/save@v6
  with: { path: ~/.bun/install/cache, key: "${{ steps.deps.outputs.cache-primary-key }}" }
```

| Setup action | Cache input | On by default | What it caches |
|---|---|---|---|
| [`actions/setup-node`](https://github.com/actions/setup-node) | `cache: npm`, `yarn`, or `pnpm` | Only npm, when `packageManager` or `devEngines.packageManager` names npm | The package store, not `node_modules` |
| [`actions/setup-python`](https://github.com/actions/setup-python) | `cache: pip`, `pipenv`, or `poetry` | No | The pip cache or the virtual environments |
| [`actions/setup-go`](https://github.com/actions/setup-go) | `cache` | Yes | Modules and build outputs. The key uses `go.mod`; set `cache-dependency-path: go.sum` to use the sum file. |
| [`oven-sh/setup-bun`](https://github.com/oven-sh/setup-bun) | `no-cache` | Yes | Only the Bun executable. Cache `~/.bun/install/cache` with `actions/cache`. |

- Key on the lockfile and `runner.os`. Add the architecture or tool version when they change the content. Never key on `github.sha`, a timestamp, or a build output: each run then misses, and the new entries evict useful ones.
- Entries are immutable, so change the key to change the content. `cache-hit` is `'true'` only on an exact key match. `lookup-only: true` checks for an entry without a download ([`actions/cache`](https://github.com/actions/cache)).
- Do not cache `node_modules` with `npm ci` ([examples](https://github.com/actions/cache/blob/main/examples.md)). Cache the package store, or measure a filtered install. Never cache secrets. The default limit is 10 GB per repository. Entries unused for 7 days are deleted. Over the limit, the entries with the oldest last access go first ([eviction policy](https://docs.github.com/en/actions/reference/workflows-and-actions/dependency-caching#usage-limits-and-eviction-policy)). Gate runs are rare, so measure the hit rate before you rely on a cache.
- Docker layers: set `cache-from: type=gha,scope=<image>` and `cache-to: type=gha,mode=max,scope=<image>`. Use the same scope on both. One scope per image stops images from overwriting each other ([gha cache](https://docs.docker.com/build/cache/backends/gha/)).

## Artifacts and timeouts

- Upload only the files that the next job reads. Each upload and download adds zip, network, and unzip time. If a large artifact only passes between two jobs, merge the two jobs ([`upload-artifact`](https://github.com/actions/upload-artifact)).
- Set `compression-level: 0` for data that is already compressed (the default level is 6). Set a short `retention-days` for files that only pass between jobs (the default is 90 days).
- Set `timeout-minutes` on every job from measured data, for example 3 x (warm p90 + cold setup). The default is 360 minutes ([timeouts](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#jobsjob_idtimeout-minutes)). A job that often reaches its limit needs a higher limit or less work. A timeout is a failed run, not a fast pass: [measure.md](measure.md) counts it.

## Runner classes and merge queue

- Standard runner specs differ for public and private repositories. Read the [spec table](https://docs.github.com/en/actions/reference/runners/github-hosted-runners) before you set worker counts.
- [Larger runners](https://docs.github.com/en/actions/reference/runners/larger-runners) need a Team or Enterprise Cloud plan, and GitHub bills them in public repositories too. Their pools are smaller than standard pools, so a job can wait for a new virtual machine.
- `ubuntu-latest` moves to newer Ubuntu releases over time. If the image matters, pin a label such as `ubuntu-24.04`.
- The manual gate does not use a merge queue, except the queue variant of the [affected-only gate rule](affected-and-hooks.md#affected-only-required-gate), whose queue run reports `Full CI` after the full suite passes. That variant requires the queue setting **Only merge non-failing pull requests** (ruleset `grouping_strategy: ALLGREEN`). A `merge_group` trigger runs CI for each queued entry without a ready request ([`merge_group`](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#merge_group)). The strict up-to-date rule gives each merge a tested tree.
