# Toolchain: verified-version floors

`SoT/toolchain.json` declares every external tool the kit touches, with:

| Field | Meaning |
|-------|---------|
| `kind` | `check` (doctor visibility) / `managed` (kit-managed install) |
| `policy` | Installation policy; `present` installs when missing and never upgrades |
| `floor` | Minimum acceptable version shown in the doctor table |
| `verified` | Last kit-tested version and the exact pin for kit-driven installs |
| `pinnable` | Whether an exact version can be installed |

`docks-kit toolchain check` reports each installed version against the
manifest's `floor` and `verified` columns.
Before running `bun install --frozen-lockfile`, the checkout launchers reject Bun versions below the manifest's `floor` and direct the user to `bun upgrade`.
Their generated Bun floor is intentionally separate from the generated `verified` pin: the floor gates lockfile compatibility, while the verified pin selects the exact release for kit-driven installs.

## Managed tools

- **bun** — policy `present`: installed from the pinned `verified` release and
  never auto-upgraded. `bun.ts` `bunBootstrap` owns one per-engine-run memo
  shared by the omp pipeline and direct `toolchain ensure bun` on every
  supported host. The POSIX modules download `install.sh` with curl and run it
  with Bash. The Windows module downloads `install.ps1` with curl and runs it
  through `powershell.exe`. When Bun is already present, `toolchain ensure bun`
  installs nothing and warns if that Bun is below the `floor`.

jq and curl are `check` rows, not global prerequisites. jq is not consumed by
normal sync. curl is checked only when a requested Bun bootstrap must download
an installer. An already-present Bun skips that download on every host.

## Supply-chain stance

Every kit-driven package install from npm or GitHub releases is pinned to a
`SoT/toolchain.json` `verified` version — never floating `@latest` (the
npm-worm / Shai-Hulud attack surface). That includes
the release workflow (actions pinned to commit SHAs, exact bun/npm versions).
The kit installs no omp marketplace plugin and no npm plugin: the kit plugin ships from this
repository, and sync tries to retire the user-scope installs of the former `docks` marketplace plugins (see
`sync-layers`). Any new install surface, a new marketplace or plugin source
included, needs a manifest pin first.

The kit's own package is the single exemption from the `@latest` ban. `install.sh` and `install.ps1`
end with `bun add -g --no-cache docks-kit@latest` because a global installer that pinned
itself would install a fixed old kit forever; `--no-cache` keeps a Bun cache from before a
release from resolving `@latest` to the older release. The exemption covers `docks-kit`
alone; both installers still pin the Bun installer they download to the
manifest's `verified` version.

## Commands

```text
docks-kit toolchain check                    # doctor table
docks-kit toolchain ensure bun               # ensure the only managed tool
docks-kit toolchain ensure bun --dry-run     # preview the Bun install
docks-kit toolchain outdated [--refresh]     # verified pins vs newest upstream release
```

`docks-kit toolchain outdated` reads each tool's optional `upstream` entry in
`SoT/toolchain.json`. The only upstream source is a GitHub repository
(`github`): the report reads its latest release tag and strips `tagPrefix`.
Set `GITHUB_TOKEN` or `GH_TOKEN` to raise the GitHub rate limit. Successful
lookups cache for 24 hours in `~/.docks-kit/kit.db`; `--refresh` bypasses the
cache. The report never installs anything and never edits a pin. A failed
lookup prints `lookup failed: <reason>` and the command still exits 0.

## Qualify an omp release before a pin change

For a pin bump, follow the pin procedure of topic `omp-models`: check the
checksum, run the bundled SDK catalog check, and then run this command with
`--checks config,rules,discovery,smoke`. It tests one omp release binary
against the kit and needs no login, no model call, and no live omp home.
Without `--checks`, the command runs every check, `catalog` included; that
default run is a diagnostic and not a pass (see the exit codes of topic
`toolchain` below). Run it from a checkout on Linux or macOS.

