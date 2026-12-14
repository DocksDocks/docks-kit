# Find scattered values: the scan of the code-guardrails skill. Run it with the launch line
# of its SKILL.md, which feeds this file to a new bash on standard input. The arguments are
# git pathspecs. Without a positive pathspec the scan reads the default language list, and
# an exclusion pathspec (`:!dir`, `:^dir`, `:(exclude)dir`) narrows that list; a positive
# pathspec replaces the list.
#
# The launch line runs the scan in a new bash in privileged mode (-p): it reads no startup
# file and no BASH_ENV, takes no function from the environment, and ignores SHELLOPTS and
# BASHOPTS there. The system env (`\command /usr/bin/env`: no alias, function, command
# cache, or command search of the calling shell) starts it without the exported variables
# that change how bash starts and runs (POSIXLY_CORRECT, BASH_COMPAT, BASH_XTRACEFD,
# TMOUT, FUNCNEST, EXECIGNORE) and finds bash on PATH. So the functions, debug hooks,
# variables, and settings of the calling shell do not change what runs inside it. The
# backslash keeps an alias named `command` from replacing that word; this needs the
# `command` builtin, so a function named `command` or `enable -n command` still changes
# that line. A debug hook of the calling shell still runs before that one line, as it
# runs before any command.

# The commands of the scan get only these environment variables: PATH, HOME, TMPDIR,
# XDG_CONFIG_HOME (Git reads its user config from HOME and XDG_CONFIG_HOME), LANG,
# LC_*, and GIT_*. `env -0` lists every entry of the real environment, also the
# function entries that bash did not take, and `run` removes each other entry by name
# with `env -u`, so no value goes into a command line. An empty record after the list
# shows that `env -0` succeeded. The reader uses the C locale, so a byte that starts a
# multibyte character cannot hide the NUL after it.
drop=() listed=
while LC_ALL=C IFS= read -r -d '' entry; do
  if [ -z "$entry" ]; then listed=yes; break; fi
  case ${entry%%=*} in
    '' | PATH | HOME | TMPDIR | XDG_CONFIG_HOME | LANG | LC_* | GIT_*) ;;
    *) drop+=(-u "${entry%%=*}") ;;
  esac
done < <(command env -0 < /dev/null && printf '\0')
if [ "$listed" != yes ]; then
  echo "scan failed: env -0 cannot list the environment" >&2; exit 2
fi
run() { command env "${drop[@]}" "$@"; }

# Print each value that appears in 2 or more files: file count, value, locations.
# Input: 3 lines per match: file name, line number, matched text.
# Returns failure when awk or sort fails.
group() {
  run awk '
    NR % 3 == 1 { file = $0; next }
    NR % 3 == 2 { line = $0; next }
    {
      v = $0
      if (v ~ /^["\047]/) { v = substr(v, 2, length(v) - 2); if (length(v) < 4) next }
      else {
        if (v !~ /^0[xXbBoO]/) sub(/_?f(32|64)$/, "", v)
        sub(/_?[iu](8|16|32|64|128|size)$/, "", v); gsub(/_/, "", v)
      }
      if (!((v, file) in seen)) { seen[v, file] = 1; files[v]++ }
      where[v] = where[v] " " file ":" line
    }
    END { for (v in files) if (files[v] > 1) print files[v] "\t" v "\t" where[v] }' | run sort -rn
  local s=("${PIPESTATUS[@]}")
  [ "${s[0]}" -eq 0 ] && [ "${s[1]}" -eq 0 ]
}
langs=('*.ts' '*.rs' '*.swift' '*.py' '*.sh')
for spec in "$@"; do
  case $spec in
    ':!'* | ':^'* | ':('*exclude*')'*) ;;
    *) langs=(); break ;;
  esac
done
langs+=("$@")

# Print the matches as 3 lines each. Return the git grep status, or 2 when tr fails.
# git grep reads no input, so it cannot take the script of this shell.
matches() {
  run git grep --untracked --no-recurse-submodules --no-column --no-color -z -I -n -o \
    "$@" -- "${langs[@]}" < /dev/null | run tr '\0' '\n'
  local s=("${PIPESTATUS[@]}")
  [ "${s[1]}" -eq 0 ] || return 2
  return "${s[0]}"
}

# git grep exits with 1 when nothing matches; a higher status is a failed scan.
# git grep also exits with 0 or 1 after a read error, so any error output fails the scan.
# The scan holds the matches in memory and groups them only after these checks pass.
scan() {
  local status found errors end part
  export -n status found errors end part
  # Read the status, the matches, the error output, and an end mark as 4 fields that
  # each end with a NUL character. The fields are data: the scan runs no text that it
  # reads. Descriptor 4 carries the first 2 fields; no command that the scan starts
  # gets it. The error output goes through a pipe to the read builtin, which keeps line
  # breaks and turns each NUL into `?`, so all error output stays visible. The end mark
  # follows the complete error field. The readers use the C locale, so a byte that
  # starts a multibyte character cannot hide the NUL after it.
  if ! { LC_ALL=C IFS= read -r -d '' status && LC_ALL=C IFS= read -r -d '' found &&
    LC_ALL=C IFS= read -r -d '' errors && LC_ALL=C IFS= read -r -d '' end; } < <( {
    { status=0; found=$(matches "$@" 4>&-) || status=$?
      printf '%s\0%s\0' "$status" "$found" >&4; } 2>&1 |
      { LC_ALL=C; segments=()
        while IFS= read -r -d '' part; do segments+=("$part"); done
        segments+=("$part"); IFS='?'
        printf '%s\0%s\0' "${segments[*]}" end; } 4>&-; } 4>&1 ) ||
    [ "$end" != end ]; then
    echo "scan failed: cannot read the matches" >&2; return 2
  fi
  case $status in '' | *[!0-9]*) echo "scan failed: cannot read the matches" >&2; return 2 ;; esac
  if [ "$status" -le 1 ] && [ -n "$errors" ]; then status=2; fi
  if [ "$status" -gt 1 ]; then
    echo "scan failed with status $status" >&2; printf '%s\n' "$errors" >&2; return "$status"
  fi
  if [ -z "$found" ]; then return 0; fi
  printf '%s\n' "$found" | group || { echo "scan failed: grouping failed" >&2; return 1; }
}

# Numbers: hexadecimal, binary, and octal literals, and decimal numbers with
# 2 or more digits, with an optional Rust type suffix such as u64.
# Single digits are left out because they are mostly counters and indexes.
scan -w -E '(0[xXbBoO][0-9a-fA-F_]+|[0-9][0-9_.]*[0-9])(_?([iu](8|16|32|64|128|size)|f32|f64))?' &&

# Quoted strings on one line. The grouping drops strings under 4 characters.
scan -E "\"([^\"\\\\]|\\\\.)*\"|'([^'\\\\]|\\\\.)*'"
