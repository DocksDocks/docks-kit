# Flag reference

The built-in flags `--help`, `--version`, `--log-level`, `--wizard`, and
`--completions` apply to every command. A flag under Global flags applies to
each subcommand that declares it. Every other flag belongs to its subcommand
only. `--fast` and `--ultrafast` belong only to the bare `docks-kit` command.
A command whose only parameter is a list of words, such as `plan`, reads each
word after its name as its own argument, so put a kit-wide flag before such a
command: `docks-kit plan --version` prints the plan usage, not the kit version.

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
| `DOCKS_KIT_SYNC_LOCK_WAIT_MS=<ms>` | Time that `sync`, `--fast`, and `--ultrafast` wait for another sync to release each sync lock, in milliseconds. The wait starts after the lock folder is ready, counts on a monotonic clock (a change of the system time does not change it), and ends with one last try. Unset or empty means 120 s. A value that is not a non-negative integer exits 2. |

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
| `scratch remove <path>...` | Remove each path whose real path is strictly inside the scratch root, the system temporary directory, `/tmp`, or `/var/tmp` (on Windows, only the first two). Print `removed <path>` or `refused <path>: <reason>`. Exit 1 when any path is refused. |
| `tidy` | List the safe leftover actions (`remove`, `stop`) and the kept candidates (`keep`) with reasons. Change nothing. |
| `tidy --apply` | Take the lock `~/.cache/docks-kit/tidy-lock.db`, perform the planned actions, and append the outcomes to `~/.cache/docks-kit/tidy.log`. Exit 1 when an action fails. When another run holds the lock, exit 0 with no change. |
| `tidy --repo <path>` | Take the worktree candidates only from that repository |
| `tidy --report` | After the plan, print read-only sections on memory, temporary directories, processes, Docker, caches, Trash, git, agent histories, scheduled jobs, and global installs |

## `telemetry`

```
docks-kit telemetry status          # off, or on since <time>; the database path and the row count
docks-kit telemetry on              # record review dispatches that start from now on
docks-kit telemetry off             # stop recording; the stored rows stay
```

Review telemetry is off by default, also for an npm install of the plugin
`docks-kit-omp`. It is local: the rows go to the `review_dispatch` table of
`~/.docks-kit/kit.db`, and nothing is sent anywhere. The `telemetry_setting`
row of the same database holds the time of `telemetry on`; a second `on` keeps
that time, and `off` clears it. A dispatch gets a row only when it starts
while telemetry is on and at or after that time, so `off` and `on` during a
dispatch drop its row. While telemetry is off, nothing is stored.

Telemetry is also the opt-in of the `self-improvement` skill. With telemetry
on, an agent can start that skill by itself at the end of work that had a
failure. It then writes a draft of an issue for DocksDocks/docks-kit on your
machine, shows it, and asks whether to continue. Up to your answer, nothing
is sent anywhere. After a yes, the agent sends only these requests to GitHub, under
your `gh` account: a search of the public repository DocksDocks/docks-kit
with the skill name and two or three words of the proposed change, a read
of the issues and pull requests that it finds, a read of your account
name, and then only the issue or comment text that you approve. It sends no name of your project or of another repository. With telemetry off, the
skill runs only when you ask for it, for example for a retro, and it asks
in the same way before it searches.

`status`, `off` while telemetry is off, and `record` while telemetry is off
read `kit.db` read-only: they never create it, migrate it, or write to it. A
`kit.db` from before telemetry reads as off; `telemetry on` migrates it.

The plan manager starts each reviewer dispatch with a line such as
`Dispatch: github.com/DocksDocks/docks-kit#507 code round 3 correctness; reason repair-check`
(plan-manager phase 4 defines it). The `review-telemetry` extension of the kit
plugin reads that line in the reviewer subagent and reads the setting
read-only at the start of the run. When telemetry is off at that moment, it
tracks nothing for that run. Otherwise, at the end of the run it pipes one JSON
row to `docks-kit telemetry record`. The extension does nothing in a session
without the line, and it needs `docks-kit` on PATH. `telemetry record` exits 2
on an invalid row, and 0 without a write when the dispatch has no consent.

| Column | Value |
|------|--------|
| `dispatch_key` | The omp session id of the reviewer. A later record of the same run updates the row; a record of another run of that session is ignored |
| `repository`, `plan`, `phase`, `round`, `lens`, `reason` | The fields of the `Dispatch:` line |
| `agent` | The omp agent name, for example `plan-reviewer` |
| `models` | Each `provider/model` that answered in the run, as a JSON array |
| `intended_route`, `fallback_routes` | The model patterns of the spawn, first and rest, when the parent session ran in the same thread; else null |
| `started_at`, `ended_at`, `duration_ms` | The start and end of the run, in ms |
| `input_tokens`, `output_tokens`, `cache_read_tokens`, `cache_write_tokens`, `total_tokens`, `cost` | The sums over the assistant messages of the run; null when omp reports a message without token counts |
| `omp_version`, `kit_version`, `recorded_at` | The omp and docks-kit versions and the time of the record |

`docks-kit plan stats` joins the rows to the review rounds of its repository by
plan, phase, and round. A round with rows shows its declared reasons, its
tokens and cost, and its duration from the first dispatch start to the last
dispatch end; a round without a row keeps `reason unknown` and `missing`.