The gate runs the binary, so check the checksum first. Download the release
asset and run the chained command of the Pin bump section of
`.agents/skills/verify/SKILL.md`: it runs the binary only after the checksum
of that exact asset matched. Then run the gate on that file:

```text
bun cli/scripts/omp-qualify.ts --omp <binary> --omp-version <x.y.z> [--checks <list>]
  [--no-talk] [--report <file>]
```

`--omp` is a filesystem path, which the gate resolves once; the gate never
looks up omp on `PATH`. Check `version` runs first: the trimmed output of
`<binary> --version` must equal `omp/<x.y.z>` exactly, so a prerelease such
as `omp/<x.y.z>-rc.1` fails. When it fails, no other check runs. `--checks`
selects a comma-separated subset of the other checks; a check named twice is
a usage error. Each check runs omp in a disposable home in a scratch folder
that the checkout launcher `./docks-kit` creates. When the check ends, also
after a setup error, the gate removes the home only when the group checks and
the sweep below confirm that no process of the run is left; otherwise it
keeps the folder and reports it. For each smoke mode, the gate makes the
scratch folder of the V6 driver with the checkout launcher. Then it reads
again the roots from which `docks-kit scratch remove` removes for the current
HOME, the temporary root, `/tmp`, or `/var/tmp` first and the kit scratch root
last, and makes the private registry folder in the first root where the
longest talk socket path fits in `sun_path`, that is on the filesystem of the
root from which the launcher removes a folder in it, and where the folder can
be made. When no root holds it, the mode is `invalid`, and the gate removes
the scratch folder only when the sweep confirms that no process of the run is
left; otherwise it keeps the folder and reports it. The gate resolves the
temporary root (`TMPDIR`) once, from
the folder where it starts, and gives that absolute path as `TMPDIR` to the
driver and to each launcher run. The gate and the V6 driver stop with exit 2
when `PATH` is unset or empty. It passes both folders to the driver, and
the real path of a private snapshot of the plugin folder, which the driver
links or copies. The gate makes the snapshot once, right before the first
mode whose folders it made: it copies the plugin folder that it checked into
a scratch folder of its own by an `lstat` walk that refuses a symbolic link,
and it checks the copy as it checked the source; the copy must be a folder,
not a link, strictly inside that scratch folder. The copy check assumes that
no other process writes in the checkout during the run, and it guards against
symbolic links and paths outside the plugin folder. Each folder of the copy
keeps the read and search modes of its source and stays writable by the user,
so that the launcher can remove it. A mode whose driver group is not
confirmed empty, or whose started driver ends with a status other than 0 or 1
(3, 130, 143, another code, a signal, or a timeout), keeps the snapshot;
otherwise, after the last mode, the gate removes it under the rule for the
folder of a home: only when the sweep confirms that no process of the run is
left, and otherwise it keeps the snapshot and reports it.
Each program that the gate
starts runs in its own process group, with a run marker in its environment
that each descendant inherits: one marker for each home and for each smoke
mode. At its deadline or on a stop, the gate signals only the program's own
process, through its child handle (SIGTERM, a grace time, then SIGKILL),
while the program has not reported its exit; right before each signal it
checks that the process is still its child with the start time it had at
spawn, and sends nothing when it cannot confirm this. It never signals a
process group. Then it waits until the group is empty, up to the grace time
(30 seconds for a smoke mode, 5 for other programs); a process left makes the
result `invalid` and keeps the folders, and the report says which signal the
gate sent, if any, or why it sent none. The next command in the home starts
only after that; the `rules`
and `discovery` checks run up to 8 `ttsr test` cases at a time, so a case
whose group keeps a process is `invalid` and keeps the home, while the other
cases go on and the batch starts its next case. The
gate removes a folder of a home, also on SIGINT or SIGTERM, only after an
empty group for each program that used it and a `ps` list with no process of
the run. A started V6 driver owns its two folders: it removes them under the
same rule, reports each as removed, retained, or unconfirmed, and exits 0
(passed), 1 (a mismatch), or 3 (incomplete cleanup), and the gate never
removes them; the gate reports each path still present as `present after
driver exit`. A mode whose driver never started leaves its unused scratch
folder to the gate. The gate signals no listed process. On Linux a member has
the marker of the home or mode, or a `HOME` in the folder, in its `/proc`
environment, whatever its user; the user ids count only when the environment
cannot be read: a process of the user that started during the run, whose
environment cannot be read, and that descends from the gate or names the
folder or the marker in its command line, and on other platforms a `ps` line
that names the marker or the folder, is a possible member. The gate waits for
both to end until the sweep cutoff, 5 seconds after the release starts;
otherwise the folder stays and the check is `invalid`. So is such a process
whose parent chain or command line cannot be read: a failed read keeps the
folder too. Only these processes protect a folder: an unreadable process of
the run that left the gate's tree and names neither the folder nor the marker
in its command line is missed, and the gate can remove a folder it still
uses. Each folder then has a removal slot
of 2.5 seconds: the total release budget is 5 seconds plus 2.5 seconds for
each folder. The sweep scans every 100 ms, and back to back in its last
100 ms, until its cutoff, and a scan that ends by the cutoff counts; the stop
of a `ps` list that still runs then takes its time from the removal slots,
and the scan waits for that stop and reports it. A removal that has
no time left keeps its folder. A folder counts as removed only when a lookup
of its path fails with `ENOENT`. The deadlines bound each wait, not the exit
of a process: a program whose stop could not be verified can still run, and
the report names it. A subprocess result, a process group observation, or a
metadata read (the lookup of a folder, or the Linux identity read below
`/proc`) that comes after its deadline counts as a failure. These reads do
not block the gate, so a read that does not settle can delay only the exit of
the gate: a late identity read sends no signal, and a late lookup leaves its
folder unconfirmed. A late result or lookup before a removal starts prevents
that removal and keeps the folder; after a removal started, a late result
leaves that folder unconfirmed, as it may be partly or wholly gone. Either
way no further removal starts, and the report names each folder that is left
or unconfirmed. The V6 driver stops the units of the omp worker daemon with
`omp ps stop`, so that the daemon exits by itself, only after each omp
session of the run has ended; once its cleanup starts, it starts no new
session. It stops a unit only while the most recent listing still shows it
live and not detached. As the pinned `omp ps stop` can take a unit by its key
or label when the id is gone, the driver also checks that each stop reports
the listed unit as ended and lists the units again; a stop that reached a
detached unit or another unit than the listed one, or a unit that became
detached, fails its cleanup and keeps its folders. When
`ps` fails, does not end in time, or prints a line without a process id, or
when a process does not end, the check is `invalid`, also when no folder is
left, and each folder that is left stays and the report names it. A folder
that the V6 driver did not remove also makes its mode `invalid`. A launcher
call (`scratch new`) that ends with a process group that is not confirmed
empty keeps the folder that it made. The `rules` and `discovery`
checks start no new case after 20 minutes, and the cases that did not start
make the check `invalid`. On SIGINT or SIGTERM, the gate starts no new check,
program, or setup call (`scratch new`, `--version`), while its cleanup can
still sweep and run `scratch remove` through the launcher; it stops each
running program through its own process in the same
way, keeps each folder that a setup call still running may have made (the
stop of that call also shortens its group wait, and the report names the
call), keeps or removes the other folders of the run in the same way, waits for the
stopped result of the active check (a smoke check that did not run each mode
is `invalid`, with the results of the modes that ended), writes the report
(with that result and each cleanup problem) when `--report` is given, and
exits with 130 or 143.

