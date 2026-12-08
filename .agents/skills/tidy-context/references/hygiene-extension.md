# docks-kit-omp hygiene extension

`SoT/.omp/plugin/extensions/hygiene.ts` (`docksKitOmp`) is the omp adapter. It
exposes `docks-kit scratch` and `docks-kit tidy --report` as tools, records the
resources that bash commands create, and starts the background sweep.
`SoT/.omp/plugin/extensions/hygiene-core.ts` holds its rules: the shell parser,
`detectResources`, the reminders, the resource checks, and `claimSweep`.

## Module rules

- At run time, `hygiene.ts` imports only `node:` modules and its core
  `hygiene-core.ts`, and the core imports only `node:` modules. Host types come
  only through `import type`. So omp loads the files without a package install.
- `resolveDocksKit` takes only an absolute PATH entry.
- Each event handler catches its errors or cannot throw, so a hygiene failure
  never stops a session. omp blocks a call when a `tool_call` handler throws.
- After an intended tool change, record the tool snapshot
  `cli/sdk-check/hygiene-tools.json` again with this command, then run
  `bun run format`. The command keeps the old snapshot when a step fails.

```bash
test -f cli/sdk-check/bun.lock && bun install --frozen-lockfile --cwd cli/sdk-check && snapshot="$(bun cli/sdk-check/tool-schemas.ts)" && staged="$(mktemp cli/sdk-check/hygiene-tools.json.XXXXXX)" && { printf '%s\n' "$snapshot" > "$staged" && bun -e 'const fs = require("node:fs"); const [staged, snapshot] = process.argv.slice(1); fs.chmodSync(staged, fs.statSync(snapshot).mode & 0o7777); fs.renameSync(staged, snapshot)' "$staged" cli/sdk-check/hygiene-tools.json || { rm -f "$staged"; false; }; }
```

## Resource detection

- Record only a path or ID that is literal in the command, or in output that
  one command owns. Otherwise give a generic note, not a ledger entry. A Docker
  resource whose daemon selection is not literal gets no ledger entry either.
- Add a detection rule in this order: the `TRIGGER` word, the detection, a
  `detectResources` case, and a handler case through `bash()` in the
  "extension handlers" test block. A `detectResources` case alone passes even
  when `TRIGGER` blocks the rule.

## Git stash entries

- The command text and the output cannot prove that a `git stash` command
  added an entry. So the `tool_call` handler keeps a snapshot of
  `git stash list`, and the result handler records only an entry that the
  snapshot does not hold.
- omp sends no `tool_result` for a call that it blocks or that the user
  denies. So the `tool_execution_end` handler removes the snapshot.
- The user or another session can add an entry between the two reads, and a
  default message does not prove the owner. So the reminder tells the agent to
  pop the entry only when its message is a unique message that the agent gave
  with `-m`. Otherwise the agent must not pop or drop it, and names it in the
  final answer. The extension takes no automatic action.
- When the worktree of the entry is gone, the reminder suggests no pop. A pop
  in another worktree would put the changes into a checkout of the user or of
  another task.

## Background sweep

- The claim (`claimSweep`) limits load. It does not protect files. Two
  sessions can still start `tidy --apply`. The second one finds `tidy-lock.db`
  held, or plans from the current state after the first one ends (SKILL.md
  `### Lock`).
- The stamp is written before the sweep runs, so a failed sweep waits a full
  interval. Its only trace is `tidy.log`.
- Residual: on Windows, a deny ACL on the claim file itself, not on its
  folder, reads as contention.

Tests: `cli/test/unit/ompKitPluginExtension.test.ts`.

## Shipping an edit

- `hygiene.ts` and `hygiene-core.ts` are part of the generated SoT payload.
  Follow the "Regenerate the payload" bullet in the root `AGENTS.md`.
- Sync deploys the plugin. That path belongs to `omp-sync-context`.
- The run-time cleanup rules for agents are in
  `SoT/.omp/plugin/skills/workspace-hygiene/SKILL.md`,
  `SoT/.omp/plugin/commands/cleanup.md`, and the trigger rules in
  `SoT/.omp/plugin/rules/` (`temp-and-background.md`, `worktree-location.md`,
  and `remote-cleanup.md`).
