# AGENTS.md

Canonical instructions for coding agents working on this project. Compatible with Oh My Pi (`omp`), OpenCode, VS Code Copilot, and any other [agents.md](https://agents.md/)-aware tool.

Pointers here name concepts, not coordinates — if a path or symbol moved, trust the stated purpose and re-locate it (grep the symbol) before acting.

## Repository purpose

Portable configuration kit for AI coding agents. The kit manages one coding harness, Oh My Pi (`omp`). Its Single Source of Truth (SoT) directory deploys to omp's user-config location through `./docks-kit sync`. Sync writes no `.agents` or `.claude` folder of its own; omp's folders follow `PI_CONFIG_DIR`, `PI_CODING_AGENT_DIR`, and `XDG_DATA_HOME`, so an override that points into one of those folders makes omp's files go there. Sync also writes the kit plugin to `~/.docks-kit/omp-plugin`. Clone once to get a consistent AI-assisted environment on supported Linux, macOS, and Windows hosts. The kit focuses on **token efficiency without sacrificing quality**. Every setting and hook minimizes token use while preserving rigorous output. When you add or edit anything, ask: *does this change reduce tokens without weakening correctness?*

omp uses this `AGENTS.md` file plus the omp SoT under `SoT/.omp/`.

docks-kit host support covers Linux x64/arm64, macOS arm64, and Windows x64. Hosts outside this matrix fail before either launcher runs the Bun source.

## Context tree

Per-folder conventions live in nested `AGENTS.md` nodes. An agent can load only the nodes from the root down to its working directory, so open the node for the folder you edit from this table. Edit the node, not this list, when a folder's rules change. `context-tree audit` checks this table against the AGENTS.md files on disk.

| Node | Governs |
|---|---|
| `docs/AGENTS.md` | Plan-record routing to `docs/PLAN.md` |
| `cli/AGENTS.md` | Effect CLI, EngineNative sync engine, bundled docs topics, build scripts, unit and golden suites, SoT notes |
| `.agents/skills/AGENTS.md` | Project skills; omp reads `.agents/skills/` directly |

## Repository layout (cross-cutting)

| Path | Purpose |
|------|---------|
| `docks-kit` / `docks-kit.ps1` | POSIX and Windows CLI launchers. Each rejects a host outside the support matrix, then runs the checkout source with Bun and auto-installs Bun plus `node_modules` when they are missing. A launcher never runs a file in `cli/dist/`. |
| `.oxlintrc.json` / `bunfig.toml` | Mechanical lint (correctness, suspicious, eqeqeq, no-var, prefer-const, no-unused) and the `bun fmt` code format settings (`[fmt]`) |
| `cli/` | Effect 4 CLI + bundled docs topics |
| `cli/talk/` | Source of the `talk` omp extension (messages between live sessions), outside the npm `files` list; `cli/scripts/build-talk.ts` bundles it into `SoT/.omp/plugin/extensions/talk.js`, which the kit plugin ships. Design: `cli/docs/talk-transport.md` |
| `SoT/toolchain.json` | Toolchain floors manifest (verified pins consumed by EngineNative; optional `upstream` source read by `docks-kit toolchain outdated`) |
| `SoT/.omp/` | Kit-owned omp SoT: `AGENTS.md`, `config.yml`, `models.yml`, `mcp.json`, and the kit plugin source `plugin/` |
| `install.sh` / `install.ps1` | POSIX and Windows global installers. Each installer stops on a host outside the support matrix before it downloads anything. |
| `.github/workflows/release-cli.yml` | `cli-v*` release: attaches the bundle's source map `docks-kit.js.map` to the GitHub release and publishes the npm package with provenance |
| `README.md` | Front door |
| `package.json` / `bun.lock` | npm package: `bin` = `cli/dist/docks-kit.js`, a minified bundle of the CLI and the generated in-memory SoT payload that `prepack` builds (`bun run build:bundle`); `cli/src` ships too, for the checkout launchers |
| `docs/PLAN.md` | Plan pointer and project plan rules. The plan record is a GitHub issue; no plan markdown is tracked. `docs/AGENTS.md` routes to it. |
| `AGENTS.md` | This file — tool-agnostic instructions |

Module map for `cli/` (engine axes, commands, kit store, test fixtures, and the build scripts): `cli/AGENTS.md`.

SoT notes (the shared prompt authorization, the omp deploy targets, the config and model merges, the retired inventories, the role map, the kit plugin sync, and the cleanup scope): `cli/AGENTS.md` (`### SoT notes`).

## Engineering rules

- **EngineNative and CLI rules** (idempotency, failure ledger, removed bash engine, Effect stack and skill routing, kit store, module boundaries): `cli/AGENTS.md`.
- **One sync.** `./docks-kit sync` deploys the omp SoT and takes no positional target. Combine it with `--dry-run` and `--verbose`.
- **Additive by default.** Keys present in deployed config but absent from SoT are preserved on default sync. This protects user-only additions, but means drift accumulates. The exceptions are the omp retired inventories: `ompRemovals.ts` force-prunes retired kit-owned keys, `bash.patterns` rules, and model blocks on every sync (see the omp SoT notes in `cli/AGENTS.md`). Sync has no removal flag.
- **Small, reviewable changes.** Bundled multi-concern PRs are harder to review and revert. Split an engine/CLI change and a per-tool config change unless the change requires atomicity.
- **Version bumps.** Bump `package.json` on user-visible behavior change; bump a `SoT/toolchain.json` `verified` pin only after testing that release. Refactors, splits, and doc edits bump nothing. An omp pin bump also raises the SDK and its two companion packages in `cli/sdk-check/package.json` to the same version, passes `bun run check:sdk`, and passes the `hooks` mode of `.agents/skills/verify/scripts/omp-smoke.ts` with the incoming release binary, after the checksum of that exact file matched and the binary reported the incoming version (`.agents/skills/verify/SKILL.md`, "Pin bump"), with no `FAIL` line.
- **Regenerate the payload.** After `SoT/` or `package.json` changes, run `bun cli/scripts/generate-sot-payload.ts`; `bun run check:generated` verifies it. After file moves, update the cited `metadata.source_files` paths so `skillMetadata.test.ts` passes.
- **Dry-run before a real sync.** Preview a change to the omp SoT with `./docks-kit sync --dry-run` before you run `./docks-kit sync`.
- **SoT prompt files are rules, not explanation.** `SoT/.omp/AGENTS.md` is loaded into agent sessions' prompt context — every line costs prompt tokens on every turn for every user. Restrict its content to rules, heuristics, and `<constraint>` blocks the agent must *act on* during a turn. Do NOT add inline source citations (`Source: …`, attributed quotes), "why this rule exists" preface text, version-watermarking trivia (e.g. "Distilled from X v2.0, captured 2025-11-07"), per-bug workarounds, or installation instructions. Provenance, motivation, and historical context belong in `AGENTS.md` (humans read once) or in commit messages — never in the SoT. For every line, apply the official test: …
- **Cache-invariance for kit-authored prompt surfaces.** Never put timestamps, counters, or mutable state into SoT prompt files, extension output that lands in the cached prefix, or tool definitions — cache breaks force cold-start writes. Dynamic context belongs in runtime-injected messages, such as the reminders that the kit omp plugin adds to tool results.

## Code style

- Bash: for launchers and installers, use `set -euo pipefail`, quoted variables, `[[ ]]` over `[ ]`, and function-scoped `local`.
- JSON and YAML config: edit the SoT (`SoT/<tool>/`) and run `./docks-kit sync`. Never edit deployed config under `~/.omp/agent/` directly.

## Security

- No secrets in SoT. The kit's SoT directories are committed; treat them as declarative config only.
- Treat external plugin marketplaces and installer downloads as untrusted input. Prefer download-then-run over `curl … | bash` so a truncated stream cannot execute a partial script.
- **Pin, never float.** Every kit-driven install of third-party software is pinned to a `SoT/toolchain.json` `verified` version, except the exemption in the next item — no `@latest` npm/bun installs (Shai-Hulud-class worm surface), no mutable action tags in workflows (commit SHAs only), installer scripts fetched from version tags where upstream supports it. New third-party install surface ⇒ manifest pin first. The rule also covers a transitive dependency whose declared range is a caret or tilde over a prerelease: `^4.0.0-rc.109` admits every later prerelease of the same version tuple, and a published install resolves that range fresh because `bun.lock` is not packaged, so a runtime pinned in `package.json` meets a newer sibling and the process fails at startup. The fix is an exact root pin plus both guards: the offline `cli/test/unit/dependencyPins.test.ts` and the clean-room `bun run smoke:package`. Moving the Effect release is therefore one lockstep commit: set `effect`, `@effect/platform-bun`, and `@effect/platform-node-shared` to the same version together, then run `bun run smoke:package`. The offline guard fails when a lag breaks a declared range. Its peer-range check fails when the installed `effect` is outside a non-optional peer range of the runtime closure. Its nested-copy check fails when `@effect/platform-node-shared` lags. A lagging `@effect/platform-bun` can keep every declared range satisfied (4.1.1 accepts `@effect/platform-node-shared` `^4.1.1`), so only the lockstep commit keeps it in step. Details: the `toolchain-context` skill and `cli/docs/toolchain.md`. A package that only the CLI bundle uses, such as `@babel/parser`, is an exact devDependency pin, and so is each of its runtime dependencies; `build:bundle` inlines what the CLI imports, so the published package installs none.
- **Exemption: the kit's own package.** `install.sh` and `install.ps1` end with `bun add -g --no-cache docks-kit@latest`, because a global installer that pinned itself would install a fixed old kit forever, and pinning it to `package.json` would request an unpublished version between the release-prep commit and the npm publish; `--no-cache` keeps a Bun package cache from before a release from resolving `@latest` to the older release, and `docks-kit update` passes `--no-cache` to Bun and `--prefer-online` to npm for the same reason. The `@latest` exemption covers `docks-kit` alone. Both installers still pin the Bun installer they download to the manifest's verified version. `cli/test/unit/hostTargets.test.ts` asserts that pin in all four launcher and installer scripts, and `cli/test/unit/install.test.ts` proves `install.sh` passes it to the Bun installer. Any new install surface, a new marketplace or plugin source included, needs a manifest pin first.
## Testing

Use `bun run check` for the full local gate. It runs Oxlint, native Bun format checks, `check:types`, `check:sdk`, generated-file checks, unit tests and both golden suites. `check:types` runs plain TypeScript and Effect diagnostics once. `typecheck` calls native `bun check` for plain types. `check:sdk` type-checks the omp extension adapters against the pinned omp SDK in `cli/sdk-check/` (`cli/AGENTS.md`, "SDK check package"). Keep the `@effect/language-service` plugin in `cli/tsconfig.json`; verify its exit behavior with `bun cli/scripts/verify-ci-tools.ts`. For editor diagnostics use `node_modules/.bin/effect-tsgo tsc --lsp --stdio`. Prove-red modes must exit nonzero for planted mismatches. Run `bun run format` after `--update-goldens`. Also verify user-facing changes with `./docks-kit sync --dry-run` and `bun run smoke:package`.

Use direct acceptance and focused regressions while iterating, then run the full unit/golden gate once at the pre-commit or release boundary. Reuse still-matching evidence; a later relevant edit invalidates only the affected rung and final gate, not every prior check.

Apply the test-purpose rule of the kit `tests` skill (`SoT/.omp/plugin/skills/tests/references/test-purpose.md`) to each test. `cli/test/unit/testGuard/repository.test.ts` runs `docks-kit tests guard` on `cli/test/unit` and `.agents/skills/review-benchmark/tests`.

Spawning-suite bundle and `DOCKS_KIT_TEST_CLI_ENTRY`: `cli/AGENTS.md`.

`test:unit` includes `review-benchmark` on Linux. That project needs `git`, `gpg`, GNU tar, util-linux `script` and full history with `origin/main`. Run `git fetch --unshallow` in a shallow clone. After raising the omp pin, refresh its transcript fixtures as `.agents/skills/review-benchmark/SKILL.md` specifies. macOS and the release gate use `test:unit:portable` for the unit and backstop projects.

## Landing changes

Open a draft pull request for every change to `main`, including prose. Update the branch, then review the exact head and base, including workflows, local actions and their commands. A maintainer with push access marks the draft ready to request `Full CI`. The full workflow of `Full CI` is `.github/workflows/parity.yml`. If the head or base changes or the run fails, convert the PR to draft and repeat the update, review and request; a failed or timed-out step of the candidate and a failed `request` always take this path. The one exception: when every failed job of the run failed outside the candidate (GitHub's job record shows that no runner was assigned to it) and the head and base still match the review, those jobs can run again on the same run. The eligibility evidence and the record follow `SoT/.omp/plugin/skills/ci-speed/references/github-actions.md`, section Re-runs of failed jobs. After the run completes, classify every failed job of the run, not only the jobs to re-run; the `Full CI` aggregate checks out no code, decides only from their results, and is not classified when a producer failed too. If one job does not qualify, the whole run takes the draft path. Before any re-run request, record each failed job with its conclusion, its runner and its started steps, the current `run_attempt`, and the attempt-specific `databaseId` of each job (`gh run view <run-id> --attempt <n> --json jobs`). Then re-run one job with `gh run rerun --job <databaseId>`, or several jobs with `gh run rerun <run-id> --failed`, which re-runs every failed job of the run. A rejected request prints a gh error and leaves `run_attempt` unchanged. Wait for a completed attempt higher than the recorded one; when it left a leg out, re-run that leg with `--job` and its saved ID only when a complete job read of that attempt shows that every failed job still qualifies. A re-run carries forward the result of each job that it does not select from the previous attempt, `request` too; the gate accepts only `success`. Each time `request` runs, it checks push access of the initial actor (`github.actor`) and of a different triggering actor. `Re-run all jobs` runs every job again, so it is slower. Before you adopt a run that a later attempt recovered, also when another maintainer started the re-run, require a complete job list of each earlier attempt and the record of each recovered job; a missing or partial list leaves the run unverified. Verify the ready event, the run, its latest attempt, the push access of the triggering actor of every attempt from 1 to that attempt (a carried-forward result can come from any attempt; a failed read or a missing actor leaves the run unverified), every job result of that attempt, and the tested commits. Before asking to merge, confirm that GitHub accepts the required `Full CI` from GitHub Actions on the tested candidate. A local pass, probe, skipped check or previous run cannot authorize merge. Do not push directly to `main`.

Never rewrite published `main` history to correct a routing mistake. Use a follow-up commit and say what happened.

## Skills

Project-skill authoring rules (scope, canonical layout, vendored `unslop`, citation constraint): `.agents/skills/AGENTS.md`.

**Vendored `unslop`.** The kit never runs the skills CLI. Only a maintainer refreshes the vendored `.agents/skills/unslop/` copy, with `npx skills@1.7.0 add cursor/plugins -s unslop -y -a universal`. The skills CLI 1.7.0 installs the `universal` agent into the project path `.agents/skills/`, which omp reads.

## Kit plugin content

`SoT/.omp/plugin/` holds skills at `skills/<name>/SKILL.md`, task agents at `agents/<name>.md`, and the extensions that `package.json` `omp.extensions` names. It ships 34 skills (the 32 docks and plan-lifecycle skills, `workspace-hygiene`, and `talk`), the `code-reviewer` and `plan-reviewer` agents, the `hygiene`, `verify-gate`, `context-tree-nudge`, and `talk` extensions, the trigger rules in `rules/`, and the `/cleanup` command. The `talk` extension is the generated bundle `extensions/talk.js`: `bun cli/scripts/build-talk.ts` writes it from `cli/talk/`, `bun cli/scripts/build-talk.ts --check` (part of `check:generated`) fails when it differs from a fresh build, and oxlint ignores it. After a rebuild, regenerate the payload, which embeds it. The `talk` skill tells the agent how to use the `talk` tool, `/talk`, `alt+t`, and `/talk handover`; `talk` needs omp 19.2.0 or later. A skill reports a problem in DocksDocks/docks-kit. `bun run check` checks this content with four tests in `cli/test/unit/plugin/`: `skills.test.ts` (layout and name, frontmatter, report section, shared copies, references, durable anchors, transform guard, trigger collisions, score floor), `contentHash.test.ts`, `agents.test.ts` (agent rules, score floor), and `extensions.test.ts` (each entry imports and has a default function export).
After a skill edit, run `bun cli/scripts/skill-content-hash.ts --write` to refresh its `metadata.content_hash` and `metadata.updated`; `--check` names each stale skill. The skill checks, the 16-point rubric, and the check data in `config.json` (floors, report section, shared-copy groups, transform list) are in `cli/src/skills/`, which `docks-kit skill guard` and `docks-kit skill score` also use; the agent, reference, trigger, extension, and content-hash checks are in `cli/scripts/pluginContent/`.

## Plans

Read `docs/PLAN.md` before plan work; `docs/AGENTS.md` holds the docs-folder rules. The canonical contract is `skill://plan-manager/references/plan-contract.md` in the docks-kit kit plugin. Use `plan-workspace` for setup, main-context `plan-manager` for the six phases, and read-only `plan-reviewer` and `code-reviewer` wrappers for review. Use direct implementation only for a clear, reversible, low-risk local diff with one bounded acceptance path. Otherwise follow the plan-manager decision. Plan issues are the live records. Leave `docs/plans/finished/` frozen.

## Notes for nested overrides

Per the agents.md open standard, place an `AGENTS.md` inside any subdirectory that needs different rules. The closest `AGENTS.md` to the file being edited wins; explicit user prompts override everything.

## Setup

```bash
# Clone and sync the kit
git clone <this-repo> ~/projects/docks-kit
cd ~/projects/docks-kit
./docks-kit sync --dry-run           # preview before applying
./docks-kit sync                     # deploy the omp SoT (additive)
./docks-kit toolchain check          # verify installed tools against SoT/toolchain.json floors
```

On Windows, replace `./docks-kit` with `.\docks-kit.ps1` in these checkout commands.
