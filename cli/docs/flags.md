# Flag reference

The built-in flags `--help`, `--version`, `--log-level`, `--wizard`, and
`--completions` apply to every command. A flag under Global flags applies to
each subcommand that declares it. Every other flag belongs to its subcommand
only. `--fast` and `--ultrafast` belong only to the bare `docks-kit` command.
`plan`, `agent-docs`, `skill`, and `tests` read their raw arguments, so put a
kit-wide flag before those commands: `docks-kit plan --version` prints the
plan usage, not the kit version.

## Sync

```
docks-kit sync                      # deploy the omp SoT
docks-kit sync --dry-run            # preview it
```

`sync` takes no positional argument. A positional argument exits 1. An
unknown flag, such as `--prune`, exits 2.

## Global flags

| Flag | Effect |
|------|--------|
| `--dry-run` | Preview without applying; takes no lock |
| `--verbose` / `-v` | Also print no-op confirmations; accepted on `sync` and `toolchain` |

## Environment overrides

| Variable | Effect |
|----------|--------|
| `DOCKS_KIT_SYNC_LOCK_WAIT_MS=<ms>` | Time that `sync`, `--fast`, and `--ultrafast` wait for another sync to release a sync lock, in milliseconds. Unset or empty means 120 s. A value that is not a non-negative integer exits 2. |

## Sync lock

A sync holds the lock `~/.cache/docks-kit/sync-lock.db`, so two runs never
write the same files at once.

- A run that cannot take the lock in time exits 1 with no change. Run sync
  again after the other run ends.
- Two homes can share an omp folder (`PI_CODING_AGENT_DIR`, `PI_CONFIG_DIR`,
  `XDG_DATA_HOME`, or a symlink). So a writing sync also holds
  `.docks-kit-sync-lock.db` in the omp agent folder and in the omp data root.
- When the omp data root moves during a sync (for example, an
  `$XDG_DATA_HOME/omp` folder appears), the sync exits 1. Run
  `docks-kit sync` again.
- The locks cover the folders that the kit writes, not the target of a
  symlinked file. Two homes whose `config.yml` links to one shared file can
  still overwrite the merge of each other.
- Argument errors and `--help` come before the lock, so a held lock never
  delays them.
- The lock goes when the run ends, also when the process is killed.

## Root tier flags

```
docks-kit --fast                    # toggle omp fast mode, then exit
docks-kit --ultrafast               # toggle omp ultrafast mode, then exit
```

| Flag | Effect |
|------|--------|
| `--fast` | Toggle `tier.openai` between `priority` and `none` in the deployed `config.yml` of the active omp agent folder, print the change, and exit. omp's `/fast on` selects the same tier for OpenAI and Codex models. |
| `--ultrafast` | Toggle `tier.openai` between `ultrafast` and `none` in the same file, print the change, and exit. omp's `/fast ultra` selects the same tier. |

The active omp agent folder is the folder that `sync` deploys into. By
default its file is `~/.omp/agent/config.yml`. A named profile (`OMP_PROFILE`,
or the legacy `PI_PROFILE`) selects
`<config root>/profiles/<name>/agent/config.yml`. With the default profile,
`PI_CODING_AGENT_DIR` replaces the agent folder.
[sync-layers.md](sync-layers.md) gives the full path resolution.

The flags change only `tier.openai` and never run `sync`. `--fast` over
`ultrafast` selects `priority`, and `--ultrafast` over `priority` selects
`ultrafast`. The flags take no value, and a subcommand does not accept them.

Exit codes:

- 2: both flags together, `--wizard`, a value after a flag, an invalid
  `DOCKS_KIT_SYNC_LOCK_WAIT_MS`, or a `config.yml` that the toggle refuses (a
  missing file, invalid YAML, a `tier` that is not a mapping or null, an
  active legacy `serviceTier`, or a rewrite that would change another
  setting). Nothing changes.
- 1: a held lock, or a failed read or write of `config.yml`.

A bare `docks-kit` prints the command summary. To start a session, run `omp`.

## `scratch` and `tidy`

| Command | Effect |
|------|--------|
| `scratch new <label>` | Create a private directory `~/.cache/docks-kit/scratch/<label>-XXXXXX` and print its path. The label starts with a letter or digit and holds up to 64 letters, digits, `.`, `_`, or `-`. |
| `scratch remove <path>...` | Remove each path whose real path is strictly inside the scratch root, the system temporary directory, or `/var/tmp`. Print `removed <path>` or `refused <path>: <reason>`. Exit 1 when any path is refused. |
| `tidy` | List the safe leftover actions (`remove`, `stop`) and the kept candidates (`keep`) with reasons. Change nothing. |
| `tidy --apply` | Take the lock `~/.cache/docks-kit/tidy-lock.db`, perform the planned actions, and append the outcomes to `~/.cache/docks-kit/tidy.log`. Exit 1 when an action fails. When another run holds the lock, exit 0 with no change. |
| `tidy --repo <path>` | Take the worktree candidates only from that repository |
| `tidy --report` | After the plan, print read-only sections on memory, temporary directories, processes, Docker, caches, Trash, git, agent histories, scheduled jobs, and global installs |
