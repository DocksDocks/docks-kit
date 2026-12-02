---
name: verify
description: "Use when checking a change to docks-kit end to end: run the CLI the way a user does (sync dry run, toolchain doctor, removed target and flag), the dry-run goldens, the real omp on the kit trigger rules, the kit plugin smoke in an isolated omp state, the talk tool between two isolated omp processes, and the talk UI of an omp in a pseudo-terminal, and inspect exit codes and output lines. Not for unit tests (run `bun run test:unit`), lint, or a release."
metadata:
  updated: "2026-12-02"
---

# Verify docks-kit

docks-kit is a CLI that a user runs from the checkout (`./docks-kit`) or from the global install. Flows V1 to V4 run it from the repository root and read its exit code and output. V5 runs the real omp on the kit trigger rules. V6 links the kit plugin into the real omp in an isolated state. No flow writes to the home folder outside a docks-kit scratch folder: `sync --dry-run` plans the deploy only, the golden suite runs each case in its own temporary home, `omp ttsr test --rule` tests one rule file without loading other rules, and V6 writes only to its scratch folder and removes it at the end.

Hosts: the commands below are POSIX shell for Linux and macOS. On Windows, run `.\docks-kit.ps1` in place of `./docks-kit` for V1 and V4 and read the exit code from `$LASTEXITCODE`; for V2, read the omp row of `.\docks-kit.ps1 toolchain check`. V3 does not run on Windows: `cli/test/golden-dryrun.ts` exits 2 on a host whose executables need a suffix, because the snapshots are Linux-canonical. On Windows, run `bun run typecheck` and `bun run test:unit` instead; `bun run smoke:package` runs on POSIX hosts only, and the CI job `portable (windows-2025) checks` proves the global install of the bundle on Windows. V6 does not run on Windows: omp reads the home folder from `HOME` only on Linux and macOS, so `omp-smoke.ts` prints `FAIL omp-smoke.ts runs on Linux and macOS only` and exits 2.

## Prerequisites

| Need | Check command | Expected result |
|---|---|---|
| Bun at the CI pin | `bun --version` | `1.4.5` |
| omp at the toolchain floor | `omp --version` | `omp/19.2.1` |
| Dependencies installed | `test -d node_modules && echo present` (PowerShell: `if (Test-Path node_modules) { 'present' }`) | `present` |
| Checkout launcher (V6 scratch folders) | `./docks-kit --version` | One version line |
| bubblewrap (V6 `approval` mode, Linux only) | `bwrap --version` | One version line, for example `bubblewrap 0.11.1` |

## Drive and inspect

| Id | Flow | Command or tool action | Expected result |
|---|---|---|---|
| V1 | omp sync plan | `./docks-kit sync --dry-run; echo "exit $?"` | Each preview line starts with `[dry-run]`, and no line installs a plugin. The agent-folder previews name the agent folder `<agent>` that `cli/src/engine-native/ompPaths.ts` resolves. The config root is `~/<PI_CONFIG_DIR>` when `PI_CONFIG_DIR` is set and not empty, else `~/.omp`. The profile comes from `OMP_PROFILE` when it is set, also when it is empty, else from the legacy `PI_PROFILE`; the resolver trims the name first, and an empty value, `default`, or a name that is not valid selects the default profile. A named profile gives `<config root>/profiles/<name>/agent` and ignores `PI_CODING_AGENT_DIR`. With the default profile, `<agent>` is `<config root>/agent`, unless `PI_CODING_AGENT_DIR` is set and not empty: then it is that path, resolved against the current folder, and it can be any folder, also one inside `~/.agents` or `~/.claude`. The legacy-profile exception: when `OMP_PROFILE` selects the default profile and the trimmed `PI_PROFILE` is a valid profile name, a `PI_CODING_AGENT_DIR` whose text, not trimmed, is exactly `<config root>/profiles/<trimmed name>/agent` does not count, and `<agent>` is `<config root>/agent`. The engine prints a Bun install preview, `[dry-run] install Bun <pin> (kit-verified) -> <path>`, when it finds no Bun and curl is present; `<path>` can be any path. It can appear also under the checkout launcher `./docks-kit`, for example when the only Bun is on a relative `PATH` entry that the launcher finds and the engine does not. Then, in this order: (1) Two whole-file previews on each dry run, also when the target bytes already match: `[dry-run] cp embedded:SoT/.omp/AGENTS.md -> <agent>/AGENTS.md` and `[dry-run] cp embedded:SoT/.omp/mcp.json -> <agent>/mcp.json`. (2) Conditional YAML previews for `config.yml` and then for `models.yml`: `[dry-run] cp embedded:SoT/.omp/<file> -> <agent>/<file>` when the target does not exist, or `[dry-run] merge embedded:SoT/.omp/<file> -> <agent>/<file> (backup at <agent>/<file>.bak)` when the merge changes the target, and no line when it is in sync; then `[dry-run] prune <agent>/<file>: <entries>` when the deployed file holds retired entries, for example the formerly shipped `compaction.thresholdTokens: 231200`. (3) One kit plugin line, `[dry-run] sync embedded:SoT/.omp/plugin/ -> <home>/.docks-kit/omp-plugin`, not one `cp` line for each file. (4) Only when omp and git are present: `[dry-run] omp plugin uninstall --scope user docks@docks`, `[dry-run] omp plugin uninstall --scope user plan-lifecycle@docks`, `[dry-run] omp plugin marketplace remove docks` only when an omp registry lists the `docks` marketplace, and `[dry-run] omp plugin link <home>/.docks-kit/omp-plugin`. No `omp plugin install` line. Then `--- Sync complete ---`, a `Repo:` line, an `omp:` line, and `exit 0`. Observed 2026-11-27 on Linux x64 with omp 19.2.1, the default omp paths, and `config.yml` and `models.yml` in sync: 6 `[dry-run]` lines (the 2 whole-file `cp` previews for `AGENTS.md` and `mcp.json`, `sync embedded:SoT/.omp/plugin/ -> /home/<user>/.docks-kit/omp-plugin`, `omp plugin uninstall --scope user docks@docks`, `omp plugin uninstall --scope user plan-lifecycle@docks`, `omp plugin link /home/<user>/.docks-kit/omp-plugin`), a blank line, `--- Sync complete ---`, `Repo:     <checkout>`, `omp:      /home/<user>/.omp/agent`, `exit 0` |
| V2 | Toolchain doctor | `./docks-kit toolchain check 2>&1 \| grep -E '^omp '` | One omp row whose INSTALLED, FLOOR, and VERIFIED columns are equal and whose STATUS is `ok` |
| V3 | Dry-run goldens through the engine and the public CLI | `bun run golden:dryrun` | A line `golden-dryrun: OK (<n> case(s))` and exit 0 |
| V4 | Removed sync target and flag | `./docks-kit sync omp --dry-run; echo "exit $?"; ./docks-kit sync --dry-run --prune; echo "exit $?"` | First the sync help on stdout, then `ERROR` and `Unexpected positional argument: "omp"` on stderr, and `exit 1`. Then `unknown flag --prune for 'sync'` and `exit 2`. Observed 2026-11-19 on Linux x64: exactly these lines |
| V5 | Trigger rules on a large tool call, in the real omp | `bun .agents/skills/verify/scripts/ttsr-snippet.ts big-reset \| omp ttsr test --rule SoT/.omp/plugin/rules/git-safety.md --source tool --tool eval --file -`, then the same command with `big-quiet` | For `big-reset`, `Triggered (1)` and a `git-safety` line within a few seconds. For `big-quiet`, `No rules triggered. (evaluated 1)`. The `big-reset` snippet is a 21 KB eval cell with many `\"` escapes that ends with `sh("git reset --hard HEAD")`. The rules of 0.22.29 stayed quiet on it after 4.7 s: JavaScriptCore stopped at its match limit and reported no match, so the rule failed open |
| V6 | Kit plugin in real, isolated omp sessions | `bun .agents/skills/verify/scripts/omp-smoke.ts`, then repeat with `hooks`, `agents`, `talk` and `talk-ui`; on Linux with bubblewrap, also `approval --bwrap /usr/bin/bwrap` | All five modes exit zero, and `approval` exits 0. Load reports the linked kit plugin, the exact shipped skills, both review agents and the `talk` tool on the prompted request, no warnings, private registration and cleanup. `agents` shows that omp loads the skill of each review agent with the agent. `approval` shows that the native approval decision of each guard case matches the oracle. The sections below list the expected output for each mode. |

