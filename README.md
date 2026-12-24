# docks-kit

docks-kit packages a tested setup for the Oh My Pi (`omp`) coding agent. It ships engineering and workflow skills, read-only `code-reviewer`, `plan-reviewer`, and `review-verifier` task agents, a GitHub-issue plan-to-merge workflow, inter-session `talk`, workspace hygiene tools, and a CLI that syncs one config across Linux, macOS, and Windows. If you already maintain your own omp settings, you can install just the `docks-kit-omp` plugin instead.

The kit aims at fewer tokens with no loss of correctness.

## Install

Pick one of two routes.

### Option 1: Full kit with Bun

Install the CLI globally, preview what sync will touch, and deploy the omp config and plugin:

```bash
bun add -g --no-cache docks-kit@latest
docks-kit sync --dry-run
docks-kit sync
```

`--no-cache` forces Bun to fetch fresh package metadata instead of resolving `@latest` from a stale cache.

`docks-kit sync` requires `omp` and `git` to link `docks-kit-omp` into omp. Without `omp`, sync skips the plugin pass. Without `git`, sync writes the plugin files but skips plugin changes in omp.

If Bun is not installed on the machine yet, download and run the installer script to install Bun and `docks-kit`. Never pipe a remote script directly into a shell.

Linux and macOS:

```bash
tmp="$(mktemp)" && curl -fsSL https://raw.githubusercontent.com/DocksDocks/docks-kit/main/install.sh -o "$tmp" && bash "$tmp"; rc=$?; rm -f "$tmp"; (exit "$rc")
```

Windows PowerShell:

```powershell
Invoke-WebRequest https://raw.githubusercontent.com/DocksDocks/docks-kit/main/install.ps1 -OutFile "$env:TEMP\docks-kit-install.ps1"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$env:TEMP\docks-kit-install.ps1"
Remove-Item "$env:TEMP\docks-kit-install.ps1"
```

See [cli/docs/install.md](cli/docs/install.md) or run `docks-kit docs install` after installation for full installer details and checkout routes.

Run `docks-kit update` later to upgrade the CLI and re-sync active full-kit targets.

### Option 2: Plugin only with omp

Keep your own omp `AGENTS.md`, `config.yml`, `models.yml`, and `mcp.json`, and add only the kit skills, review agents, rules, and extensions:

```bash
omp plugin install docks-kit-omp
bun add -g --no-cache docks-kit@latest
```

Both commands matter. `docks-kit-omp` runs inside omp, and its plan, scratch, and tidy workflows call the `docks-kit` CLI on `PATH`.

Do not run `docks-kit sync` on this route. Sync deploys the kit's omp config files into `~/.omp/agent/` and links the local plugin copy in place of the npm package.

Without the kit config, `code-reviewer`, `plan-reviewer`, and `review-verifier` run on your default task model. To assign them separate models, add `modelRoles` and `task.agentModelOverrides` entries to `~/.omp/agent/config.yml`. Run `docks-kit docs install` for the exact YAML snippet.

To update a plugin-only setup, run:

```bash
omp plugin upgrade docks-kit-omp
docks-kit update --no-sync
```

## What you get

Sync writes the `docks-kit-omp` plugin to `~/.docks-kit/omp-plugin` and links it into omp. The standalone `docks-kit-omp` npm package ships the same plugin contents.

- **Skills.**
  - Planning and delivery: `plan-manager`, `plan-workspace`, `yolo`, `ultra-yolo`, `commit-discipline`, `ci-speed`.
  - Review and security: `code-review`, `security`, `dep-vuln-workflow`, `fix-workflow`, `tests`.
  - Design and refactoring: `refactor`, `solid`, `code-clarity`, `type-safety-discipline`, `code-guardrails`, `lint-no-suppressions`, `effect-ts`, `zoom-out`.
  - UI: `accessibility`, `design-tokenization`, `react-component-patterns`, `make-interfaces-feel-better`.
  - Repo setup and operations: `setup`, `agent-first-setup`, `context-tree`, `write-skill`, `skill-maintenance`, `workspace-hygiene`, `talk`, `report-skill-issue`, `self-improvement`.
