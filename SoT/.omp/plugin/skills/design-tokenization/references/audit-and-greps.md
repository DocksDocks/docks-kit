# Audit Greps + Pre-merge Lock Script

## Contents

- [The Four Audit Greps](#the-four-audit-greps)
- [Lock Script: Pre-commit Hook](#lock-script-pre-commit-hook)
- [CI Variant (GitHub Actions)](#ci-variant-github-actions)

Universal heuristic grep set used by the audit phase. Greps 1 and 2 can be wired into pre-commit or CI as an enforcement gate (with manual review or path allowlists for known false positives). Greps 3 and 4 have broader exemptions and stay audit-only. All patterns use portable POSIX extended regular expression boundaries (`([^a-zA-Z0-9_]|$)` instead of GNU-only `\b`), and the lock script distinguishes scanner errors (`exit >= 2`) from clean no-match (`exit 1`).

## The Four Audit Greps

Run from the project root before proposing token names. Collect file:line evidence per category and review every hit against context.

### 1. Hex literals in app code (heuristic)

```bash
grep -rEn '(^|[^a-zA-Z0-9_/])#([0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})([^a-zA-Z0-9_]|$)' src/ \
  --include='*.tsx' --include='*.ts' --include='*.jsx' --include='*.js' \
  --include='*.vue' --include='*.svelte' --include='*.css' \
  --exclude='index.css' --exclude='globals.css' \
  | awk '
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

Heuristic for 3, 4, 6, or 8 digit CSS hex colors outside the canonical stylesheet. Stripping single-line `//`, doc-comment `*`, and inline `/* ... */` comments avoids false positives on issue references such as `// Fixes #123`. Caveats: CSS ID selectors (for example `#abc`), SVG `url(#abc)` / `href="#abc"` references, and multi-line block comments can still match and need manual review or scoped allowlisting.

### 2. Generic palette utilities used for semantic roles (heuristic)

```bash
grep -rEn '(^|[^a-zA-Z0-9_-])(bg|text|border)-(red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|gray|slate|zinc|neutral|stone)-(50|[1-9]00|950)([^a-zA-Z0-9_-]|$)' src/ \
  --include='*.tsx' --include='*.ts' --include='*.jsx' --include='*.js' \
  --include='*.vue' --include='*.svelte'
```

Review each hit to classify it as semantic (`primary` / `destructive` / `success`), brand (`whatsapp` / `stripe`), or an intentional non-UI string.

### 3. Alpha-modifier soft tints (heuristic)

```bash
grep -rEn '(^|[^a-zA-Z0-9_-])(bg|text|border)-[a-z][a-z0-9-]*/[0-9]{1,3}([^a-zA-Z0-9_]|$)' src/ \
  --include='*.tsx' --include='*.ts' --include='*.jsx' --include='*.js' \
  | awk '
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

### 4. Unpaired backgrounds (heuristic)

```bash
grep -rEn '(^|[^a-zA-Z0-9_-])bg-(primary|secondary|destructive|success|warning|muted)([[:space:]"'"'"'/]|$)' src/ \
  --include='*.tsx' --include='*.ts' --include='*.jsx' --include='*.js' \
  | grep -vE 'text-(on-|.*-foreground)'
```

Heuristic only: manually verify. Trailing boundary avoids false hits on `-tint` or `-foreground` tokens. False positives: decorative bars, dividers, progress fills (no text on top).

## Lock Script: Pre-commit Hook

Save the script as `.githooks/pre-commit-tokens`. Git runs only hooks with standard names, so call it from `.githooks/pre-commit` (create that file, or add the call line to an existing one).

**Warning about `core.hooksPath`:** check `git config --get core.hooksPath` before configuring `.githooks`. Running `git config core.hooksPath .githooks` overwrites any existing custom hooks directory (Husky `.husky`, Lefthook, pre-commit, or a global hook path) and silently disables existing repository hooks. If the repo already has a hook manager or custom `core.hooksPath`, wire `.githooks/pre-commit-tokens` into that existing pre-commit hook instead. Never modify `core.hooksPath` from an agent session (`rule://git-safety`): provide the install command for the maintainer to run.

```bash
# Maintainer setup (only when no existing hook manager or custom core.hooksPath is configured)
git config core.hooksPath .githooks
printf '#!/usr/bin/env bash\nexec .githooks/pre-commit-tokens\n' > .githooks/pre-commit  # skip if pre-commit exists; add the exec line instead
chmod +x .githooks/pre-commit .githooks/pre-commit-tokens
```

Mirror as a CI job: client hooks can be bypassed with `--no-verify`.

```bash
#!/usr/bin/env bash
# Block hex/palette drift in app code on commit (heuristic gate)
set -euo pipefail
REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"

violations=0
strip_comments_and_recheck_hex() {
  awk '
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
}

check() {
  local label="$1"
  local filter="$2"
  shift 2
  local raw hits status
  set +e
  raw="$("$@")"
  status=$?
  set -e
  if [ "$status" -gt 1 ]; then
    echo "✗ scanner failed (exit $status): $label" >&2
    exit "$status"
  fi
  if [ "$status" -eq 0 ]; then
    if [ "$filter" = "hex" ]; then
      hits="$(printf '%s\n' "$raw" | strip_comments_and_recheck_hex)"
    else
      hits="$raw"
    fi
    if [ -n "$hits" ]; then
      echo "✗ $label" >&2
      echo "$hits" | sed 's/^/    /' >&2
      violations=$((violations + 1))
    fi
  fi
}

# Patterns match audit greps 1 and 2 above; pass command args directly without eval.
check "Hex literal in app code" "hex" \
  grep -rEn '(^|[^a-zA-Z0-9_/])#([0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})([^a-zA-Z0-9_]|$)' src/ \
    --include='*.tsx' --include='*.ts' --include='*.jsx' --include='*.js' \
    --include='*.vue' --include='*.svelte' --include='*.css' \
    --exclude='index.css' --exclude='globals.css'

check "Generic palette used for semantic role" "none" \
  grep -rEn '(^|[^a-zA-Z0-9_-])(bg|text|border)-(red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|gray|slate|zinc|neutral|stone)-(50|[1-9]00|950)([^a-zA-Z0-9_-]|$)' src/ \
    --include='*.tsx' --include='*.ts' --include='*.jsx' --include='*.js' \
    --include='*.vue' --include='*.svelte'

[ "$violations" -gt 0 ] && exit 1
exit 0
```

## CI Variant (GitHub Actions)

```yaml
- name: Token discipline
  run: bash .githooks/pre-commit-tokens
```

Run it on staged-against-main rather than the whole tree if a project has legacy code that pre-dates the migration — keeps the gate scoped to new violations only.
