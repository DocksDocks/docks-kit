# Contributing to docks-kit

This guide covers working from a local checkout, where the code and config live, local checks, and how pull requests land. Read [AGENTS.md](AGENTS.md) for the rules coding agents follow in this repository, and [docs/PLAN.md](docs/PLAN.md) before plan work.

## Working from a checkout

```bash
git clone https://github.com/DocksDocks/docks-kit.git ~/projects/docks-kit
cd ~/projects/docks-kit
./docks-kit sync --dry-run
```

On Windows x64, use `.\docks-kit.ps1 sync --dry-run`.

Each checkout launcher checks the host platform first and exits immediately on unsupported hosts. On a supported host, it installs the pinned Bun version and `node_modules` if missing, then runs the TypeScript source directly. Unlike the published npm bundle, a checkout reads `SoT/` from disk at runtime, so edits to `SoT/` show up on the next `./docks-kit sync --dry-run` without rebuilding.

## Where things live

| Path | Purpose |
|------|---------|
| `SoT/.omp/` | omp source of truth (`AGENTS.md`, `config.yml`, `models.yml`, `mcp.json`, and `plugin/`, the source for `docks-kit-omp`) |
| `SoT/toolchain.json` | Verified version floors and upstream release metadata for external tools |
| `cli/src/` | Effect 4 CLI on Bun, split into `engine/`, `omp/`, `runtime/`, `scratch/`, `telemetry/`, `toolchain/`, `plan/`, `tidy/`, `update/`, `commands/`, `agentDocs/`, `skills/`, and `testGuard/` |
| `cli/talk/` | Source and design docs for the `talk` omp extension and tool (bundled into `SoT/.omp/plugin/extensions/talk.js`) |
| `cli/docs/` | Bundled offline CLI documentation served by `docks-kit docs <topic>` |
| `cli/scripts/` | Bundle, smoke, pin-sync, SDK-check, and verification scripts |
| `cli/test/` | Unit tests, backstop suites, and dry-run and mutation goldens |
| `docks-kit` / `docks-kit.ps1` | POSIX and Windows launchers that run checkout source with Bun |
| `install.sh` / `install.ps1` | POSIX and Windows installers for machines without Bun |
| `docs/PLAN.md` | Plan rules for this repository (plans live as GitHub issues) |
| `AGENTS.md` | Agent-facing engineering rules |

## Rules that catch people out

- **Edit `SoT/`, never `~/.omp/agent/`.** Sync deploys from `SoT/.omp/` and overwrites kit-managed files in the agent folder.
- **Preview every SoT edit.** Run `./docks-kit sync --dry-run` (or `.\docks-kit.ps1 sync --dry-run`) before a real sync.
- **Keep engine and config pull requests separate.** Put CLI engine changes and `SoT/` config changes in separate pull requests unless one requires the other.
- **Bump the version only on user-visible behavior changes.** Leave `package.json` alone for internal refactors, tests, or docs edits.
- **Regenerate derived files when inputs change.** Run `bun run regen` after editing `cli/talk/`, `SoT/toolchain.json`, or any skill's `SKILL.md`, `references/`, `scripts/`, or `assets/`. It updates skill dates, rebuilds `talk.js`, syncs Bun pins, and formats the repository.

## Local verification and editor setup

Use focused commands while iterating:

- `bun run test:changed origin/main` runs tests affected since `origin/main`.
- `bun run test:since` reruns tests affected since your previous run. The first run has no earlier record and runs the full suite.
- `bun run typecheck` reports TypeScript errors and Effect diagnostics in one pass.

For editor diagnostics, point your TypeScript language server at `node_modules/.bin/effect-tsgo tsc --lsp --stdio`.

Before committing, read your entire diff, then run `bun run check` once without editing files while it runs. That runs lint, typecheck, SDK check, unused-code check, comment budget, payload check, skill dates, format check, generated-file check, unit tests, and goldens against the exact bytes you plan to commit.

Two environment notes for local test runs:

- Unit tests require `jq` on Linux and macOS.
- In a shallow clone, run `git fetch --unshallow` first because the review-benchmark tests need `origin/main`.

## Pull requests and CI

CI runs on request, not on pushes or draft pull requests.

1. Open a draft pull request targeting `main` for every change, including prose and docs. Never push to `main` or rewrite its published history.
2. Update your branch against `main` and review the exact head and base commits, including any changed workflows, local actions, or CI commands.
3. A **maintainer with push access** marks the pull request ready (`gh pr ready <pr>`) to trigger `Full CI`. `parity.yml` rejects ready events from actors without push access.
4. If either commit changes after the review, repeat the review and request `Full CI` again. Return the pull request to draft (`gh pr ready --undo <pr>`), then have a maintainer mark it ready again (`gh pr ready <pr>`). Merge only after `Full CI` passes for the latest ready event and those exact commits.

Read [AGENTS.md](AGENTS.md) for the full landing rules. If a `Full CI` job fails, follow [Re-runs of failed jobs](SoT/.omp/plugin/skills/ci-speed/references/github-actions.md#re-runs-of-failed-jobs) before retrying anything.
