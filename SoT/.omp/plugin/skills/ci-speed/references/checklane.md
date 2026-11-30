# Checklane runners

## Contents

- [When to evaluate it](#when-to-evaluate-it)
- [Owner approval](#owner-approval)
- [Labels](#labels)
- [Cost](#cost)
- [Queue and limits](#queue-and-limits)
- [Caches](#caches)
- [Evaluation](#evaluation)
- [Evidence from RunnersBench](#evidence-from-runnersbench)
- [Switching back](#switching-back)

Read this file before you propose a third-party runner for a private Linux x64 job. Checklane is the first candidate for those jobs. It is only a candidate. Never install the app, change `runs-on`, buy credit, or switch runners automatically. For one workflow that can use Checklane and GitHub-hosted runners, read [runner-fallback.md](runner-fallback.md). For other operating systems and architectures, read [blacksmith.md](blacksmith.md).

Facts below come from the Checklane docs on 30 November 2026. Prices and limits change, so read the linked page again before you report a number.

## When to evaluate it

| Job | Decision |
|---|---|
| Any job in a public repository | Keep the standard GitHub-hosted runner. It is free ([GitHub billing](https://docs.github.com/en/billing/concepts/product-billing/github-actions)), so a vendor only adds cost and a trust boundary |
| Release, publish, deploy, or signing job | Keep it on its current runner. Move it only when the owner approves that exact job and its credentials |
| Private repository, Linux x64 job | Evaluate Checklane first, with [owner approval](#owner-approval) and [measured evidence](#evaluation) |
| macOS, Windows, ARM, GPU, or your own machines | Not supported. Keep the job on its current runner ([limits](https://checklane.sh/docs/limits), [moving](https://checklane.sh/docs/moving)) |

- Each job runs in a new virtual machine (VM) on bare-metal servers. Checklane deletes the VM when the job ends ([isolation](https://checklane.sh/docs/security)).
- The image comes from GitHub's runner image scripts. It omits some items, for example Homebrew, snap, most Android NDKs, and the Azure PowerShell modules ([image](https://checklane.sh/docs/runners/image)). Check that the job needs none of them.
- A job can run for up to 6 hours ([limits](https://checklane.sh/docs/limits)).
- Jobs, the dashboard, and job logs are in Europe ([regions](https://checklane.sh/docs/runners/regions)). Check data-residency rules before you approve.

## Owner approval

A third party runs the repository code and receives the job secrets. The repository owner must approve each item below before any change. Record the approval in the pull request or issue.

1. The GitHub App install. Select the repositories one by one. Do not give it every repository.
2. The app permissions ([GitHub App access](https://checklane.sh/docs/security/github-app)):
   - Administration write, to register a just-in-time runner for each job.
   - Organization Members and Self-hosted runners read and write.
   - Actions read, for the dashboard.
   - Contents, Pull requests, and Workflows write, for the pull requests that change `runs-on`. Checklane uses them only when you pick jobs to move.
3. The secrets and tokens that each moved job reads. The app cannot read repository secrets. The runner still gets each secret that a step uses, as on any runner ([isolation](https://checklane.sh/docs/security)). A fork pull request run gets a read-only `GITHUB_TOKEN` and no secrets by default. In a private repository, the settings under Settings > Actions > General, Fork pull request workflows, can send fork code a write token and every secret and variable ([fork settings](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/enabling-features-for-your-repository/managing-github-actions-settings-for-a-repository#enabling-workflows-for-forks-of-private-repositories)). Before fork code runs through the gate or on Checklane, the owner checks that `send_write_tokens_to_workflows` and `send_secrets_and_variables` are `false` in both `gh api repos/OWNER/REPO/actions/permissions/fork-pr-workflows-private-repos` and `gh api orgs/<org>/actions/permissions/fork-pr-workflows-private-repos`.
4. The jobs to move. Name each job and its label.
5. The spend controls: a spend limit, the credit amount, and whether auto top-up is on ([spend](https://checklane.sh/docs/billing/spend)).

## Labels

A Checklane label has this form, in this order: `checklane[-<size>][-ubuntu-<version>][-kvm]` ([sizes and labels](https://checklane.sh/docs/runners)). Checklane starts a machine only for a label in this form. Other labels never reach Checklane.

| Label | vCPUs | Memory | Disk |
|---|---|---|---|
| `checklane-2vcpu` | 2 | 8 GB | 80 GB |
| `checklane-4vcpu` | 4 | 16 GB | 160 GB |
| `checklane-8vcpu` | 8 | 32 GB | 220 GB |
| `checklane-16vcpu` | 16 | 64 GB | 480 GB |

- Pin the size and the Ubuntu version, for example `checklane-2vcpu-ubuntu-2404`. Bare `checklane` is the default runner that an admin picks in Settings, so its size can change. Without a version suffix, jobs run on Ubuntu 26.04 and follow the default when it moves ([image](https://checklane.sh/docs/runners/image)).
- `-kvm` goes last. An admin must request KVM, and Checklane must approve it. Before approval, the job runs without `/dev/kvm` ([KVM](https://checklane.sh/docs/runners/kvm)).

## Cost

Sources: [pricing and credit](https://checklane.sh/docs/billing), [free minutes](https://checklane.sh/docs/billing/free-minutes), [GitHub runner pricing](https://docs.github.com/en/billing/reference/actions-runner-pricing).

| Topic | Checklane | GitHub-hosted, private repository |
|---|---|---|
| Rate | $0.001 per vCPU-minute: $0.002 a minute on 2 vCPUs, $0.004 on 4 | Per runner class. Read the pricing page |
| Rounding | Machine start to shutdown, rounded up to the next second, per job | Each job rounded up to the next whole minute |
| Included use | 3,000 minutes a calendar month (UTC), counted on 2 vCPUs: 6,000 vCPU-minutes. 1,500 minutes on 4 vCPUs. No carry-over. Referrals can raise it to 15,000 | The plan's included minutes. Read the billing page |
| After that | Prepaid credit, $50 to $5,000 per top-up. Credit does not expire. Unused paid credit is refundable; referral credit and given credit are not | Metered against the billing account and its budgets |
| When nothing pays | New jobs wait in the queue. Running jobs finish | Read the budget settings of the account |

- Compare cost per job, not rate alone. Per job: Checklane cost = vCPUs × billed seconds ÷ 60 × $0.001. GitHub cost = rounded-up minutes × the rate of the runner class.
- Rounding matters for short jobs. Example at list price: a 25-second job on 2 vCPUs costs about $0.0008 on Checklane and $0.006 on a private `ubuntu-24.04` runner, because GitHub bills a whole minute.
- Count the included use first. Monthly vCPU-minutes = the sum, over every job, of vCPUs × billed seconds ÷ 60. Do not multiply a median: 60 one-minute jobs and 40 forty-minute jobs on 4 vCPUs use 6,640 vCPU-minutes, while job count × median gives 400. For a forecast, add runs a month × vCPUs × mean billed minutes for each job class. Below 6,000, Checklane compute costs nothing.
- Cached disks are not available yet. When they come, credit pays for them and free minutes do not ([billing](https://checklane.sh/docs/billing#cached-disk-charges)).
- Vendor claims, for example "75% less than GitHub", compare paid GitHub rates. They do not apply to free public-repository runners ([pricing](https://checklane.sh/pricing)).

## Queue and limits

| Limit | Value | Source |
|---|---|---|
| Concurrent vCPUs per organization | 64. Enterprise can have more | [concurrency](https://checklane.sh/docs/runners/concurrency) |
| Largest machine | 16 vCPUs, 64 GB memory, 480 GB disk | [limits](https://checklane.sh/docs/limits) |
| `actions/cache` per repository | 10 GB. Entries unused for 7 days are removed | [limits](https://checklane.sh/docs/limits) |

A Checklane job waits in the queue in these cases ([concurrency](https://checklane.sh/docs/runners/concurrency#waiting), [spend](https://checklane.sh/docs/billing/spend)):

- The job does not fit in the 64 vCPUs. Jobs start oldest first, and a waiting job holds back the jobs after it. A matrix of 16 legs on 4 vCPUs fills the limit.
- Free minutes and credit are both used up.
- The spend limit is reached. New jobs wait until an admin raises the limit or the next period starts.
- All Checklane servers are busy.

Warning: in each case GitHub shows the job as queued, not failed. GitHub does not move it to another runner. A job for a self-hosted runner can wait up to 24 hours ([self-hosted runners](https://docs.github.com/en/actions/reference/runners/self-hosted-runners)). Agree a queue threshold with the owner. When a job passes it, follow the [manual fallback](runner-fallback.md#manual-fallback-when-jobs-stay-queued). Do not add a scheduled or push-triggered guard that switches runners.

## Caches

Sources: [cache security](https://checklane.sh/docs/security/cache-trust), [caching](https://checklane.sh/docs/caching).

- Keep `actions/cache`. It works without a change. A job reads its own branch, then the default branch, and saves to its own branch, so a pull request run can save entries for itself. A pull request never saves into the default-branch cache.
- Checklane also keeps some package stores without a step: npm, pnpm, yarn, Go, pip, cargo, and Playwright ([dependency caching](https://checklane.sh/docs/caching/package-folders)). The Bun cache is not in the list, so keep its `actions/cache` step. Every job restores these stores. Checklane saves them only from a successful `push`, `schedule`, or `workflow_dispatch` run on the default branch, from the repository itself.
- In a repository where CI runs only on request, no `push` run seeds the package stores or the default-branch `actions/cache` entries. Seed both with a manual `workflow_dispatch` run on the default branch before you measure warm jobs.
- The GitHub cache and the Checklane cache do not share entries. The first run after each switch is cold.

## Evaluation

Measure the project's own jobs. Use the method in [measure.md](measure.md).

1. Pick one private Linux x64 workflow that is not a release job. Get [owner approval](#owner-approval).
2. Record the baseline on GitHub-hosted runners: queue, setup, and work per job; end-to-end median (p50) and p90; billed minutes.
3. On a branch, change only `runs-on` to the matching pinned label. Keep every step, test file, and test count the same.
4. Warm the caches as in [Caches](#caches). Then run the same commit on both runners. Take at least 5 warm runs each. Three runs cannot separate two runners that are close.
5. Compare per job: exact OS image, vCPUs, cache hits, queue, end-to-end p50 and p90, and cost with each provider's rounding. Check that both runs ran the same tests and passed.
6. Report the result to the owner. Keep the change only when the owner accepts the measured gain. Otherwise revert the label.

## Evidence from RunnersBench

[RunnersBench report](https://runnersbench.com/report.md), benchmark version 5: medians of 3 samples per runner, lowest to highest in brackets. Both rows are 4-vCPU Ubuntu 24.04 x64.

| Metric | `checklane-4vcpu-ubuntu-2404` | `blacksmith-4vcpu-ubuntu-2404` |
|---|---|---|
| Location | London | Phoenix |
| Queue | 7 s (6 to 7) | 7 s (7 to 8) |
| Package install | 3.9 s (2.7 to 5.1) | 30.7 s (11.6 to 37.6) |
| Docker build, no cache | 8.2 s (7.7 to 9.2) | 6.9 s (6.6 to 7.3) |
| Redis build | 24.7 s (24.5 to 25.1) | 25.3 s (23.4 to 26.5) |

- Three samples per runner, from different regions, do not choose a winner. The Redis ranges overlap. Blacksmith is faster on the uncached Docker build.
- Treat the report's cost column as the benchmark's own estimate, not an invoice. Compute cost from your own job times as in [Cost](#cost).
- Checklane cites this report on its own comparison page ([compare](https://checklane.sh/compare/blacksmith)). Read it as vendor-cited evidence.

## Switching back

Change `runs-on` back to the GitHub-hosted label ([switching back](https://checklane.sh/docs/going-back)). Jobs with another label never reach Checklane. To stop all use, uninstall the GitHub App. To get unused paid credit back, email Checklane support.
