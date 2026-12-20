# Toolchain: verified-version floors

`SoT/toolchain.json` declares every external tool that the kit touches.
`docks-kit toolchain check` reports each installed version against its
`floor`, the lowest accepted version, and its `verified` version, the last
version that the kit tested and the exact pin of a kit-driven install.
The checkout launchers compare only Bun's three version numbers. They ignore
prerelease and build suffixes. If those numbers fall below the `floor`, the
launchers refuse to start and tell you to run `bun upgrade`.

The check reads local versions in parallel and prints the tools in name order.
After startup, the check limits each version command to 60 seconds.
This limit does not apply to the checkout launchers' initial Bun check.
If a version command fails or times out, the table shows `?` and `unknown`. The check also
reports `unknown` if Bun or omp prints an unreadable version or multiple
versions. If the tool is absent, the table shows `missing`.

Unlike the launchers, the check treats `1.5.0-rc.1` as older than `1.5.0`.
It ignores build metadata and vendor fields after the three version numbers.
It treats missing numbers as zero. For example, `1.5`, `1.5.0+build.7` and
`1.5.0.windows.1` compare equal to `1.5.0`.

## Managed tools

- **bun**: the only managed tool. When Bun is missing, the kit installs the
  `verified` release. It never upgrades an installed Bun. When Bun is present,
  `toolchain ensure bun` installs nothing and warns when that Bun is below
  the `floor`.

Each other tool of the manifest has the kind `check`: the kit reports its
version and never installs it. curl is needed only when a Bun install must
download the installer.

## Supply-chain stance

The kit package is the only package that a kit installer installs at
`@latest`: `install.sh` and `install.ps1` run
`bun add -g --no-cache docks-kit@latest`, because an installer that pinned
itself would install an old kit forever. Any new install surface needs a
`SoT/toolchain.json` pin first.

## Commands

```text
docks-kit toolchain check                    # doctor table
docks-kit toolchain ensure bun               # ensure the only managed tool
docks-kit toolchain ensure bun --dry-run     # preview the Bun install
docks-kit toolchain outdated [--refresh]     # verified pins vs newest upstream release
```

`docks-kit toolchain outdated` compares each pin with the latest GitHub
release of the `upstream` entry of the tool. Set `GITHUB_TOKEN` or
`GH_TOKEN` to raise the GitHub rate limit. The command caches successful
lookups, and `--refresh` bypasses the cache. It never installs anything and
never edits a pin. If the command cannot compare a release with its pin,
the table shows `?` and `unknown`. A failed lookup prints a reason, and the
command still exits 0.

## Qualify an omp release before a pin change

For a pin bump, follow the Pin bump section of
`.agents/skills/verify/SKILL.md` (topic `omp-models` sums it up): check the
release binary, verify the SDK lock with `sdk-lock-verify.ts`, copy only the
verified files into `cli/sdk-check/`, run `bun run check:sdk`, and then run
this command. The command tests one omp release binary against the kit. It needs
no login, no model call, and no live omp home. Run it from a checkout on
Linux or macOS.

The command runs the binary, so check the checksum first. Download the
release asset and run the chained command of the Pin bump section of
`.agents/skills/verify/SKILL.md`. It runs the binary only after the checksum
of that exact asset matched. Then run:

```text
bun cli/scripts/omp-qualify.ts --omp <binary> --omp-version <x.y.z> [--checks <list>]
  [--no-talk] [--report <file>]
```

`--omp` is a file path. The command never looks up omp on `PATH`. The
`version` check runs first, and the binary must print exactly
`omp/<x.y.z>`. `--checks` selects a comma-separated subset of the other
checks. Each check runs omp in a disposable home. The command keeps a home
or a scratch folder, and reports it, when it cannot confirm that no process
of the run is left.

| Check | What it compares |
|-------|------------------|
| `config` | Each value of the shipped `config.yml` with its effective value in omp |
| `rules` | Each trigger case of `cli/test/lib/ompTriggerCases.ts` against its rule file |
| `discovery` | The first wrong and the first correct case of each rule, with the kit plugin linked: each kit rule must come from the linked plugin |
| `smoke` | The V6 load, `hooks`, `agents`, `plugin-only`, `talk`, and `talk-ui` modes. `--no-talk` skips the two talk modes. |

The command prints one summary line per check: `PASS`, `MISMATCH`,
`UNAVAILABLE`, or `INVALID`, with the check name and its counts. The
`--report` file keeps full paths and the output of each failed program, so
keep it local.

Exit codes: 0 when every check passes, 1 on a mismatch or an invalid result,
2 on a usage error or on Windows, and 3 when every other check passes and one
or more checks are unavailable. Exit 3 is not a pass. An interrupted run
exits 130 or 143.