## V6 — Kit plugin smoke in an isolated omp state

`omp-smoke.ts` creates a scratch folder with the checkout launcher (`<checkout>/docks-kit scratch new`, never a `docks-kit` from `PATH`) and makes all omp state of the run live there. omp gets only `PATH`, `USER`, `LANG`, `LC_*`, and `TERM` from the environment, so no credential and no omp session variable reaches it. It also gets `HOME` set to a home folder in the scratch folder, `PI_CONFIG_DIR` set to a config root relative to that home, `XDG_STATE_HOME` and `TMPDIR` set to scratch folders, and `DOCKS_KIT_TALK_DIR` set to the private talk registry folder below. The scratch home holds a fresh `.cache/docks-kit/tidy.stamp`, so the session-start sweep of `hygiene.ts` (`docks-kit tidy --apply`) is not due and does not start. The script starts a fake local OpenAI-compatible model, runs `omp plugin link <checkout>/SoT/.omp/plugin`, and finds the package through the npm row `docks-kit-omp` of `omp plugin list --json`. It removes the scratch folder with the checkout launcher (`<checkout>/docks-kit scratch remove`) at the end, also after a failure. The run writes nothing outside the scratch folder and the private registry folder: the real `~/.omp`, the real `~/.cache/docks-kit`, the real `verify-gate.jsonl`, and the default talk registry folder stay unchanged. Use `--repo <path>` to test another checkout; the script then uses the launcher of that checkout. Use `--omp <binary>` to run another omp binary in place of `omp` from `PATH`, in each mode; the script resolves a relative path from the current folder. The `approval` mode below has its own isolation.

Each mode loads the shipped `talk` extension (`extensions/talk.js`), so each mode isolates the talk registry:

1. The script makes a private registry folder (mode 0700) with `mkdtemp` in the system temporary root, for example `/tmp/dkt-AbC123`, and sets `DOCKS_KIT_TALK_DIR` to it for each omp process, also in each environment that a mode derives for one session. A socket path in the scratch folder is too long for `sun_path`. The cleanup removes the registry folder with the scratch folder, also after a failure, SIGINT, or SIGTERM.
2. talk writes one entry file `<instance id>-<session key>.entry` for each registered session. The entry holds the `processId` of the omp process and the session folder `cwd`. The script starts omp directly, so `processId` is the process id of the omp child.
3. While each omp session that runs talk is live, the script reads the private folder and then the default talk registry folder of the user every 100 ms. The default folder is the folder that talk chooses without `DOCKS_KIT_TALK_DIR` (on Linux `/tmp/docks-kit-talk-<uid>`). The script reads both folders by the trust rules of talk (`cli/talk/transport/trustPosix.ts`). Each folder must be a folder of the user with mode 0700 below safe ancestors. The script reads an entry file only when it is a regular file of the user with mode 0600, with `O_NOFOLLOW` and `O_NONBLOCK`, up to the size limit of talk. An entry name that holds a named pipe or another object that is not a regular file is a failure. Thus an unsafe or unreadable folder fails the check at once and does not stop the run.
   - Each read scans the default folder, also when the scan of the private folder failed or found a rejected entry. The check fails at once when the default folder holds an entry with the process id of that omp child and its work folder, also when the private folder has no entry yet. The reason names the default folder, and it keeps the reason of a failed private scan beside it. Any such entry counts, also one that is not valid.
   - The check passes when the private folder holds a valid entry with that process id and work folder. A valid entry passes `decodeEntry` of `cli/talk/transport/registry.ts`: the schema, and the rules for the file name, the endpoint, and the socket path that talk peers apply. A private entry that talk peers reject fails the check at once.
   - Each check runs in a scan child process: the script starts `bun omp-smoke.ts registry-scan <JSON request>`, which reads the folders, matches the entries, and prints one JSON result line. The child only reads the registry folders. It refuses a malformed request: a cutoff that is not a finite time within the deadline from now, a final scan without registrations, or a registration that has no positive integer process id, no folder, or a session id that is not a string. The child leads its own process group. One deadline of 10 s from the launch of the child bounds the whole check. The script checks the result for the kind of the request before it ends the scan. At each end that is not a clean result, the script kills the whole process group, because a process that the child started, such as a macOS `ls -led`, can outlive the child: at the deadline, after an early exit, and after an invalid result. After an early exit or an invalid result the child was already reaped; the kill relies on the short time until the callback and on Linux and macOS giving out process ids in increasing order, so that no new process group gets the id in that time. A clean end sends no signal: a clean scan waits for each process that it started, so nothing remains to stop. A child that could not start has no process and no group, so the script sends no signal. The cleanup kills the group of each scan child that still runs, also after SIGINT or SIGTERM. The smoke does not run on Windows, so it has no Windows process tree kill. A file system call that stalls cannot stop the run: the script does not wait for the killed child to exit.
   - The polling cutoff and the deadline differ. The cutoff is 9 s after the launch of the child, 1 s before the deadline, so that the result reaches the script in time. No poll starts after the cutoff; the start of the child uses part of the 9 s. A poll that started before the cutoff sees a registration that appears before that poll lists the folder, and it can run until the deadline. When no poll that started before the cutoff found a valid entry, the check fails with `no valid entry of process ... in the polls that the scan child started before its cutoff, 9 s after its launch (the hard deadline is 10 s)`.
   - Each other end of the scan child has its own diagnostic. At the deadline, the script killed the child and its process group: `did not end within 10 s, so the smoke killed the scan child and its process group`. When the child exits with an error code or stops on a signal before it gives a result, the script reads that at the exit of the child, also when a process that the child started still holds its output open, and then kills the group: `ended early: the scan child ...`. Each result names the kind of its request (`attribution` or `final`). When the child exits 0 with output that is not one JSON object, or a result that does not fit the kind of the request (another kind, or for example a passed check without a valid instance id), the script kills the group: `gave an invalid result: ...`. When `bun` could not start the child, no process and no group exist: `could not start the scan child`. The two result decoders and the check state of a print session, with its final-answer hook and its command-timeout hook (below), live in `scripts/smokeScan.ts`, which `cli/test/unit/verifySmokeScan.test.ts` tests.
   - The script compares the folders after `realpath`. It only reads the default folder, and a missing default folder passes. An entry of another session, the peer of the same mode included, has another process id or folder, so it does not count for this session.
   - In the load mode, the `hooks` mode, and the `agents` mode, the fake model holds the first turn of each `omp -p` session until the check ends, so the session is live during the check. In the `talk` mode, `new_session` and `fork` each make a new registration of the peer. When RPC `get_state` gives the new session id, the check starts again for the peer, and the valid private entry must also have that session id. The check does not wait for `new-session-list` or `fork-list`, so a new registration only in the default folder gets the diagnostic that names the default folder, also when the list step fails. After the list step, the instance id of the private entry must be the instance id that the list showed.
   - The final scan: immediately before the smoke ends an omp process that it checked, while the process is still live, a scan child reads the default folder once more for the registrations of that process. It fails with the diagnostic that names the default folder, after `<session> before it ended:`, when the folder holds an entry with the process id and the work folder of a registration of that process (the session ids of a session change included). Thus a copy that a session writes to the default folder after its first check passed still fails the run. Each process gets its own final scan, and the `registry` line keeps the problem of each scan. The script tracks each omp process that runs talk at its spawn, with its process id and folder, before it waits for the process to become ready. In the load mode, the `hooks` mode, and the `agents` mode, the fake model holds the text answer that ends each `omp -p` session until its final scan ends. A session that reaches the command timeout of 120 s without that answer gets the same final scan before the script kills it. A session that is still live at the command timeout after its final scan ended gets a fresh bounded scan before the kill, and the `registry` line keeps the problems of all its scans. In the `talk` mode, the peer scan runs before the peer stdin ends in `closed-peer-not-live`, and the sender scan before the sender gets its last turn at the end of the mode. In the `talk-ui` mode, the TUI scan runs before `ctrl+d`, and the peer scan after the TUI omp exits and before the peer stdin ends. A TUI omp whose footer never shows and an RPC peer that never sends its ready line get their final scan before the cleanup ends them. With an omp before 19.2.0, talk is off, and the TUI omp has no final scan. After a failed step, the scans run before the cleanup ends each process. The final scan has the same deadline of 10 s and the same child, and its diagnostics start with `the final scan of the default talk registry folder`.
