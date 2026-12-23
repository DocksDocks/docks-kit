# docks-kit

Portable configuration kit for AI coding agents. The **Single Source of
Truth (SoT)** directory `SoT/.omp/` deploys to the omp user-config location.
Clone once to get a consistent AI-assisted environment on supported Linux,
macOS, and Windows machines. Tuned for **token efficiency without sacrificing
quality**.

Supported harness: **Oh My Pi (`omp`)**.

## Quick start

```bash
git clone https://github.com/DocksDocks/docks-kit.git ~/projects/docks-kit
cd ~/projects/docks-kit
./docks-kit sync --dry-run  # preview the sync without a write
./docks-kit sync            # deploy the omp SoT
./docks-kit toolchain       # doctor view: verified-version floors for external tools
```

POSIX hosts use the `./docks-kit` launcher on Linux x64 and arm64 and on macOS
arm64. Windows uses `.\docks-kit.ps1` on x64. Each launcher runs the checkout
source with Bun and auto-installs Bun plus dependencies when needed. Hosts
outside this matrix fail immediately and never reach the Bun source.

Other install paths include global `bun add -g docks-kit`, the POSIX curl
installer, and the Windows PowerShell installer. To add only the kit plugin to
omp and keep your own omp configuration, run
`omp plugin install docks-kit-omp` and `bun add -g docks-kit`, without
`docks-kit sync`. See `./docks-kit docs install`.

Every install requires Bun. An npm-global install needs npm.
`jq` is optional doctor tooling; the unit tests need it on Linux and macOS.
`curl` is needed only to download Bun's
upstream installer when Bun is absent: by the POSIX launcher and installer, and
by sync's Bun bootstrap. The Windows launcher and installer use
Invoke-WebRequest.

## CLI

Run `docks-kit` for a short list of the commands, `docks-kit --help` for each
command and flag, and `docks-kit docs` for the documentation topics.

The CLI is a typed Effect 4 front-end on Bun. Mutation runs through the
domain modules under `cli/src/` (`engine/`, `omp/`, `runtime/`, `scratch/`,
`telemetry/`, `toolchain/`), with golden-regression coverage for dry-run
output, mutation snapshots, and command arguments. `package.json` pins
Effect, its Bun and Node adapters, and Vitest. `bun run typecheck` reports
TypeScript errors and Effect diagnostics in one pass. For the editor, use
`node_modules/.bin/effect-tsgo tsc --lsp --stdio`.

### Pull request checks

