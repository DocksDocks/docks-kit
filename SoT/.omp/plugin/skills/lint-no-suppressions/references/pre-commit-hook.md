# Pre-commit Hook — Block New Suppressions

## Contents

- [Install](#install)
- [The Hook](#the-hook)
- [CI Mirror](#ci-mirror)
- [Tuning](#tuning)
- [Limitations](#limitations)
- [See also](#see-also)

Reusable pre-commit hook that scans the **staged diff** (not the whole file) for newly-added suppression comments. Pre-existing suppressions that pre-date the hook don't block current work — only newly-added ones get rejected.

## Install

Drop the script below at `.githooks/pre-commit`, then wire it once per clone:

Check `git config --get core.hooksPath` before setting it so you do not overwrite an existing hook manager (Husky, Lefthook, pre-commit). If the repo already configures `core.hooksPath`, call this check script from that existing pre-commit hook before `exit 0` (for example `.githooks/pre-commit-suppressions || exit $?`, never `exec`, which skips later checks). Never change `core.hooksPath` from an agent session (see `rule://git-safety`); provide the install command for the maintainer to run.

```bash
git config core.hooksPath .githooks && chmod +x .githooks/pre-commit
```

Package the install command as `scripts/install-hooks.sh` and commit it — new collaborators run the installer once.

## The Hook

```bash
#!/usr/bin/env bash
# Blocks new lint/type suppressions in staged code.
set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"

SUPPRESSION_PATTERNS=(
  'eslint-disable'
  'oxlint-disable'
  '@ts-ignore'
  '@ts-expect-error'
  '@ts-nocheck'
  '# *(ruff: *)?noqa'
  '# *type: *ignore'
  '# *pylint: *disable'
  '@SuppressWarnings'
)

diff_file="$(mktemp)"
added_file="$(mktemp)"
trap 'rm -f "$diff_file" "$added_file"' EXIT

diff_status=0
git diff --cached --no-ext-diff --no-textconv --no-color --unified=0 -M --diff-filter=AMRT -- \
  '*.ts' '*.tsx' '*.js' '*.jsx' '*.mjs' '*.cjs' '*.py' '*.go' '*.rs' '*.kt' '*.java' '*.sh' '*.sql' \
  ':(exclude,top).githooks' ':(exclude,top)scripts/install-hooks.sh' > "$diff_file" || diff_status=$?
if [ "$diff_status" -ne 0 ]; then
  echo "✗ git diff --cached failed (exit $diff_status)" >&2
  exit "$diff_status"
fi

awk '
  /^diff --git / { in_hunk = 0; next }
  /^@@ / { in_hunk = 1; next }
  in_hunk && /^\+/ { print substr($0, 2) }
' "$diff_file" > "$added_file"

violations=0
if [ -s "$added_file" ]; then
  for pattern in "${SUPPRESSION_PATTERNS[@]}"; do
    set +e
    hits="$(grep -E -- "$pattern" "$added_file")"
    status=$?
    set -e
    if [ "$status" -eq 0 ]; then
      echo "✗ new suppression: /$pattern/" >&2
      printf '%s\n' "$hits" | sed 's/^/    /' >&2
      violations=$((violations + 1))
    elif [ "$status" -gt 1 ]; then
      echo "✗ suppression scanner failed (exit $status) for /$pattern/" >&2
      exit "$status"
    fi
  done
fi
[ "$violations" -gt 0 ] && exit 1

exit 0
```

## CI Mirror

Client-side hooks are bypassable with `--no-verify`. Run the same scanner as a CI job so PRs cannot land with new suppressions even if the committer skipped the local hook.

GitHub Actions workflow step (scoped to `pull_request` events):

```yaml
on:
  pull_request:

jobs:
  no-new-suppressions:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0 # full history so merge-base --is-ancestor "$BASE_SHA" "${MERGE_SHA}^1" and "$BASE_SHA...$HEAD_SHA" work even if the base branch advanced

      - name: Block new suppressions
        if: github.event_name == 'pull_request'
        env:
          MERGE_SHA: ${{ github.sha }}
          BASE_SHA: ${{ github.event.pull_request.base.sha }}
          HEAD_SHA: ${{ github.event.pull_request.head.sha }}
        run: |
          set -euo pipefail
          if [ -z "${MERGE_SHA:-}" ] || [ -z "${BASE_SHA:-}" ] || [ -z "${HEAD_SHA:-}" ]; then
            echo "✗ MERGE_SHA, BASE_SHA, and HEAD_SHA require a pull_request event" >&2
            exit 2
          fi

          head_commit="$(git rev-parse --verify HEAD)"
          second_parent="$(git rev-parse --verify --quiet "${MERGE_SHA}^2" || true)"
          if [ "$head_commit" = "$MERGE_SHA" ] && [ "$second_parent" = "$HEAD_SHA" ]; then
            base_parent="$(git rev-parse --verify "${MERGE_SHA}^1")"
            if ! git merge-base --is-ancestor "$BASE_SHA" "$base_parent"; then
              echo "✗ merge commit base-side first parent ($base_parent) does not contain BASE_SHA ($BASE_SHA)" >&2
              exit 2
            fi
            diff_range="${base_parent}..${MERGE_SHA}"
          elif [ "$head_commit" = "$HEAD_SHA" ]; then
            if ! git cat-file -e "${BASE_SHA}^{commit}" 2>/dev/null; then
              git fetch --no-tags origin "$BASE_SHA"
            fi
            diff_range="${BASE_SHA}...${HEAD_SHA}"
          else
            echo "✗ unexpected checkout: HEAD ($head_commit) does not match merge ref ($MERGE_SHA with second parent $HEAD_SHA) or PR head ($HEAD_SHA)" >&2
            exit 2
          fi

          diff_file="$(mktemp)"
          added_file="$(mktemp)"
          trap 'rm -f "$diff_file" "$added_file"' EXIT
          diff_status=0
          git diff --no-ext-diff --no-textconv --no-color --unified=0 -M --diff-filter=AMRT "$diff_range" -- \
            '*.ts' '*.tsx' '*.js' '*.jsx' '*.mjs' '*.cjs' '*.py' '*.go' '*.rs' '*.kt' '*.java' '*.sh' '*.sql' \
            ':(exclude,top).githooks' ':(exclude,top)scripts/install-hooks.sh' > "$diff_file" || diff_status=$?
          if [ "$diff_status" -ne 0 ]; then
            echo "✗ git diff failed (exit $diff_status)" >&2
            exit "$diff_status"
          fi
          awk '
            /^diff --git / { in_hunk = 0; next }
            /^@@ / { in_hunk = 1; next }
            in_hunk && /^\+/ { print substr($0, 2) }
          ' "$diff_file" > "$added_file"
          pattern='(eslint-disable|oxlint-disable|@ts-ignore|@ts-expect-error|@ts-nocheck|# *(ruff: *)?noqa|# *type: *ignore|# *pylint: *disable|@SuppressWarnings)'
          if [ -s "$added_file" ]; then
            set +e
            hits="$(grep -E -- "$pattern" "$added_file")"
            status=$?
            set -e
            if [ "$status" -eq 0 ]; then
              echo "✗ PR adds new suppressions; see .githooks/pre-commit" >&2
              printf '%s\n' "$hits" >&2
              exit 1
            elif [ "$status" -gt 1 ]; then
              echo "✗ suppression scanner failed (exit $status)" >&2
              exit "$status"
            fi
          fi
          echo "✓ no new suppressions"
```

Scope the job or step to `pull_request` events (`on: [pull_request]` and `if: github.event_name == 'pull_request'`) and pass `MERGE_SHA`, `BASE_SHA`, and `HEAD_SHA` through `env:` instead of interpolating `${{ ... }}` into `run:` shell source. Verifying the checked-out commit identity before diffing stops a prior step from substituting `HEAD` (including another merge commit sharing second parent `"$HEAD_SHA"`) and checks base lineage on an advancing base branch. In merge-ref mode (`HEAD` resolves to `"$MERGE_SHA"`, `"${MERGE_SHA}^2"` equals `"$HEAD_SHA"`, and `"$BASE_SHA"` is an ancestor of `base_parent` resolved from `"${MERGE_SHA}^1"`), diffing `"${base_parent}..${MERGE_SHA}"` uses those verified immutable commit SHAs instead of re-resolving symbolic `HEAD` or `HEAD^1`, isolating the PR's added lines against the merge commit's **base-side first parent**, not the graph merge base. In direct PR-head mode (`HEAD` resolves to `"$HEAD_SHA"`), ensuring `"$BASE_SHA"` is present with full history (`fetch-depth: 0`) and diffing `"${BASE_SHA}...${HEAD_SHA}"` compares against the graph merge base of `"$BASE_SHA"` and `"$HEAD_SHA"`.

GitLab CI / Circle CI / Bitbucket equivalents follow the same shape: scope the check to merge/pull-request events, pass base and head SHAs through environment variables, verify the checked-out commit identity before running `git diff --no-ext-diff --no-textconv --no-color --unified=0 -M --diff-filter=AMRT` on immutable commit SHAs, extract added lines with a hunk-aware `@@` parser (resetting on `^diff --git `), and distinguish match (`exit 0`, fail), clean no-match (`exit 1`, pass), and scanner or git failure (`exit >= 2`, fail).

## Tuning

- **Exclude vendored / generated paths** by adding `:(exclude)` pathspecs to the `git diff` command in both the local hook and CI mirror. Typical excludes: `':(exclude)vendor/**'`, `':(exclude)node_modules/**'`, `':(exclude)dist/**'`, `':(exclude)build/**'`, `':(exclude)*_generated.ts'`.
- **Add new suppression patterns** to `SUPPRESSION_PATTERNS` (and to the CI mirror regex) as your toolchain grows: `#!?\[(allow|expect)\(` (Rust/clippy attributes), `//nolint`, `# *shellcheck disable=`.
- **Allow specific files** to suppress (e.g., third-party type shims, codegen output) by adding an explicit `':(exclude,top)<path>'` pathspec to `git diff`.

## Limitations

- The diff-based scanner only flags NEW suppressions. Pre-existing suppressions in legacy code remain untouched (by design — you don't want CI to fail on unchanged code).
- It can't detect project-level rule-disabling in config files (`eslint.config.js` — or legacy `.eslintrc.*` — `tsconfig.json`, `pyproject.toml`, `Cargo.toml [lints]`). For those, add a separate config-file audit step (manual review on `eslint.config.js`/`.eslintrc.*` and `tsconfig.json` diffs in PR review).
- `--no-verify` bypasses client-side hooks. The CI mirror exists for this reason.
- The hook runs one whole-staged-diff scan (`git diff --cached --no-ext-diff --no-textconv --no-color --unified=0 -M --diff-filter=AMRT -- ...`) into a temporary file and checks `git diff`'s exit code explicitly, so corrupt-index or diff errors fail closed instead of being masked by a pipeline or process substitution. Passing glob and `:(exclude,top)` pathspecs instead of per-file path arguments covers filenames starting with pathspec-magic characters (such as `:top.ts`), passes pure renames (`R100`, which emit no `@@` hunks) of files carrying legacy suppressions, catches new suppressions added during an edited rename (`R095`), and catches tracked symlink-to-regular-file type transitions (`T`) introducing suppressions. `--no-ext-diff --no-textconv --no-color` stops user Git diff and color config from altering machine-readable output. The hunk-aware `@@` parser ignores `+++ ` file headers before a hunk while preserving added code lines starting with `++ ` (such as `++ n; // eslint-disable-line`). The hook never tests `[ -f "$f" ]` on the working tree: `git diff --cached` scans the staged index diff directly, catching staged suppressions even if the working-tree file was edited or deleted unstaged. If your repository forbids all suppressions across whole staged files rather than added lines only, list staged paths with `git diff --cached --name-only -z --diff-filter=AMRT`, pipe `git show ":$f"` into the scanner, and propagate both `git show` and scanner (`exit >= 2`) errors.

## See also

- `per-tool-catalog.md` — the per-tool syntax catalog. When a suppression IS justified (rare), the catalog has the right syntax + scope rules per tool.