- **Review agents.** Read-only `code-reviewer`, `plan-reviewer`, and `review-verifier` task agents for diff reviews, plan checks, and second-pass finding verification.
- **Extensions.**
  - `context-tree-nudge` names the nested `AGENTS.md` node governing each edited file.
  - `hygiene` gives agents cleanup tools, tracks scratch paths created during a session, and runs background sweeps at most once every 12 hours.
  - `talk` lets live omp sessions send messages and questions to each other via the `talk` tool, `/talk`, `alt+t`, and `/talk handover`. Requires omp 19.2.0 or later.
  - `review-telemetry` is off by default and sends nothing over the network. Turning it on with `docks-kit telemetry on` writes one local row per reviewer dispatch to `~/.docks-kit/kit.db`. With telemetry enabled, the `self-improvement` skill also drafts a local kit report after a session that hit a failure, then waits for your answer. Only after you confirm does it search `DocksDocks/docks-kit` for duplicates without naming your project, and it files only text you approve.
- **Rules and commands.** Six trigger rules teach the safe form of risky git and shell commands, paired with the `/cleanup` command.
- **Workspace hygiene CLI.** `docks-kit scratch` creates agent temp directories and removes temp paths within checked boundaries. `docks-kit tidy` lists merged idle worktrees, their containers, orphaned processes, and idle scratch directories. Run `docks-kit tidy --apply` to remove them, or `docks-kit tidy --report` to inspect other disk and memory use.
- **Command guards.** In omp, agents delete files through the system trash (`gio trash -- <path>` on Linux, `trash <path>` on macOS) or remove temporary paths with `docks-kit scratch remove`. The shipped config denies `rm` on `/` or `$HOME`, `HOME` reassignment, recursive `rm`, `find -delete`, `find -exec rm`, and `xargs rm`. The kit ships no omp prompt rule, so any command outside the deny list runs without pausing, including in subagents. See `docks-kit docs command-guards` for full rules and known gaps.

## How `docks-kit sync` works

- **Additive by default.** Settings keys and plugins you added stay untouched across syncs, except `config.yml` keys containing `/` directly under `retry.fallbackChains`, which the merge drops.
- **Idempotent.** Re-running sync with nothing new is a no-op.
- **Toolchain floors.** `docks-kit toolchain check` compares installed tools against the verified version floors in `SoT/toolchain.json`. Bun is the only tool sync bootstraps. When Bun is absent, bootstrap installs the verified version. It does not downgrade or lock an existing Bun installation.

Key flags for `docks-kit sync`:

| Flag | Effect |
|------|--------|
| `--dry-run` | Preview changes without writing files |
| `--verbose` | Also print no-op confirmations |

Run `docks-kit docs flags` for the full flag list and `docks-kit docs sync-layers` for exact merge behavior.

## Platform support

| Platform | Architecture | CLI | Sync engine |
|----------|--------------|-----|-------------|
| Linux | x64 | Supported | Native |
| Linux | arm64 | Supported | Native |
| macOS | arm64 | Supported | Native |
| Windows | x64 | Supported | Native |

### Prerequisites

- Every install requires Bun.
- `docks-kit sync` requires `omp` and `git` to link `docks-kit-omp` into omp. Without `omp`, sync skips the plugin pass. Without `git`, sync skips plugin changes.
- The bootstrap installers use `curl` on POSIX or `Invoke-WebRequest` on Windows only when Bun is absent.
- `jq` is an optional doctor tool.
- On Apple silicon Macs, run docks-kit from a native arm64 shell rather than Rosetta. See `docks-kit docs platforms`.

## Updates, native cache, and releases

`docks-kit update` upgrades the installed CLI and chains a sync for active full-kit targets. Pass `--no-sync` to update only the CLI.

On first use, Bun compiles the installed bundle into a native binary inside the package directory. That first command takes longer, and later commands reuse the compiled binary. If compilation is unavailable, the launcher falls back to JavaScript. Set `DOCKS_KIT_NATIVE=0` to run JavaScript on every command. See `docks-kit docs install` for cache rules and diagnostic options.

The npm package ships through trusted publishing with OIDC provenance. It contains the launcher, one minified JavaScript bundle (`cli/dist/docks-kit.js`) with `SoT/` embedded at build time, `README.md`, `LICENSE`, and `THIRD_PARTY_NOTICES.md`, with zero runtime dependencies. Download source maps (`docks-kit.js.map`, matched by the bundle's closing `//# debugId=<hex>` line) and release notes from [GitHub Releases](https://github.com/DocksDocks/docks-kit/releases).

## Offline docs and contributing

- Run `docks-kit` for a short command list, `docks-kit --help` for flags, and `docks-kit docs` for bundled offline topics (`docks-kit docs <topic>`).
- Read [CONTRIBUTING.md](CONTRIBUTING.md) to work from a checkout, run local checks, and open pull requests.
- Read [AGENTS.md](AGENTS.md) for engineering rules agents follow in this repository.
- Report a bug or skill problem in [DocksDocks/docks-kit issues](https://github.com/DocksDocks/docks-kit/issues).
