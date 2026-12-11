# Toolchain: verified-version floors

`SoT/toolchain.json` declares every external tool that the kit touches.
`docks-kit toolchain check` reports each installed version against its
`floor`, the lowest accepted version, and its `verified` version, the last
version that the kit tested and the exact pin of a kit-driven install. The
checkout launchers refuse a Bun below the `floor` and tell you to run
`bun upgrade`.

## Managed tools

- **bun**: the only managed tool. When Bun is missing, the kit installs the
  `verified` release. It never upgrades an installed Bun. When Bun is present,
  `toolchain ensure bun` installs nothing and warns when that Bun is below
  the `floor`.

jq and curl are checked only. curl is needed only when a Bun install must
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
never edits a pin. A failed lookup prints a reason, and the command still
exits 0.

## Qualify an omp release before a pin change

For a pin bump, follow the pin procedure of topic `omp-models`: check the
checksum, run the bundled SDK catalog check, and then run this command with
`--checks config,rules,discovery,smoke`. The command tests one omp release
binary against the kit. It needs no login, no model call, and no live omp
home. Without `--checks`, it runs every check, `catalog` included. That
default run is a diagnostic, not a pass. Run it from a checkout on Linux or
macOS.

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
| `catalog` | `models --json` in an empty home, then with the shipped `config.yml` and `models.yml`, for each non-web selector of `modelRoles` and `retry.fallbackChains` |
| `approval` | The SDK approval check of `cli/sdk-check/` on a staged copy of the checkout |
| `smoke` | The V6 load, `hooks`, `agents`, `plugin-only`, `talk`, and `talk-ui` modes. `--no-talk` skips the two talk modes. |

The command prints one summary line per check: `PASS`, `MISMATCH`,
`UNAVAILABLE`, or `INVALID`, with the check name and its counts. The
`--report` file keeps full paths and the output of each failed program, so
keep it local.

Exit codes: 0 when every check passes, 1 on a mismatch or an invalid result,
2 on a usage error or on Windows, and 3 when every other check passes and one
or more checks are unavailable. Exit 3 is not a pass. An interrupted run
exits 130 or 143.

The `approval` check covers the SDK package that `cli/sdk-check/package.json`
pins, not the compiled binary, and its install needs the npm registry. For
another release, it reports `UNAVAILABLE approval`.

The `catalog` check runs without logins, so a home without logins has no
`anthropic` or `openai-codex` rows, and those selectors are `unavailable`.
So this check does not qualify a pin. The pin procedure reads the selectors
from the bundled SDK catalog instead (topic `omp-models`).
