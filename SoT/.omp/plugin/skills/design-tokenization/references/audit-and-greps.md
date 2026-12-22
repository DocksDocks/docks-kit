# Audit Greps + Optional Staged Check

## Contents

- [The Four Audit Greps](#the-four-audit-greps)
- [Optional Staged Check: Pre-commit Hook](#optional-staged-check-pre-commit-hook)
- [CI Variant (GitHub Actions)](#ci-variant-github-actions)

Universal heuristic grep set used by the audit phase. All options come before path arguments (`-- src/`) so every command works under `POSIXLY_CORRECT=1`, all patterns use portable POSIX extended regular expression boundaries (`([^a-zA-Z0-9_]|$)` instead of GNU-only `\b`), and every command propagates scanner errors (`exit >= 2`) instead of masking them behind a pipe.

Keep text-based regex heuristics **audit-only** where regexes cannot reliably parse source syntax: grep 1 (hex literals, which cannot reliably distinguish CSS ID selectors like `#abc` or SVG `url(#abc)` / `href="#abc"` without a parser), grep 3 (alpha tints), and grep 4 (unpaired backgrounds). For a hard hex gate, use a parser-backed linter such as Stylelint `color-no-hex` or an ESLint/Oxlint AST rule. Only grep 2 (generic Tailwind palette utilities) is included in the optional staged pre-commit check below.

## The Four Audit Greps

Run from the project root before proposing token names. Collect `file:line` evidence per category and review every hit against context.

### 1. Hex literals in app code (audit-only heuristic)

```bash
raw="$(grep -rEn \
  --include='*.tsx' --include='*.ts' --include='*.jsx' --include='*.js' \
  --include='*.vue' --include='*.svelte' --include='*.css' \
  --exclude='index.css' --exclude='globals.css' \
  -e '(^|[^a-zA-Z0-9_/])#([0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})([^a-zA-Z0-9_]|$)' \
  -- src/)" || { s=$?; [ "$s" -eq 1 ] || exit "$s"; }
[ -n "$raw" ] && printf '%s\n' "$raw" | awk '
  {
    orig = $0
    sub(/^[^:]+:[0-9]+:/, "", $0)
    gsub(/\/\*[^*]*\*\//, "", $0)
    sub(/^[[:space:]]*\*([[:space:]]|$).*/, "", $0)
    gsub(/[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, "", $0)
    sub(/\/\/.*/, "", $0)
    if ($0 ~ /(^|[^a-zA-Z0-9_\/])#([0-9a-fA-F][0-9a-fA-F][0-9a-fA-F]([0-9a-fA-F]([0-9a-fA-F][0-9a-fA-F]([0-9a-fA-F][0-9a-fA-F])?)?)?)([^a-zA-Z0-9_]|$)/) {
      print orig
    }
  }'
```

Audit-only heuristic for 3, 4, 6, or 8 digit CSS hex colors outside the canonical stylesheet. Stripping single-line `//`, doc-comment `*`, and inline `/* ... */` comments avoids false positives on issue references such as `// Fixes #123`. Keep this grep audit-only rather than a blocking hook: regexes cannot reliably parse CSS ID selectors (`#abc`), SVG `url(#abc)` / `href="#abc"` references, or multi-line block comments.

### 2. Generic palette utilities used for semantic roles (heuristic)

```bash
grep -rEn \
  --include='*.tsx' --include='*.ts' --include='*.jsx' --include='*.js' \
  --include='*.vue' --include='*.svelte' \
  -e '(^|[^a-zA-Z0-9_-])(bg|text|border)-(red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|gray|slate|zinc|neutral|stone)-(50|[1-9]00|950)([^a-zA-Z0-9_-]|$)' \
  -- src/ || { s=$?; [ "$s" -eq 1 ] || exit "$s"; }
```

Review each hit to classify it as semantic (`primary` / `destructive` / `success`), brand (`whatsapp` / `stripe`), or an intentional non-UI string.

### 3. Alpha-modifier soft tints (audit-only heuristic)

```bash
raw="$(grep -rEn \
  --include='*.tsx' --include='*.ts' --include='*.jsx' --include='*.js' \
  -e '(^|[^a-zA-Z0-9_-])(bg|text|border)-[a-z][a-z0-9-]*/[0-9]{1,3}([^a-zA-Z0-9_]|$)' \
  -- src/)" || { s=$?; [ "$s" -eq 1 ] || exit "$s"; }
[ -n "$raw" ] && printf '%s\n' "$raw" | awk '
  {
    orig = $0
    sub(/^[^:]+:[0-9]+:/, "", $0)
    gsub(/(^|[^a-zA-Z0-9_-])text-(xs|sm|base|lg|xl|[2-9]xl)\/[0-9a-zA-Z._-]+/, " ", $0)
    if ($0 ~ /(^|[^a-zA-Z0-9_-])(bg|text|border)-[a-z][a-z0-9-]*\/[0-9][0-9]?[0-9]?([^a-zA-Z0-9_]|$)/) {
      print orig
    }
  }'
```

Matches arbitrary integer opacities (`/[0-9]{1,3}`) on `bg-*`, `text-*`, and `border-*` utilities. Strips Tailwind typography scale shorthands (such as `text-sm/6`) token-by-token instead of dropping whole lines, so a line containing `text-sm/6 bg-destructive/15` still surfaces `bg-destructive/15`. Hover/active states on the same base token (for example `hover:bg-primary/90`) are exempt on review; convert soft tints to the X-tint triple.

### 4. Unpaired backgrounds (audit-only heuristic)

```bash
raw="$(grep -rEn \
  --include='*.tsx' --include='*.ts' --include='*.jsx' --include='*.js' \
  -e '(^|[^a-zA-Z0-9_-])bg-(primary|secondary|destructive|success|warning|muted)([[:space:]"'"'"'/]|$)' \
  -- src/)" || { s=$?; [ "$s" -eq 1 ] || exit "$s"; }
if [ -n "$raw" ]; then
  printf '%s\n' "$raw" | grep -vE -e 'text-(on-|.*-foreground)' || { s=$?; [ "$s" -eq 1 ] || exit "$s"; }
fi
```

Audit-only heuristic: manually verify. Trailing boundary avoids false hits on `-tint` or `-foreground` tokens. False positives: decorative bars, dividers, progress fills (no text on top).

## Optional Staged Check: Pre-commit Hook

Save the script as `.githooks/pre-commit-tokens`. Git runs only hooks with standard names, so call it from `.githooks/pre-commit` before `exit 0` and propagate its exit status (never use `exec`, which replaces the shell and skips any remaining checks in an existing hook).

**Warning about `core.hooksPath`:** check `git config --get core.hooksPath` before configuring `.githooks`. Running `git config core.hooksPath .githooks` overwrites any existing custom hooks directory (Husky `.husky`, Lefthook, pre-commit, or a global hook path) and silently disables existing repository hooks. If the repo already has a hook manager or custom `core.hooksPath`, call `.githooks/pre-commit-tokens || exit $?` from that existing pre-commit hook instead. Never modify `core.hooksPath` from an agent session (`rule://git-safety`): provide the install command for the maintainer to run.

```bash
# Maintainer setup (only when no existing hook manager or custom core.hooksPath is configured)
git config core.hooksPath .githooks
# Create .githooks/pre-commit if it does not exist yet:
printf '#!/usr/bin/env bash\nset -euo pipefail\n.githooks/pre-commit-tokens\n' > .githooks/pre-commit
# If .githooks/pre-commit already exists, add this line before its final `exit 0` instead of using `exec`:
#   .githooks/pre-commit-tokens || exit $?
chmod +x .githooks/pre-commit .githooks/pre-commit-tokens
```

Mirror as a CI job: client hooks can be bypassed with `--no-verify`.

This script scans **staged index blobs** via `git show ":$f"` (never working-tree files) for generic Tailwind palette utilities (grep 2). Hex checks stay audit-only so valid CSS IDs and `url(#abc)` references are not falsely rejected; use Stylelint `color-no-hex` or an AST-aware lint rule if you want a blocking hex gate.

```bash
#!/usr/bin/env bash
# Optional pre-commit check: block generic Tailwind palette classes in staged src/ blobs.
set -euo pipefail
REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"

PALETTE_PATTERN='(^|[^a-zA-Z0-9_-])(bg|text|border)-(red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|gray|slate|zinc|neutral|stone)-(50|[1-9]00|950)([^a-zA-Z0-9_-]|$)'

staged_list="$(mktemp)"
trap 'rm -f "$staged_list"' EXIT
git diff --cached --name-only -z --diff-filter=ACMR -- src/ > "$staged_list"

violations=0
while IFS= read -r -d '' f; do
  case "$f" in
    *.tsx|*.ts|*.jsx|*.js|*.vue|*.svelte) ;;
    *) continue ;;
  esac
  blob="$(git show ":$f")"
  set +e
  hits="$(printf '%s\n' "$blob" | grep -En -e "$PALETTE_PATTERN")"
  status=$?
  set -e
  if [ "$status" -eq 0 ]; then
    echo "✗ Generic palette used for semantic role: $f" >&2
    printf '%s\n' "$hits" | sed 's/^/    /' >&2
    violations=$((violations + 1))
  elif [ "$status" -gt 1 ]; then
    echo "✗ scanner failed (exit $status) on $f" >&2
    exit "$status"
  fi
done < "$staged_list"

[ "$violations" -gt 0 ] && exit 1
exit 0
```

## CI Variant (GitHub Actions)

```yaml
- name: Token discipline (generic palette utilities)
  run: |
    set -euo pipefail
    pattern='(^|[^a-zA-Z0-9_-])(bg|text|border)-(red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|gray|slate|zinc|neutral|stone)-(50|[1-9]00|950)([^a-zA-Z0-9_-]|$)'
    set +e
    hits="$(grep -rEn \
      --include='*.tsx' --include='*.ts' --include='*.jsx' --include='*.js' \
      --include='*.vue' --include='*.svelte' \
      -e "$pattern" -- src/)"
    status=$?
    set -e
    if [ "$status" -eq 0 ]; then
      echo "✗ Generic palette used for semantic role" >&2
      printf '%s\n' "$hits" >&2
      exit 1
    elif [ "$status" -gt 1 ]; then
      echo "✗ scanner failed (exit $status)" >&2
      exit "$status"
    fi
```

Scope this check to changed lines against the base branch if a project has legacy code that pre-dates the migration, and pair it with a parser-backed linter (Stylelint `color-no-hex` or an ESLint/Oxlint AST rule) to enforce hex-free code without rejecting `url(#abc)` or CSS ID selectors.