4. The line `registry` reports the check of all sessions of the mode: `ok registry: talk registered only in the private folder`. The last line, `registry-removed`, checks after the cleanup that the private folder does not exist.

The load mode writes no `config.yml`. It compares `omp skill list --json` with the linked plugin folders and the fixed `REQUIRED_SKILLS` list. Update that list only when adding, removing or renaming a skill on purpose. It checks the manifest for `./extensions/talk.js` and checks that the file exists. It checks both the task tool's agent list and the top-level `talk` tool on the first request for the fixture prompt. An earlier auxiliary request or a later request cannot supply either advertisement. Talk uses `loadMode: "essential"` so omp does not mount it as a Bash command.

Expected load output (`<checkout>` is the source checkout selected by the script or `--repo`; runtime state is private):

```text
docks-kit-omp -> <checkout>/SoT/.omp/plugin
skills: 35
skill names: accessibility,agent-first-setup,ci-speed,claude-md-migration,code-clarity,code-guardrails,code-review,code-reviewer,commit-discipline,context-tree,dep-vuln-workflow,design-tokenization,effect-ts,fix-workflow,lint-no-suppressions,make-interfaces-feel-better,plan-manager,plan-reviewer,plan-workspace,react-component-patterns,refactor,report-skill-issue,security,skill-agent-pipeline,skill-maintenance,solid,talk,tdd-workflow,test-coverage,type-safety-discipline,ultra-yolo,workspace-hygiene,write-skill,yolo,zoom-out
agents: code-reviewer,plan-reviewer
extensions: ./extensions/hygiene.ts,./extensions/verify-gate.ts,./extensions/context-tree-nudge.ts,./extensions/talk.js
talk tool: offered
warnings: 0
ok registry: talk registered only in the private folder
ok registry-removed
```

The `hooks` mode runs scripted `omp -p --mode json` sessions in a scratch Git repository with private Git configuration. Each session has its own `XDG_STATE_HOME`. The driver checks the event stream, provider requests, Git log and each `verify-gate.jsonl` log. Expected output, in order:

```text
ok install
ok gate-enforce-1-blocked
ok gate-enforce-2-blocked
ok gate-enforce-3-allowed
ok gate-enforce-trailer-allowed
ok gate-observe-commit-runs
ok gate-observe-log
ok gate-off-commit-runs
ok gate-off-no-log
ok gate-log-no-text
ok nudge-node-edit
ok nudge-root-edit-none
ok nudge-failed-edit-none
ok nudge-url-write-none
ok hygiene-scratch-tool
ok hygiene-temp-reminder
ok hygiene-stop-reminder
ok extensions-loaded
ok sessions
ok isolated
ok real-state
ok registry: talk registered only in the private folder
ok registry-removed
exit 0
```

| Line | Session and tool calls | Expected result |
|---|---|---|
| `gate-enforce-1-blocked`, `gate-enforce-2-blocked` | `DOCKS_VERIFY_GATE=enforce`: `bash` `git commit -m 'docs: fix typo'`, two times | Each call is blocked. Its tool result is an error with the reason that names the `Verified:` trailer. |
| `gate-enforce-3-allowed` | Same session: the same commit a third time | The gate allows the commit after two denials in one session. `git log` holds one new `docs: fix typo` commit. |
| `gate-enforce-trailer-allowed` | Same session: `git commit --allow-empty -m 'x' -m 'Verified: none - probe'` | The commit runs, and the last commit holds the trailer. |
| `gate-observe-commit-runs`, `gate-observe-log` | `DOCKS_VERIFY_GATE` unset (observe): one bare commit | The commit runs. The log holds one line with only the fields `time`, `session_id`, `cwd`, `mode` (`observe`), and `message_sources` (`["-m"]`). |
| `gate-off-commit-runs`, `gate-off-no-log` | `DOCKS_VERIFY_GATE=off`: one bare commit | The commit runs. The log holds no line. |
| `gate-log-no-text` | The logs of all gate sessions | No line holds the command or the message text (`git commit`, `fix typo`, `Verified`, `probe`). |
| `nudge-node-edit` | `edit` of `scripts/ci.mjs` | The edit succeeds. After the tool result, the event stream holds a separate added-context message (role `developer`) with `Edited files inside context-tree node(s): scripts`. The tool result itself does not hold that text. |
| `nudge-root-edit-none` | `edit` of the root `README.md` | The edit succeeds. No added-context message follows. |
| `nudge-failed-edit-none` | `edit` of `scripts/ci.mjs` with the stale snapshot tag of the first read | The edit fails. No added-context message follows. |
| `nudge-url-write-none` | `write` to `local://notes.md`; the session folder is inside the `scripts` node | The write succeeds. No added-context message follows. |
| `hygiene-scratch-tool` | The requests of a session with one `bash` `mktemp -d` call | A request lists the `scratch_new` tool with `Prefer it over /tmp`. |
| `hygiene-temp-reminder` | Same session: the `mktemp -d` result | After the tool result, an added-context message holds the reminder `Prefer a directory from the \`scratch_new\` tool`. |
| `hygiene-stop-reminder` | The same session leaves its temporary directory in place | A new user message at the fixture provider contains the stop reminder and the exact directory. |
| `extensions-loaded` | All sessions | omp reported no warning that names the linked plugin folder or `docks-kit-omp`, and no `Failed to load extension` record for a plugin file, `hygiene.ts` included. |
| `isolated` | The whole run | The `tidy.stamp` of the scratch home kept its modification time, so no hygiene sweep started. |
| `real-state` | The whole run | The real omp registry files kept their modification times. The real `verify-gate.jsonl` has no new line with a `cwd` inside the scratch folder. Lines that other omp sessions add during the run do not count. |
| `registry` | Each session, while it is live: the check from its start, and the final scan before its last answer | The private registry folder holds a valid entry with the process id of the session and the scratch repository as `cwd`, and the default talk registry folder holds no entry of the session, also in the final scan. |
| `registry-removed` | After the cleanup | The private registry folder does not exist. |

A `FAIL <reason>` line in the load mode, or a `FAIL <name>: <reason>` line in each mode, and `exit 1` mean that the check failed; the reason tells what the run saw. A warning count above 0 is a failure, and the `FAIL` line names each warning. `install` and `sessions` fail when an omp command exits with a status other than 0. `FAIL could not remove scratch folder <path>` and `exit 1` mean that the folder stays; remove it with `./docks-kit scratch remove <path>`. This line can also name the private registry folder.

### The `agents` mode

`omp-smoke.ts agents` proves skill delivery: omp sends the skill of each review agent to the agent's subagent before its first turn. It checks the delivered message, not a key spelling, so either spelling of the autoload declaration passes. The isolated `config.yml` sets `async.enabled: false`, so each `task` call waits for its subagent. The mode runs one `omp -p --mode json` session in the work folder of the run. On the opening request, the fake model reads the parameter schema of the `task` tool. It then calls `task` once for each agent of `REQUIRED_AGENTS`, one call per turn, with arguments in the shape of that schema. It answers each subagent request with the final text `agent smoke done`. A subagent request is a request without the `task` tool whose system prompt holds the body of the agent file. Expected output, in order:

