# Flag reference

Convention: flag names are unprefixed. The built-in flags `--help`,
`--version`, `--log-level`, `--wizard`, and `--completions` apply to every
command. The flags under Global flags apply to each subcommand that declares
them, and each other subcommand flag belongs to its subcommand only. The root
flags `--fast` and `--ultrafast` belong only to the bare `docks-kit` command
(see Root tier flags). `plan`, `agent-docs`, `skill`, and `tests` get their raw
arguments, so put a kit-wide flag before those commands:
`docks-kit plan --version` prints the plan usage, not the kit version.

## Sync

```
docks-kit sync                      # deploy the omp SoT
docks-kit sync --dry-run            # preview it
```

`sync` deploys the omp SoT and takes no positional argument. A word after
`sync`, such as `omp`, stops it with `Unexpected positional argument` and
exit 1. A flag that `sync` does not have, such as `--prune`, stops it with
`unknown flag <flag> for 'sync'` and exit 2. The private `native-raw` engine
channel reads the raw arguments itself: any argument that is not a `sync`
flag, a word as well as a flag, stops it with `Unknown arg: <argument>` and
exit 2.

## Global flags

| Flag | Effect |
|------|--------|
| `--dry-run` | Preview without applying; takes no sync lock and no folder lock |
| `--verbose` / `-v` | Also print no-op confirmations (already in sync, up to date, left as-is); accepted on `sync` and `toolchain` |

## Environment overrides

| Variable | Effect |
|----------|--------|
| `DOCKS_KIT_SYNC_LOCK_WAIT_MS=<ms>` | Time that `sync`, `--fast`, and `--ultrafast` wait for another sync to release a sync lock. A non-negative safe integer in milliseconds (at most `9007199254740991`); unset or empty means `120000` (120 s). Any other value prints `DOCKS_KIT_SYNC_LOCK_WAIT_MS must be a non-negative safe integer` and exits 2. |

## Sync lock

`sync` holds the lock `~/.cache/docks-kit/sync-lock.db` while it runs, so two
runs never write the same files at once.

- A run waits up to 120 s for another run to release the lock
  (`DOCKS_KIT_SYNC_LOCK_WAIT_MS` changes the wait). It then prints
  `another docks-kit sync holds <path>; run sync again after it ends` and
  exits 1 with no change.
- Two homes can share an omp folder (`PI_CODING_AGENT_DIR`, `PI_CONFIG_DIR`,
  `XDG_DATA_HOME`, or a symlink). So a writing sync also holds
  `.docks-kit-sync-lock.db` inside each such folder that it writes: the omp
  agent folder and the omp data root. The held line then names that lock
  file.
- A writing sync creates a missing folder of this set just before it takes the
  lock of that folder, after the locks of its ancestors in the set. Each folder
  that it creates gets mode 0700. The lock step does not change the mode of an
  existing folder. The omp pipeline then sets mode 0700 on the omp agent
  folder.
- A sync finds the omp folders once, before it takes the locks. The omp
  pipeline of the kit writes into these folders; the next two bullets say which
  data root each `omp` command that it starts uses. The data root that omp
  resolves can change during the sync, for example when the final XDG
  candidate of an active XDG data root appears or disappears. XDG
  resolution is active only on Linux and macOS, with `XDG_DATA_HOME` set and
  not empty, while the effective agent folder is the default one (a
  `PI_CODING_AGENT_DIR` changes it only for the default profile; a named
  profile always uses its own). The final candidate is `$XDG_DATA_HOME/omp`,
  or `$XDG_DATA_HOME/omp/profiles/<name>` for a named profile.
- When the locked data root is the omp config root, each `omp` command starts
  without `XDG_DATA_HOME` and keeps the config root. So an XDG candidate that
  appears during the sync does not move the plugin data to a folder without a
  lock.
- When the locked data root is the XDG candidate, each `omp` command starts
  with the environment of the sync and resolves the data root again. When the
  candidate has disappeared, that command falls back to the config root, which
  the sync did not lock as a data root.
- After the plugins, a writing sync resolves the data root once more. When
  that root differs from the locked one, a later `omp` uses the other root, so
  the sync prints
  `omp data root moved to <root> during the sync; run docks-kit sync again`
  and exits 1. The next sync locks that root and installs the plugins there.
  The check compares only the final root: a candidate that appears and
  disappears again before that check goes unreported, and a dry run skips the
  check.
- The locks cover the folder that the kit writes into, not the target of a
  symlinked file. Two homes whose `config.yml` (or another deployed file) links
  to one shared file can still overwrite the merge of each other.
