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

1. A dependency-graph tool selects the tasks by their inputs: Nx 24 task-based affected, Turborepo 2.11.12 or later with `futureFlags.affectedUsingTaskInputs`, Bazel `rdeps` over the changed files, or an equivalent. Earlier Turborepo releases can map a lockfile or a package-local file in `globalDependencies` to one package, so they keep the unfiltered gate. Selection by package or project alone is feedback, and selection by path patterns alone, such as a `paths` filter, never gates.
2. Every full-run trigger is a global input in the tool's own configuration, so that a change to it selects every task: each lockfile, shared config, CI workflow, and graph-tool config, wherever it lives, package-local ones included, such as `pnpm-workspace.yaml`; Nx `project.json`, `nx.json`, `.nxignore`, `.gitignore`, and the configs that Nx infers targets from (`vite.config.*`, `vitest.config.*`, `jest.config.*`, `eslint.config.*`); Turborepo `turbo.json` and `turbo.jsonc`; Bazel `BUILD`, `BUILD.bazel`, `.bzl`, `MODULE.bazel`, `REPO.bazel`, `WORKSPACE`. Nx: list them in `sharedGlobals`, keep `sharedGlobals` in the inputs of every target, and add `implicitDependencies` for a project that reads another without an import. Turborepo: list them in `globalDependencies` and declare each task's `inputs`. Each list below is a starting set for the stated layout: add every other file that changes what the tool sees or builds. Inventory the full-run triggers of the repository yourself, independent of these lists, and prove each one visible to the tool: for Nx, `git check-ignore --no-index -v -- <path>` prints nothing and no `.nxignore` pattern matches the path. A trigger that the tool cannot take as an input, or that you cannot prove visible, keeps the gate unfiltered. Each test task depends on its dependencies (Nx `^default` in its inputs and `dependsOn: ["^build"]`; Turborepo `dependsOn: ["^build"]` on `test`), so that a library change selects the tests of every dependent area. Git hides a submodule change under `ignore=all` or `diff.ignoreSubmodules`, so the job reads the diff with `--ignore-submodules=none` and runs every target when a gitlink changed.
3. The gitlink step succeeds only when the diff and the scan both succeed and find no gitlink. Any other result, a failed diff included, runs every target, unfiltered and with task caches bypassed.
4. An unfiltered run of the full suite, with task caches bypassed, runs on each push to the default branch, and with a merge queue also for each entry. A merge-queue run is additional to the default-branch push run, never a replacement: the release check reads only push runs. A failure there blocks the next release. The release workflow resolves the commit of the release tag once, and both of its checks use that commit: the latest full run of a push to the default branch on that commit concluded success (a missing, pending, or failed run refuses the release), and the full suite runs on that commit in a job that every publish job names in its needs list.
5. Canaries prove the selection ([Prove the skip logic](#prove-the-skip-logic)), with the gate's own selector, settings, and commit range: a planted change in each area selects that area's suite, one in a shared dependency selects the suite of every area that depends on it, and one in each listed trigger file selects every target. They prove only the triggers they plant; the inventory of condition 2 covers the rest.
6. With a merge queue, the queue run reports the required context: its aggregate job has the name of the required check (`Full CI`) and `if: always()`, and passes only when the full suite passed. The pull-request check keeps its manual ready authorization.

The gate job never skips: the selection runs inside it, so the required check still reports.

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
    "lint": { "inputs": ["default"] },
    "test": { "dependsOn": ["^build"], "inputs": ["default", "^default"] },
    "build": { "dependsOn": ["^build"], "inputs": ["default", "^default"] }
  }
}
```

The test job of the [full gate](github-actions.md#manual-full-ci-gate) (keep `test` in the aggregate's `needs` and required-ID check). A `pull_request` run checks out the test merge commit: parent 1 is the base, and `fetch-depth: 2` fetches both parents. Only the gitlink step continues on error, into the full branch:

```yaml
  test:
    needs: request
    if: github.run_attempt == '1' # a re-run reuses the first authorization
    runs-on: ubuntu-latest
    timeout-minutes: 30
    steps:
      - uses: actions/checkout@v7
        with: { fetch-depth: 2, persist-credentials: false } # the test merge commit and both parents
      - uses: pnpm/setup@v3 # pnpm 11 or later; pnpm 10 needs pnpm/action-setup
        with: { runtime: "node@<major>", require-lockfile: true } # no install without pnpm-lock.yaml
      - id: gitlinks
        continue-on-error: true # only a successful scan that finds no gitlink takes the affected branch
        shell: bash # -eo pipefail: a failed diff or scan fails the step
        run: |
          d=$(git diff --raw --no-renames --ignore-submodules=none HEAD^1 HEAD)
          n=$(awk '$1 == ":160000" || $2 == "160000" { n++ } END { print n + 0 }' <<<"$d")
          test "$n" = 0
      - if: steps.gitlinks.outcome == 'success'
        env: { NX_LEGACY_AFFECTED: "false" } # task inputs, not whole projects
        run: pnpm exec nx affected -t lint test build --base=HEAD^1 --head=HEAD
      - if: steps.gitlinks.outcome != 'success'
        run: pnpm exec nx run-many -t lint test build --skip-nx-cache