| Check | What it compares |
|-------|------------------|
| `config` | Each value of the shipped `config.yml` with its effective value in unscoped `config list --json`, with `config.yml` and `models.yml` written as a first sync writes them. A SoT key without a setting id is a mismatch. The report keeps the `--scope global` listing as evidence of the global layer only. |
| `rules` | Each trigger case of `cli/test/lib/ompTriggerCases.ts` through `ttsr test --rule` of its rule file. A symbolic link or special file in `SoT/.omp/plugin`, or a manifest entry that is absolute, resolves outside it, or names a folder, makes it `invalid`. |
| `discovery` | The first wrong and the first correct case of each rule through `ttsr test` without `--rule`, with the kit plugin linked: each kit rule must come from the linked plugin. A symbolic link or special file in `SoT/.omp/plugin`, or a manifest entry that is absolute, resolves outside it, or names a folder, makes it `invalid`. |
| `catalog` | `models --json` in an empty control home, then with the shipped `config.yml` and `models.yml`, for each selector of `modelRoles` and `retry.fallbackChains` (no `web/` entries), each value trimmed once. A malformed `modelRoles` or `retry.fallbackChains` makes it `invalid` before omp runs. A role alias (`*`, `@<role>`, or `pi/<role>`, as the pinned omp reads them before a concrete selector), a candidate list, `:auto`, `:inherit`, and a selector with `*` are `unsupported`. |
| `approval` | The SDK approval check of `cli/sdk-check/` (`approval-check.ts` on the cases of `approval-cases.ts`, as `bun run check:sdk` runs it). The gate copies only `cli/sdk-check/package.json`, `bun.lock`, `tsconfig.json`, `approval-check.ts`, `approval-cases.ts`, and `SoT/.omp/config.yml` of this checkout into a scratch folder, then runs `bun install --no-env-file --frozen-lockfile` and `bun --no-env-file approval-check.ts` there with an empty home folder. A checkout without `cli/sdk-check/bun.lock`, or an SDK pin that is not one exact `x.y.z` version, is `invalid`, and an exact SDK pin other than `--omp-version` is `unavailable`; none of these starts an install. |
| `smoke` | The V6 load, `hooks`, `agents`, `talk`, and `talk-ui` modes. `--no-talk` makes the two talk modes unavailable. |