- `docks-kit --fast` and `docks-kit --ultrafast` check `config.yml` before
  they take a lock. When the file is missing, they exit 2 and create no omp
  folder. Otherwise they hold the sync lock and the omp agent folder lock
  while they rewrite `config.yml`. The wait and the held line are those of a
  sync.
- A sync checks its arguments before it takes a lock, so a held lock delays no
  argument error, and `-h` or `--help` prints the help without a wait. A
  rejected argument leaves no lock file. A run with `--dry-run` takes no lock.
  A dry run through the `DRY_RUN=1` env global of the private `native-raw`
  engine channel takes no lock either.
- The lock goes when the run ends, also when the process is killed.

## Root tier flags

```
docks-kit --fast                    # toggle omp fast mode, then exit
docks-kit --ultrafast               # toggle omp ultrafast mode, then exit
```

| Flag | Effect |
|------|--------|
| `--fast` | Toggle `tier.openai` between `priority` and `none` in the deployed `config.yml` of the active omp agent folder, print the change, and exit; the same tier omp's `/fast on` selects for OpenAI and Codex models |
| `--ultrafast` | Toggle `tier.openai` between `ultrafast` and `none` in the deployed `config.yml` of the active omp agent folder, print the change, and exit; the same tier omp's `/fast ultra` selects for OpenAI and Codex models |

The active omp agent folder is the folder that `sync` deploys into. By
default its file is `~/.omp/agent/config.yml`. A named profile (`OMP_PROFILE`,
or the legacy `PI_PROFILE`) selects
`<config root>/profiles/<name>/agent/config.yml`, and with the default profile
`PI_CODING_AGENT_DIR` replaces the agent folder.
[sync-layers.md](sync-layers.md) gives the full path resolution.

The two flags change only `tier.openai` and never invoke `sync`. `--fast`
over `ultrafast` selects `priority`. `--ultrafast` over `priority` selects
`ultrafast`. With both flags, the run prints
`Pass either --fast or --ultrafast, not both` and exits 2 before it takes a
lock or writes a file, also when `--help` or `--version` is given. With
`--wizard`, a root tier flag exits 2 with
`--wizard cannot run a root tier toggle; run docks-kit --fast or docks-kit --ultrafast directly`.
In a `config.yml` whose root is a mapping, a `tier` that omp reads as absent,
null, or a mapping can toggle; omp reads `tier:`, `tier: null`, and
`tier: ~` as null. A refusal of `config.yml` (a missing file, invalid YAML,
a root or a `tier` of another shape, an active legacy `serviceTier`, a
rewrite that would change another setting as omp reads it, or a change by
another writer during the check) leaves `config.yml` unchanged and exits 2; so does an invalid
`DOCKS_KIT_SYNC_LOCK_WAIT_MS`, before any lock. A held lock, a lock that
cannot be opened, or a failed read or write of `config.yml` exits 1 with its
error.
The flags take no value: `docks-kit --fast false` stops with
`flag --fast does not take a value` and exit 2. The two flags belong to the
`docks-kit` root command only. A subcommand does not accept them:
`docks-kit sync --fast` stops with `unknown flag --fast for 'sync'` and
exit 2. A bare `docks-kit` prints the command summary. To start a session,
run `omp` directly.

## `scratch` and `tidy`

| Command | Effect |
|------|--------|
| `scratch new <label>` | Create a private directory (mode 0700) `~/.cache/docks-kit/scratch/<label>-XXXXXX` and print its path; the label matches `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$` |
| `scratch remove <path>...` | Remove each path whose real path is strictly inside the scratch root, the system temporary directory, or `/var/tmp`; print `removed <path>` or `refused <path>: <reason>`; exit 1 when any path is refused |
| `tidy` | List the safe leftover actions (`remove`, `stop`) and the kept candidates (`keep`) with reasons; change nothing |
| `tidy --apply` | Take the lock `~/.cache/docks-kit/tidy-lock.db`, then plan, perform those actions, and append the outcomes to `~/.cache/docks-kit/tidy.log`; exit 1 when an action fails. When another run holds the lock, print only `another docks-kit tidy run holds <path>`, with no plan and no report, and exit 0. A dry run (`tidy` without `--apply`) and the `--report` sections take no lock |
| `tidy --repo <path>` | Take the worktree candidates only from that repository, at any location |
| `tidy --report` | After the plan, print read-only sections on memory, temporary directories, processes, Docker, caches, Trash, git, agent histories, scheduled jobs, and global installs |
