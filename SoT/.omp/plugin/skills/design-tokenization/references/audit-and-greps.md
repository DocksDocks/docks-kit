# Audit Greps + Pre-merge Lock Script

## Contents

- [The Four Audit Greps](#the-four-audit-greps)
- [Lock Script: Pre-commit Hook](#lock-script-pre-commit-hook)
- [CI Variant (GitHub Actions)](#ci-variant-github-actions)

Universal grep set used by the audit phase. Greps 1 and 2 are locked into the project's pre-commit / CI as the enforcement gate. Greps 3 and 4 have exemptions and false positives that need a human, so they stay audit-only.

## The Four Audit Greps

Run from the project root before proposing token names. Collect file:line evidence per category.

### 1. Hex literals in app code

```bash
grep -rEn '(^|[^a-zA-Z0-9_/])#([0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b' src/ \
  --include='*.tsx' --include='*.ts' --include='*.jsx' --include='*.js' \
  --include='*.vue' --include='*.svelte' --include='*.css' \
  --exclude='index.css' --exclude='globals.css'
```

Matches only valid 3, 4, 6, or 8 digit CSS hex colors (skipping 5/7 digit strings, issue numbers, and URL path fragments) and excludes the canonical stylesheet. Every match is a violation.

### 2. Generic palette utilities used for semantic roles

```bash
grep -rEn '(^|[^a-zA-Z0-9_-])(bg|text|border)-(red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|gray|slate|zinc|neutral|stone)-(50|[1-9]00|950)\b' src/ \
  --include='*.tsx' --include='*.ts' --include='*.jsx' --include='*.js' \
  --include='*.vue' --include='*.svelte'
```

Every match needs reclassification: is it semantic (`primary` / `destructive` / `success`) or brand (`whatsapp` / `stripe`)?

### 3. Alpha-modifier soft tints

```bash
grep -rEn '(^|[^a-zA-Z0-9_-])(bg|text|border)-[a-z-]+/(5|[1-9]0|[1-9]5)\b' src/ \
  --include='*.tsx' --include='*.ts' --include='*.jsx' --include='*.js' \
  | grep -vE '(^|[^a-zA-Z0-9_-])text-(xs|sm|base|lg|xl|[2-9]xl)/'
```

Excludes Tailwind font-size/line-height shorthands such as `text-sm/6`. Hover/active states on the same base token are exempt (for example `hover:bg-primary/90`). Everything else is a soft-tint violation: convert to the X-tint triple.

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
# Block hex/palette drift in app code on commit
set -euo pipefail
REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"

violations=0
check() {
  local label="$1"
  shift
  local hits
  hits="$("$@" || true)"
  if [ -n "$hits" ]; then
    echo "✗ $label" >&2
    echo "$hits" | sed 's/^/    /' >&2
    violations=$((violations + 1))
  fi
}

# Patterns match audit greps 1 and 2 above; pass command args directly without eval.
check "Hex literal in app code" \
  grep -rEn '(^|[^a-zA-Z0-9_/])#([0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b' src/ \
    --include='*.tsx' --include='*.ts' --include='*.jsx' --include='*.js' \
    --include='*.vue' --include='*.svelte' --include='*.css' \
    --exclude='index.css' --exclude='globals.css'

check "Generic palette used for semantic role" \
  grep -rEn '(^|[^a-zA-Z0-9_-])(bg|text|border)-(red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|gray|slate|zinc|neutral|stone)-(50|[1-9]00|950)\b' src/ \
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
