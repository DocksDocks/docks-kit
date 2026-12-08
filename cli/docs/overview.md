# docks-kit overview

docks-kit is a portable configuration kit for AI coding agents. Its Single
Source of Truth (SoT) directory `SoT/.omp/` deploys to the user-config location
of Oh My Pi (`omp`). Clone once, sync everywhere, and get the same agent setup
on every machine.

## Pieces

| Piece | Role |
|-------|------|
| `SoT/.omp/` | omp config deployed to `~/.omp/agent/`, plus the `plugin/` tree (skills, agents, rules, and extensions), deployed to `~/.docks-kit/omp-plugin` and linked as the `docks-kit-omp` omp plugin |
| `SoT/toolchain.json` | Verified-version floors for external tools (see `docks-kit docs toolchain`) |
| `cli/` | This CLI (Effect 4 on Bun) plus bundled docs |
| `docks-kit` / `docks-kit.ps1` | POSIX and Windows launchers: host check, then the Bun source, with Bun auto-install |

## Design rules

- **Idempotent**: every sync step is safe to re-run. A sync with no change is
  a no-op.
- **Quiet on no-ops**: a re-run prints only real changes, warnings (with an
  install command for the platform when a tool is missing), and the summary.
  `--verbose` / `-v` also prints the no-op confirmations.
- **Additive by default**: keys and plugins that only the user added survive a
  sync.
- **Authoring and runtime split**: changes begin in `SoT/`. Build checks keep
  the generated payload of the npm bundle identical to `SoT/`.

## Where to go next

- `docks-kit docs sync-layers`: what a sync touches
- `docks-kit docs flags`: full flag reference
- `docks-kit toolchain`: doctor view of the external tools of this machine
