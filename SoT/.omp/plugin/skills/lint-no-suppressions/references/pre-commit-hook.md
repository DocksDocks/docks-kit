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
git diff --cached --no-color --name-only -z --diff-filter=ACMR > "$staged_list"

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
  diff_output="$(git diff --cached --no-ext-diff --no-textconv --no-color --unified=0 -- "${SCAN[@]}")"
  added_lines="$(printf '%s\n' "$diff_output" | awk '/^\+/ && !/^\+\+\+ /')"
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

GitHub Actions step:

```yaml
- name: Block new suppressions
  env:
    BASE_SHA: ${{ github.event.pull_request.base.sha }}
  run: |
    set -euo pipefail
    git fetch --no-tags --depth=1 origin "$BASE_SHA"
    diff_output="$(git diff --no-ext-diff --no-textconv --no-color --unified=0 "$BASE_SHA" HEAD -- \
      '*.ts' '*.tsx' '*.js' '*.jsx' '*.mjs' '*.cjs' '*.py' '*.go' '*.rs' '*.kt' '*.java' '*.sh' '*.sql')"
    added_lines="$(printf '%s\n' "$diff_output" | awk '/^\+/ && !/^\+\+\+ /')"
    pattern='(eslint-disable|oxlint-disable|@ts-ignore|@ts-expect-error|@ts-nocheck|# *(ruff: *)?noqa|# *type: *ignore|# *pylint: *disable|@SuppressWarnings)'
    if [ -n "$added_lines" ]; then
      set +e
      hits="$(printf '%s\n' "$added_lines" | grep -E -- "$pattern")"
      status=$?
      set -e
      if [ "$status" -eq 0 ]; then
        echo "✗ PR adds new suppressions; see .githooks/pre-commit" >&2
        echo "$hits" >&2
        exit 1
      elif [ "$status" -gt 1 ]; then
        echo "✗ suppression scanner failed (exit $status)" >&2
        exit "$status"
      fi
    fi
    echo "✓ no new suppressions"
```

Pass `${{ github.event.pull_request.base.sha }}` through `env:` instead of interpolating `${{ ... }}` into `run:` shell source. On the default GitHub Actions `pull_request` merge-ref checkout (`refs/pull/<n>/merge`), diffing `"$BASE_SHA"` against `HEAD` scans only the PR's added lines. If your workflow checks out the PR head commit instead of the merge ref, pass `HEAD_SHA: ${{ github.event.pull_request.head.sha }}` via `env:`, fetch enough history to resolve the merge base, and diff `"$BASE_SHA...$HEAD_SHA"`.

GitLab CI / Circle CI / Bitbucket equivalents follow the same shape: pass the base SHA via an environment variable, fetch it, run `git diff --no-ext-diff --no-textconv --no-color --unified=0`, filter added lines (`^\+` excluding `^+++ `), and distinguish match (`exit 0`, fail), clean no-match (`exit 1`, pass), and scanner or git failure (`exit >= 2`, fail).

## Tuning

- **Exclude vendored / generated paths** by adding them to the `case "$f" in` filter at the top. Typical excludes: `*/vendor/*`, `*/node_modules/*`, `*/dist/*`, `*/build/*`, `*_generated.ts`.
- **Add new suppression patterns** to `SUPPRESSION_PATTERNS` (and to the CI mirror regex) as your toolchain grows: `#!?\[(allow|expect)\(` (Rust/clippy attributes), `//nolint`, `# *shellcheck disable=`.
- **Allow specific files** to suppress (e.g., third-party type shims, codegen output) by adding an explicit `case "$f"` clause that `continue`s past them.

## Limitations

- The diff-based scanner only flags NEW suppressions. Pre-existing suppressions in legacy code remain untouched (by design — you don't want CI to fail on unchanged code).
- It can't detect project-level rule-disabling in config files (`eslint.config.js` — or legacy `.eslintrc.*` — `tsconfig.json`, `pyproject.toml`, `Cargo.toml [lints]`). For those, add a separate config-file audit step (manual review on `eslint.config.js`/`.eslintrc.*` and `tsconfig.json` diffs in PR review).
- `--no-verify` bypasses client-side hooks. The CI mirror exists for this reason.
- The hook writes NUL-delimited staged paths (`git diff --cached --no-color --name-only -z`) to a temporary file before reading them into `SCAN+=("$f")`, so `git diff --cached` errors (for example a corrupt index) propagate instead of being masked by process substitution. It passes `--no-ext-diff --no-textconv --no-color` so user Git diff and color config cannot alter machine-readable output, excludes `^+++ ` file headers while keeping added lines starting with `++n`, and never tests `[ -f "$f" ]` on the working tree: `git diff --cached` scans the staged index diff directly, catching staged suppressions even if the working-tree file was edited or deleted unstaged. If your repository forbids all suppressions across whole staged files rather than added lines only, pipe `git show ":$f"` into the scanner and propagate both `git show` and scanner (`exit >= 2`) errors.

## See also

- `per-tool-catalog.md` — the per-tool syntax catalog. When a suppression IS justified (rare), the catalog has the right syntax + scope rules per tool.