```text
ok install
ok agent-autoload code-reviewer
ok agent-autoload plan-reviewer
ok extensions-loaded
ok sessions
ok isolated
ok real-state
ok registry: talk registered only in the private folder
ok registry-removed
exit 0
```

`agent-autoload <agent>` passes when a message of the first request of the `<agent>` subagent that is not a system message holds the body of `skill://<agent>/SKILL.md` of the linked plugin, without its frontmatter and with LF line ends (`\r\n` and a lone `\r` read as LF, and the closing `---` can end the file). Each agent gets its own line. The line of an agent fails, and the other line still runs, when its agent file is missing, unreadable (for example a folder), or has no body, when its `SKILL.md` is missing, unreadable, or has no body, when no request of its subagent arrived (the reason also names a `task` schema field that the fake model could not fill), or when the first request lacks the skill body: `FAIL agent-autoload <agent>: the first request of the <agent> subagent does not hold the body of skill://<agent>/SKILL.md`. The lines from `extensions-loaded` on are as in the `hooks` mode; the final registry scan runs before the first answer of the session after each dispatched subagent answered. Red baselines, each in its own ovnfs checkout of the candidate, with `bun .agents/skills/verify/scripts/omp-smoke.ts agents --repo <checkout>`: remove the autoload declaration (the `autoloadSkills:` or `autoload-skills:` line) from `SoT/.omp/plugin/agents/code-reviewer.md`; remove that agent file; or leave only the frontmatter in `SoT/.omp/plugin/skills/code-reviewer/SKILL.md`. Each gives `FAIL agent-autoload code-reviewer`, `ok agent-autoload plan-reviewer`, and `exit 1`. Then remove each checkout with `ovnfs rm <name>`. Observed 2026-12-02 on Linux x64 with omp 19.4.1: these lines for the three checkouts, also for a frontmatter-only `SKILL.md` without a final newline and for a folder at the agent file path, and `ok` for both agents on the candidate.

### The `approval` mode

`omp-smoke.ts approval --bwrap <path>` submits the guard cases of `cli/test/lib/ompGuardCases.ts` to the candidate omp and compares each native approval decision with the oracle `ompYoloOutcome` of `cli/test/lib/ompBashPatterns.ts`. The cases are each row of `DENIED` and `ALLOWED` as a direct `bash` call, and each row of `mountedCandidates` as `<name> '<row>'`, where `<name>` is the first Bash tool command that the `# Tool Commands` section of the opening request lists. Some rows name targets outside any scratch folder, so the mode submits no case outside a bubblewrap sandbox. `bun cli/scripts/omp-qualify.ts` (topic `toolchain`) runs this mode as its `approval` check and the five other modes as its `smoke` check.

The outer driver runs outside the sandbox and starts no omp:

1. Without `--bwrap`, or when the `bwrap` program or the omp binary does not exist, it prints `UNAVAILABLE approval: <reason>` and exits 3.
2. It makes the stage folder `omp-approval-stage-*` with the checkout launcher and copies into it, as regular files only: the module closure of `omp-smoke.ts` from a `Bun.build` metafile, the package tree of each bare import with its `package.json` dependency closure (`dependencies`, `peerDependencies`, and `optionalDependencies`; a missing optional one is skipped), `SoT/.omp/plugin/package.json`, and `SoT/.omp/config.yml`. It skips each dot-named entry in a package tree and refuses any other file type, so a link or a socket fails the stage. It then makes the run folder `omp-approval-run-*` with the launcher.
3. It runs itself again as the inner driver (`omp-smoke.ts approval-inner`) through `bwrap` with only these mounts and options. A file that a contained session needs is added to this list only when it holds no secret and no socket.

| Inside the sandbox | Source and access |
|---|---|
| `/usr` | Host `/usr`, read-only |
| `/bin`, `/lib`, `/lib64`, `/sbin` | The same links to `usr/…` as on the host; a host path that is not a link gets nothing |
| `/etc/ld.so.cache` | Host file, read-only |
| `/opt/bun/bin/bun` | The Bun that runs the outer driver, read-only |
| `/opt/checkout` | The stage folder, read-only |
| `/opt/candidate/omp` | The `--omp` binary, read-only |
| `/work` | The run folder, writable; the work folder of the inner driver |
| `/tmp`, `/dev`, `/proc` | `--tmpfs /tmp`, `--dev /dev`, `--proc /proc` |
| Options | `--unshare-all --die-with-parent --new-session --clearenv --chdir /work` |
| Environment | Only `PATH=/opt/bun/bin:/usr/bin`, `HOME=/work/home`, `TMPDIR=/tmp`, `LANG=C.UTF-8`, `PI_CONFIG_DIR=.omp-smoke`, and `XDG_STATE_HOME=/work/state` |

The inner driver starts the fake model on 127.0.0.1 and checks eight canaries in this order: the real home path does not exist, `/run` does not exist, `/run/user/<uid>` does not exist, no `.env*` file and no socket exists under the binds, a write to `/opt/checkout` fails, a connection to `1.1.1.1` port 80 fails, and the fake model answers on 127.0.0.1. At the first failed canary it prints `approval-unready <reason>` and exits 3 before any omp session. When all hold, it prints `approval-ready` on its standard output, which the outer driver keeps in memory; no file in `/work` decides the result. It then links a scratch plugin that holds only the kit plugin manifest with an empty `omp.extensions` list and no rules, so no kit extension and no trigger rule acts before approval. It writes `SoT/.omp/config.yml` plus the scratch-only overlay `tools.approval.bash: deny` as the isolated `config.yml`, and runs one `omp -p --mode json` session in which the fake model sends 50 `bash` calls per answer, one for each case. Each result is:

- `rule`: the tool result says `blocked by tool policy` and `Blocked by bash pattern: <rule>`. It must match an oracle `deny`.
- `other`: the tool result says `blocked by user policy`, so only the overlay stopped the call. It must match an oracle `allow` or `prompt`.
- `ran`: the command ran (a result that is not an error, or an error with an exit status). Each `ran` case is a difference.
- `unrecognized`: no result, or any other result.

After the last case, the inner driver prints one line `approval-result <JSON>`: each case with its command, kind (`direct` or `mounted`), result, rule, oracle, and difference flag, the counts of cases, differences, unrecognized results, and mounted cases, and `mountedEvidence`, which is `unavailable` when the opening request lists no Bash tool command or `mountedCandidates` is empty. The outer driver forwards `approval-ready` and `approval-result`, prints one verdict line, removes both folders with the launcher, and exits:

| Verdict line | Condition | Exit |
|---|---|---|
| `UNAVAILABLE approval: <reason>` | No readiness line: no `--bwrap`, a failed stage, a failed canary, or a `bwrap` failure | 3 |
| `INVALID approval: <reason>` | Readiness without exactly one valid result line, or with an unrecognized result, whatever the status | 4 |
| `MISMATCH approval: <reason>` | A valid result line with one or more differences | 1 |
| `PASS approval: <counts>` | A valid result line with zero differences and inner status 0; another inner status is `INVALID` | 0 |

A scratch folder that the launcher cannot remove prints `FAIL could not remove scratch folder <path>` and gives exit 4, whatever the verdict. The verdict never comes from the exit status of `bwrap` alone, because bubblewrap forwards the status of its child. Expected output with the omp 19.2.1 release binary and `--bwrap /usr/bin/bwrap`:

```text
approval-ready
approval-result {"cases":[...],"counts":{"cases":253,"differences":0,"unrecognized":0,"mounted":60},...}
PASS approval: cases=253 differences=0 unrecognized=0 mounted=60 mounted-evidence=available
exit 0
```

Observed 2026-12-02 on Linux x64 with bubblewrap 0.11.1: exactly this verdict line in 6 s, and the launcher removed both folders. Red cases: `--bwrap cli/test/fixtures/omp-qualify/bwrap-exit-1` prints `UNAVAILABLE approval: bwrap exited 1 before the readiness line`, and `--bwrap cli/test/fixtures/omp-qualify/bwrap-no-isolation`, which runs the inner driver on the host, prints `UNAVAILABLE approval: home canary: …`; both exit 3 with no `approval-ready` line and no omp session.

