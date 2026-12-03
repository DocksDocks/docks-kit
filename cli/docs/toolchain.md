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

Run this command from a checkout on Linux or macOS before a plan raises the
omp `verified` pin. It tests one omp release binary against the kit and needs
no login, no model call, and no live omp home.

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
that the checkout launcher `./docks-kit` creates and removes when the check
ends, also after a setup error. For each smoke mode, the gate makes the
scratch folder of the V6 driver with the checkout launcher and its private
registry folder in a short root from which `docks-kit scratch remove`
removes for the current HOME: the temporary root, `/tmp`, or `/var/tmp`
first, the kit scratch root last. It takes the first such root in which the
longest talk socket path fits in `sun_path`; when none fits, the mode is
`invalid` before any folder is made. It passes both folders to the driver.
Each program that the gate
starts runs in its own process group, with a run marker in its environment
that each descendant inherits: one marker for each home and for each smoke
mode. At its deadline, the group gets SIGTERM, a grace time, then SIGKILL,
and the gate waits until the group is gone; a group that does not end makes
the result `invalid`. The grace time is 30 seconds for a smoke mode, so that
the V6 driver stops its own processes and removes its folders through the
checkout launcher, and 5 seconds for the other programs. Before the gate
removes a folder, also on a normal end, it lists the processes with `ps` and
ends each one with the marker of the home or mode or with a `HOME` in the
folder, such as the omp worker daemon (SIGTERM, the grace time, SIGKILL),
until a list shows none; then the checkout launcher removes the folder. When
`ps` fails, does not end in time, or prints a line without a process id, or
when a process does not end, the check is `invalid`, also when no folder is
left, and each folder that is left stays and the report names it. A folder
that the V6 driver did not remove also makes its mode `invalid`. The `rules` and `discovery`
checks start no new case after 20 minutes, and the cases that did not start
make the check `invalid`. On SIGINT or SIGTERM, the gate starts no new
program, stops each running process group in the same way, ends the marked
processes and removes the folders of the run in the same way, waits for the
stopped result of the active check (a smoke check that did not run each mode
is `invalid`, with the results of the modes that ended), writes the report
(with that result and each cleanup problem) when `--report` is given, and
exits with 130 or 143.

| Check | What it compares |
|-------|------------------|
| `config` | Each value of the shipped `config.yml` with its effective value in unscoped `config list --json`, with `config.yml` and `models.yml` written as a first sync writes them. A SoT key without a setting id is a mismatch. The report keeps the `--scope global` listing as evidence of the global layer only. |
| `rules` | Each trigger case of `cli/test/lib/ompTriggerCases.ts` through `ttsr test --rule` of its rule file. |
| `discovery` | The first wrong and the first correct case of each rule through `ttsr test` without `--rule`, with the kit plugin linked: each kit rule must come from the linked plugin. |
| `catalog` | `models --json` in an empty control home, then with the shipped `config.yml` and `models.yml`, for each selector of `modelRoles` and `retry.fallbackChains` (no `web/` entries). |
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
pass.

The `approval` check covers the SDK package of the release that
`cli/sdk-check/package.json` pins, not the compiled binary, and its install
needs the npm registry. For another release, the check reports
`UNAVAILABLE approval`.

The catalog check runs without credentials, so a home without logins has no
`anthropic` or `openai-codex` rows: those selectors are `unavailable`, and the
check cannot show that they exist. A pin needs `exact` for every required
selector. Get those rows from a logged-in catalog of the same release with the
same shipped `config.yml` and `models.yml` that sync deployed (topic
`omp-models`).
