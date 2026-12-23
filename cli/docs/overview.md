# docks-kit overview

docks-kit is a portable configuration kit for the Oh My Pi (`omp`) coding agent. Install it globally with Bun to deploy `SoT/.omp/` and keep the same skills, review agents, rules, extensions, and settings across Linux, macOS, and Windows machines. Or install only the `docks-kit-omp` plugin if you prefer to keep your own omp config.

## Pieces

| Piece | Role |
|-------|------|
| `SoT/.omp/` | omp config deployed to `~/.omp/agent/`, plus the `plugin/` tree (skills, agents, rules, and extensions) deployed to `~/.docks-kit/omp-plugin` and linked as the `docks-kit-omp` omp plugin |
| `SoT/toolchain.json` | Verified version floors for external tools (see `docks-kit docs toolchain`) |
| `cli/` | Effect 4 CLI on Bun plus bundled docs |
| `docks-kit` / `docks-kit.ps1` | POSIX and Windows checkout launchers that check the host, auto-install Bun, and run the TypeScript source |

## Design rules

- **Idempotent.** Every sync step is safe to re-run. A sync with no changes is a no-op.
- **Quiet on no-ops.** A re-run prints only real changes, warnings with a platform install command when a tool is missing, and the summary. `--verbose` or `-v` also prints no-op confirmations.
- **Additive by default.** Keys and plugins that only the user added survive a sync, except `config.yml` keys containing `/` directly under `retry.fallbackChains`.
- **Authoring and runtime split.** Changes begin in `SoT/`. A checkout reads `SoT/` at runtime; the npm bundle embeds it at build time.

## Where to go next

- `docks-kit docs install` for global, plugin-only, installer, and checkout routes
- `docks-kit docs sync-layers` for what a sync touches
- `docks-kit docs flags` for the full flag reference
- `docks-kit toolchain` for the doctor view of external tools on this machine
