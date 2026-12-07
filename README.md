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
installer, and the Windows PowerShell installer. See `./docks-kit docs install`.

Every install requires Bun. An npm-global install needs npm.
`jq` is optional doctor tooling; the unit tests need it on Linux and macOS.
`curl` is needed only to download Bun's
upstream installer when Bun is absent: by the POSIX launcher and installer, and
by sync's Bun bootstrap. The Windows launcher and installer use
Invoke-WebRequest.

## CLI

```text
docks-kit sync [--dry-run]                      deploy the omp SoT to this machine
docks-kit update [--no-sync]                    self-update the kit (autodetects checkout vs global install), then sync
docks-kit --fast                                toggle omp fast mode for OpenAI/Codex models, then exit
docks-kit --ultrafast                           toggle omp ultrafast mode for OpenAI/Codex models, then exit
docks-kit toolchain [check|ensure <tool>|outdated]  verified-version floors for external tools
docks-kit scratch new|remove                    agent temporary files and directories
docks-kit tidy [--apply] [--report]             remove safe agent leftovers
docks-kit docs [topic]                          self-documentation (9 topics)
--help --version --wizard --completions    built-in
```

The CLI is a typed Effect 4 front-end on Bun; all mutation runs through
EngineNative in `cli/src/engine-native/`, with golden-regression coverage for
dry-run output, mutation snapshots, and command arguments. `package.json` pins
Effect, its Bun and Node adapters, and Vitest. `bun run check:types` reports
TypeScript errors and Effect diagnostics in one pass. `bun run typecheck` runs
the native Bun checker without Effect diagnostics. For the editor, use
`node_modules/.bin/effect-tsgo tsc --lsp --stdio`.

### Pull request checks

CI runs on request, not when a pull request opens, receives a push, or merges.
Open a draft pull request. Update it against `main`, then review that exact
candidate, including changes to workflows and commands they run. A maintainer
requests **Full CI** by marking the draft ready (`gh pr ready <pr>`).
If the head or base changes, or the run fails, convert the PR back to draft
(`gh pr ready <pr> --undo`). Repeat the update, review and request. A failed or
timed-out step of the candidate and a failed `request` job always take this
path. The one exception is a run whose failed jobs all got no runner, as
GitHub's job record shows; **Full CI**, which checks out no code and only
reads their failed results, does not count when a producer failed in the same
attempt. Those jobs can run again on the
same run while the head and base match the review. `AGENTS.md`
(Landing changes) has the full rule. The eligibility evidence follows
[Re-runs of failed jobs](SoT/.omp/plugin/skills/ci-speed/references/github-actions.md#re-runs-of-failed-jobs).
After the run completes, save the attempt number and the `databaseId` of each
job from `gh run view <run-id> --attempt <n> --json jobs`. Then re-run one job
with `gh run rerun --job <databaseId>`, or several jobs with
`gh run rerun <run-id> --failed`, which re-runs every failed job. A rejected
request leaves the attempt number unchanged. Wait until a higher attempt
finishes; when it left a leg out, re-run that leg with `--job` and its saved
ID only when a complete job read of that attempt shows that every failed job
still qualifies.
A re-run carries forward the result of each job that it does not select from
the previous attempt, and **Full CI** accepts only `success`. So verify that
the triggering actor of every attempt has push access. **Re-run all jobs** runs
every job again, `request` too, so it is slower.
Merge only when GitHub accepts the successful required check for that candidate.
The rule identifies GitHub Actions, not immutable workflow contents. A local
pass or a targeted `probe.yml` run cannot authorize a merge.

For local feedback, run `bun run test:changed origin/main` or `bun run test:since`.
The latter reruns a test file when a file that it loaded in its recorded run
is newer or was deleted, when it failed in its last run, or when it has no
record yet; with no saved run, it runs the full suite. Neither replaces the
full gate.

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
links it into omp. The kit plugin content comes from `SoT/.omp/plugin/`:

- **Skills** — 34 skills: 32 docks and plan-lifecycle skills, for example
  `plan-manager`, `plan-workspace`, `code-review`, `security`, and
  `refactor`, plus the `workspace-hygiene` and `talk` skills.
- **Agents** — the `code-reviewer` and `plan-reviewer` task agents.
- **Extensions** — `verify-gate` checks that each `git commit` carries a
  `Verified:` trailer, `context-tree-nudge` names the context-tree node of
  each edited file, `hygiene` gives the agent cleanup tools and reminders,
  and `talk` lets live omp sessions send messages and questions to each
  other: the `talk` tool, the `/talk` command, `alt+t`, and `/talk handover`.
  `talk` needs omp 19.2.0 or later.
- **Rules and commands** — six trigger rules that teach the safe form of a
  risky command, and the `/cleanup` command.

Report a problem with a skill, an agent, or the kit in
[DocksDocks/docks-kit](https://github.com/DocksDocks/docks-kit/issues).

## Repository map

| Path | Purpose |
|------|---------|
| `SoT/.omp/` | omp SoT (AGENTS.md, config.yml, models.yml, mcp.json, and the `plugin/` source of `docks-kit-omp`) |
| `SoT/toolchain.json` | Verified-version floors |
| `cli/src/engine-native/` | EngineNative sync/toolchain implementation |
| `cli/src/generated/sotPayload.ts` | Generated in-memory payload used by npm installs |
| `cli/` | docks-kit CLI (Effect 4 on Bun) + bundled docs topics |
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
Each `docks-kit` npm release runs one minified JavaScript bundle of the CLI and
its generated payload (`cli/dist/docks-kit.js`), so releases are versioned config
snapshots without shipping the authoring `SoT/` tree. The package does not ship
the source map; the bundle's last line `//# debugId=<hex>` matches the map of
the same release.

## Deeper docs

- `docks-kit docs <topic>` - overview, sync-layers, flags, toolchain, install,
  platforms, omp-models, omp-context, command-guards (works offline, bundled
  with the CLI)
- [`AGENTS.md`](AGENTS.md) — engineering rules for agents working on the kit
