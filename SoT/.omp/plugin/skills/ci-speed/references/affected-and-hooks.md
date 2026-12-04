# Affected-only runs and pre-push hooks

Use this file to run only the work that a change affects, and to give fast feedback before a push. Most of it is feedback: the full CI gate runs every suite, unfiltered, before each merge, except under [Affected-only required gate](#affected-only-required-gate).

## Contents

- [Fetch a merge base](#fetch-a-merge-base)
- [Nx](#nx)
- [Turborepo](#turborepo)
- [pnpm filters](#pnpm-filters)
- [Affected-only required gate](#affected-only-required-gate)
- [Split a growing repository into projects](#split-a-growing-repository-into-projects)
- [Changed-file test modes](#changed-file-test-modes)
- [Prove the skip logic](#prove-the-skip-logic)
- [Pre-push hooks](#pre-push-hooks)
- [Sources](#sources)

## Fetch a merge base

Affected-only tools compare the change with a base commit. The default `actions/checkout` depth of 1 has no merge base.

- Fetch full history cheaply: `fetch-depth: 0` with `filter: blob:none`, or `filter: tree:0` (the Nx docs use it).
- Do not use `--depth=0`. Some Turborepo docs show it, but git rejects it: "depth 0 is not a positive number".
- As an alternative, fetch the base branch explicitly.
- Verify each action major before you copy the snippet: `git ls-remote --tags --refs https://github.com/<owner>/<repo> | sed 's|.*/||' | grep -E '^v[0-9]+(\.[0-9]+)*$' | sort -V | tail -1`.

| Tool | Result without a merge base |
|---|---|
| Nx | No base commit to compare against |
| Turborepo | All packages count as changed: safe, but slow |
| pnpm | Compares against `<since>` directly: the selection is wrong |

```yaml
  affected: # a manual diagnostics job (workflow_dispatch); the required gate uses the affected job below
    runs-on: ${{ vars.CI_RUNNER_LINUX || 'ubuntu-latest' }}
    timeout-minutes: 30
    permissions: { contents: read, actions: read } # nx-set-shas reads past runs
    steps:
      - uses: actions/checkout@v7 # keep the credentials: the partial clone fetches file contents on demand
        with:
          fetch-depth: 0        # affected tools need the merge base
          filter: blob:none     # commits and trees only; file contents load on demand
      - uses: nrwl/nx-set-shas@v5   # Nx only: sets NX_BASE and NX_HEAD
      - run: pnpm exec nx affected -t lint test build
```

## Nx

- Run `nx affected -t <targets> --base=<ref> --head=<ref>`, or set `NX_BASE` and `NX_HEAD`.
- In CI, run `nrwl/nx-set-shas` first. It sets both variables. On `pull_request`, the base is the commit that the pull request started from. Otherwise, the base is the commit of the last successful run on the main branch.
- Nx 24 selects by task inputs by default. `affected.legacy` keeps the selection by project.
- A lockfile change affects all projects unless `projectsAffectedByDependencyUpdates` is `"auto"`.
- Add `--explain` to see why Nx selected each task. Nx prints the reasons and runs nothing.
- `nx show projects --affected -t <target>` lists the selection without a run.

## Turborepo

- Run `turbo run lint test build --affected`. It equals `--filter=...[main...HEAD]`.
- Set `TURBO_SCM_BASE` and `TURBO_SCM_HEAD` to change the comparison. If every run selects all packages, check the clone depth first.
- Turborepo selects by package by default. `futureFlags.affectedUsingTaskInputs` narrows it to task inputs.
- `--dry=json` prints the selection without a run.

## pnpm filters

- `pnpm --filter "...[origin/main]" test` selects the changed packages and their dependents.
- Since pnpm 12.7, `[<since>]` compares against the merge base. It needs Git 2.24 or later.
- A version change in a catalog in `pnpm-workspace.yaml` marks the package as changed.
- `--fail-if-no-match` fails when the filter matches no package. Add it where an empty selection is a bug, such as a canary.
- `pnpm ls -r --depth -1 --filter "...[<base>]"` lists the selection without a run.

## Affected-only required gate

The required gate stays unfiltered by default. A repository without explicit project boundaries keeps it unfiltered. A required gate may run only the affected targets when all of these hold:

1. A dependency-graph tool selects the tasks by their inputs: Nx 24 task-based affected, Turborepo 2.11.12 or later with `futureFlags.affectedUsingTaskInputs`, Bazel `rdeps` over the changed files, or an equivalent. Earlier Turborepo releases can map a lockfile or a package-local file in `globalDependencies` to one package, so they keep the unfiltered gate. Nx 23 and earlier select by project ([affected](https://nx.dev/docs/features/ci-features/affected#nx-23-and-earlier-use-project-based-affected)), so the canary step reads the installed Nx version and keeps them on the unfiltered gate too. Selection by package or project alone is feedback, and selection by path patterns alone, such as a `paths` filter, never gates. Nx selects with Ultracache off (`NX_CLOUD_ULTRACACHE_MODE=off`). With Ultracache, CI hashes a recorded task from the files that it read in a recorded run, not from its declared inputs, so a global input that the task never read stops counting ([Ultracache](https://nx.dev/docs/features/ci-features/remote-cache#ultracache)).
2. Every full-run trigger is a global input in the tool's own configuration, so that a change to it selects every task: each lockfile, shared config, CI workflow, and graph-tool config, wherever it lives, package-local ones included, such as `pnpm-workspace.yaml`; Nx `project.json`, `nx.json`, `.nxignore`, `.gitignore`, and the configs that Nx infers targets from (`vite.config.*`, `vitest.config.*`, `jest.config.*`, `eslint.config.*`); Turborepo `turbo.json` and `turbo.jsonc`; Bazel `BUILD`, `BUILD.bazel`, `.bzl`, `MODULE.bazel`, `REPO.bazel`, `WORKSPACE`. Nx: list them in `sharedGlobals`, keep `sharedGlobals` in the inputs of every target, and add `implicitDependencies` for a project that reads another without an import. Turborepo: list them in `globalDependencies` and declare each task's `inputs`. Each list below is a starting set for the stated layout: add every other file that changes what the tool sees or builds. Inventory the full-run triggers of the repository yourself, independent of these lists, and prove each one visible with the tool itself: the [canary step](#canaries-on-every-gate-run) changes each tracked file that a global input of the base configuration names, and a dry run must then select every gated task of the candidate. A failed dry run is an error, never a no-match. `git check-ignore --no-index -v -- <path>` does not prove visibility, because Git and the selector can apply the ignore rules in a different order. A trigger that the tool cannot take as an input, or that you cannot prove visible, keeps the gate unfiltered. Each test task depends on its dependencies (Nx `^default` in its inputs and `dependsOn: ["^build"]`; Turborepo `dependsOn: ["^build"]` on `test`), so that a library change selects the tests of every dependent area. Type-aware lint reads the types of its dependencies, so each lint task gets the same dependency inputs and `dependsOn: ["^build"]`. Git hides a submodule change under `ignore=all` or `diff.ignoreSubmodules`, so the job reads the diff with `--ignore-submodules=none` and runs every target when a gitlink changed.
3. The gitlink step succeeds only when the diff and the scan both succeed and find no gitlink. It also fails when parent 1 and parent 2 of the checkout are not the base and the head of the pull request event, and when a changed path, on either side of the diff and deletions included, matches an ignore rule of the base or of the candidate, without regard to case: in the git ignore files, in the ignore files of the selector (`.nxignore`), or in the view of Nx 24, which reads only the root `.gitignore` and the root `.nxignore`, so a nested negation does not hide its match. It fails too when a root ignore file is a symbolic link on either revision, and when a changed path holds a byte outside printable ASCII. Nx drops ignored paths from the changed files, so such a change can select nothing. Any other result, a failed diff included, runs every target, unfiltered and with task caches bypassed.
4. An unfiltered run of the full suite, with task caches bypassed, runs on each push to the default branch, and with a merge queue also for each entry. A merge-queue run is additional to the default-branch push run, never a replacement: the release check reads only push runs. A failure there blocks the next release. The release workflow resolves the commit of the release tag once, and both of its checks use that commit: the latest full run of a push to the default branch on that commit concluded success (a missing, pending, or failed run refuses the release), and the full suite runs on that commit in a job that every publish job names in its needs list. Each publish attempt, a partial re-run included, reads the push result again, because a re-run keeps the result of each job that it does not select.
5. Canaries prove the selection ([Prove the skip logic](#prove-the-skip-logic)), with the gate's own selector, settings, and commit range: a planted change in each area selects that area's suite, one in a shared dependency selects the suite of every area that depends on it and, with type-aware lint, its lint task, and one in each listed trigger file selects every target. The [canary step](#canaries-on-every-gate-run) runs them in the gate job on every run, before the affected selection. Its obligations come from the base (`HEAD^1`): the triggers that the base configuration declares, the base task inventory, and the base dependency graph with its transitive dependents. Its selections come from the candidate, so a candidate that drops a trigger, a task, or a dependency cannot drop the proof with it. A gated task of the base that the candidate lacks fails the gate, because the full branch cannot run it, until a maintainer approves the retirement with the label `ci:retire-tasks`. A failed canary, or a base inventory that cannot be established, runs every target. The ready review at the exact head and base includes the selector settings and the canary script. They prove only the triggers they plant; the inventory of condition 2 covers the rest.
6. With a merge queue, the queue run reports the required context: its aggregate job has the name of the required check (`Full CI`) and `if: always()`, and passes only when the full suite passed. The pull-request check keeps its manual ready authorization. The queue merges only entries that passed: set **Only merge non-failing pull requests** (ruleset `grouping_strategy: ALLGREEN`) and verify it with `gh api repos/<owner>/<repo>/rules/branches/main --jq '.[] | select(.type == "merge_queue") | .parameters.grouping_strategy'`, which must print `ALLGREEN`. With `HEADGREEN`, an entry whose own checks failed merges when the head of its group passes.

The gate job never skips: the selection runs inside it, so the required check still reports. Each test checkout, in the gate, the full run, and the release, checks out the submodules that its suite needs at their recorded commits before the install and the graph, and fails when one is missing or at another commit.

Nx: the full-run triggers and dependency edges in `nx.json`, for a pnpm workspace (adapt the globs; the canaries prove them):

```json
{
  "namedInputs": {
    "sharedGlobals": [
      "{workspaceRoot}/**/pnpm-lock.yaml", "{workspaceRoot}/**/pnpm-workspace.yaml", "{workspaceRoot}/**/package.json",
      "{workspaceRoot}/**/project.json", "{workspaceRoot}/nx.json", "{workspaceRoot}/**/.nxignore", "{workspaceRoot}/**/.gitignore",
      "{workspaceRoot}/**/tsconfig*.json", "{workspaceRoot}/**/vite.config.*", "{workspaceRoot}/**/vitest.config.*",
      "{workspaceRoot}/**/jest.config.*", "{workspaceRoot}/**/eslint.config.*", "{workspaceRoot}/.github/**/*"
    ],
    "default": ["{projectRoot}/**/*", "sharedGlobals"]
  },
  "targetDefaults": {
    "lint": { "dependsOn": ["^build"], "inputs": ["default", "^default"] },
    "test": { "dependsOn": ["^build"], "inputs": ["default", "^default"] },
    "build": { "dependsOn": ["^build"], "inputs": ["default", "^default"] }
  }
}
```

The test job of the [full gate](github-actions.md#manual-full-ci-gate) (keep `test` in the aggregate's `needs` and required-ID check). A `pull_request` run checks out the test merge commit: parent 1 is the base, parent 2 is the head, and `fetch-depth: 2` fetches both parents. A checkout of another commit, such as the branch tip, fails the parent checks and runs every target. A base that moved after the event also does: a mismatch costs a full run, never a skipped suite. Only the gitlink, inventory, and canary steps continue on error, into the full branch. A gated task of the base that the candidate lacks fails the job instead, because the full branch cannot run it: a maintainer approves its retirement with the label `ci:retire-tasks` on the pull request, before the ready event, and the ready review covers it ([`pull_request` labels](https://docs.github.com/en/webhooks/webhook-events-and-payloads#pull_request), [object filters](https://docs.github.com/en/actions/reference/workflows-and-actions/expressions#object-filters)). Keep the scripts, [Mode scan](#mode-scan) and [Canaries on every gate run](#canaries-on-every-gate-run), in the repository, so that the ready review covers them:

```yaml
  test:
    needs: request
    if: github.run_attempt == '1' # a re-run reuses the first authorization
    runs-on: ubuntu-latest
    timeout-minutes: 30
    steps:
      - uses: actions/checkout@v7 # submodules at their recorded commits; drop the input without submodules
        with: { fetch-depth: 2, submodules: recursive, persist-credentials: false } # the test merge commit and both parents
      - shell: bash # before the install and the graph: a missing or moved submodule fails the job
        run: |
          s=$(git submodule status --recursive)
          awk '/^[-+U]/ { print "submodule missing or not at its recorded commit: " $2; bad = 1 } END { exit bad + 0 }' <<<"$s"
      - uses: pnpm/setup@v3 # pnpm 11 or later; pnpm 10 needs pnpm/action-setup
        with: { runtime: "node@<major>", require-lockfile: true } # no install without pnpm-lock.yaml
      - id: gitlinks
        continue-on-error: true # only a successful scan that finds no gitlink takes the affected branch
        env: { BASE_SHA: "${{ github.event.pull_request.base.sha }}", HEAD_SHA: "${{ github.event.pull_request.head.sha }}" }
        run: bash .github/scripts/mode-scan.sh # it sets -eo pipefail: a failed diff or scan fails the step
      - id: inventory
        continue-on-error: true # a base inventory that cannot be established runs every target
        env: { RETIRE: "${{ contains(github.event.pull_request.labels.*.name, 'ci:retire-tasks') }}" }
        run: bash .github/scripts/nx-canaries.sh inventory
      - if: steps.inventory.outputs.blocked != ''
        env: { BLOCKED: "${{ steps.inventory.outputs.blocked }}" }
        run: | # the full branch cannot run a task that is gone
          echo "gated tasks of the base are gone: $BLOCKED; a maintainer adds the label ci:retire-tasks to retire them" >&2
          exit 1
      - id: canaries
        if: steps.gitlinks.outcome == 'success' && steps.inventory.outcome == 'success'
        continue-on-error: true # only canaries that all pass take the affected branch
        run: bash .github/scripts/nx-canaries.sh canaries
      - if: steps.canaries.outcome == 'success'
        env: { NX_LEGACY_AFFECTED: "false", NX_CLOUD_ULTRACACHE_MODE: "off" } # declared task inputs, not whole projects or recorded reads
        run: pnpm exec nx affected -t lint test build --base=HEAD^1 --head=HEAD
      - if: steps.gitlinks.outcome != 'success' || steps.canaries.outcome != 'success'
        run: pnpm exec nx run-many -t lint test build --skip-nx-cache
```

Turborepo: the full-run triggers and dependency edges in the root `turbo.json`, for a pnpm workspace, and the same job with these last five steps. Set `outputs` to the paths that each build writes and later tasks read, so that a cache hit restores them. The Turborepo script also fails on a failed version command, on a prerelease, on Turborepo before 2.11.12, or without the flag, so the job then runs every target:

```json
{
  "futureFlags": { "affectedUsingTaskInputs": true },
  "globalDependencies": [
    "**/pnpm-lock.yaml", "**/pnpm-workspace.yaml", "**/package.json", "**/turbo.json", "**/turbo.jsonc",
    "**/tsconfig*.json", "**/vite.config.*", "**/vitest.config.*", "**/eslint.config.*", ".github/**"
  ],
  "tasks": {
    "lint": { "dependsOn": ["^build"], "inputs": ["$TURBO_DEFAULT$"] },
    "test": { "dependsOn": ["^build"], "inputs": ["$TURBO_DEFAULT$"] },
    "build": { "dependsOn": ["^build"], "inputs": ["$TURBO_DEFAULT$"], "outputs": ["dist/**"] }
  }
}
```

```yaml
      - id: inventory
        continue-on-error: true # a base inventory that cannot be established runs every target
        env: { RETIRE: "${{ contains(github.event.pull_request.labels.*.name, 'ci:retire-tasks') }}" }
        run: bash .github/scripts/turbo-canaries.sh inventory
      - if: steps.inventory.outputs.blocked != ''
        env: { BLOCKED: "${{ steps.inventory.outputs.blocked }}" }
        run: | # the full branch cannot run a task that is gone
          echo "gated tasks of the base are gone: $BLOCKED; a maintainer adds the label ci:retire-tasks to retire them" >&2
          exit 1
      - id: canaries
        if: steps.gitlinks.outcome == 'success' && steps.inventory.outcome == 'success'
        continue-on-error: true # only canaries that all pass take the affected branch
        run: bash .github/scripts/turbo-canaries.sh canaries
      - if: steps.canaries.outcome == 'success'
        env: { TURBO_SCM_BASE: "HEAD^1", TURBO_SCM_HEAD: HEAD }
        run: pnpm exec turbo run lint test build --affected
      - if: steps.gitlinks.outcome != 'success' || steps.canaries.outcome != 'success'
        run: pnpm exec turbo run lint test build --force
```

The full run of condition 4, as `.github/workflows/full.yml`:

```yaml
on:
  push:
    branches: [main] # the full run of an affected-only gate
  merge_group: # the queue variant
permissions: { contents: read }
jobs:
  full:
    runs-on: ubuntu-latest
    timeout-minutes: 30
    steps:
      - uses: actions/checkout@v7
        with: { submodules: recursive, persist-credentials: false }
      - shell: bash # the submodule check of the test job
        run: |
          s=$(git submodule status --recursive)
          awk '/^[-+U]/ { print "submodule missing or not at its recorded commit: " $2; bad = 1 } END { exit bad + 0 }' <<<"$s"
      - uses: pnpm/setup@v3
        with: { runtime: "node@<major>", require-lockfile: true }
      - run: pnpm exec nx run-many --targets=lint,test,build --skip-nx-cache # Turborepo: pnpm exec turbo run lint test build --force
  aggregate:
    name: Full CI # the required context, also in the merge queue
    needs: full
    if: always()
    runs-on: ubuntu-latest
    steps:
      - run: test "${{ needs.full.result }}" = success
```

The release checks of condition 4, in the release workflow, which sets no permissions at the top level (`permissions: {}`). `<release tag>` is the tag of a tag push (`github.ref_name`) or the tag input of a dispatch, never the dispatch ref. `git show-ref --verify` accepts only the exact tag ref, so a revision expression or a missing tag fails. The `publish` job repeats the push-run check through a YAML alias ([anchors and aliases](https://docs.github.com/en/actions/reference/workflows-and-actions/reusing-workflow-configurations#yaml-anchors-and-aliases)):

```yaml
  release-commit: # resolves the released commit once; every later job uses its output
    runs-on: ubuntu-latest
    permissions: { contents: read }
    outputs: { sha: "${{ steps.tag.outputs.sha }}" }
    steps:
      - uses: actions/checkout@v7
        with: { fetch-depth: 0, persist-credentials: false } # history and tags
      - id: tag
        shell: bash
        env: { TAG: "<release tag>" }
        run: |
          git show-ref --verify -q "refs/tags/$TAG" # the exact tag ref, never a revision expression
          sha=$(git rev-parse --verify -q "refs/tags/$TAG^{commit}")
          echo "sha=$sha" >> "$GITHUB_OUTPUT"
  full-on-main:
    needs: release-commit
    runs-on: ubuntu-latest
    permissions: { actions: read }
    steps:
      - &push-run-check # publish repeats this step
        shell: bash
        env: { GH_TOKEN: "${{ github.token }}", GH_REPO: "${{ github.repository }}", SHA: "${{ needs.release-commit.outputs.sha }}" }
        run: |
          c=$(gh run list --workflow full.yml --branch main --event push --commit "$SHA" --limit 1 --json conclusion --jq '.[0].conclusion // "missing"')
          test "$c" = success || { echo "the latest push full run on main for $SHA: ${c:-pending}" >&2; exit 1; }
  full-suite:
    needs: [release-commit, full-on-main] # tagged code runs only after the default-branch check
    permissions: { contents: read } # tagged code runs here: no publish credentials
    runs-on: ubuntu-latest
    timeout-minutes: 30
    steps:
      - uses: actions/checkout@v7
        with: { ref: "${{ needs.release-commit.outputs.sha }}", submodules: recursive, persist-credentials: false }
      - shell: bash # the submodule check of the test job
        run: |
          s=$(git submodule status --recursive)
          awk '/^[-+U]/ { print "submodule missing or not at its recorded commit: " $2; bad = 1 } END { exit bad + 0 }' <<<"$s"
      - uses: pnpm/setup@v3 # the pinned setup and frozen install of full.yml
        with: { runtime: "node@<major>", require-lockfile: true }
      - run: pnpm exec nx run-many --targets=lint,test,build --skip-nx-cache # Turborepo: pnpm exec turbo run lint test build --force
  publish:
    needs: [release-commit, full-on-main, full-suite] # it builds and publishes needs.release-commit.outputs.sha
    permissions: <the publish permissions and actions read> # publish credentials only in publish jobs
    steps:
      - *push-run-check # each attempt reads the push result again: a partial re-run keeps the full-on-main result
      - <build and publish needs.release-commit.outputs.sha>
```

### Mode scan

The script of the gitlink step, for Bash 3.2 or later. Exit 0 lets the canaries and the affected selection run; any other status runs every target. It rebuilds each view of the ignore rules in a probe repository and asks `git check-ignore` with `core.ignoreCase=true`, on both revisions: every `.gitignore` at its own path, every `.nxignore` at its own path, and the view of Nx 24, which reads only the root `.gitignore` and then the root `.nxignore`, with no nested file ([`getIgnoreObject`](https://github.com/nrwl/nx/blob/24.1.1/packages/nx/src/utils/ignore.ts#L7-L15), applied to the changed files in [`calculateFileChanges`](https://github.com/nrwl/nx/blob/24.1.1/packages/nx/src/project-graph/file-utils.ts#L73-L82)). The scan also fails on a match in any view, on a quoted path (a quote, a backslash, or a control character in it), on a changed path with a byte outside printable ASCII (Git and Nx fold case differently there), and on a root ignore file that is a symbolic link on either revision (Nx reads the target, the probe would read the link text):

```bash
#!/usr/bin/env bash
# .github/scripts/mode-scan.sh; needs BASE_SHA and HEAD_SHA from the pull request event
set -eo pipefail
test "$(git rev-parse --verify HEAD^1)" = "$BASE_SHA" # parent 1 is the base of the event
test "$(git rev-parse --verify HEAD^2)" = "$HEAD_SHA" # parent 2 is the head of the event
d=$(git diff --raw --no-renames --ignore-submodules=none HEAD^1 HEAD)
n=$(awk '$1 == ":160000" || $2 == "160000" { n++ } END { print n + 0 }' <<<"$d")
test "$n" = 0
count() { LC_ALL=C awk -v r="$1" '$0 ~ r { n++ } END { print n + 0 }'; } # the lines of stdin that match $1
p=$(git -c core.quotePath=false diff --name-only --no-renames HEAD^1 HEAD) # added, changed, and deleted paths
test "$(count '^"' <<<"$p")" = 0
test "$(count '[^ -~]' <<<"$p")" = 0
t=$(mktemp -d)
for rev in HEAD^1 HEAD; do # the ignore rules of the base and of the candidate
  links=$(git ls-tree "$rev" -- .gitignore .nxignore)
  test "$(count '^120000 ' <<<"$links")" = 0
  l=$(git -c core.quotePath=false ls-tree -r --name-only "$rev")
  test "$(count '^"' <<<"$l")" = 0
  for k in .gitignore .nxignore root; do # the git rules, the ignore files of the selector, and the root view of Nx
    r=$(mktemp -d "$t/rules.XXXXXX")
    git init -q "$r"
    if test "$k" = root; then
      for f in .gitignore .nxignore; do
        if grep -qxF -- "$f" <<<"$l"; then git show "$rev:$f" >>"$r/.gitignore"; echo >>"$r/.gitignore"; fi
      done
    else
      while IFS= read -r f; do
        case "$f" in "$k" | */"$k") ;; *) continue ;; esac
        mkdir -p "$r/${f%"$k"}"
        git show "$rev:$f" >"$r/${f%"$k"}.gitignore"
      done <<<"$l"
    fi
    s=0
    git -C "$r" -c core.ignoreCase=true -c core.excludesFile=/dev/null check-ignore -q --no-index --stdin <<<"$p" || s=$?
    test "$s" = 1 # 1: no changed path matches; 0: a match; any other status: an error
  done
done
```

### Canaries on every gate run

The script of the inventory and canary steps, for Bash 3.2 or later. The obligations come from the base, the selections from the candidate: the script builds a copy of the base tree (`HEAD^1`, with `git read-tree` into a temporary index and `git checkout-index`), exports into it the tree of each submodule at its base commit from the candidate checkout (a gitlink change already runs every target), links the installed `node_modules`, and asks the selector for the base task list and graph there, with pnpm's dependency check off (`verifyDepsBeforeRun`), so no install runs in the copy. It makes throwaway commits on the checkout with `git commit-tree`, so the checkout and its index stay unchanged, and asks the selector for a dry run of each one. The gated targets are the targets that the gate runs (`lint`, `test`, and `build` here). A failed command or a base inventory that cannot be established (an error, a submodule not at the base commit, a nested submodule, an empty task list) fails the script, so every target runs.

- The installed selector is eligible: Nx 24 or later, the first release with task-based affected ([affected](https://nx.dev/docs/features/ci-features/affected)), or Turborepo 2.11.12 or later with `futureFlags.affectedUsingTaskInputs`; a prerelease or a failed version read fails the script.
- `inventory`: a gated task of the base that the candidate lacks prints its ID and fails. Without the label `ci:retire-tasks` (`RETIRE` is not `true`) it also writes `blocked=<IDs>` to `$GITHUB_OUTPUT`, and the next step fails the job; with the label the job runs every target.
- `canaries`: each tracked file that a global input of the base configuration names, each file once, selects every gated task of the candidate, also when the candidate drops the declaration. A global input with syntax that a Git glob cannot read, such as braces or a negation, fails the script.
- A planted change to a `.json` file is a valid JSON edit (a new top-level key `ci-canary`), so a task that filters a required JSON trigger by fields fails the canary, and a `.json` file that `jq` cannot parse, such as one with comments, fails the script. Any other file gets one more line.
- For each project of the base graph, a witness, an input that every gated task of the project reads (any tracked file of a project without one), outside the global triggers, selects the gated tasks of the project and of each transitive dependent in the base graph, type-aware lint included. A dependency that the candidate drops is then caught. A project without a witness fails the script. A project inside a submodule needs none: a change there is a gitlink change, which runs every target. An import without an edge in the base graph stays outside the proof (D1).
- Only tasks with a command count. The cost is one dry run per trigger file and per project, on each gate run.

Nx, as `.github/scripts/nx-canaries.sh` ([`nx affected --graph`](https://nx.dev/docs/reference/nx-commands#nx-affected), [`nx show target inputs`](https://nx.dev/docs/reference/nx-commands#nx-show-target-inputs)):

```bash
#!/usr/bin/env bash
# .github/scripts/nx-canaries.sh inventory|canaries
set -eo pipefail
export LC_ALL=C NX_LEGACY_AFFECTED=false NX_CLOUD_ULTRACACHE_MODE=off pnpm_config_verify_deps_before_run=false
targets="lint test build" # every target that the gate runs
v=$(jq -r .version node_modules/nx/package.json) # the installed Nx
grep -qxE '[0-9]+\.[0-9]+\.[0-9]+' <<<"$v" # a stable release
test "${v%%.*}" -ge 24 # task-based affected: Nx 24 or later
ids() { jq -r --arg t "$targets" '.tasks.tasks[] | select(.target.target | IN($t | split(" ")[])) | .id' | sort; }
x="$(mktemp -d)/index" # a temporary index: the checkout and its index stay unchanged
base=$(mktemp -d)
GIT_INDEX_FILE="$x" git read-tree HEAD^1
GIT_INDEX_FILE="$x" git checkout-index -a --prefix="$base/"
ln -s "$PWD/node_modules" "$base/node_modules"
links=$(git -c core.quotePath=false ls-tree -r HEAD^1 | awk -F '\t' '{ split($1, m, " ") } m[2] == "commit" { print m[3] "\t" $2 }')
while IFS=$'\t' read -r c path; do
  if test -z "$path"; then continue; fi
  test "$(git -C "$path" rev-parse HEAD)" = "$c" # the candidate checkout of the submodule is at the base commit
  nested=$(git -C "$path" ls-tree -r "$c" | awk '$2 == "commit" { n++ } END { print n + 0 }')
  test "$nested" = 0 # a nested submodule keeps the gate unfiltered
  GIT_INDEX_FILE="$x.sub" git -C "$path" read-tree "$c"
  GIT_INDEX_FILE="$x.sub" git -C "$path" checkout-index -a --prefix="$base/$path/"
done <<<"$links"
o=$(cd "$base" && pnpm exec nx run-many -t $targets --graph=stdout) # the base graph: the obligations
a=$(pnpm exec nx run-many -t $targets --graph=stdout) # the candidate graph
old=$(ids <<<"$o")
all=$(ids <<<"$a")
test -n "$old"
test -n "$all"
if test "$1" = inventory; then
  gone=$(comm -23 <(printf '%s\n' "$old") <(printf '%s\n' "$all"))
  if test -z "$gone"; then exit 0; fi
  echo "the candidate drops gated tasks of the base:" $gone >&2
  if test "$RETIRE" != true; then echo "blocked=$(echo $gone)" >>"$GITHUB_OUTPUT"; fi
  exit 1
fi
test "$1" = canaries
globs=$(jq -r '.namedInputs.sharedGlobals[] | if type == "string" then . else (.fileset // empty) end' "$base/nx.json")
triggers=""
while IFS= read -r q; do
  case "$q" in "{workspaceRoot}/"*) ;; *) echo "not a workspace file set: $q" >&2; exit 1 ;; esac
  q=${q#"{workspaceRoot}/"}
  case "$q" in *[{}!\(\)]*) echo "not a Git glob: $q" >&2; exit 1 ;; esac
  f=$(GIT_INDEX_FILE="$x" git ls-files -- ":(glob)$q") # the base files that the trigger names
  triggers="$triggers$f"$'\n'
done <<<"$globs"
triggers=$(printf '%s' "$triggers" | sed '/^$/d' | sort -u)
change() { # sets h to a commit on HEAD that edits the tracked file $1
  GIT_INDEX_FILE="$x" git read-tree HEAD || return 1
  m=$(git ls-tree HEAD -- "$1") || return 1
  test -n "$m" || { echo "$1 is not a tracked file of the candidate" >&2; return 1; }
  case "$1" in
    *.json) b=$(git cat-file blob "HEAD:$1" | jq '. + {"ci-canary": true}' | git hash-object -w --stdin) || return 1 ;;
    *) b=$( { git cat-file blob "HEAD:$1" && echo canary; } | git hash-object -w --stdin) || return 1 ;;
  esac
  GIT_INDEX_FILE="$x" git update-index --cacheinfo "${m%% *},$b,$1" || return 1
  tree=$(GIT_INDEX_FILE="$x" git write-tree) || return 1
  h=$(git -c user.name=canary -c user.email=canary@invalid commit-tree "$tree" -p HEAD -m canary) || return 1
}
check() { # fails unless a change to the tracked file $1 selects every task ID in $2
  change "$1" || return 1
  g=$(pnpm exec nx affected -t $targets --base=HEAD --head="$h" --graph=stdout) || return 1
  s=$(ids <<<"$g") || return 1
  miss=$(comm -23 <(printf '%s\n' "$2") <(printf '%s\n' "$s")) || return 1
  if test -n "$miss"; then printf 'a change to %s does not select:\n%s\n' "$1" "$miss" >&2; return 1; fi
}
while IFS= read -r f; do
  if test -n "$f"; then check "$f" "$all" || exit 1; fi
done <<<"$triggers"
edges=$(jq -r '.graph.nodes as $n | .graph.dependencies | to_entries[] | .key as $s | .value[] | select($n[.target] != null) | "\(.target)\t\($s)"' <<<"$o")
users() { awk -F '\t' -v p="$1" '{ d[$1] = d[$1] "\t" $2 } END { q[1] = p; n = 1; s[p] = 1; for (i = 1; i <= n; i++) { k = split(d[q[i]], e, "\t"); for (j = 2; j <= k; j++) if (!(e[j] in s)) { s[e[j]] = 1; q[++n] = e[j]; print e[j] } } }' <<<"$edges"; }
insub() { awk -F '\t' -v r="$1" '$2 != "" && ($2 == r || index(r, $2 "/") == 1) { n++ } END { exit n == 0 }' <<<"$links"; } # a change there is a gitlink change
projects=$(jq -r '.graph.nodes | keys[]' <<<"$o")
while IFS= read -r p; do
  u=$(users "$p") # its transitive dependents in the base graph
  need=$(jq -r --arg t "$targets" --arg p "$p" --arg u "$u" '.tasks.tasks[] | select((.target.project == $p or (.target.project | IN($u | split("\n")[]))) and (.target.target | IN($t | split(" ")[]))) | .id' <<<"$a" | sort)
  if test -z "$need"; then continue; fi
  root=$(jq -r --arg p "$p" '.graph.nodes[$p].data.root' <<<"$o")
  if insub "$root"; then continue; fi
  mine=$(jq -r --arg t "$targets" --arg p "$p" '.tasks.tasks[] | select(.target.project == $p and (.target.target | IN($t | split(" ")[]))) | .id' <<<"$a")
  tracked=$(git ls-files -- "$root" | sort)
  w=$(comm -23 <(printf '%s\n' "$tracked") <(printf '%s\n' "$triggers"))
  for task in $mine; do # the witness is an input of every gated task of the project
    i=$(pnpm exec nx show target inputs "$task" --json)
    r=$(jq -r '.files[]' <<<"$i" | sort)
    w=$(comm -12 <(printf '%s\n' "$w") <(printf '%s\n' "$r"))
  done
  file=$(sed -n 1p <<<"$w")
  if test -z "$file"; then echo "$p has no input outside the global triggers that every gated task of it reads" >&2; exit 1; fi
  check "$file" "$need" || exit 1
done <<<"$projects"
```

Turborepo, as `.github/scripts/turbo-canaries.sh` ([`--affected` and `--dry`](https://turborepo.com/docs/reference/run), [`turbo ls`](https://turborepo.com/docs/reference/ls)). It first checks the version and the flag:

```bash
#!/usr/bin/env bash
# .github/scripts/turbo-canaries.sh inventory|canaries
set -eo pipefail
export LC_ALL=C pnpm_config_verify_deps_before_run=false
targets="lint test build" # every target that the gate runs
v=$(pnpm exec turbo --version) # a failed version command fails the script
grep -qxE '[0-9]+\.[0-9]+\.[0-9]+' <<<"$v" # a stable release: a prerelease such as 2.11.12-canary.1 fails
printf '%s\n' 2.11.12 "$v" | sort -C -V   # Turborepo 2.11.12 or later
jq -e '.futureFlags.affectedUsingTaskInputs == true' turbo.json
ids() { jq -r --arg t "$targets" '.tasks[] | select(.command != "<NONEXISTENT>" and (.task | IN($t | split(" ")[]))) | .taskId' | sort; }
x="$(mktemp -d)/index" # a temporary index: the checkout and its index stay unchanged
base=$(mktemp -d)
GIT_INDEX_FILE="$x" git read-tree HEAD^1
GIT_INDEX_FILE="$x" git checkout-index -a --prefix="$base/"
ln -s "$PWD/node_modules" "$base/node_modules"
links=$(git -c core.quotePath=false ls-tree -r HEAD^1 | awk -F '\t' '{ split($1, m, " ") } m[2] == "commit" { print m[3] "\t" $2 }')
while IFS=$'\t' read -r c path; do
  if test -z "$path"; then continue; fi
  test "$(git -C "$path" rev-parse HEAD)" = "$c" # the candidate checkout of the submodule is at the base commit
  nested=$(git -C "$path" ls-tree -r "$c" | awk '$2 == "commit" { n++ } END { print n + 0 }')
  test "$nested" = 0 # a nested submodule keeps the gate unfiltered
  GIT_INDEX_FILE="$x.sub" git -C "$path" read-tree "$c"
  GIT_INDEX_FILE="$x.sub" git -C "$path" checkout-index -a --prefix="$base/$path/"
done <<<"$links"
o=$(cd "$base" && pnpm exec turbo run $targets --dry=json) # the base tasks: the obligations
a=$(pnpm exec turbo run $targets --dry=json) # the candidate tasks
old=$(ids <<<"$o")
all=$(ids <<<"$a")
test -n "$old"
test -n "$all"
if test "$1" = inventory; then
  gone=$(comm -23 <(printf '%s\n' "$old") <(printf '%s\n' "$all"))
  if test -z "$gone"; then exit 0; fi
  echo "the candidate drops gated tasks of the base:" $gone >&2
  if test "$RETIRE" != true; then echo "blocked=$(echo $gone)" >>"$GITHUB_OUTPUT"; fi
  exit 1
fi
test "$1" = canaries
globs=$(jq -r '.globalDependencies[]' "$base/turbo.json")
triggers=""
while IFS= read -r q; do
  case "$q" in "" | *[{}!\(\)]*) echo "not a Git glob: $q" >&2; exit 1 ;; esac
  f=$(GIT_INDEX_FILE="$x" git ls-files -- ":(glob)$q") # the base files that the trigger names
  triggers="$triggers$f"$'\n'
done <<<"$globs"
triggers=$(printf '%s' "$triggers" | sed '/^$/d' | sort -u)
change() { # sets h to a commit on HEAD that edits the tracked file $1
  GIT_INDEX_FILE="$x" git read-tree HEAD || return 1
  m=$(git ls-tree HEAD -- "$1") || return 1
  test -n "$m" || { echo "$1 is not a tracked file of the candidate" >&2; return 1; }
  case "$1" in
    *.json) b=$(git cat-file blob "HEAD:$1" | jq '. + {"ci-canary": true}' | git hash-object -w --stdin) || return 1 ;;
    *) b=$( { git cat-file blob "HEAD:$1" && echo canary; } | git hash-object -w --stdin) || return 1 ;;
  esac
  GIT_INDEX_FILE="$x" git update-index --cacheinfo "${m%% *},$b,$1" || return 1
  tree=$(GIT_INDEX_FILE="$x" git write-tree) || return 1
  h=$(git -c user.name=canary -c user.email=canary@invalid commit-tree "$tree" -p HEAD -m canary) || return 1
}
check() { # fails unless a change to the tracked file $1 selects every task ID in $2
  change "$1" || return 1
  g=$(TURBO_SCM_BASE=HEAD TURBO_SCM_HEAD="$h" pnpm exec turbo run $targets --affected --dry=json) || return 1
  s=$(ids <<<"$g") || return 1
  miss=$(comm -23 <(printf '%s\n' "$2") <(printf '%s\n' "$s")) || return 1
  if test -n "$miss"; then printf 'a change to %s does not select:\n%s\n' "$1" "$miss" >&2; return 1; fi
}
while IFS= read -r f; do
  if test -n "$f"; then check "$f" "$all" || exit 1; fi
done <<<"$triggers"
l=$(cd "$base" && pnpm exec turbo ls --output=json)
packages=$(jq -r '.packages.items[] | "\(.name)\t\(.path)"' <<<"$l")
edges=""
while IFS=$'\t' read -r p root; do # the base edges: dependency, then dependent
  e=$(cd "$base" && pnpm exec turbo ls "$p" --output=json)
  d=$(jq -r --arg p "$p" '.packages[0].dependents[] | "\($p)\t\(.)"' <<<"$e")
  edges="$edges$d"$'\n'
done <<<"$packages"
users() { awk -F '\t' -v p="$1" '{ d[$1] = d[$1] "\t" $2 } END { q[1] = p; n = 1; s[p] = 1; for (i = 1; i <= n; i++) { k = split(d[q[i]], e, "\t"); for (j = 2; j <= k; j++) if (!(e[j] in s)) { s[e[j]] = 1; q[++n] = e[j]; print e[j] } } }' <<<"$edges"; }
insub() { awk -F '\t' -v r="$1" '$2 != "" && ($2 == r || index(r, $2 "/") == 1) { n++ } END { exit n == 0 }' <<<"$links"; } # a change there is a gitlink change
while IFS=$'\t' read -r p root; do
  if insub "$root"; then continue; fi
  u=$(users "$p") # its transitive dependents in the base graph
  need=$(jq -r --arg t "$targets" --arg p "$p" --arg u "$u" '.tasks[] | select(.command != "<NONEXISTENT>" and (.package == $p or (.package | IN($u | split("\n")[]))) and (.task | IN($t | split(" ")[]))) | .taskId' <<<"$a" | sort)
  if test -z "$need"; then continue; fi
  tracked=$(git ls-files -- "$root" | sort)
  w=$(jq -r --arg t "$targets" --arg p "$p" '[.tasks[] | select(.package == $p and .command != "<NONEXISTENT>" and (.task | IN($t | split(" ")[]))) | [.directory + "/" + (.inputs | keys[])]] | if length == 0 then empty else (reduce .[1:][] as $s (.[0]; . - (. - $s)) | .[]) end' <<<"$a" | sort)
  if test -z "$w"; then w=$tracked; fi # a package without a gated task of its own
  w=$(comm -12 <(printf '%s\n' "$w") <(printf '%s\n' "$tracked"))
  w=$(comm -23 <(printf '%s\n' "$w") <(printf '%s\n' "$triggers"))
  file=$(sed -n 1p <<<"$w")
  if test -z "$file"; then echo "$p has no input outside the global triggers that every gated task of it reads" >&2; exit 1; fi
  check "$file" "$need" || exit 1
done <<<"$packages"
```

## Split a growing repository into projects

Affected selection needs explicit project boundaries. Without them, split the repository first:

- Make each area a workspace package (`workspaces` in `package.json`, or `pnpm-workspace.yaml`) with its own `package.json`, tests, and test task.
- Name each dependency between areas in the depending `package.json` (`"workspace:*"`), so the graph has the edge. The canaries check the edges of the base graph; an import without an edge stays outside the proof (the inventory of condition 2 is the guard).
- Keep each shared config in one root file that the tool lists as a global input.
- Move one area at a time, and prove after each move that the full run keeps the test files and counts ([tests.md](tests.md#proof-checklist)).

## Changed-file test modes

These modes give fast local feedback. Never use them in the required gate.

| Mode | Compares | Use it for |
|---|---|---|
| `vitest run --changed <git-ref>` | The working tree and a Git reference, through the import graph | A branch before the request: `--changed origin/main`. Without a reference, only uncommitted changes. |
| `vitest run --since-last-run` (Vitest 5.1 and later) | The modification time of each file that a test loaded, against that test's last run | Repeated local edits. The first run is a full run that records the files. |
| `bun test --changed[=<ref>]` | Files that git reports as changed | Bun-native suites only |
| Jest `--changedSince`, Playwright `--only-changed` | A Git reference | Their own suites |

- `--since-last-run` turns on `experimental.recordDependencies` and the `mtime` provider. A test file that failed in its last run, a new test file, and a test without a record always run. It needs the Vitest cache, and `--clearCache` starts over.
- The records do not see a file that no test loaded, such as a new `.env` or `__mocks__` file. A `git checkout` or an unpacked archive that sets old modification times hides an edit. So do not copy the cache to another checkout or a CI runner.
- Neither mode sees inputs that tests do not import: data files, YAML, shell scripts, and the files a subprocess reads. Add a direct regression test for each such input, or run the full suite.
- With `--changed`, a change to a `forceRerunTriggers` file (by default each `package.json` and the Vitest and Vite config files) runs the whole suite. Vitest documents that trigger for the Git diff only, and the defaults leave out lockfiles. So after a manifest or lockfile change, run the full suite, with no filter.
- `vitest related` cannot be combined with `--changed` or `--since-last-run`.
- Run the full suite once, with no filter, before you request the gate.

## Prove the skip logic

A skip that hides a real change gives a false green. Test the selector like other code.

- Warning: a job that `if:` skips reports "Success" to a required check. So a selector never skips a job of the required gate; under the affected-only gate rule it selects work inside the job.
- A selected run in a diagnostics workflow fails closed: when the selector fails, the run fails.
- The full gate, or under the rule the full runs on the default branch and before each release, catch what the selector missed.

Add a canary check for the selector. Run it by hand, or as a test in the full gate:

1. For each required suite, pick a file whose change must select that suite. For each shared dependency, pick a file whose change must select the suite of every dependent area. With type-aware lint, that change must also select the lint task of every dependent area.
2. Make a throwaway commit that changes that file.
3. Read the selection for that commit into a variable, with the list or dry-run command above. For an affected-only required gate, use the gate's own task-level selector, settings, and commit range, with the planted change as one commit on the base. Nx: `NX_CLOUD_ULTRACACHE_MODE=off NX_LEGACY_AFFECTED=false pnpm exec nx affected -t <targets> --base=HEAD^1 --head=HEAD --graph=stdout` (task IDs under `.tasks.tasks`). Turborepo, at the gate's version and flags: `TURBO_SCM_BASE=HEAD^1 TURBO_SCM_HEAD=HEAD pnpm exec turbo run <tasks> --affected --dry=json`, with only the tasks that have a command: `jq -r '.tasks[] | select(.command != "<NONEXISTENT>") | .taskId'`. Turborepo lists a task of a package without that script with the command `<NONEXISTENT>`, and such a task runs nothing.
4. Fail the canary when the list command fails or a suite that the change must select is missing.
5. Prove the canary itself: in a throwaway commit, remove the script of one required task. The canary must fail.

Warning: do not pipe the list command into `grep -q` inside a test. Under `pipefail`, the list command can die of SIGPIPE and flip the result.

```bash
selection=$(<list command>) || { echo "the selector failed" >&2; exit 2; }   # one name per line
for suite in <suite>...; do   # every suite that the planted change must select
  grep -qxF -- "$suite" <<<"$selection" || { echo "$suite is not selected" >&2; exit 1; }
done
```

## Pre-push hooks

A pre-push hook checks the changed files before CI starts. An agent can skip a step that `AGENTS.md` asks for. A hook runs on each push without a reminder.

| Hook manager | Pre-push setup | Notes |
|---|---|---|
| lefthook | `pre-push:` with `parallel: true` and `{push_files}` | `{push_files}` lists the files that are committed but not pushed. Run `lefthook install` once per clone |
| husky | `.husky/pre-push` | Set `HUSKY=0` in CI and Docker to turn hooks off |
| pre-commit | `default_install_hook_types: [pre-commit, pre-push]` and `stages: [pre-push]` per hook | `PRE_COMMIT_FROM_REF` and `PRE_COMMIT_TO_REF` give the pushed range |

Hooks never replace the full gate:

- `git push --no-verify` skips the hook. A fresh clone has no hooks until the hook manager installs them.
- A check of changed files misses breakage in the files that import them. So the type check runs on the whole project.

```yaml
# lefthook.yml: fast checks before a push. Use the project's own tools. The full gate, or an affected-only gate's full release run, runs every check again.
pre-push:
  parallel: true
  commands:
    format:
      glob: "*.{js,jsx,ts,tsx,json,md,yml,yaml}"
      run: bun fmt --no-script --check {push_files}
    lint:
      glob: "*.{js,jsx,ts,tsx}"
      run: bun x --no-install oxlint --deny-warnings {push_files}
    types:
      run: bun x --no-install tsc --noEmit   # whole project: a changed file can break its importers
    tests:
      run: bun x --no-install vitest run --changed origin/main   # import graph only; the full gate or full release run runs the full suite
```

## Sources

- Checkout and history: https://github.com/actions/checkout, https://github.blog/open-source/git/get-up-to-speed-with-partial-clone-and-shallow-clone/, https://github.com/nrwl/nx-set-shas
- Nx: https://nx.dev/docs/features/ci-features/affected
- Turborepo: https://turborepo.com/docs/reference/run
- pnpm: https://pnpm.io/filtering, https://pnpm.io/cli/list
- Affected gate: https://nx.dev/docs/reference/inputs, https://turborepo.com/docs/reference/configuration, https://github.com/vercel/turborepo/pull/15007, https://bazel.build/concepts/build-files, https://git-scm.com/docs/git-diff, https://cli.github.com/manual/gh_run_list
- Changed-file modes: https://vitest.dev/guide/recipes/affected-tests, https://vitest.dev/guide/cli#since-last-run, https://vitest.dev/config/changed, https://vitest.dev/config/forcereruntriggers, https://vitest.dev/config/experimental#experimental-recorddependencies, https://bun.com/docs/test, https://jestjs.io/docs/cli, https://playwright.dev/docs/test-cli
- Required checks: https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/troubleshooting-required-status-checks#handling-skipped-but-required-checks, https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-jobs-with-conditions
- Hooks: https://lefthook.dev/configuration/run, https://lefthook.dev/configuration/parallel, https://typicode.github.io/husky/how-to.html, https://pre-commit.com/, https://git-scm.com/docs/git-push, https://git-scm.com/docs/githooks
