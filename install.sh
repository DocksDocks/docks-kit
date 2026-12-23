#!/bin/bash
# install.sh — global docks-kit install.
# Recommended invocation (download-then-run, never `curl | bash`):
#   tmp="$(mktemp)" && curl -fsSL https://raw.githubusercontent.com/DocksDocks/docks-kit/main/install.sh -o "$tmp" && bash "$tmp"; rc=$?; rm -f "$tmp"; (exit "$rc")
# Installs Bun when absent, then `bun add -g --no-cache docks-kit@latest` and links the
# CLI + bun into ~/.local/bin (the dir reliably on non-interactive PATHs).
set -euo pipefail

# BEGIN GENERATED BUN PIN
BUN_PIN="1.5.0"
# END GENERATED BUN PIN

# BEGIN GENERATED BUN FLOOR
BUN_FLOOR="1.5.0"
# END GENERATED BUN FLOOR

log()  { printf '\033[1;32m[ok]\033[0m %s\n'   "$1" >&2; }
warn() { printf '\033[1;33m[warn]\033[0m %s\n' "$1" >&2; }
err()  { printf '\033[1;31m[err]\033[0m %s\n'  "$1" >&2; }

find_bun() {
  local c
  BUN=""
  c="$(type -P bun 2>/dev/null || true)"
  [[ -n "$c" ]] && { BUN="$c"; return 0; }
  for c in "${BUN_INSTALL:-$HOME/.bun}/bin/bun" "$HOME/.bun/bin/bun" "$HOME/.local/bin/bun"; do
    [[ -x "$c" ]] && { BUN="$c"; return 0; }
  done
  return 1
}