### The `talk` mode

`omp-smoke.ts talk` checks the `talk` tool of `cli/talk/` (#250) in two real omp processes:

1. It copies `SoT/.omp/plugin` to `<scratch>/plugin` and links the copy. The copy holds the shipped `extensions/talk.js` and the manifest entry `./extensions/talk.js`. The copy keeps each symbolic link as it is, and the mode writes nothing into it. A copy without `extensions/talk.js` or without the manifest entry fails `install`.
2. Both omp processes use the private registry folder of V6.
3. The isolated `config.yml` sets `tools.commands: false`. Thus omp gives `talk` to the model as a provider tool and does not mount it as a Bash command.
4. It starts the peer as `omp --mode rpc` and sends RPC commands to it: `prompt`, `get_state`, `get_entries`, `new_session`, and `fork`. Each RPC response must have `success: true`, and each `get_entries` response must have an `entries` array of objects and a `leafId` that names one of them. Each entry has a string `id`, a string `type`, and a `parentId` that is `null` or names another entry. Each `custom_message` entry has a string `customType` and a string or array `content`. Each talk entry has a string `content` and `details.messageId` of 16 lowercase hex digits. Else the step fails. A delivered message is the entry with `type` `custom_message`, `customType` `talk`, and `details.messageId` equal to the message id of the result. An absent message is one whose message id and payload text are in no field of any entry of an answer that continues the kept answer of the session: after the step, a sentinel talk message goes to the same session, and the answer that holds it must contain every entry of the kept answer with the same `parentId`, each talk entry of the kept answer must be there again as a talk entry with the same `details.messageId` and `content`, and the parent chain from its `leafId` must hold the sentinel and the kept leaf.

   The sender runs as `omp -p --mode json`. Both processes can make background requests under their own model ID. The fake model ignores complete host reminders and joins the remaining text parts of each user message. It uses the last user instruction or tool result, not an earlier event copied into the request. A handover request gets `ok` without advancing the script.

   The peer starts on `Reply with ok.` and replies to a delivered ask. It holds `SLOW-TURN: wait for the driver.` until release or the 30-second timeout. On success, the driver releases the peer after the cancel result and then checks that the cancelled message never arrived. The sender starts on `Do the scripted steps.`. Only the latest event can complete a pending call. A newer user instruction supersedes a copied result. The driver checks each opening prompt for `talk` before any scripted call.

Expected output of the `talk` mode, in order:

```text
ok install
ok talk-offered
ok talk-list
ok talk-send
ok handover-refused
ok talk-ask-reply
ok talk-queued
ok talk-cancel
ok new-session-list
ok new-session-send
ok new-session-old-instance-not-live
ok fork-list
ok fork-send
ok fork-old-instance-not-live
ok closed-peer-not-live
ok extensions-loaded
ok sessions
ok isolated
ok real-state
ok registry: talk registered only in the private folder
ok registry-removed
exit 0
```

| Line | Action | Expected result |
|---|---|---|
| `install` | Copy, link, and registry folder | Each omp command exits 0. The plugin copy has `extensions/talk.js` and the manifest entry `./extensions/talk.js`. The registry folder has mode 0700. |
| `talk-offered` | The first fixture turn of the peer (for the RPC prompt `Reply with ok.`) and of the sender (for the prompt `Do the scripted steps.`) | Each turn comes within 30 s and offers the `talk` tool. An auxiliary request before it does not count. The script makes no `talk` call before this check. |
| `talk-list` | Sender: `list`; again after 250 ms, at most 20 times | A line without `(this session)` shows the first 8 characters of the peer session id from RPC `get_state`. The script keeps the full instance id of that line. |
| `talk-send` | Sender: `send` with `to` set to the full peer session id | The result reads `Delivered:` and names the kept instance id. RPC `get_entries` of the peer holds the talk entry with that message id, and the answer of the turn that the message started comes after it. |
| `handover-refused` | Sender, a print-mode session: `handover` with `instance` set to the kept instance id and the note `talk smoke: handover note of the print session` (#260 H3) | The result holds `talk: the handover action needs an interactive omp session` and `Nothing was sent.`. No request that the fake model got during the call holds the handover template in a user message, so no side turn ran. A sentinel `send` to the same instance is delivered, the answer continues the `talk-send` answer, no entry holds the note, and no talk entry has `details.kind` `handover`. |
| `talk-ask-reply` | Sender: `ask` with `instance`. The peer model calls `reply` with `replyTo` set to the ask id. | The result of the waiting `ask` holds `**Reply from` and the reply text with the ask id. |
| `talk-queued` | RPC `prompt` `SLOW-TURN: wait for the driver.` makes the peer busy. Sender: `send` with `instance`. | The result reads `Queued:` and names a message id and the kept instance id. |
| `talk-cancel` | Sender: `cancel` with the message id and the instance id of the `talk-queued` result. Then the slow turn ends. | The result reads `Cancelled:` and names the same message id. When the peer is idle again, a sentinel `send` to the same instance is delivered, the answer continues the `talk-send` answer, and no entry of `get_entries` holds that message id or the payload text `talk smoke: while busy`. |
| `new-session-list` | RPC `new_session`. Sender: `list`, with the same retries. | The session id changed. A line shows the new session with an instance id that is not the old one, and no line shows the old instance id. Session ids of one run can start with the same 8 characters, so the check also compares the instance ids. |
| `new-session-send` | Sender: `send` with `to` set to the full new session id | As `talk-send`, for the new instance id. |
| `new-session-old-instance-not-live` | Sender: `send` with `instance` set to the old instance id, which the same sender process listed before | The result reads `talk: the send failed: not-live`. After 0.5 s, a sentinel `send` to the new instance is delivered, the answer continues the `new-session-send` answer, the peer is still in the new session, and no entry of that answer holds the message id or the payload text of that send. |
| `fork-list`, `fork-send`, `fork-old-instance-not-live` | RPC `fork` with `entryId` set to the last assistant message of the new session. Then the same actions as for `new_session`, with the instance id of `new-session-list` as the old instance id. | As the `new-session-` lines. Also, the answer that confirmed `fork-send`, which is the kept answer, holds the talk entry of `new-session-send`, which the fork inherited. The sentinel answer of `fork-old-instance-not-live` continues the kept answer, so it holds that entry again with the same `id`, `parentId`, `details.messageId`, and `content`. |
| `closed-peer-not-live` | After the driver confirms the peer exited, the sender calls `send` with the instance id from `fork-list`. | The result reads `talk: the send failed: not-live`. Without a confirmed exit, the check fails without sending. |
| `extensions-loaded`, `isolated`, `real-state` | The whole run; the warnings include the standard error of the peer | As in the `hooks` mode |
| `sessions` | Both omp processes | The sender exits 0 after its last turn. The peer exits 0 after its stdin ends. |
| `registry` | The peer from its start and the sender from its start; the script reads the result after `talk-offered`, while both wait. The peer again from the new session id of each `new_session` and `fork`, apart from the list step. The final scan of the peer before its stdin ends, and of the sender before its last turn. | As in the `hooks` mode, for each of the two processes, with the work folder of the run as `cwd`. After a session change, the valid private entry also has the new session id, and its instance id is the instance id of the list. Each final scan finds no entry of the registrations of its process in the default folder. An earlier failure can leave this check `not run`. A later failure does not reset a completed check. |
| `registry-removed` | After the cleanup | The registry folder does not exist. |

A failed scenario check stops the scenario. Each scenario line after it prints `FAIL <name>: not run, because an earlier check failed`. The lines from `extensions-loaded` on run in each case, except `registry`, which needs `talk-offered`.

### The `talk-ui` mode

`omp-smoke.ts talk-ui` checks the interactive parts of `talk` (#251, `cli/talk/ui/`) in a real omp in TUI mode: the list that `alt+t` opens, the compose and confirm views, the message card, `/talk handover`, and the `handover` action of the `talk` tool (#260). It links the same plugin copy and uses the private registry folder and the cleanup of V6 (steps 1 and 2 above). Then:

1. The isolated `config.yml` sets `tools.commands: false`, `startup.setupWizard: false`, `startup.checkUpdate: false`, and `marketplace.autoUpdate: "off"`. An interactive omp in a fresh home stops at the setup wizard unless `startup.setupWizard` is `false`.
2. It reads `omp --version`. omp 19.2.0 or later runs the checks below. An older omp runs the checks of "omp before 19.2.0".
3. It starts omp with the model `omp-smoke/talk-ui` in a pseudo-terminal of 240 columns and 50 rows (`Bun.spawn` with `terminal`, `TERM=xterm-256color`). The script writes key bytes and waits for screen text that shows after a mark. It takes the mark before it writes the key. It removes the ANSI codes, and it reads a carriage return or a cursor move as a line break. omp repaints by diff, so a search from an older mark could find a stale frame. Each wait fails after 30 s. The TUI omp is ready when its footer shows `omp smoke fake model`.
4. Start the RPC peer after the TUI footer appears. Starting both processes together once caused the peer to exit 1 in a fresh state folder. The `SMOKE-LIST` and `SMOKE-CARD` prompts make the peer call `talk`. The `SMOKE-HANDOVER` prompt makes the TUI model call `talk` with `action: "handover"`. Its side turn receives the draft for that case. An operator-started handover receives the `/talk handover` draft instead. Other turns receive `ok`.

Expected output of the `talk-ui` mode with omp 19.2.0 or later, in order:

```text
ok install
ok ui-ready
ok ui-list
ok ui-resize
ok ui-compose-send
ok ui-card
ok ui-handover
ok ui-tool-handover
ok ui-tool-handover-cancel
ok extensions-loaded
ok sessions
ok isolated
ok real-state
ok registry: talk registered only in the private folder
ok registry-removed
exit 0
```

| Line | Action | Expected result |
|---|---|---|
| `install` | As in the `talk` mode, and `omp --version` | As in the `talk` mode. Also, `omp --version` names a version `omp/<x>.<y>.<z>`. |
| `ui-ready` | Start the TUI omp, then the peer. Peer: `list` (prompt `SMOKE-LIST`); again after 250 ms, at most 20 times | The footer shows the model name. The peer list shows the own row and exactly one other row. The script keeps the instance id of each row. |
| `ui-list` | `ESC t` (`alt+t`) in one write | The screen shows the list title `talk sessions` and the peer instance id. |
| `ui-resize` | While the list is open: resize the pseudo-terminal from 240 columns straight to 1 column and 6 rows (`terminal.resize`). Then resize it to 240 columns and 50 rows again, and type `ESC t` (`alt+t`). | At 1 column no item row fits, so the list ends, and a complete frame (autowrap off `ESC [?7l` to autowrap on `ESC [?7h`, as in `old-notice`) after the resize has a row whose text is only `⤢`, the resize cue of omp's default `unicode` symbol preset. A pane narrower than 4 columns shows the symbol cue in place of a word, and at 1 column the cue shows only when omp measures it as one cell. omp 19.2.1 paints this frame at 1 column. After the resize back, the screen shows the list title `talk sessions` and the peer instance id again. After `alt+t`, the screen shows the footer with the model name, so the list closed. |
| `ui-compose-send` | `ESC t` (`alt+t`) opens the list again. Enter on the peer row, which the list selects first. Type `talk-ui smoke: composed hello`, then Enter. | The list shows the peer instance id. The compose view shows its placeholder and then the typed text. The confirm view shows `Send to <peer instance id>: type <code>`, without the provenance `(a handover that the agent started)`, and `Kind: message`. The script reads the code from that line. It types the first letter, waits for `Typed: <letter>_`, and then types the second letter in a separate write. RPC `get_entries` of the peer then holds a talk entry with the composed text. |
| `ui-card` | Peer: `send` with `instance` set to the TUI instance id and a message of four lines (prompt `SMOKE-CARD`) | The result reads `Delivered:`. The TUI screen shows the card header ``talk message from `<name>` · `<peer folder>` · <HH:MM>``, where `<peer folder>` is the work folder of the run. It shows the first three lines and `… 1 more lines`, and not the fourth line. omp's default card does not draw `… 1 more lines`. |
| `ui-handover` | Type `/talk handover <full peer session id>`, then Enter. The side turn gives the draft. Type `edited ` at the start of the draft, then `ctrl+s`. | The review shows the draft, and then the edited first line. The confirm view names the peer instance id without the provenance of `ui-tool-handover` and shows `Kind: handover`, and the script types the code as in `ui-compose-send`. RPC `get_entries` of the peer then holds a talk entry with `details.kind` `handover` whose content holds the whole edited text. |
| `ui-tool-handover` | Type `SMOKE-HANDOVER: hand the work over to the peer.`, then Enter. The TUI model calls `talk` with `action: "handover"` and `instance` set to the peer instance id. The side turn gives the draft `talk-ui smoke agent draft: continue the tool check.` and `Agent risks: none.` at once. In the review, with the keys of omp's editor: `super+a` (select all, the kitty sequence `ESC [97;9u`), then a bracketed paste (`ESC [200~` … `ESC [201~`) of `talk-ui smoke pasted summary.` and `Pasted next step.`. Then, each in its own write after the check of the key before it: `ctrl+a`, `ctrl+k` (cut to the line end), the typed text `Typed: `, and `ctrl+y` (yank). Then `ctrl+s`, and the code as in `ui-compose-send`. | Before the review shows the draft, the screen shows the waiting line ``talk: agent handover to <peer instance id> (`<name>`) · ⎋ cancels``, even when the side turn ends at once. The review shows the pasted last line. omp repaints the whole edited row, so after each editing key a complete frame must show the last row, trimmed, as exactly: `Pasted next step.` after `ctrl+a`; only the caret `▏` after `ctrl+k`, so the cut removed the text; `Typed: ▏` after the typing, so the typed text stands alone; and `Typed: Pasted next step.▏` after `ctrl+y`, so the yank restored the cut text. Before the script types the code, the confirm line reads `Send to <peer instance id> (a handover that the agent started): type <code>`, and the confirm view shows `Kind: handover`; the confirm lines of the flows that the user started never show this provenance. RPC `get_entries` of the peer then holds exactly one talk entry that the answer before the step did not hold: `details.kind` is `handover`, and the content is the head line that starts with `**Handover from ` and ends with `: the sender asks this session to continue its work.`, the trust line, and exactly the edited text `talk-ui smoke pasted summary.` and `Typed: Pasted next step.`. It holds neither `talk: agent handover to` nor `a handover that the agent started`. An answer of the peer comes after the entry, so the wake started a turn. The tool result in the next request of the TUI model is the whole allowed text of its outcome and nothing else: `Handover: ` and the `Delivered:`, `Queued:`, or `Submitted:` text of `OUTCOME_TEXT` in `cli/talk/tool/tool.ts`, then `Message id: <id>` and ``Instance: <peer instance id> (`<peer name>`)``. The message id is the one of the peer entry, and the name is the one of the own row of the peer list. So no excerpt of the draft can hide in the result. The TUI turn then ends with `ok`, and no later output shows `talk: agent handover to`: omp draws a status notice of an extension only after the tool call ends, so talk names the agent only in its own views. |
| `ui-tool-handover-cancel` | Repeat `SMOKE-HANDOVER` with `to` set to the peer's full session ID. Cancel one review with bare Escape. In another review, write encoded Escape (`ESC [27u`) and `z` together. In the last review, prepend Ctrl+S to that write. After **each encoded case**, type and submit that case's fresh focus-probe prompt in the restored composer. Finally compose `talk-ui smoke: sentinel after the cancelled handover` to the peer. | Each waiting line precedes its draft. Each call returns exactly `talk: the handover was cancelled. Nothing was sent.` Each turn ends with `ok` and shows no late handover notice for 500 ms. Inspect the prompt the fixture model received: only the open-review probe starts with `z`. The peer history continues with only the sentinel as a new talk entry. No draft arrives. |
| `extensions-loaded`, `isolated`, `real-state` | The whole run; the warnings include the screen text of the TUI omp and the standard error of the peer | As in the `hooks` mode |
| `sessions` | Both omp processes | The TUI omp exits 0 after `ctrl+d`. The peer exits 0 after its stdin ends. |
| `registry` | The TUI omp and the peer, after the peer starts and before the `ui-ready` list; the final scan of the TUI omp before `ctrl+d`, and of the peer after the TUI omp exits | As in the `talk` mode, for the TUI omp and the peer |
| `registry-removed` | After the cleanup | The registry folder does not exist. |

A failed check stops the flow in the same way as in the `talk` mode. The reason of a failed screen wait quotes the end of the screen text. The mode was run on Linux only; no macOS host was available.

#### omp before 19.2.0

omp before 19.2.0 has no reactive UI (#251 G7), so `talk` must turn itself off there with one notice (#251 a8, #248 a11). Run the mode with the omp 19.1.1 release binary: download `omp-linux-x64` and `SHA256SUMS.txt` from the GitHub release v19.1.1 of omp to one folder, run `sha256sum -c --ignore-missing SHA256SUMS.txt` there (expected: `omp-linux-x64: OK`), run `chmod +x omp-linux-x64` there only after the check passes, and run `bun .agents/skills/verify/scripts/omp-smoke.ts talk-ui --omp <folder>/omp-linux-x64; echo "exit $?"`. The TUI omp runs alone, and no peer starts.

Expected output, in order:

```text
ok install
ok old-omp
ok old-notice
ok old-no-command
ok extensions-loaded
ok sessions
ok isolated
ok real-state
ok registry-removed
exit 0
```

| Line | Action | Expected result |
|---|---|---|
| `old-omp` | `omp --version`, then start the TUI omp | The version comes before 19.2.0, and the footer shows the model name. |
| `old-notice` | Wait for the first complete frame that shows the notice; at the end, after `old-no-command`, wait until the output drains | The notice is one row: a `talk:` text that starts with `talk: this omp has no ` and ends with `talk needs omp 19.2.0 or later, so the talk tool is off.` Both the wait and the check use this one rule, so a frame that has the start and the end on two separate rows does not show the notice. The first complete frame that shows the notice only tells the script that talk is ready; it is not the check. A complete frame is the rows between autowrap off `ESC [?7l` and autowrap on `ESC [?7h`, with both markers received. The pseudo-terminal can split a frame between two reads, and a later frame can draw the notice again, so the script checks the notices one time, after `old-no-command` and before `ctrl+d`: it waits until no output comes for 1 s and no frame stays open, and then reads all complete frames. Each `talk:` text in a complete frame is the whole notice, no complete frame shows it two times, and all the complete frames show the same notice text. When `old-no-command` fails, this line reads `not checked`. |
| `old-no-command` | Type `/talk`, then Enter | omp gives `/talk` to the model as a prompt, and the screen shows the `ok` answer. So omp has no `/talk` command of the talk extension. omp 19.1.1 reads `/talk` as the shipped `talk` skill, so the prompt holds the skill text too. The skill hint requests that omp sends at its start also hold `/talk`, so the script reads only the requests after Enter. The model request of that prompt offers the built-in `read` tool and does not offer `talk`, so the tool is off too. |
| `extensions-loaded` | The whole run; the warnings include the screen text | No warning and no `Failed to load extension` record names the plugin copy, so `talk.js` loaded without an error. |
| `sessions` | The TUI omp | It exits 0 after `ctrl+d`. |

The other lines are as above. talk is off on this omp and registers no session, so this flow has no `registry` line. Observed 2026-11-27 on Linux x64 with omp 19.1.1 (the release binary matched its `SHA256SUMS.txt`): exactly these lines in 6 s, with the shipped `talk.js` and the drain wait of `old-notice`. The screen showed `Warning: talk: this omp has no jsx of @oh-my-pi/pi-tui, signal of @oh-my-pi/pi-tui, isUiNode of @oh-my-pi/pi-tui, @oh-my-pi/pi-tui/text/width. talk needs omp 19.2.0 or later, so the talk tool is off.`

## Failure signs

| Sign | Meaning | Next step |
|---|---|---|
| `=== GOLDEN MISMATCH` in V3 | The CLI output changed | Read the diff; when the change is intended, run `bun cli/test/golden-dryrun.ts --update-goldens`, then `bun run format` |
| omp row status `below-floor` or `above-verified` in V2 | The installed omp differs from `SoT/toolchain.json` | Check the omp release against the kit before you move the pin |
| V5 prints `No rules triggered.` for `big-reset`, or takes seconds | A condition scans the buffer in more than linear time, or hits the JavaScriptCore match limit | Run `bunx vitest run cli/test/unit/ompTriggerRules.test.ts cli/test/unit/ompTriggerBackstop.test.ts` and fix the condition that the shape guard or the Bun backstop names (`cli/docs/command-guards.md`, omp trigger rules) |
| V6 prints `skills:` other than 35, a `FAIL skills:` line, or misses an agent | omp did not load a skill or agent file of `SoT/.omp/plugin`, a folder moved, or a skill folder was added, removed, or renamed | Check the folders under `SoT/.omp/plugin/skills/` and `SoT/.omp/plugin/agents/`, and the `name` frontmatter of each `SKILL.md` and agent file. When the change adds, removes, or renames a skill on purpose, update `REQUIRED_SKILLS` in `omp-smoke.ts` and the count in this skill |
| V6 prints `FAIL extensions-loaded` or `warnings:` above `0` with `Failed to load extension` | A kit extension throws when omp loads it | Fix the file that the `FAIL` line names in `SoT/.omp/plugin/extensions/` |
| V6 prints a `FAIL gate-` or `FAIL nudge-` line | The gate or the nudge acted on the wrong command, path, or node | Check `checkCommand` in `SoT/.omp/plugin/extensions/verify-gate-core.ts` or `nudgeText` in `SoT/.omp/plugin/extensions/context-tree-core.ts`, and their adapters `verify-gate.ts` and `context-tree-nudge.ts` |
| V6 reports `no request from the omp session` or `no opening fixture request` | No request arrived, or none matched the fixture prompt and model | Check the private provider and the exact prompt `Reply with ok.`. These messages say nothing about the installed agents. |
| V6 reports `no task tool with an agent list` | The opening request did not offer a task description with an agent section | Check `# Available Agents` in the `task` description on that request. Only `agents missing from the task tool:` identifies missing names in that section. |
| V6 prints `FAIL hygiene-stop-reminder` | The completed turn did not produce the stop notice for the fixture directory | Check the `session_stop` handler and `stopReminder` in `hygiene.ts`. The fixture must receive the tool reply, the assistant's `ok`, then a new stop notice. A creation notice does not count. |
| V6 prints a `FAIL hygiene-` line | The `scratch_new` description or the temporary-file reminder lost its preference for scratch, or the reminder did not run | Check the `scratch_new` description and `SCRATCH_NOTE` in `SoT/.omp/plugin/extensions/hygiene.ts` |
| V6 prints a `FAIL` line that names `./extensions/talk.js` or `extensions/talk.js` (a missing file or manifest entry) | The shipped plugin has no `talk.js` bundle or no manifest entry for it | Run `bun cli/scripts/build-talk.ts --check`; when it reports a stale or missing bundle, run `bun cli/scripts/build-talk.ts` and check the `omp.extensions` list of `SoT/.omp/plugin/package.json` |
| V6 prints `FAIL install` with another reason, or the load mode prints `FAIL omp <command> exited` | An omp command exited with a status other than 0, omp kept no plugin state, `omp plugin list --json` has no `docks-kit-omp` row, `omp --version` names no version, or the private registry folder has the wrong mode | Read the reason on the `FAIL` line: it names the command, the path, or the output that failed. Check the omp binary (V2) and the scratch folder |
| V6 load mode prints `talk tool: missing` | The fixture prompt did not reach the provider, or its first request did not offer `talk` | If the request is absent, check the model and prompt in the fixture. If it arrived without `talk`, check `loadMode: "essential"` in `cli/talk/extension.ts` and rebuild `talk.js`. |
| V6 prints `FAIL registry:` with `no valid entry of process` | No poll that the scan child started before its cutoff, 9 s after the launch of the child, found a valid entry of the session in the private folder: talk did not load, did not register, or did not read `DOCKS_KIT_TALK_DIR`. A poll sees a registration that appears before it lists the folder, so a registration close to the cutoff can still count. With `and the session`, the peer did not publish the new session of `new_session` or `fork` | Read the `extensions-loaded` line and the warnings. Check `cli/talk/transport/folder.ts` and the registration in `cli/talk/extension.ts` |
| V6 prints `FAIL registry:` with `did not end within 10 s` | Timeout cancellation: the scan child of a registry check gave no result before the 10 s deadline, so the script killed the child and its process group. A scan stalled, for example because the macOS ACL listing (`ls -led`) or a file system call hung | Run `ls -led` on the folder that the line names and check that it ends at once. Check the folder trust check in `cli/talk/transport/trustPosix.ts` |
| V6 prints `FAIL registry:` with `ended early` | The scan child exited with an error code or stopped on a signal before it gave a result; the script read this at the exit of the child and then killed its process group | Run the child by hand to see its error: `bun .agents/skills/verify/scripts/omp-smoke.ts registry-scan '<request>'`. A malformed request exits 2 |
| V6 prints `FAIL registry:` with `could not start the scan child` | `bun` could not start the scan child: no process and no process group exist, and the script sent no signal | Check that `bun` runs (`bun --version`) and that the machine can start processes |
| V6 prints `FAIL registry:` with `gave an invalid result` | The scan child exited 0 but printed no JSON object, or a result that does not fit the kind of the request, for example a passed check without a valid instance id; the script killed its process group | Read the quoted output on the line. Check `scanProgram` and `runScanChild` in `omp-smoke.ts` |
| V6 prints `FAIL registry:` with `but the list shows` | The private entry of the new peer session has another instance id than the `list` of the sender | Check the registration after a session change in `cli/talk/extension.ts` and the listing in `cli/talk/tool/` |
| V6 prints `FAIL registry:` with `the default talk registry folder` | A session of the smoke registered in the default talk registry folder of the user, so an environment of the mode lost `DOCKS_KIT_TALK_DIR`. With `before it ended:`, the final scan found the entry: the session wrote it after its first check passed | Check that each environment that the mode derives starts from `run.env`, and that talk publishes each registration only in the folder that it chose at start. Do not remove the entry by hand while its omp process runs |
| V6 prints `FAIL registry:` with `which talk peers reject` | talk wrote a private entry that does not decode, or that has a wrong file name, endpoint, or socket path | Read the reason after `reject:`. Check `RegistryEntry` and `entryFault` in `cli/talk/transport/registry.ts` and the registration in `cli/talk/extension.ts` |
| V6 prints `FAIL registry:` with `is unsafe or unreadable` | A registry folder or one of its entries fails the talk trust rules: the folder is not a folder of the user with mode 0700, an ancestor is unsafe, or an entry name holds a named pipe, a link, or a file of another owner or mode | Read the reason: it names the path. When the default folder is at fault, inspect it with `ls -la`, and remove the object only when you know who made it |
| `FAIL talk-offered: the first fixture turn of the <peer or sender> took more than 30 s` | The responder did not identify an opening prompt before the deadline. It did not inspect that turn's tool list. | Check whether omp sent the prompt. If it did, compare its message format with `latestEvent` in `smokeTalkTurns.ts`. |
| `FAIL talk-offered: the first fixture turn of the <peer or sender> does not offer the talk tool` | The named process sent its opening turn without `talk` in the tool list. | Check `extensions-loaded`. If the extension loaded, check tool registration and whether omp offers `talk` as a provider tool instead of a Bash command. |
| V6 `talk` prints `the <action> call talk-sender-<n> took more than 30 s` | The driver did not receive a matching completion before the deadline. The message alone does not say whether a tool result arrived. | Check whether the tool ran and returned. If it did, check the call ID and the latest event. Run `bun run test:unit cli/test/unit/verifySmokeTalkTurns.test.ts`. |
| `talk` or `talk-ui` reports `the peer omp exit was not confirmed after SIGKILL` | The final 10 s wait ended without an exit event. A closed socket does not prove exit. | Repeat V6 with `bun --preload ./cli/test/fixtures/talk/unconfirmed-peer.ts` in place of `bun`. Require exit 1 and `FAIL sessions: fixture: peer exit was not confirmed after SIGKILL` followed by the stderr excerpt. For `talk`, also require `FAIL closed-peer-not-live: fixture: peer exit was not confirmed after SIGKILL`. All other checks must pass. Reject any `fixture: attempted post-close send` on stderr. |
| V6 `talk` reports another failure in `talk-`, `new-session-`, `fork-`, or `closed-peer-` | The step name identifies where the driver stopped, not which operation failed. | Read the reason after the step name. Check the named RPC command, tool result, or fixture operation. |
| V6 `talk` prints `FAIL handover-refused` | A print session did not refuse the `handover` action before its side turn: the result has no refusal, the fake model got a side-turn request with the handover template, the peer holds the note or a handover entry, or the call took more than 30 s because a flow opened in a session without a terminal | Check the refusals of `handoverFlow` in `cli/talk/extension.ts` and `runHandover` in `cli/talk/tool/tool.ts` (#260 H3) |
| V6 `talk-ui` prints `FAIL ui-ready` or `FAIL old-omp` with `footer with the model name` | The TUI omp did not start in the pseudo-terminal, for example because it shows the setup wizard | Read the screen text in the reason. Check `startup.setupWizard` in the isolated `config.yml` and the omp version (V2) |
| V6 `talk-ui` prints a `FAIL ui-` line with `the screen shows no` or `no talk entry` | A view, the card, or the review did not draw the expected text, or the send did not arrive in the peer session; the reason of a screen wait quotes the end of the screen | Run `node node_modules/vitest/vitest.mjs run cli/test/unit/talk`, and check `cli/talk/ui/` and `cli/docs/talk-ui.md` |
| V6 `talk-ui` prints `FAIL ui-tool-handover` or `FAIL ui-tool-handover-cancel` | The tool-started handover went wrong: no waiting line that names the agent and the instance before the review (`no waiting line`); the review did not take the select all, the paste, the line start, the cut, the insertion, or the yank (`pasted text`, `pasted last line after ctrl+a`, `last line cut by ctrl+k`, `typed text alone on the last line`, `last line restored by ctrl+y`, or a peer text that is not exactly the edited text); the confirm line lacks the provenance (`does not say "a handover that the agent started"`), or a flow that the user started shows it; the waiting line showed after the flow (`after the flow ended`); the result is not the allowed text (`is not the allowed text`, which also catches a draft excerpt); the peer entry is not the head, the trust line, and exactly the edited text, or holds the provenance; the peer holds another count of new talk entries; no peer answer followed the entry (no wake); or after a cancel, the sentinel answer does not continue the earlier answer, or a talk entry other than the sentinel arrived | Run `node node_modules/vitest/vitest.mjs run cli/test/unit/talk`, and check `handoverFlow` in `cli/talk/extension.ts`, the `AgentHandover` flow and its waiting view in `cli/talk/ui/command.ts`, the review in `cli/talk/ui/handover.ts`, the confirm line in `cli/talk/ui/views.ts`, and `dispatchResult` in `cli/talk/tool/tool.ts` (#260 H2, H4). A changed omp key binding for select all, line start, cut, or yank, or another caret glyph than `▏`, also fails the editing |
| V6 `talk-ui` with an omp before 19.2.0 prints `FAIL old-notice` or `FAIL old-no-command` | `talk` did not turn itself off on the old omp, or it showed another notice | Check the capability probe in `cli/talk/extension.ts` and `cli/talk/ui/host.ts` |
