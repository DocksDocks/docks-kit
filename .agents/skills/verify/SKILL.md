---
name: verify
description: "Use when checking a change to docks-kit end to end: run the CLI the way a user does (sync dry run, toolchain doctor, removed target and flag), the dry-run goldens, the real omp on the kit trigger rules, the kit plugin smoke in an isolated omp state, the talk tool between two isolated omp processes, and the talk UI of an omp in a pseudo-terminal, and inspect exit codes and output lines. Not for unit tests (run `bun run test:unit`), lint, or a release."
metadata:
  updated: "2026-12-14"
---

# Verify docks-kit

Run each flow from the repository root and read its exit code and output. No flow writes to the home folder outside a docks-kit scratch folder: `sync --dry-run` only plans, the goldens use a temporary home, `omp ttsr test --rule` loads one rule file, and V6 keeps all omp state in a scratch folder and removes it at the end.

Hosts: the commands are POSIX shell for Linux and macOS. On Windows, run `.\docks-kit.ps1` in place of `./docks-kit` for V1 and V4, and read the exit code from `$LASTEXITCODE`. For V2, read the omp row of `.\docks-kit.ps1 toolchain check`. V3 and V6 do not run on Windows. Run `bun run typecheck` and `bun run test:unit` there; the CI job `portable (windows-2025) checks` proves the global install on Windows. V6 has run on Linux only.

## Prerequisites

| Need | Check command | Expected result |
|---|---|---|
| Bun at the CI pin | `bun --version` | `1.4.5` |
| omp at the toolchain floor | `omp --version` | `omp/19.5.1` |
| Dependencies installed | `test -d node_modules && echo present` (PowerShell: `if (Test-Path node_modules) { 'present' }`) | `present` |
| Checkout launcher | `./docks-kit --version` | One version line. V6 runs this launcher by its absolute path, so it needs no `docks-kit` on `PATH` |

## Drive and inspect