The command prints one summary line per check (`PASS`, `MISMATCH`,
`UNAVAILABLE`, or `INVALID`, the check name, and its counts) and
`launcher ./docks-kit <version>`. Printed text shows the checkout, scratch,
and home paths as `<checkout>`, `<scratch>`, and `<home>`. The `--report`
file (mode 0600, written under a new name and then renamed into place, so a
link at its path is replaced, not followed) keeps full paths, each detail,
the exit status and both output streams of each failed program, and an `effective` map of setting id
to value; keep it local. Exit codes: 0 when every check passes, 1 on a mismatch
or an invalid result, 2 on a usage error or on Windows, and 3 when every
other check passes and one or more checks are unavailable. Exit 3 is not a
pass. In a run that finishes without a signal, a report that `--report` asks
for and that cannot be written makes the command exit 1, which overrides
exit 0 and exit 3; an interrupted run keeps 130 or 143.

The `approval` check covers the SDK package of the release that
`cli/sdk-check/package.json` pins, not the compiled binary, and its install
needs the npm registry. For another release, the check reports
`UNAVAILABLE approval`.

The catalog check runs without credentials, so a home without logins has no
`anthropic` or `openai-codex` rows: those selectors are `unavailable`, and
the check cannot show that they exist. The check then reports
`UNAVAILABLE catalog` only when no invalid result or mismatch takes
precedence, which a failed control run or a rejected shipped configuration
gives as `INVALID catalog` or `MISMATCH catalog`. It
does not qualify a pin. The pin procedure reads the selectors from the
bundled SDK catalog instead (topic `omp-models`): with `cli/sdk-check`
installed at the incoming release, the model of each non-web selector of
`modelRoles` and `retry.fallbackChains` must be a row of the
`@oh-my-pi/pi-catalog` that the installed `@oh-my-pi/pi-coding-agent`
resolves, and, only when the selector names an effort, that effort must be
among the row's supported efforts. That check needs no login and runs no omp
binary against a live home; `--checks config,rules,discovery,smoke` then
checks the binary.
