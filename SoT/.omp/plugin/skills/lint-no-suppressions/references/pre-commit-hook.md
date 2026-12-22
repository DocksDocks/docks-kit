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

staged_list="$(mktemp)"
trap 'rm -f "$staged_list"' EXIT
git --literal-pathspecs diff --cached --no-color --name-only -z -M --diff-filter=AM > "$staged_list"

SCAN=()
while IFS= read -r -d '' f; do
  # Exclude hook tooling itself: it legitimately names the patterns it blocks
  case "$f" in .githooks/*|scripts/install-hooks.sh) continue ;; esac
  case "$f" in
    *.ts|*.tsx|*.js|*.jsx|*.mjs|*.cjs|*.py|*.java|*.kt|*.sh|*.sql|*.go|*.rs)
      SCAN+=("$f") ;;
  esac
done < "$staged_list"

if [ "${#SCAN[@]}" -gt 0 ]; then
  added_lines=""
  for f in "${SCAN[@]}"; do
    diff_output="$(git --literal-pathspecs diff --cached --no-ext-diff --no-textconv --no-color --unified=0 -M --diff-filter=AM -- "$f")"
    file_added="$(printf '%s\n' "$diff_output" | awk '
      /^diff --git / { in_hunk = 0; next }
      /^@@ / { in_hunk = 1; next }
      in_hunk && /^\+/ { print substr($0, 2) }
    ')"
    if [ -n "$file_added" ]; then
      added_lines="${added_lines}${added_lines:+$'\n'}${file_added}"
    fi
  done
  violations=0
  if [ -n "$added_lines" ]; then
    for pattern in "${SUPPRESSION_PATTERNS[@]}"; do
      set +e
      hits="$(printf '%s\n' "$added_lines" | grep -E -- "$pattern")"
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
fi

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
          fetch-depth: 2 # exposes HEAD^1 and HEAD^2 on merge-ref checkouts; use 0 for PR-head checkouts

      - name: Block new suppressions
        if: github.event_name == 'pull_request'
        env:
          BASE_SHA: ${{ github.event.pull_request.base.sha }}
          HEAD_SHA: ${{ github.event.pull_request.head.sha }}
        run: |
          set -euo pipefail
          if [ -z "${BASE_SHA:-}" ] || [ -z "${HEAD_SHA:-}" ]; then
            echo "✗ BASE_SHA and HEAD_SHA require a pull_request event" >&2
            exit 2
          fi

          head_commit="$(git rev-parse HEAD)"
          second_parent="$(git rev-parse --verify --quiet HEAD^2 || true)"
          if [ "$second_parent" = "$HEAD_SHA" ]; then
            git rev-parse --verify --quiet HEAD^1 >/dev/null
            diff_range="HEAD^1..HEAD"
          elif [ "$head_commit" = "$HEAD_SHA" ]; then
            git fetch --no-tags origin "$BASE_SHA"
            diff_range="$BASE_SHA...$HEAD_SHA"
          else
            echo "✗ unexpected checkout: HEAD ($head_commit) does not match PR head ($HEAD_SHA) or its merge ref" >&2
            exit 2
          fi

          diff_output="$(git diff --no-ext-diff --no-textconv --no-color --unified=0 -M "$diff_range" -- \
            '*.ts' '*.tsx' '*.js' '*.jsx' '*.mjs' '*.cjs' '*.py' '*.go' '*.rs' '*.kt' '*.java' '*.sh' '*.sql')"
          added_lines="$(printf '%s\n' "$diff_output" | awk '
            /^diff --git / { in_hunk = 0; next }
            /^@@ / { in_hunk = 1; next }
            in_hunk && /^\+/ { print substr($0, 2) }
          ')"
          pattern='(eslint-disable|oxlint-disable|@ts-ignore|@ts-expect-error|@ts-nocheck|# *(ruff: *)?noqa|# *type: *ignore|# *pylint: *disable|@SuppressWarnings)'
          if [ -n "$added_lines" ]; then
            set +e
            hits="$(printf '%s\n' "$added_lines" | grep -E -- "$pattern")"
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

Scope the job or step to `pull_request` events (`on: [pull_request]` and `if: github.event_name == 'pull_request'`) and pass `BASE_SHA` and `HEAD_SHA` through `env:` instead of interpolating `${{ ... }}` into `run:` shell source. Verifying the checked-out commit identity before diffing catches both a stale `BASE_SHA` on an advancing base branch and a prior step that changed `HEAD`: on a PR merge-ref checkout (`HEAD^2` equals `"$HEAD_SHA"`), diffing `HEAD^1..HEAD` isolates the PR's added lines against the exact merge base; on a PR-head checkout (`HEAD` equals `"$HEAD_SHA"`), fetching `"$BASE_SHA"` with full history (`fetch-depth: 0`) and diffing `"$BASE_SHA...$HEAD_SHA"` compares against the merge base.

GitLab CI / Circle CI / Bitbucket equivalents follow the same shape: scope the check to merge/pull-request events, pass base and head SHAs through environment variables, verify the checked-out commit identity before running `git diff --no-ext-diff --no-textconv --no-color --unified=0 -M`, extract added lines with a hunk-aware `@@` parser (resetting on `^diff --git `), and distinguish match (`exit 0`, fail), clean no-match (`exit 1`, pass), and scanner or git failure (`exit >= 2`, fail).

## Tuning

- **Exclude vendored / generated paths** by adding them to the `case "$f" in` filter at the top. Typical excludes: `*/vendor/*`, `*/node_modules/*`, `*/dist/*`, `*/build/*`, `*_generated.ts`.
- **Add new suppression patterns** to `SUPPRESSION_PATTERNS` (and to the CI mirror regex) as your toolchain grows: `#!?\[(allow|expect)\(` (Rust/clippy attributes), `//nolint`, `# *shellcheck disable=`.
- **Allow specific files** to suppress (e.g., third-party type shims, codegen output) by adding an explicit `case "$f"` clause that `continue`s past them.

## Limitations

- The diff-based scanner only flags NEW suppressions. Pre-existing suppressions in legacy code remain untouched (by design — you don't want CI to fail on unchanged code).
- It can't detect project-level rule-disabling in config files (`eslint.config.js` — or legacy `.eslintrc.*` — `tsconfig.json`, `pyproject.toml`, `Cargo.toml [lints]`). For those, add a separate config-file audit step (manual review on `eslint.config.js`/`.eslintrc.*` and `tsconfig.json` diffs in PR review).
- `--no-verify` bypasses client-side hooks. The CI mirror exists for this reason.
- The hook writes NUL-delimited staged paths (`git --literal-pathspecs diff --cached --no-color --name-only -z -M --diff-filter=AM`) to a temporary file before reading them into `SCAN+=("$f")`, so `git diff --cached` errors (for example a corrupt index) propagate instead of being masked by process substitution. Passing `--literal-pathspecs` keeps paths with pathspec-magic prefixes (such as `:top.ts`) literal, `-M --diff-filter=AM` skips pure renames of files that carry legacy suppressions (note that rename-with-edits entries with status `R` are also excluded locally and caught by the CI `-M` diff), and `--no-ext-diff --no-textconv --no-color` stops user Git diff and color config from altering machine-readable output. The hunk-aware `@@` parser ignores `+++ ` file headers before a hunk while preserving added code lines starting with `++ ` (such as `++ n; // eslint-disable-line`). The hook never tests `[ -f "$f" ]` on the working tree: `git diff --cached` scans the staged index diff directly, catching staged suppressions even if the working-tree file was edited or deleted unstaged. If your repository forbids all suppressions across whole staged files rather than added lines only, pipe `git show ":$f"` into the scanner and propagate both `git show` and scanner (`exit >= 2`) errors.

## See also

- `per-tool-catalog.md` — the per-tool syntax catalog. When a suppression IS justified (rare), the catalog has the right syntax + scope rules per tool.
