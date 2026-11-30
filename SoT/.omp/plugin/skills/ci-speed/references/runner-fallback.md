# One workflow for a third-party runner and GitHub-hosted runners

## Contents

- [Facts that shape the design](#facts-that-shape-the-design)
- [Runner variable with a literal fallback](#runner-variable-with-a-literal-fallback)
- [Manual fallback when jobs stay queued](#manual-fallback-when-jobs-stay-queued)
- [Portable steps](#portable-steps)
- [Proof](#proof)

Read this file when a workflow can run a job on Checklane or Blacksmith and must still run it on GitHub-hosted runners. Provider facts are in [checklane.md](checklane.md) and [blacksmith.md](blacksmith.md).

- In a public repository, keep the standard GitHub-hosted label. It is free. Do not point the variable at a vendor label by default.
- The owner approves each vendor, each moved job, and each switch. Never install a vendor app or switch runners automatically.
- The variable is configuration, not automatic failover. Do not add a picker job, a status-page probe, or a scheduled or push-triggered guard that switches runners. Each of them changes where code runs without the owner.

Before you copy a snippet, read the highest release tag of each action: `git ls-remote --tags --refs https://github.com/<owner>/<repo> | sed 's|.*/||' | grep -E '^v[0-9]+(\.[0-9]+)*$' | sort -V | tail -1`.

## Facts that shape the design

| Fact | Effect on the design | Source |
|---|---|---|
| GitHub has no runner fallback. A `runs-on` label list means AND, not OR | `[checklane-2vcpu-ubuntu-2404, ubuntu-24.04]` is not a fallback: one runner must carry both labels | https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax |
| A job with no matching runner waits, up to 24 hours for self-hosted runners. For `timeout-minutes`, the docs bound run time only | A vendor problem shows as queued jobs, not failed jobs | https://docs.github.com/en/actions/reference/runners/self-hosted-runners |
| Checklane holds new jobs in the queue when free minutes and credit run out, at a spend limit, or at its concurrency limit | A budget stop looks like stuck queued jobs | https://checklane.sh/docs/runners/concurrency#waiting |
| Blacksmith has no hard spend cap. It can suspend an account that is behind on payment | Same symptom: queued jobs | https://docs.blacksmith.sh/introduction/settings, https://docs.blacksmith.sh/about/terms-of-service |
| `runs-on` accepts only the `github`, `needs`, `strategy`, `matrix`, `vars`, and `inputs` contexts | `secrets`, `env`, `runner`, and `steps` cannot choose the runner | https://docs.github.com/en/actions/reference/workflows-and-actions/contexts |
| Configuration variables are empty in fork pull request runs, unless a private repository sends secrets and variables to fork workflows. Dependabot runs get them. An empty `runs-on` fails | Every `runs-on` expression needs a literal fallback. Fork code then runs on the GitHub-hosted literal. In a private repository, the owner first verifies that fork workflows get no write token, secrets, or variables ([owner approval](checklane.md#owner-approval)) | https://github.com/orgs/community/discussions/44322, https://github.com/orgs/community/discussions/44088, https://docs.github.com/en/rest/actions/permissions#get-private-repo-fork-pr-workflow-settings-for-a-repository |

## Runner variable with a literal fallback

Give each runner class one configuration variable. Put a GitHub-hosted literal after `||` in each `runs-on`. Use the same Ubuntu release in the vendor label and in the literal.

```yaml
jobs:
  test:
    runs-on: ${{ vars.CI_RUNNER_LINUX || 'ubuntu-24.04' }}           # the literal serves fork pull requests and the fallback
    timeout-minutes: 30
  e2e:
    runs-on: ${{ vars.CI_RUNNER_LINUX_LARGE || '<github-large-label>' }}
    timeout-minutes: 45
```

The owner switches a class with `gh`, the GitHub command-line interface (CLI), in a clone. Outside a clone, add `-R OWNER/REPO` (https://cli.github.com/manual/gh_variable_set). A repository variable overrides an organization variable of the same name, so the fallback sets the repository variable to an explicit GitHub-hosted label. Environment-level variables cannot choose the runner (https://docs.github.com/en/actions/reference/workflows-and-actions/variables).

```bash
gh variable set CI_RUNNER_LINUX --body checklane-2vcpu-ubuntu-2404   # this repository to the approved vendor label
gh variable set CI_RUNNER_LINUX --body ubuntu-24.04                  # this repository to GitHub-hosted, whatever the organization sets
gh variable set CI_RUNNER_LINUX --org <org> --repos <repo-a>,<repo-b> --body checklane-2vcpu-ubuntu-2404  # only repositories with the vendor app
```

`gh variable delete CI_RUNNER_LINUX` does not select GitHub-hosted runners when an organization variable reaches the repository: the run then reads the organization value, which can be a vendor label. Delete the repository variable only when this command prints nothing or a GitHub-hosted label: `gh api "repos/OWNER/REPO/actions/organization-variables" --paginate --jq '.variables[] | select(.name == "CI_RUNNER_LINUX") | .value'` ([organization variables for a repository](https://docs.github.com/en/rest/actions/variables#list-repository-organization-variables)).

- GitHub larger runners need a Team or Enterprise plan and a custom label that you create. Without them, use the standard label as the literal (https://docs.github.com/en/actions/concepts/runners/larger-runners).
- Keep gate jobs, for example the aggregate required check, on `ubuntu-slim` in both modes when they fit its limits (https://docs.github.com/en/actions/reference/runners/github-hosted-runners). It has no vendor twin. It is a small unprivileged container with no Docker and a 15-minute job cap.
- Keep release and publish jobs on a literal GitHub-hosted label. Do not read the variable there.

## Manual fallback when jobs stay queued

Agree a queue threshold with the owner before the first switch, for example 10 minutes. When a job with a vendor label waits longer, do these steps.

1. List the waiting jobs of a run and their labels:

   ```bash
   gh api "repos/OWNER/REPO/actions/runs/<run-id>/jobs" \
     --jq '.jobs[] | select(.status == "queued") | [.name, (.labels | join(",")), .created_at] | @tsv'
   ```

2. Find the cause before you switch:
   - Checklane: check that the label has the [documented form](checklane.md#labels). Then read the Runners and Billing pages for room, credit, and the spend limit.
   - Blacksmith: check that the app is installed on the repository ([onboarding](blacksmith.md#onboarding)). Then read https://status.blacksmith.sh and the billing settings.
3. Report the cause to the owner. The owner decides whether to switch.
4. The owner sets the repository variable of each queued class to its GitHub-hosted label, for example `gh variable set CI_RUNNER_LINUX --body ubuntu-24.04`. Do not delete the variable unless the inherited value is known to be GitHub-hosted ([Runner variable](#runner-variable-with-a-literal-fallback)). A job without a variable needs a reviewed pull request that changes `runs-on` back.
5. Cancel the waiting run with `gh run cancel <run-id>`. Wait until it stops: `gh run watch <run-id>`.
6. Request the required check again with a new event, the way the repository requests it. Rerunning the cancelled run is not a new request: a gate that authorizes only the first attempt rejects it. With a ready-for-review gate, convert the pull request back to draft (`gh pr ready <pr> --undo`), review the exact head and base again, and the maintainer marks it ready (`gh pr ready <pr>`). A new run reads the variable again. A `workflow_dispatch` run does not satisfy a required pull request check (https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/troubleshooting-required-status-checks).
7. Check the label of each job in the new run with the command in [Proof](#proof). A missing or queued required result never permits a merge.

Switch back to the vendor only when the owner approves it and the cause is fixed.

## Portable steps

| Feature | Checklane | Blacksmith | GitHub-hosted | Portable choice |
|---|---|---|---|---|
| `actions/cache`, `actions/setup-*` caches | Checklane cache ([docs](https://checklane.sh/docs/caching)) | Blacksmith cache ([docs](https://docs.blacksmith.sh/blacksmith-caching/dependencies-actions)) | GitHub cache | Keep the upstream actions. The backends do not share entries, so the first run after each switch is cold |
| `actions/cache` writes | A job reads its own branch, then the default branch, and saves to its own branch. A pull request never saves into the default-branch cache ([docs](https://checklane.sh/docs/security/cache-trust)) | Branch-scoped with Branch Protected Caches on ([blacksmith.md](blacksmith.md#onboarding)) | A pull request run saves under its own ref and reads the base branch ([docs](https://docs.github.com/en/actions/reference/workflows-and-actions/dependency-caching#restrictions-for-accessing-a-cache)) | Pull request entries help only that pull request. Seed the shared default-branch entries from a trusted default-branch run. Where CI runs only on request, use a manual `workflow_dispatch` run on the default branch |
| Package stores without a step | npm, pnpm, yarn, Go, pip, cargo, Playwright. Every job restores them. Only a successful `push`, `schedule`, or `workflow_dispatch` run on the default branch, from the repository itself, saves them ([docs](https://checklane.sh/docs/caching/package-folders)) | Go, Turborepo, and Bazel server-side caches, when an admin turns them on ([blacksmith.md](blacksmith.md#caches)) | Absent | Keep an explicit cache step, so GitHub-hosted runs stay warm. Seed the Checklane stores with the same default-branch run |
| Docker `cache-from`/`cache-to` `type=gha` | Not documented. Check with `gh cache list` after one run | GitHub cache ([docs](https://docs.blacksmith.sh/blacksmith-caching/dependencies-actions)) | GitHub cache | Set `scope=<image>` on both keys ([docs](https://docs.docker.com/build/cache/backends/gha/)) |
| `useblacksmith/build-push-action`, `useblacksmith/setup-docker-builder` | Not supported | Works | Not supported. The builder falls back to a local builder unless `nofallback: true` ([README](https://github.com/useblacksmith/setup-docker-builder)) | Gate each with `if: startsWith(vars.CI_RUNNER_LINUX, 'blacksmith-')`. Add a `docker/*` twin with `if: ${{ !startsWith(vars.CI_RUNNER_LINUX, 'blacksmith-') }}`: a leading `!` needs `${{ }}` |
| `useblacksmith/stickydisk` | Empty folder, keeps nothing ([compare](https://checklane.sh/compare/blacksmith)) | Persistent disk | Plain directory that does not persist ([source](https://github.com/useblacksmith/stickydisk/blob/main/src/main.ts)) | Gate it. Use `actions/cache` elsewhere |
| `astral-sh/setup-uv` | `enable-cache: auto` is off, because the runner is not GitHub-hosted ([source](https://github.com/astral-sh/setup-uv/blob/main/src/utils/inputs.ts)) | Same | `enable-cache: auto` is on | Set `enable-cache: true` |
| Docker Hub pulls | Public images go through a mirror ([image](https://checklane.sh/docs/runners/image)) | Rate limits apply ([limits](https://docs.github.com/en/actions/reference/limits)) | Public pulls are not limited | Log in to Docker Hub or use a registry mirror |
| Matrix width | 64 concurrent vCPUs per organization ([docs](https://checklane.sh/docs/runners/concurrency)) | No documented limit ([docs](https://docs.blacksmith.sh/blacksmith-runners/concurrency)) | Plan concurrency limit ([limits](https://docs.github.com/en/actions/reference/limits)) | Set `max-parallel` to the lowest limit of the runners in use |
| Tool worker counts | Runner size | Runner size | Runner size | `tsc --checkers` takes one fixed value everywhere, because different values can rarely change results ([js-toolchain.md](js-toolchain.md)). Other tools detect cores |
| Dashboards, Test Analytics, Monitors, Secure Shell (SSH) access | Vendor only | Vendor only ([blacksmith.md](blacksmith.md#observability)) | Absent | Do not let them decide a required check |

## Proof

Test both modes once before the first real switch. Use a manual, non-gating workflow (`workflow_dispatch`) when the repository has one, so the test starts no required check.

1. The owner runs `gh variable set CI_RUNNER_LINUX --body <approved-vendor-label>`. Start one run.
2. The owner runs `gh variable set CI_RUNNER_LINUX --body ubuntu-24.04`, the GitHub-hosted label. Start one more run. Prove a deleted variable separately, only after the inherited value passes the check in [Runner variable](#runner-variable-with-a-literal-fallback).
3. For each run, print the label and the runner of every job: `gh api "repos/OWNER/REPO/actions/runs/<run-id>/jobs" --jq '.jobs[] | [.name, (.labels | join(",")), .runner_name] | @tsv'`. Check each label against the mode. The "Set up job" log also names the runner.
4. Check that release jobs and gate jobs show their literal GitHub-hosted labels in both runs.