CI runs on request. Open a draft pull request. After reviewing the exact head
and base under `AGENTS.md` (Landing changes), a maintainer marks it ready
(`gh pr ready <pr>`) to request **Full CI**. See the
[re-run rules](SoT/.omp/plugin/skills/ci-speed/references/github-actions.md#re-runs-of-failed-jobs)
for failed jobs. For local feedback, run `bun run test:changed origin/main` or
`bun run test:since`; neither replaces the full gate.

### Key flags (`docks-kit sync`)

| Flag | Effect |
|------|--------|
| `--dry-run` | Preview without applying |
| `--verbose` | Also print no-op confirmations |

Full reference: `docks-kit docs flags`.

## How syncing works

- **Additive by default** — user-only settings keys and plugins survive a
  plain sync.
- **Idempotent** — every step is safe to re-run; no-change syncs are no-ops.
- **Toolchain floors** — `SoT/toolchain.json` records the kit-verified version
  floors for external tools (bun, omp, …). `docks-kit toolchain check` prints
  the full doctor table. Bun is the one managed install and is pinned to its
  verified version.
- **Command guards** — omp's policy for destructive shell commands: to
  remove, agents use the trash (`gio trash -- <path>`, or `trash <path>` on
  macOS) or remove a temporary file or directory with
  `docks-kit scratch remove`. omp denies `rm` of the home directory or `/`,
  `HOME` reassignment, every recursive `rm`, `find -delete`, `find -exec rm`,
  and `xargs rm`. The kit ships no omp prompt rule, so omp runs every command
  that no deny matches without a question, in subagents too. Details and
  gaps: `docks-kit docs command-guards`.
- **Agent cleanup (omp)** — `docks-kit scratch` creates agent temporary
  directories and removes agent temporary files and directories with checked
  paths. `docks-kit tidy` lists merged idle worktrees, their containers,
  orphaned processes, and idle scratch directories, and `docks-kit tidy
  --apply` removes them; `--report` lists other disk and memory use. The kit
  omp plugin `docks-kit-omp` exposes these as tools, reminds the agent of
  what it created, and runs the sweep at most once per 12 hours.

## Kit plugin

Sync writes the kit plugin `docks-kit-omp` to `~/.docks-kit/omp-plugin` and
links it into omp. The same plugin is on npm as `docks-kit-omp`, for the
plugin-only install. The kit plugin content comes from `SoT/.omp/plugin/`:

- **Skills** — the docks and plan-lifecycle skills, for example
  `plan-manager`, `plan-workspace`, `code-review`, `security`, and
  `refactor`, plus the `workspace-hygiene` and `talk` skills.
- **Agents** — the `code-reviewer` and `plan-reviewer` task agents.
- **Extensions** — `context-tree-nudge` names the context-tree node of
  each edited file, `hygiene` gives the agent cleanup tools and reminders,
  and `talk` lets live omp sessions send messages and questions to each
  other: the `talk` tool, the `/talk` command, `alt+t`, and `/talk handover`.
  `talk` needs omp 19.2.0 or later. `review-telemetry` stores one local row
  per reviewer dispatch in `~/.docks-kit/kit.db` after
  `docks-kit telemetry on`; it is off by default and sends nothing anywhere.
  With telemetry on, the `self-improvement` skill also drafts a report for
  the kit, on your machine, at the end of a session that had a failure, and
  asks you whether to continue. Only after your answer does it search
  DocksDocks/docks-kit for a duplicate, without the name of your project,
  and it files only the text that you approve.
- **Rules and commands** — six trigger rules that teach the safe form of a
  risky command, and the `/cleanup` command.

Report a problem with a skill, an agent, or the kit in
[DocksDocks/docks-kit](https://github.com/DocksDocks/docks-kit/issues).

## Repository map

| Path | Purpose |
|------|---------|
| `SoT/.omp/` | omp SoT (AGENTS.md, config.yml, models.yml, mcp.json, and the `plugin/` source of `docks-kit-omp`) |
| `SoT/toolchain.json` | Verified-version floors |
| `cli/src/` | docks-kit CLI (Effect 4 on Bun) and domain modules: `engine/`, `omp/`, `runtime/`, `scratch/`, `telemetry/`, `toolchain/`, `plan/`, `tidy/`, `update/`, `commands/`, `agentDocs/`, `skills/`, `testGuard/` |
| `cli/docs/` | Bundled offline CLI documentation topics (`docks-kit docs <topic>`) |
| `cli/talk/docs/` | Design docs for the `talk` extension and tool |
| `docks-kit` / `docks-kit.ps1` | POSIX and Windows launchers (Bun-from-source) |
| `install.sh` / `install.ps1` | POSIX and Windows global installers |
| `docs/PLAN.md` | Plan pointer and project plan rules; plans are GitHub issues |
| `AGENTS.md` | Agent-facing engineering rules |

## Platform support

| Platform | Architecture | docks-kit CLI | Sync engine |
|----------|--------------|---------------|-------------|
| Linux | x64 | ✅ | ✅ native |
| Linux | arm64 | ✅ | ✅ native |
| macOS | arm64 | ✅ | ✅ native |
| Windows | x64 | ✅ | ✅ native |

Details: `docks-kit docs platforms`.

## Releases

Tagging `cli-v*` attaches the bundle's source map `docks-kit.js.map` to the
GitHub release. npm publishes the exact package tarball through trusted
publishing with OIDC provenance. Source maps and release notes are available on
[GitHub Releases](https://github.com/DocksDocks/docks-kit/releases).
Bun compiles the installed bundle on first use. Later commands reuse the
compiled program in the package directory. The first command takes longer.
If compilation is unavailable, the launcher runs JavaScript. To use JavaScript
for every command, set `DOCKS_KIT_NATIVE=0`. See `docks-kit docs install`.
The checkout still runs the source and reads `SoT/` at run time.

The npm package ships the launcher and one minified JavaScript bundle
(`cli/dist/docks-kit.js`) with the `SoT/` files embedded at build time.
It includes `README.md`, the license and `THIRD_PARTY_NOTICES.md`. It installs
no dependencies. The last line of the bundle, `//# debugId=<hex>`, identifies
the map on GitHub. The package does not include that map.

## Deeper docs

- `docks-kit docs` - the documentation topics; `docks-kit docs <topic>` prints
  one (works offline, bundled with the CLI)
- [`AGENTS.md`](AGENTS.md) — engineering rules for agents working on the kit