| Id | Flow | Command or tool action | Expected result |
|---|---|---|---|
| V1 | omp sync plan | `./docks-kit sync --dry-run; echo "exit $?"` | Each preview line starts with `[dry-run]`, and no line installs a plugin (`omp plugin install`). The previews target the agent folder that `cli/src/engine-native/ompPaths.ts` resolves from `PI_CONFIG_DIR`, `OMP_PROFILE`, and `PI_CODING_AGENT_DIR`. The output ends with `--- Sync complete ---`, a `Repo:` line, an `omp:` line, and `exit 0` |
| V2 | Toolchain doctor | `./docks-kit toolchain check 2>&1 \| grep -E '^omp '` | One omp row whose INSTALLED, FLOOR, and VERIFIED columns are equal and whose STATUS is `ok` |
| V3 | Dry-run goldens through the engine and the public CLI | `bun run golden:dryrun` | A line `golden-dryrun: OK (<n> case(s))` and exit 0 |
| V4 | Removed sync target and flag | `./docks-kit sync omp --dry-run; echo "exit $?"; ./docks-kit sync --dry-run --prune; echo "exit $?"` | The sync help, then `Unexpected positional argument: "omp"` on stderr and `exit 1`. Then `unknown flag --prune for 'sync'` and `exit 2` |
| V5 | Trigger rules on a large tool call, in the real omp | `bun .agents/skills/verify/scripts/ttsr-snippet.ts big-reset \| omp ttsr test --rule SoT/.omp/plugin/rules/git-safety.md --source tool --tool eval --file -`, then the same command with `big-quiet` | For `big-reset`, `Triggered (1)` and a `git-safety` line within a few seconds. For `big-quiet`, `No rules triggered. (evaluated 1)` |
| V6 | Kit plugin in real, isolated omp sessions | `bun .agents/skills/verify/scripts/omp-smoke.ts`, then repeat with `hooks`, `agents`, `talk`, `talk-ui`, and `plugin-only` | Each mode prints no `FAIL` line and exits 0. `--repo <path>` tests another checkout. `--omp <binary>` runs another omp binary. For an omp pin bump, see [Pin bump](#pin-bump) |

### Pin bump

An omp pin bump raises `cli/sdk-check` to the incoming version, passes `bun run check:sdk`, and runs the V6 `hooks` mode with the release binary of that version. The checksum check must cover the exact file that `--omp` runs. In a docks-kit scratch folder, set `asset` to `omp-linux-x64` (Linux x64) or `omp-darwin-arm64` (macOS arm64) and `version` to the incoming version, for example `19.4.9`, and run this one chained command. It needs `gh` authenticated to `github.com` (`gh auth status --hostname github.com`) and a release whose workflow attests `SHA256SUMS.txt`:

```bash
curl -fsSL --fail-early --remote-name-all "https://github.com/can1357/oh-my-pi/releases/download/v${version}/${asset}" "https://github.com/can1357/oh-my-pi/releases/download/v${version}/SHA256SUMS.txt" && commit=$(gh api --hostname github.com "repos/can1357/oh-my-pi/commits/v${version}" --jq .sha) && expr "$commit" : '[0-9a-f]\{40\}$' > /dev/null && gh attestation verify SHA256SUMS.txt --hostname github.com --repo can1357/oh-my-pi --signer-workflow can1357/oh-my-pi/.github/workflows/ci.yml --source-digest "$commit" && grep -E "^[0-9a-f]{64}  ${asset}\$" SHA256SUMS.txt > asset.sha256 && sha256sum -c asset.sha256 && chmod +x "$asset" && "./$asset" --version
```

Do not split the chain. Each step runs only after the steps before it succeed, so the binary runs only after the attestation of the upstream release workflow, made from the commit of the release tag, which `expr` checks to be one full commit ID, verified `SHA256SUMS.txt` and the binary's own checksum matched it. Do not replace `--remote-name-all` with `-O`: `-O` saves only the first file. Do not add `--ignore-missing`: it passes when the list does not name the asset. On macOS without `sha256sum`, use `shasum -a 256 -c asset.sha256`. The binary must print `omp/<version>`.

Then run `bun .agents/skills/verify/scripts/omp-smoke.ts hooks --omp <scratch folder>/<asset>` from the checkout. It must print no `FAIL` line and exit 0. Then run `bun cli/scripts/omp-qualify.ts --omp <binary> --omp-version <version>`.

### Prove that a mode fails

- `agents`: in an ovnfs checkout, remove the `autoloadSkills:` or `autoload-skills:` line from `SoT/.omp/plugin/agents/code-reviewer.md`. Run `bun .agents/skills/verify/scripts/omp-smoke.ts agents --repo <checkout>`. Expect `FAIL agent-autoload code-reviewer`, `ok agent-autoload plan-reviewer`, and `exit 1`. Then remove the checkout with `ovnfs rm <name>`.
- `talk-ui` on an omp before 19.2.0: release 19.1.1 has no attestation. In a docks-kit scratch folder, set `asset` to `omp-linux-x64` (Linux x64) or `omp-darwin-arm64` (macOS arm64) and run `curl -fsSL --remote-name "https://github.com/can1357/oh-my-pi/releases/download/v19.1.1/$asset" && printf '%s  %s\n' <digest> "$asset" > asset.sha256 && sha256sum -c asset.sha256 && chmod +x "$asset"`, with the digest `04e9490f9394da6d6804474cc2e41eb3d18f8e26215df4b34bdd4ad4c0d8a401` for `omp-linux-x64` or `d5a3324acd98375a01698a1b0c018be48caed2956c8aa9044ad137fe43bc0400` for `omp-darwin-arm64`. On macOS without `sha256sum`, use `shasum -a 256 -c asset.sha256`. Run `bun .agents/skills/verify/scripts/omp-smoke.ts talk-ui --omp <scratch folder>/<asset>`. The mode runs the `old-` checks without a peer, and it must exit 0.
- Peer shutdown: repeat `talk` or `talk-ui` with `bun --preload ./.agents/skills/verify/scripts/unconfirmed-peer.ts` in place of `bun`. Expect exit 1 and `FAIL sessions: fixture: peer exit was not confirmed after SIGKILL`, followed by the stderr excerpt. For `talk`, also expect `FAIL closed-peer-not-live: fixture: peer exit was not confirmed after SIGKILL`. All other checks must pass. Reject any `fixture: attempted post-close send` on stderr.

## Failure signs

| Sign | Meaning | Next step |
|---|---|---|
| `=== GOLDEN MISMATCH` in V3 | The CLI output changed | Read the diff. When the change is intended, run `bun cli/test/golden-dryrun.ts --update-goldens`, then `bun run format`, and review the golden diff |
| V2 status `below-floor` or `above-verified` | The installed omp differs from `SoT/toolchain.json` | Check the omp release against the kit with [Pin bump](#pin-bump) before you move the pin |
| V5 prints `No rules triggered.` for `big-reset`, or takes seconds | A condition scans the buffer in more than linear time, or hits the JavaScriptCore match limit | Run `bunx vitest run cli/test/unit/ompTriggerRules.test.ts cli/test/unit/ompTriggerBackstop.test.ts` and fix the condition that the shape guard or the Bun backstop names (`cli/docs/command-guards.md`) |
| V6 prints `cleanup: retained` or `cleanup: unconfirmed` and exits 3 | The run could not confirm process cleanup or folder removal | A problem before the first removal keeps both folders. Remove such a folder with `./docks-kit scratch remove <path>` only when its `cleanup: retained` line names `the fresh member scan found no run member` and every other process group and daemon that the run reports has stopped. Otherwise, leave it. For a `cleanup: unconfirmed` line, or a `cleanup: retained` line that follows a removal, confirm that every reported process group, daemon, possible run member, and prior removal has stopped. If any state is unconfirmed, leave both folders. Otherwise remove what remains with `./docks-kit scratch remove <path>` |
| V6 reports `no request from the omp session` or `no opening fixture request` | No request arrived, or none matched the fixture prompt and model | Check the fixture provider and the prompt `Reply with ok.`. These messages say nothing about the installed agents |
| `FAIL hygiene-tool-scratch-new`, `FAIL hygiene-tool-tidy-report`, or `FAIL hygiene-tool-scratch-remove` | A hygiene tool call failed, or its folder is not where the check expects it | A `Validation failed for tool` result points to the tool schema in `hygiene.ts`. A refusal of `docks-kit scratch remove` points to the folder modes of the scratch home, or to the scratch `docks-kit` script in `<scratch>/bin`, which runs the checkout launcher |
| `FAIL hygiene-tool-printed-operand` or `FAIL hygiene-tool-recheck` with quoted `scratch_remove` calls | The scratch turns sent another path than `scratch_new` printed, or kept a folder after a failed folder check | Read the quoted calls, then run `bunx vitest run cli/test/unit/verifySmokeScratchTools.test.ts` |
| A `FAIL` line names `./extensions/talk.js` or `extensions/talk.js` | The plugin has no `talk.js` bundle or no manifest entry for it | Run `bun cli/scripts/build-talk.ts --check`. When it reports a stale or missing bundle, run `bun run regen` and check the `omp.extensions` list of `SoT/.omp/plugin/package.json` |
| `plugin-only` prints `FAIL npm-install`, `FAIL cli-older-notice`, `FAIL sync-row`, or `FAIL upgrade-refused` | omp did not install the package from the local registry, the npm install of `hygiene.ts` gave no CLI version notice, or `sync` did not replace the npm install with one link | For `npm-install`, run `bun cli/scripts/pack-plugin.ts <scratch folder>` and check the tarball. For `cli-older-notice`, run `bun run test:unit cli/test/unit/ompKitPluginExtension.test.ts -t "CLI version"`. For `sync-row` or `upgrade-refused`, run `bun run test:unit cli/test/unit/ompPluginInventory.test.ts` |
| The load mode prints `talk tool: missing` | The first request of the fixture prompt did not offer `talk` | Check `loadMode: "essential"` in `cli/talk/extension.ts`, then run `bun run regen` |
| `FAIL registry:` with `did not end within 10 s` | A registry scan stalled, for example on a hung macOS `ls -led` or file system call | Run `ls -led` on the folder that the line names and check that it ends at once. Check `cli/talk/transport/trustPosix.ts` |
| `FAIL registry:` with `ended early` | The scan child failed before it gave a result | Run the child by hand to see its error: `bun .agents/skills/verify/scripts/omp-smoke.ts registry-scan '<request>'`. A malformed request exits 2 |
| `FAIL registry:` with `the default talk registry folder` | A session of the smoke registered in the default talk registry folder of the user, so an environment of the mode lost `DOCKS_KIT_TALK_DIR` | Check that each environment that the mode derives starts from `run.env`. Do not remove the entry by hand while its omp process runs |
| `FAIL registry:` with `is unsafe or unreadable` | A registry folder or entry fails the talk trust rules | Read the path in the reason. When the default folder is at fault, inspect it with `ls -la`, and remove the object only when you know who made it |
| `FAIL talk-offered:` with `took more than 30 s` | The responder did not identify an opening prompt. It did not inspect the tool list of that turn | Check whether omp sent the prompt. If it did, compare its message format with `latestEvent` in `smokeTalkTurns.ts` |
| `talk` prints `the <action> call talk-sender-<n> took more than 30 s` | No matching completion came before the deadline. The message does not say whether a tool result arrived | Check whether the tool ran and returned. If it did, check the call ID and the latest event. Run `bun run test:unit cli/test/unit/verifySmokeTalkTurns.test.ts` |
| `talk` reports another failure in a `talk-`, `new-session-`, `fork-`, or `closed-peer-` step | The step name shows where the driver stopped, not which operation failed | Read the reason after the step name. Check the named RPC command, tool result, or fixture operation |
| `talk` or `talk-ui` reports `the peer omp exit was not confirmed after SIGKILL` | The final wait ended without an exit event. A closed socket does not prove an exit | Run the peer shutdown check of [Prove that a mode fails](#prove-that-a-mode-fails) |
| `FAIL ui-ready` or `FAIL old-omp` with `footer with the model name` | The TUI omp did not start in the pseudo-terminal, for example because it shows the setup wizard | Read the screen text in the reason. Check `startup.setupWizard` in the isolated `config.yml` and the omp version (V2) |
| `FAIL ui-ask-later` | The ask of the peer did not return with `Asked:`, the receiver did not accept the reply of the TUI session, or `get_entries` of the peer holds no talk entry of the kind `reply` with the ask id. The step reads tool results and entries, not a drawn view | Run `node node_modules/vitest/vitest.mjs run cli/test/unit/talk`, and check the ask path in `cli/talk/tool/tool.ts` and `cli/talk/tool/asks.ts`, and `receiveReply` in `cli/talk/tool/delivery.ts` |
| Another `FAIL ui-` line | A view, the card, or the review did not draw the expected text, or a send did not arrive | Run `node node_modules/vitest/vitest.mjs run cli/test/unit/talk`, and check `cli/talk/ui/` and `cli/talk/docs/talk-ui.md`. A changed omp key binding for select all, line start, cut, or yank, or a caret glyph other than `▏`, also fails `ui-tool-handover` |
| `FAIL old-notice` or `FAIL old-no-command` on an omp before 19.2.0 | `talk` did not turn itself off on the old omp, or it showed another notice | Check the capability probe in `cli/talk/extension.ts` and `cli/talk/ui/host.ts` |