```

Turborepo: the full-run triggers and dependency edges in the root `turbo.json`, for a pnpm workspace, and the same job with these last two steps; the version check and `jq` fail the job on Turborepo before 2.11.12 or without the flag:

```json
{
  "futureFlags": { "affectedUsingTaskInputs": true },
  "globalDependencies": [
    "**/pnpm-lock.yaml", "**/pnpm-workspace.yaml", "**/package.json", "**/turbo.json", "**/turbo.jsonc",
    "**/tsconfig*.json", "**/vite.config.*", "**/vitest.config.*", "**/eslint.config.*", ".github/**"
  ],
  "tasks": {
    "lint": { "inputs": ["$TURBO_DEFAULT$"] },
    "test": { "dependsOn": ["^build"], "inputs": ["$TURBO_DEFAULT$"] },
    "build": { "dependsOn": ["^build"], "inputs": ["$TURBO_DEFAULT$"] }
  }
}
```

```yaml
      - if: steps.gitlinks.outcome == 'success'
        shell: bash
        env: { TURBO_SCM_BASE: "HEAD^1", TURBO_SCM_HEAD: HEAD }
        run: |
          printf '%s\n' 2.11.12 "$(pnpm exec turbo --version)" | sort -C -V   # Turborepo 2.11.12 or later
          jq -e '.futureFlags.affectedUsingTaskInputs == true' turbo.json
          pnpm exec turbo run lint test build --affected
      - if: steps.gitlinks.outcome != 'success'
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
        with: { persist-credentials: false }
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

The release checks of condition 4, in the release workflow, which sets no permissions at the top level (`permissions: {}`). `<release tag>` is the tag of a tag push (`github.ref_name`) or the tag input of a dispatch, never the dispatch ref:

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
          sha=$(git rev-parse --verify -q "refs/tags/$TAG^{commit}")
          echo "sha=$sha" >> "$GITHUB_OUTPUT"
  full-on-main:
    needs: release-commit
    runs-on: ubuntu-latest
    permissions: { actions: read }
    steps:
      - shell: bash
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
        with: { ref: "${{ needs.release-commit.outputs.sha }}", persist-credentials: false }
      - run: <the full suite, as in full.yml>
  publish:
    needs: [release-commit, full-on-main, full-suite] # it builds and publishes needs.release-commit.outputs.sha
    permissions: <the publish permissions> # publish credentials only in publish jobs
```

## Split a growing repository into projects

Affected selection needs explicit project boundaries. Without them, split the repository first:

- Make each area a workspace package (`workspaces` in `package.json`, or `pnpm-workspace.yaml`) with its own `package.json`, tests, and test task.
- Name each dependency between areas in the depending `package.json` (`"workspace:*"`), so the graph has the edge; the canaries find an import without one.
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

1. For each required suite, pick a file whose change must select that suite. For each shared dependency, pick a file whose change must select the suite of every dependent area.
2. Make a throwaway commit that changes that file.
3. Read the selection for that commit into a variable, with the list or dry-run command above. For an affected-only required gate, use the gate's own task-level selector, settings, and commit range, with the planted change as one commit on the base. Nx: `NX_LEGACY_AFFECTED=false pnpm exec nx affected -t <targets> --base=HEAD^1 --head=HEAD --graph=stdout` (task IDs under `.tasks.tasks`). Turborepo, at the gate's version and flags: `TURBO_SCM_BASE=HEAD^1 TURBO_SCM_HEAD=HEAD pnpm exec turbo run <tasks> --affected --dry=json` (IDs in `.tasks[].taskId`).
4. Fail the canary when the list command fails or a suite that the change must select is missing.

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