bun_version_at_least() {
  local installed="${1%%[-+]*}"
  local required="${2%%[-+]*}"
  local installed_major installed_minor installed_patch
  local required_major required_minor required_patch

  if [[ "$installed" =~ ^([0-9]{1,9})\.([0-9]{1,9})\.([0-9]{1,9})$ ]]; then
    installed_major="${BASH_REMATCH[1]}"
    installed_minor="${BASH_REMATCH[2]}"
    installed_patch="${BASH_REMATCH[3]}"
  else
    return 2
  fi
  if [[ "$required" =~ ^([0-9]{1,9})\.([0-9]{1,9})\.([0-9]{1,9})$ ]]; then
    required_major="${BASH_REMATCH[1]}"
    required_minor="${BASH_REMATCH[2]}"
    required_patch="${BASH_REMATCH[3]}"
  else
    return 2
  fi

  if (( 10#$installed_major > 10#$required_major )); then return 0; fi
  if (( 10#$installed_major < 10#$required_major )); then return 1; fi
  if (( 10#$installed_minor > 10#$required_minor )); then return 0; fi
  if (( 10#$installed_minor < 10#$required_minor )); then return 1; fi
  if (( 10#$installed_patch >= 10#$required_patch )); then return 0; fi
  return 1
}

link_if_distinct() {
  local source="$1"
  local destination="$2"
  if [[ "$source" -ef "$destination" ]]; then
    return 0
  fi
  ln -sf "$source" "$destination"
}

path_has_entry() {
  local entry="$1"
  [[ ":${PATH:-}:" == *":${entry}:"* ]]
}

# Stop before any download: the package installs on every host, but the
# engine refuses a host outside the matrix at the first sync.
HOST="$(uname -sm)"
HOST="${HOST/ /-}"
# BEGIN GENERATED HOSTS
case "$HOST" in
  Linux-x86_64|Linux-aarch64|Darwin-arm64) ;;
  *)
    err "unsupported host $HOST; docks-kit supports Linux on x64 and arm64, macOS on arm64, and Windows on x64."
    exit 1
    ;;
esac
# END GENERATED HOSTS

if [[ -n "${BUN_INSTALL:-}" && "$BUN_INSTALL" != /* ]]; then
  if [[ -d "$BUN_INSTALL" ]]; then
    if ! bun_install_abs="$(CDPATH= cd -- "$BUN_INSTALL" && pwd)"; then
      err "Could not resolve BUN_INSTALL directory '$BUN_INSTALL'."
      exit 1
    fi
  else
    bun_install_abs="${PWD%/}/${BUN_INSTALL#./}"
  fi
  export BUN_INSTALL="$bun_install_abs"
fi

if ! find_bun; then
  command -v curl >/dev/null 2>&1 || { err "curl is required to bootstrap Bun. Install Bun manually: https://bun.sh"; exit 1; }
  warn "Bun not found — installing (download-then-run)..."
  tmp_installer=""
  tmp_log=""
  cleanup_bootstrap() {
    if [[ -n "$tmp_installer" ]]; then rm -f "$tmp_installer"; fi
    if [[ -n "$tmp_log" ]]; then rm -f "$tmp_log"; fi
  }
  trap cleanup_bootstrap EXIT
  trap 'exit 129' HUP
  trap 'exit 130' INT
  trap 'exit 143' TERM
  if ! tmp_installer="$(mktemp)"; then
    err "Could not create a temporary file for the Bun installer."
    exit 1
  fi
  if ! tmp_log="$(mktemp)"; then
    err "Could not create a temporary file for the Bun installer log."
    exit 1
  fi
  curl -fsSL https://bun.sh/install -o "$tmp_installer" 2>"$tmp_log" && bash "$tmp_installer" "bun-v$BUN_PIN" >/dev/null 2>>"$tmp_log" || true
  if ! find_bun; then
    if [[ -s "$tmp_log" ]]; then
      while IFS= read -r line || [[ -n "$line" ]]; do
        printf '%s\n' "$line" >&2
      done < "$tmp_log"
    fi
    err "Bun install failed. Install manually: https://bun.sh"
    exit 1
  fi
  cleanup_bootstrap
  tmp_installer=""
  tmp_log=""
  trap - EXIT HUP INT TERM
  BUN_VERSION="$("$BUN" --version 2>/dev/null || true)"
  BUN_VERSION="${BUN_VERSION%$'\r'}"
  log "Bun installed (${BUN_VERSION:-version unknown})"
else
  BUN_VERSION="$("$BUN" --version 2>/dev/null || true)"
  BUN_VERSION="${BUN_VERSION%$'\r'}"
fi

bun_version_status=0
bun_version_at_least "$BUN_VERSION" "$BUN_FLOOR" || bun_version_status=$?
if [[ "$bun_version_status" -eq 1 ]]; then
  err "Bun $BUN_VERSION is below the required floor $BUN_FLOOR. If bun is not on PATH, add its directory first. Run: bun upgrade"
  exit 1
fi

log "Installing docks-kit via bun..."
"$BUN" add -g --no-cache docks-kit@latest

if ! gbin="$("$BUN" pm -g bin 2>/dev/null)"; then
  err "Bun could not report its global binary directory."
  exit 1
fi
if [[ -z "$gbin" || ! -x "$gbin/docks-kit" ]]; then
  err "The installed docks-kit binary was not found under '${gbin:-<unknown>}'."
  exit 1
fi
if [[ "$BUN" != /* ]]; then
  if ! bun_parent="$(CDPATH= cd -- "$(dirname -- "$BUN")" && pwd)"; then
    err "Could not resolve the directory of Bun executable '$BUN'."
    exit 1
  fi
  BUN="${bun_parent%/}/$(basename -- "$BUN")"
fi
bun_dir="${BUN%/*}"
[[ -n "$bun_dir" ]] || bun_dir="/"
kit_probe_err=""
if ! kit_probe_err="$(PATH="$bun_dir${PATH:+:$PATH}" "$gbin/docks-kit" --version 2>&1 >/dev/null)"; then
  if [[ -n "$kit_probe_err" ]]; then
    printf '%s\n' "$kit_probe_err" >&2
  fi
  err "The installed docks-kit command '$gbin/docks-kit' did not run."
  exit 1
fi

mkdir -p "$HOME/.local/bin"
link_if_distinct "$BUN" "$HOME/.local/bin/bun"
link_if_distinct "$gbin/docks-kit" "$HOME/.local/bin/docks-kit"
log "docks-kit installed (linked into ~/.local/bin)"

resolved_kit="$(type -P docks-kit 2>/dev/null || true)"
shadow_kit=""
if [[ -n "$resolved_kit" && ! "$resolved_kit" -ef "$HOME/.local/bin/docks-kit" && ! "$resolved_kit" -ef "$gbin/docks-kit" ]]; then
  shadow_kit="$resolved_kit"
fi

local_bin_on_path=0
if path_has_entry "$HOME/.local/bin"; then
  local_bin_on_path=1
else
  warn "Add ~/.local/bin to PATH before running docks-kit:"
  printf 'export PATH="%s/.local/bin:$PATH"\n' "$HOME" >&2
fi

if [[ -n "$shadow_kit" ]]; then
  warn "The docks-kit command on PATH runs '$shadow_kit' instead of '$HOME/.local/bin/docks-kit'."
  warn "Remove that file or put ~/.local/bin earlier on PATH, then run docks-kit sync:"
  printf 'rm -f %q\n' "$shadow_kit" >&2
  exit 1
fi

if [[ "$local_bin_on_path" -eq 1 ]]; then
  log "docks-kit ready"
  log "Next: docks-kit sync   (or docks-kit docs overview)"
fi
