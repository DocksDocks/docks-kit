# Changelog

## 2026-12-26 - docks-kit 0.44.2: telemetry SQLite busy retries and ablation/model doc updates

### Fixed

- `docks-kit telemetry` read probes (`probeKitDb` in `cli/src/telemetry/kitDb.ts`) now retry transient
  `SQLITE_BUSY` failures during snapshot acquisition up to a 5,000 ms retry deadline while keeping non-busy
  errors immediate and leaving missing, v1, and closed WAL databases untouched (#775).

### Changed

- `SoT/.omp/plugin/skills/setup/references/ablation.md` parameterizes `--thinking <effort>`, requires
  pre-registering and holding fixed the supported task and judge models and thinking efforts across arms, and
  adds thinking-effort verification to the grading checks (#766).
- `docks-kit docs omp-models` (`cli/docs/omp-models.md`) records the 2026-12-26 directional held-out reviewer
  confirmation results backing `code_reviewer` at `openai-codex/gpt-6.3-astra:high` and documenting the
  cost-and-latency trade-off behind keeping `retry.fallbackChains` on `anthropic/claude-sonnet-5-6:high` (#774).

## 2026-12-25 - docks-kit 0.44.1: task effort tuning and Sonnet high reviewer fallbacks

### Changed

- `SoT/.omp/config.yml` lowers `modelRoles.task` from `anthropic/claude-opus-5-6:high` to
  `anthropic/claude-opus-5-6:medium` (#761).
- `SoT/.omp/config.yml` lowers `retry.fallbackChains` for `reviewer`, `code_reviewer`, and `plan_reviewer`
  from `anthropic/claude-sonnet-5-6:xhigh` to `anthropic/claude-sonnet-5-6:high`, backed by the six-config
  Claude reviewer benchmark on `dev-smoke-16` (#763).

## 2026-12-24 - docks-kit 0.44.0: context-aware command guards, cross-family review verifier, omp 19.8.14, and code reviewer upgrade

### Added

- Cross-family Stage 2 `review-verifier` read-only agent (`SoT/.omp/plugin/agents/review-verifier.md`),
  `modelRoles.review_verifier` (`anthropic/claude-sonnet-5-6:high`, fallback `anthropic/claude-opus-5-6:medium`),
  and optional Stage 2 verification wiring in `plan-manager` (`review-dispatch.md`) and `code-review` (#751).
- Durable architecture, layering, caching, and prerequisite-refactor rules in `plan-manager` (`practices.md`,
  `contract-grants.md`), `yolo`, and `ultra-yolo` (#742).

### Changed

- Context-aware command guards now run in the `hygiene.ts` `tool_call` handler (`hygiene-guards-core.ts`), parsing
  shell commands and `eval` code before execution instead of relying on coarse `bash.patterns` globs or large
  streaming regexes. Routine feature-branch pushes, local Docker and Podman cleanup, single-file `rm -f /tmp/...`,
  valid `<data>/agent-worktrees/<repo>/<name>` worktrees, `gh run/cache delete`, and non-production remote targets
  run without false blocks. Destructive local git commands (such as `git reset --hard` and `git clean`) and
  destructive remote production operations (remote Docker/Podman, production database and Kubernetes operations,
  `ssh`, and `rsync --delete`) use the `ask` tier and unlock in the main session for one retry after an approved
  `ask`, while catastrophic filesystem, git, and container operations stay unconditionally hard-blocked (#745).
- `docks-kit sync` now retires the eight previously shipped false-positive `bash.patterns` deny globs
  (`rm *-*[fF]* /*` and `*git push *$*`/`` *git push *`* ``) via `OMP_RETIRED_BASH_PATTERNS` while keeping all
  user-authored rules intact (#745).
- OMP TTSR rules in `SoT/.omp/plugin/rules/` are rewritten with compact linear regexes (84.2% smaller total size,
  from 115,533 to 18,239 bytes) and omit `worktree-location.md`, which `hygiene.ts` enforces directly (#745).
- `SoT/.omp/AGENTS.md` drops the `ask` requirement for feature-branch pushes and draft pull requests in the current
  repository and narrows migration asks to destructive migrations on shared or production databases, while
  `contract-landing.md` leaves ambient work untouched and works in a separate clean worktree when the checkout is
  dirty (after the hook check passes) without asking, and allows `docker compose down --volumes` for stacks and
  volumes the plan created (#745).
- The omp floor and verified pin move from 19.8.9 to 19.8.14. `docks-kit toolchain check` now reports an omp 19.8.9
  install as `below-floor`. To upgrade, run `omp update`, or use the manager that owns the install (#743, #754).
- `code-reviewer` gains the `ast_grep` and `web_search` read-only tools, and `plan-reviewer` gains `ast_grep` (it
  already had `web_search`). Both get a tighter finding bar, version-pinned official documentation checks (falling
  back to current documentation when unpinned), web-search privacy and URL citation rules, and aligned
  documentation-version rules across `SoT/.omp/AGENTS.md`, `practices.md`, `plan-reviewer`, and `yolo`;
  `plan-contract.md` classifies a read-only subagent dispatch that reads only the repository or official
  documentation as Effect `local` (#750, #753).
- `SoT/.omp/config.yml` promotes `modelRoles.code_reviewer` from `openai-codex/gpt-6.3-astra:medium` to
  `openai-codex/gpt-6.3-astra:high` while keeping `reviewer` and `plan_reviewer` at
  `openai-codex/gpt-6.3-astra:medium`, backed by the 3-run `dev-smoke-code-8` confirmation benchmark (#756).

## 2026-12-23 - docks-kit 0.43.2: review round guards, dispatch clarity, and React Strict Mode rule

### Fixed

- `docks-kit plan review-inputs` now refuses already-posted or regressed review round numbers before writing inputs or refs, prints the current `loops:` state on both plan and code runs, and reports `plan pass newer yes|no` in `delta facts:`. `docks-kit plan round-comment` also refuses regressed round numbers while keeping idempotent retries and exact-round refusals unchanged (#740, related to #507).
- `plan-manager` `review-dispatch.md` scopes the `re-entry` dispatch reason to the first round of a new loop in the same phase (`Plan pass:` for plan rounds, `Landing:` for code rounds) and covers a code round triggered by a newer plan pass under `new-head`. `plan-contract.md` scopes its `delta` checklist to code rounds and states that no newer plan pass may follow round k-1 (#739, related to #507).
- `react-component-patterns` `effects.md` documents that React Strict Mode runs setup, cleanup, and setup again while mounted in development, limits setup resets to shared state that outlives an effect run, keeps per-run cancellation flags local, and forbids permanently marking a component closed or unmounted in cleanup without clearing that mark in setup (#738, closes #673).

## 2026-12-22 - docks-kit 0.43.1: omp 19.8.9 and Claude 5.6 models

### Changed

- The omp floor and verified pin move from 19.7.1 to 19.8.9. `docks-kit toolchain check` now reports an omp 19.7.1
  install as `below-floor`. To upgrade, run `omp update`, or use the manager that owns the install.
- `SoT/.omp/config.yml` moves all Anthropic role and fallback selectors from `claude-opus-5-5` and
  `claude-sonnet-5-5` to `claude-opus-5-6` and `claude-sonnet-5-6` at the same thinking levels.
- `SoT/.omp/config.yml` sets `task.capEffortAtParent: false` so subagents and reviewer fallbacks keep their
  configured effort levels under omp 19.8.9 instead of taking the parent session's effort ceiling.

## 2026-12-21 - docks-kit 0.43.0: native startup for installed commands

### Changed

- Bun compiles the installed bundle on first use. Later commands reuse the compiled program.
  To run JavaScript instead, set `DOCKS_KIT_NATIVE=0`. The checkout still runs the source (#686).
- The Effect skill now shows when to use `bun check` and why the Effect checker must still run.
  Only the Effect checker reports a discarded Effect (#648).
- New projects and explicit upgrades now check the versions of the JavaScript tools they use (#653).
- `docks-kit --version` and `docks-kit -v` start faster. Other commands now load plan operations only
  when they need them (#664).
- Full CI now runs Linux tests in five parallel groups. Maintainers can warm the Bun and package caches
  from `main` with the manual `warm-ci.yml` workflow. Pull requests only read those caches (#632).
- The minimum and tested Bun version is now 1.5.0. Both checkout launchers reject older versions, even when
  dependencies are up to date. If needed, add the Bun directory to `PATH`. Run `bun upgrade` (#631).

### Fixed

- `tidy --report` no longer counts a detached Git head as a merged branch or a scheduler
  setting as a job. A preview reuses a successful process list (#638).
- `plan list --stale` reports unknown activity if the assignee changes between reads. It skips
  label history for plans it filters out. Large plans now check shared files faster (#637).
- `agent-docs agent-first check` ignores removed skills, still reports empty ones, and finds nodes
  in folders with line breaks. It reuses Git file lists within one check. `skill guard` checks the
  last duplicate description. `tests guard` now detects literal assertions through TypeScript
  angle-bracket casts and resolves names faster in deeply nested scopes (#636).
- The compiled CLI now handles a leading `--` like a Bun script. When `docks-kit update` needs to
  install dependencies or run sync, it now starts Bun instead of calling itself. For compiled builds,
  put the absolute directory of a separate Bun executable first on `PATH`. On Windows, run the
  updater from a different directory. The update keeps the selected Bun drive even if the checkout
  is on another drive. If Windows refuses to start a command after a pull, the updater tells you
  how to finish the dependency install. If the package moves, sync uses its new directory. If the
  updater cannot start the package manager or determine the global install directory, it reports
  which step failed and how to retry (#664).
- `docks-kit sync --dry-run` and `docks-kit sync` now reject changes that break a reference in
  `config.yml` or redirect it to another value. They keep the files and the previous backup (#635).
- On first install, `docks-kit sync` now keeps a `config.yml` that another process creates. The file system must
  support hard links. A cleanup error after installation no longer prevents the restart notice (#663).
- `docks-kit toolchain check` now checks tools in parallel and reports prereleases as older than the corresponding
  release. After startup, the CLI limits how long it waits for version checks during diagnosis, checkout updates
  and plan commands. The checkout launchers still check Bun before that limit applies (#634).
- On macOS, `docks-kit telemetry status` and `docks-kit plan stats` can now read `kit.db` after the last writer
  closes it (#641).

## 2026-12-17 - docks-kit 0.42.2: omp 19.7.1

### Changed

- The omp floor and verified pin move from 19.7.0 to 19.7.1. `docks-kit toolchain check` now reports an omp 19.7.0
  install as `below-floor`. To upgrade, run `omp update`, or use the manager that owns the install (#628).

## 2026-12-17 - docks-kit 0.42.1: follow-up and land-check fixes from the reviews of 0.42.0

### Fixed

- `docks-kit plan follow-up` now refuses a zero-page issue list (`[]`, which gh prints for a successful answer with no
  body) through the issue-list failure path, so the final lookup permits no manual filing without a fresh list. A page
  with no issues stays valid. Its permit text now says to run `follow-up` again with `--reuse-only` after the manual
  filing. The plan contract's Follow-up issues item 2 says which exit 1 refusals to fix and rerun (an argument or option
  refusal, a failed GitHub request) and that any other exit 1, such as a pending response of an older round or two
  matching issues, stops with no rerun. Filing recovery posts the record of a code pass only after the landing currency
  check passes, and says that a 201 is evidence that no create request was sent only while the original lock stays.
  The ultra-yolo Merge without the question runs the landing currency check before the filing check and again after
  it (#622).
- `docks-kit plan land-check`: gate 2 refuses a Full CI job ID that two attempts of the verified run list, also when
  the verified attempt lists it, and counts a second Full CI check run of the verified attempt as a second job of that
  attempt. A rejected response value prints with its JSON form when it is not a string or a number of the expected
  type, as in `reads ["success"], not success`, and such a value no longer stops land-check without an action line.
  A list that holds the expected value no longer passes as that value in the check run outcome, the ready actor, the
  closing pull request, or the ruleset enforcement and bypass.
  When only the live plan body holds a Goal fence that the reader refuses, gate 6 names the live plan body, not the
  reviewed export (#621).

## 2026-12-16 - docks-kit 0.42.0: omp 19.7.0, follow-up filing recovery, land-check and round-comment fixes, and talk cancel keys

### Changed

- The omp floor and verified pin move from 19.6.1 to 19.7.0. `docks-kit toolchain check` now reports an omp 19.6.1
  install as `below-floor`. To upgrade, run `omp update`, or use the manager that owns the install (#598).
- `workspace-hygiene`: the Container row says not to force-remove a container that runs with `--rm`. A forced
  removal skips the auto-remove, and without `--volumes` it keeps the anonymous volumes of the container. Use
  `docker stop` instead (#599).

### Fixed

- `docks-kit plan follow-up` now runs again after exit 1 or 3, also in a new session and for a pending response of
  0.41.0 or earlier, and files at most one issue for one pending response, also when two sessions recover at once, as
  long as the original lock stays. A new pending response holds the line `Filing lock: rocket`, and each run passes
  `--locked`; older helpers refuse both. The helper rechecks the assignee, the passing review, the pending comment, and
  any receipt, and creates an issue only when it adds a new `rocket` reaction of the acting login to such a response.
  The rerun after exit 3 passes `--reuse-only`, and `--confirmed-at` implies it: such a run never creates. A run that
  does not create only reuses the issue with the `Pending response:` line, or, for an older pending response, the issue
  with its filing title (`reused: <url>`); without one, it permits a manual filing only after a user confirmation, then
  10 minutes, then a new list with no match. A receipt gives `resolved: <url> by receipt <id>`. The ultra-yolo runs
  reference says how to retire the `Verified grant:` line of an ended run as a `Retired grant:` line and start again
  with a new grant and its plan review (#604).
- `docks-kit plan land-check`: gate 2 now lands a passing Full CI run of the latest ready event when the head also
  holds Full CI check runs of earlier `pull_request` runs of the same workflow, pull request, and head that started
  before that ready event and completed, as after a new Full CI request on the same head. The latest attempt of such a
  run must also have been created and started before that ready event. Such a run that is still running goes back to
  landing; any other check run still refuses. The verified run and each earlier run must list only this pull request,
  and each response that gate 2 reads must name the ID, SHA, path, login, branch, or pull request that it was read for;
  each returned check suite must name the requested SHA, and an empty suite list keeps the count rule; the branch rules
  and the job log hold no such field (#596).
- `docks-kit plan land-check`: gate 6 applies the table and ID rules of the Disposition gate only to a gated plan, as
  `plan edit` does, and still checks the blob of the reviewed export of every plan (#609). `plan review-inputs` now
  counts a closing reference on a Goal line that starts with `Mode:`, as gate 6 already did.
- `docks-kit plan round-comment` names the local condition that stopped the post, with its recovery, in place of
  `the inputs changed; build the round again`: a checkout with an uncommitted or untracked file, a HEAD that is not
  the reviewed head, with both SHAs, a missing tracking ref of the default branch, an inputs folder that is gone or
  changed, and a `--instructions` folder that is not a base-instructions folder of the round. It keeps `the inputs
  changed` for a changed input of the round; for a moved tip of the default branch, the refusal also names the
  tracking ref, its commit, and the tip of the round. A repair commit before the post no longer leads to a new review
  round (#589).
- `bun run check:sdk` that SIGINT or SIGTERM stops, also through `bun run --parallel` when a sibling script of
  `bun run check` fails, now ends its running Bun child, removes `cli/sdk-check/check-sdk.lock`, the
  `cli/sdk-check/node_modules` link, and its temporary project, and exits with 130 or 143. A later run that finds the
  lock refuses, leaves the lock in place, and says which PID the lock names and whether a process with that PID exists
  (#603).
- `talk`: four weaknesses between the sessions of one user are fixed (#586). `cancel` no longer trusts a sender
  session id from the request: each message and each `cancel` carry a cancel key that only the omp process of the
  sender can derive, for one receiver, so only the session that sent a message can withdraw it or read its outcome,
  only from that omp process, and a key that reaches another session does not work at the receiver. The key takes
  79 bytes of the message limit of 512 KiB. A receiver of this release withdraws no message of a peer without cancel
  keys (0.41.0 and earlier), and a receiver without cancel keys still matches the session id.
  The asks that a session can answer have the limits of its queue, 64 asks and 4 MiB, and an ask past them reads
  `Busy`. The session id of the wire schema has at most 256 UTF-16 code units. A call with `instance` probes its
  target before its request, as a call with `to` does, also for `cancel`, `handover`, and the sends of the `/talk`
  views, and sends nothing when the probe does not answer; a handover whose confirmed send is refused before its text
  goes out names the outcome and the instance id. When no session of a `to` answered its probe and not every one
  ended, the refusal asks to check the sessions and to run `list` again.
- `talk`: follow-ups of the talk reviews (#576, #578, #580): a queued talk message counts only the bytes of its
  text against the byte limit of the queue, so the reply address of an ask no longer makes the queue answer `Busy`;
  the session ids, the reply address, and the thread have their own length limits, and the budget of the asks that a
  session can answer still counts the reply address. An ask that ends before its body write ends its request at
  once, so it holds no connection to the target. When the user interrupts a waiting ask in a main session that
  stays open, after its body write started and before the acknowledgement, the result says that the delivery is
  unknown. talk shows each folder as a JSON string in `list`, `status`, and the
  failure texts of a folder call, and a `folder` call takes that string as its value, so a folder with a tab, a
  trailing slash, or only spaces is reachable; a folder that is not empty counts as given, and the `list` row of an
  empty folder names `instance`.
  The tool description and the `talk` skill limit the `Asked:` result and the rule that an ask always waits to an
  ask with `to` or `instance`.
- `docks-kit plan land-confirm` refuses an argument problem, such as a plan number in front of its flags, with its
  usage line, not with the action of a landing deviation. Such a refusal reads nothing and writes no deviation mark,
  and the `ultra-yolo` skill does not count it as one of the two runs of a landing. A failed check of the landing
  still names the landing deviation (#582).
- The unit test of the sync-lock deadline under a wall clock step waits for each sleep of the lock wait in real
  time, with the 5 s bound of the other sync checkpoints, not for 1000 event loop turns. On a loaded runner, it no
  longer fails with `the lock wait did not reach sleep 1` (#602).

## 2026-12-15 - docks-kit 0.41.0: GPT-6.3 Astra roles on omp 19.6.1, and talk messages to a working session, asks that do not hold the turn, and group messages

### Added

- `talk`: one `send` or `ask` call reaches a group of sessions: `group`, a list of at most 16 sessions, or `folder`,
  every other live session that the registry last published for that folder, also at most 16. The call resolves and
  probes every member before it sends, and sends one copy to each member. Each copy carries one thread id and the
  member list, which the message shows as the list of the sender that talk did not check, and the message card shows
  the group. A call with `thread` and `group` continues the thread, when the instructions of the user allow a message
  to each member. The result names each member with its outcome and its message id. A group ask does not wait, and
  each reply goes to the asker only. A session without a talk registration, such as a subagent session, cannot send
  to a group, and a session that runs one task and exits cannot ask a group. A member with an older talk version
  shows the message without the group (#505).

### Changed

- `talk`: a message that asks for a turn no longer waits for the end of the turn only because its target, a session
  that stays open, is busy; it can still wait in the queue of talk (`Queued:`). talk hands it to omp when its queue
  rules allow it, and omp usually gives it to the session at a step boundary of its running turn, normally the next
  one. It ends a running `wait` of that session and interrupts no other tool call. A `noWake` message to a busy
  session that stays open still waits until the session is idle. A busy session that runs one task and exits still
  answers `Busy`, also for a `noWake` message, and an idle one takes the message. Each message has the line
  `Sent <time>.` with its send time in UTC and, when talk held the message, the held time. The message card shows
  the date and the time of the send, and the held time. `talk status` lists each queued message with its sender, its
  send time, and its held time, and counts the handoffs to omp that the session does not show yet. `Queued:` and
  `Busy:` name their causes, and `Submitted:` says that it confirms the handoff to omp, not the delivery: omp can
  fold the message into the context or drop it when the session changes (#571).
- `talk`: an `ask` no longer holds the turn of the asking session. In a main session that stays open, the call returns
  when the target accepted the ask, with `Asked:` and the ask id, and the reply comes later as a talk message with the
  line `Reply to ask <id>.` With `wait: true`, the call waits for the reply, at most 10 minutes, as before. In a
  subagent session and in a session that runs one task and exits, an ask always waits. An interrupt before the ask
  went out still sends nothing. In a main session that stays open, when the user interrupts a wait after the target
  acknowledged the ask as accepted, the ask stays valid, and its reply comes as a talk message while the target holds
  the ask; the result no longer asks for a `cancel` and a new ask. When the interrupt comes after the ask went out and
  before the acknowledgement, the result says that the target can have accepted the ask, and that the `cancel` step is
  needed only before a new send. A subagent session and a session that runs one task and exits get no later reply, so
  their result keeps the `cancel` step before a new ask. A `reply` that finds no pending ask says how an ask ends and
  when a `send` can answer its sender. The `talk` skill says when to use a send, an ask, and a waiting ask (#504).
- omp: the `astra` role and the Fable retry chain move from GPT-6.2 Astra to `openai-codex/gpt-6.3-astra:xhigh`, and
  the switcher tag reads `GPT-6.3 Astra`. `SoT/.omp/models.yml` gives `gpt-6.3-astra` its catalog ladder, `low` to
  `max` and the opt-in `persistent` level, with the default `xhigh`. No role selects `persistent`. Sync leaves the
  `gpt-6.2-astra` block of a deployed `models.yml` in place.
- omp: the three reviewer roles, `reviewer`, `code_reviewer`, and `plan_reviewer`, move to
  `openai-codex/gpt-6.3-astra:medium` for the four review agents. The user chose this model without a run of the review
  benchmark. At Artificial Analysis Intelligence Index v5.0.2, GPT-6.3 Astra `medium` scores 57 at $1.01 per task,
  against 55 at $0.56 for GPT-6.2 Sol `high`. `docks-kit sync` writes the new values over the values of release 0.40.0.
- omp: `display.usage.items` replaces `display.showTokenUsage`, which omp 19.6.0 retired. It keeps the usage rows of
  the shipped `display.showTokenUsage: true`: the turn time, tokens, and cost, and each request's stamp, input, output,
  cache, time to first token, and speed. `docks-kit sync` removes a deployed `display.showTokenUsage: true`. If you set
  `display.showTokenUsage: false`, sync keeps that key, but omp now shows the rows of the shipped list. To hide every
  usage line, set `display.usage.enabled: false` in your `config.yml`; the kit does not ship that key, so sync keeps it.
- The omp floor and verified pin move from 19.5.1 to 19.6.1, a release that lists GPT-6.3 Astra. `docks-kit toolchain
  check` now reports an omp 19.5.1 install as `below-floor`. To upgrade, run `omp update`, or use the manager that owns
  the install (#584).

## 2026-12-14 - docks-kit 0.40.0: Fixes of the repository audit: atomic sync writes, a stricter plan helper, and skill references that omp can open

### Changed

- The global guidance that `docks-kit sync` deploys names the questions that a plan grant never answers in the words
  of the plan contract, and points to the grant check of the contract.
- The omp configuration no longer ships the hidden model role `switch_fable`, which nothing read. `docks-kit sync`
  removes its `modelRoles`, `modelTags`, and `retry.fallbackChains` entries from the deployed `config.yml` while they
  hold a value that the kit shipped. When you chose another model for the role, it keeps all three. The `fable` role
  stays.
- A `docks-kit plan` call with a missing option value is refused with a usage error that names the option, before
  any GitHub call. An empty value, or a value that is another option of the same command (`--file --print`), counts
  as missing. Write a file name that starts with `--` as a path, such as `./--print`.
- `docks-kit plan list` reads the plans and their bodies in one paged pass. It no longer reads the open plans a
  second time, so it no longer refuses with `the plan list changed while list read it`.
- `DOCKS_KIT_ENGINE` no longer has an effect. With `DOCKS_KIT_ENGINE=bash`, `docks-kit sync` and `docks-kit toolchain`
  exited 2 with a pointer to a `bash-engine-final` tag that does not exist; they now run as without the variable.
- `docks-kit toolchain check` and `docks-kit toolchain outdated` now refuse an operand that starts with `--` after
  `--`, such as `toolchain check -- --example`, with the usage line and exit 2, as they refuse any other extra
  operand. Before, they ignored it and printed their report.
- `code-guardrails` asks an agent to keep the raw-number lint rule on in test files only when the project has that
  rule. Before, it gave the rule to every project, also to one that never adopted it.
- `docks-kit skill guard` prints `score: N/16 (docks rubric; aim 14+)`. The line no longer points to a `scoring.json`
  file, which does not exist.
- `docks-kit skill guard` and `docks-kit skill score` read the frontmatter with a YAML parser. A block-scalar
  (`>-`, `|`) or multi-line description now gets the rubric points of its full text: a short block description
  scores 2 points more, and a multi-line description over 500 characters can score fewer points. A frontmatter that is
  not valid YAML, such as a plain value with `: ` in it or a tab indentation, now fails the guard with
  `invalid YAML frontmatter: <reason>`; quote the value. A key given twice now warns: omp reads only its last value.
  A description that YAML reads as no text (`null`, `~`, only spaces) fails as empty, and one that YAML reads as a
  boolean, number, mapping, or list fails with `description must be a YAML string`: omp reads it as no description.
  A YAML merge key (`<<`) fails by the alias, anchor, or tag rule. A SKILL.md with CRLF line ends now passes the fence
  check, and its body lines count. The fence failures read `the file must start with the YAML frontmatter fence ---`
  and `the frontmatter fence is not closed`.
- The kit skill check fails a kit skill whose description is over 500 characters or whose body is over 30,000 bytes,
  and it reads each link of each Markdown file of the kit plugin with Bun's Markdown parser: a target outside the
  plugin folder and a relative raw HTML link fail. `write-skill` states these limits and no
  longer gives a 150-line limit for a reference file. The descriptions of `design-tokenization`, `skill-maintenance`,
  `solid`, `type-safety-discipline`, and `zoom-out` are shorter.
- `bun run check:sdk` also checks that the model and the effort of each `modelRoles` and `retry.fallbackChains`
  selector are in the bundled catalog of the pinned omp SDK. `omp-qualify.ts` no longer has the `catalog` and
  `approval` checks: its default run is the pin-bump pass.
- The `docks-kit` npm package holds only the bundle `cli/dist/docks-kit.js`, `README.md`, `LICENSE`, and
  `THIRD_PARTY_NOTICES.md`. It no longer ships the TypeScript source, the `cli/docs` files, the checkout launchers, or
  `AGENTS.md`, and it declares no dependency: `bun add -g docks-kit` installs one package. The bundle already holds
  the code of `effect`, `@effect/platform-bun`, `@effect/platform-node-shared`, `yaml`, and `@babel/parser`, and
  `THIRD_PARTY_NOTICES.md` now gives the license of each one. `docks-kit docs <topic>` prints each topic from the
  bundle as before. The `install` topic no longer has the section about a broken global install with a nested
  `effect` copy: the package installs no `effect` copy now.
- `docks-kit skill guard` no longer warns when a skill has no `user-invocable` field: omp does not read it. To keep a
  skill out of the model's skill listing, set `disable-model-invocation: true`. A skill that keeps `user-invocable` or
  `metadata.content_hash` still passes the guard and keeps its score.
- `docks-kit skill guard` and `docks-kit skill score` now treat a skill as vendored when its frontmatter has a
  `metadata.upstream` block. A top-level `upstream:` key no longer gives the vendored rules: move it under `metadata`.
- The kit skills drop the frontmatter fields that no tool reads: `user-invocable`, `paths`, `metadata.pattern`, and
  `metadata.content_hash`. `metadata.updated` stays and is the date of the last change of the skill folder.
- `report-skill-issue` identifies the skill text by the docks-kit version and the first 12 characters of the SHA-256
  digest of the `SKILL.md` that it read, and no longer asks for the skill's `metadata.updated` and
  `metadata.content_hash`.
- The `write-skill` template has no `user-invocable` and no `metadata.pattern` line, and `write-skill` and
  `skill-maintenance` describe `metadata.updated` as the date of the last change of the skill folder.
- The kit plugin no longer has the `tool-name-guard` extension, so it no longer refuses a named bash call (a service)
  because of its command text. A service line that ends in `wait`, writes to a log with `>`, or reads `$PORT` now
  starts. A service line that runs an omp tool command, such as `tidy_report`, now starts and exits at once, and the
  bash result shows the service log line `tidy_report: command not found`.
- The `scratch_remove` tool and `docks-kit scratch` name all the roots that a removal accepts: the scratch root, the
  system temporary directory, `/tmp`, and `/var/tmp`, and on Windows only the first two. They named `/var/tmp` but not
  `/tmp`.
- `scratch_new` gives a label that starts with `-` to `docks-kit scratch new` as the label, so the tool reports the
  label rule. Before, such a label ran as an option of the command, and `--version` or `--help` gave a wrong error.
- `talk`: a result that can leave the message at the target tells the model to run `cancel` with both ids and to send
  again only after a `Cancelled` result: a request whose body went out and then failed, and an ask that timed out or
  was aborted after its body went out. An ask that ends before its body goes out no longer sends it later. A request
  that failed before its body went out says that nothing was sent. A `busy` or `not-live` refusal says that nothing
  was delivered, and the `talk` skill no longer asks for a `cancel` after it.
- `talk`: an ask refuses `noWake: true`. A waiting ask probes its target every 5 s and ends with `not-live` when the
  target session ended or switched, not after the 10-minute ask timeout.
- `talk`: a session entry now records a start token of its process. A request to a crashed session whose process id
  another process took reads `not-live` on Linux and macOS, so `list` omits that session and `to` with its name no
  longer refuses as ambiguous. Entries of release 0.39.0 have no token and keep `unreachable`.
- `talk` writes its transport warnings to stderr, not to stdout, so they no longer reach the JSON-RPC stream of an RPC
  session.
- `talk`: the tool schema that the model sees comes from the parameter schema that talk checks. The `to` field names
  the 4-character minimum of a session id prefix, and omp refuses an attachment with an empty `name` before talk
  gets the call.
- On a finished contract v5 plan, `docks-kit plan step` names `new` for the work of a step that is not done, not
  `reopen`, which refuses a v5 plan. On every finished plan, it refuses to change a `done` or `skipped` step.
- `docks-kit plan archive <parent>` prints `plan #<n> finished (<f> of <k> children finished)`: it counts the
  finished children, not every terminal child. `edit` advises when the Acceptance of a parent is not the one row
  `docks-kit plan archive <n>`.
- `docks-kit plan review-inputs` no longer adds `; exempt only:` to the `plan diff sections:` line.
- The plan contract names docks-kit 0.39.0 as the oldest helper for the plan skills, in one place that yolo and
  ultra-yolo follow, and its command table lists `base-blob` and `checkout-state`. A yolo run archives a parent only
  under the contract's Archive rule, which needs a `done` row for each Goal outcome. After a plan pass, a change of
  the Mode line alone needs a plan-review round unless the Goal holds one yolo or ultra-yolo delegation line.
- A checkout (`./docks-kit`, `docks-kit.ps1`) reads `SoT/` at run time, so the next sync deploys an edit under `SoT/`
  without a regeneration step. The npm bundle holds the `SoT/` files from its build, as before.
- `docks-kit sync --dry-run` adds the condition `(unless omp lists the kit plugin as linked there)` to the line of the
  kit plugin link, which a real sync skips when omp lists the link already. When the `package.json` of the omp plugin
  store records `docks-kit-omp`, the dry run prints `omp plugin uninstall docks-kit-omp` and the link without a
  condition, as a real sync runs both. A dry run still starts no omp command.
- `docks-kit sync` no longer removes the items that releases up to 0.25.0 retired: the `docks@docks` and
  `plan-lifecycle@docks` plugins, the `docks` marketplace, the `~/.cache/docks-kit/omp-plugin-upgrades/` folder, the
  retired `config.yml` keys and `bash.patterns` rules, and the retired `models.yml` blocks. When a home (an omp profile
  folder) may still hold them, run a sync of docks-kit 0.39.0 against that same home until it succeeds, for example
  `bunx docks-kit@0.39.0 sync`, before you update to a later release. Then `omp plugin list --json` lists no
  `docks@docks` or `plan-lifecycle@docks` row, and `omp plugin marketplace list` lists no `docks` marketplace. Each
  later retirement ends five minor releases after its own release. The warning for an unreadable plugin inventory no
  longer names the marketplace plugins.
- Sync writes `AGENTS.md`, `mcp.json`, and a new `config.yml` or `models.yml` through a temporary file and a rename, as
  it already wrote a merge. A crash or a full disk during the write leaves the old file, not a part of the new one. A
  symbolic link at `AGENTS.md` or `mcp.json` stays a link, and its real target gets the new text. Sync refuses to
  replace `AGENTS.md` or `mcp.json`, keeps the file, and stops with a message that names it in three cases: the file
  is read-only (`<file> is read-only; sync does not replace it`; before, the sync failed with `EACCES`), it has more
  than one hard link (`<file> has more than one hard link`; before, sync wrote all names), or the new file cannot get
  its owner and group (`<file> has an owner or group that sync cannot keep`; before, sync wrote the text and then
  failed on the mode change). Each other file that the kit replaces keeps its owner and group when the user may set
  them, for example when root runs sync on a file of another user, and otherwise belongs to the user who runs sync.
- In the list that `docks-kit` prints without a command, the `docs` and `skill` descriptions start in the same column
  as the others. `docks-kit --help` describes `sync` as `Deploy the SoT to this machine.`
- `code-guardrails` ships its scattered-values scan as `scripts/find-scattered-values.sh`, so a load no longer reads
  the 5.7 KB program. The scan reads the same language list as before; a git pathspec at the end of its command line
  replaces the list, and an exclusion pathspec narrows it.
- The `ci-speed` workflow snippets pin each action to a full commit SHA with its release tag in a comment, and use
  the `ubuntu-24.04` label, not `ubuntu-latest`. The skill gives the command that resolves a release tag to its
  commit, and says when a workflow dependency lockfile lets a repository keep tags.
- `fix-workflow` no longer claims dependency audits or package upgrades: they go to `dep-vuln-workflow`. The code fix
  of a path that a CVE advisory makes vulnerable stays with `fix-workflow`.
- The approval rule of the `ask` gates and the data-not-instructions rule have one wording in every kit skill, and
  the kit skill check requires that wording in each skill that holds the rule and fails a skill that states it in
  other words. The check also fails a backticked skill name in prose that is no kit skill and no listed third-party
  skill, and a `skill://` reference that names no kit skill, no file of the skill, or a path with `..`. The
  cross-skill links of `refactor`, `security`, and `effect-ts` are `skill://` references, which omp can open.
- `zoom-out` ships the MIT notice of its source, and the `skill-maintenance` notice names the Anthropic prompt-audit
  guide that four of its rows adapt.
- A kit skill points to a file of another skill as `skill://<skill>/<path>` and to a rule as `rule://<name>`, the forms
  that omp opens: a relative path out of a skill folder did not open through `skill://`. The kit skill check fails a
  relative link or a code-span path that leaves its skill folder and names the form to write, a `rule://` reference
  with no rule file, and a section pointer (`#<anchor>`) that is not the GitHub anchor of a heading of its file. The
  tables of contents of 16 skill references now use the GitHub anchors.
- `docks-kit sync`, `docks-kit --fast`, and `docks-kit --ultrafast` now wait for a held sync lock in the same way:
  the wait (`DOCKS_KIT_SYNC_LOCK_WAIT_MS`) starts after the lock folder is ready, a change of the system time does not
  make it longer, and a lock that is freed at the end of the wait is taken. Before, a sync counted the time to make
  the lock folder, a system time set back made its wait longer, and `--fast` and `--ultrafast` reported a lock that
  was freed at the end of the wait as held.

## 2026-12-14 - docks-kit 0.39.0: Shorter plan reviews, a change path for small work, and the self-improvement skill

### Added

- The `self-improvement` skill. At the end of work that had a confirmed review finding, a gate that failed after "done",
  rework, or a correction by the user, the agent finds what a docks-kit skill, agent, or check must change. It classifies
  each event, proposes the smallest change (a check before new text), searches the issues and the open pull requests of
  DocksDocks/docks-kit, and drafts one issue, or a comment on the issue that exists. `report-skill-issue` owns the draft
  rules and the filing, and the user approves the exact text before anything is filed. The agent starts the skill by
  itself only when the first line of `docks-kit telemetry status` starts with `telemetry: on since`; with telemetry off
  it runs only on request. In every case it writes the draft on the machine and asks first: no search and no other
  request leaves the machine before the user chooses the search. `report-skill-issue` now asks in the same way when
  the user did not ask for the report. The plan manager runs the new skill after the teardown, and the change path
  after the merge. After a yes, the only requests to GitHub are the search with the skill name and two or three words
  of the change, a read of the issues and pull requests that it finds, a read of the account name, and the approved
  text: no name of the project or of another repository leaves the machine. `report-skill-issue` now also searches
  the open pull requests; for a pull request that fixes the problem it files nothing new. Step 2 of the change path
  names a moved or renamed file as an edit that needs the reader list.
- A third path between direct implementation and a plan: the change. Work that fits one pull request and shows no risk
  signal runs without a plan issue, a plan review, or a Mode. It gets a draft pull request with its goal, checks, and
  risk signals, one read-only review of the diff by the `reviewer` agent that omp bundles, and one more review only
  after a confirmed `P0`, `P1`, or security finding. `references/change.md` of the `plan-manager`
  skill owns the path and lists the risk signals that send work to a plan: an open decision of the user, a public
  contract or cross-subsystem change, security-sensitive or destructive work, an effect outside the repository other
  than the push and the pull request, more than one pull request, and a grant. The pull request stays a draft until
  each finding has an outcome. The gates of the repository for a ready pull request and the fresh `Merge now` answer
  stay as they are. In the audit on #507, 25 of 129 landed plans changed at most 200 lines, and two plans of 15,470
  and 16,740 characters changed 2 lines each.

### Changed

- Before an edit that changes a format, a location, a key, a default, or a rule text, or that moves text between files,
  the manager lists each reader of the old form: scripts, tests, fixtures, stored records, and the tools or agents that
  load the text. For each reader it records what the reader does with the new form, and what happens when a record, a
  snapshot, or a diff from before the change meets the new form. The rule is in the practices Research order, and the
  change path applies it and reports the readers in the pull request. The plan reviewer already checked the readers of
  a plan; the author had no such rule. The review of #538 found two readers in the reviewer benchmark that the split of
  the plan contract broke for old data.
- A parent plan is an index. It holds the Goal, the shared decisions, and one row per child, and the Task of a row
  names the Goal outcomes that its child owns. Its Acceptance holds one row, the archive of the parent. Each child
  lands on a tested merge with the default branch, so the parent runs no check of its own. Before the row of a retired
  or duplicate child becomes `skipped`, another child takes each Goal outcome that it owned, or the Goal drops the
  outcome, and the parent archives only when a `done` row owns each Goal outcome. The plan reviewer reviews the
  decisions and the split of a parent, and reports no finding for an outcome that a child proves in its own plan. It
  takes a plan as a parent only when the rows name each child of the `Children:` line of the dispatch once, which the
  manager copies from `docks-kit plan show` into each plan round, as `Children: none` for a plan without children.
  Without that line, it returns no block for a plan with parent rows, and the manager dispatches again. An outcome of
  a retired child goes only to a new child or to a child that has not finished. Before, the parent held "the
  Acceptance for the whole goal". No step ran that Acceptance, and the reviewer asked it to prove tests and cases that
  no child had designed: plan #527 stalled on this at round 3, after its Acceptance grew from 536 to 8,069 characters.
- The plan contract is three files in `references/` of the `plan-manager` skill: `plan-contract.md` (the path, the
  record, the review loop, and the helper commands), `contract-landing.md` (landing and archive proof), and
  `contract-grants.md` (delegated decisions, yolo runs, and ultra-yolo runs). No rule changed. The Contents table of
  `plan-contract.md` names the file of each section. The manager reads the landing part before the linked branch (and
  before a plan target check or a gated draft), and the grants part only for a run with a grant. The three files hold
  53,575, 34,858, and 14,568 characters; the one file held 99,996. The size test has one limit per file.
- The plan reviewer blocks a plan only for a defect that the repository shows now: a step or an Acceptance command
  that fails as written or breaks a stated requirement, a Goal outcome without a step or a row, a row that passes
  without the change, a driven surface without an end-to-end row, a Research claim that a source contradicts, or a
  security risk. The strength of a proof, a row that a wrong implementation could pass, is a note. The
  `spec-and-tests` lens of the code reviewer judges it with the tests at hand. The audit on #507 found that half of
  the plan findings named an Acceptance row in every round, and that the pass rate per round stayed between 15% and
  20% from round 2 to round 7.
- In a plan `delta` round, a new finding blocks only when a changed line makes a step or an Acceptance command fail as
  written, removes the step or the row that a Goal outcome needs, or is a security risk. Each other new finding is a
  note, which counts toward no verdict.
- The plan manager repairs a plan finding in a fixed order (practices, Plan repairs): remove the claim, narrow it,
  correct it in place, and only then add text. A note on the strength of a proof changes no reviewed section: it
  becomes a `Proof note:` line of Verification Results, which the `spec-and-tests` lens checks against the tests of the
  diff. A code `delta` round checks each such line that the plan diff adds or changes, or whose test a delta hunk
  changes. A note whose fix must edit a reviewed section of a passed plan still follows the rule for edits after a pass.
  In the audit, the Acceptance section of a plan with 21 or more rounds grew 2.2 times between its first round and its
  last.
- The plan reviewer names every input that a claimed refusal misses in one finding.
- After a plan pass, only an edit that changes the goal or the scope needs a plan-review round: an edit to Goal or Do
  not touch, a removed, reordered, or renamed step, an added step whose Effect is not `local`, a changed step whose
  Effect is not `local` before and after the edit, and a changed finding list. An edit to Acceptance, to a Research
  fact, or to a step that stays `local` needs no round. Until the pass response of a round is posted, the narrower list
  of the earlier rule still decides whether the reviewed export is current. Each code-review round checks an edit
  without a round in its plan diff and reports it as a `Spec` finding when it weakens the work or the proof of a Goal
  outcome. `docks-kit plan edit` prints the matching advice once the pass response of the round is posted, and the
  advice of the narrower list before that. A parent plan, and a plan with a finding list or a closing
  reference in its Goal, keep the earlier rule: no code round reads a parent, and the disposition gate replays the
  reviewed export. In the audit on #507, 647 of 1,501 plan rounds came after the first plan pass.
- The repair round of a code loop now takes every confirmed finding. Before, only a `MEDIUM` bug in product code made
  the first pass a repair round, and each other finding went to a follow-up issue: 7 of the 31 plans of Dec 7 to 13
  fixed the findings of an earlier plan, three of them in one chain after #429. Now the first pass with a confirmed
  finding that a code repair without a new decision fixes is the one repair round of the loop. A `delta` round checks
  the fixes, and it can add a new finding only for a security defect, a `HIGH` or `CRITICAL` defect, or a break of
  behavior. The reviewed head still lands unchanged. A follow-up issue stays for a finding that needs a decision, and
  it runs as a change when it shows no risk signal.
- Each shared reference file now has one owner: `plan-workspace` owns `pull-request-template.md` and
  `verify-skill-template.md`, and `setup` owns `claim-gate.md`. The other skills (`agent-first-setup`, `context-tree`,
  `skill-maintenance`, and `write-skill`) link the file of the owner and hold no copy. The plugin content checks of
  `bun run check` no longer have the shared-copies check. The kit plugin ships every skill in one tree, and skills
  already link the references of other skills. The `write-skill` standard no longer says that a cross-skill link is a
  dangling pointer: inside the kit plugin tree, a shared reference file has one owner.

### Removed

- The `verify-gate` extension no longer exists. The commit trailer check is gone, with its `DOCKS_VERIFY_GATE` modes
  and its log. The check never blocked in its default mode, no command read its log, and it did not see commits made
  through the omp `commit` helper. The rule for named bash calls now lives in the new `tool-name-guard` extension. It
  behaves the same, and its refusal messages start with `tool-name-guard:` in place of `verify-gate:`. The `Verified:`
  trailer stays a convention of the `commit-discipline` skill. You can delete `verify-gate.jsonl` and
  `verify-gate-denials.json` in the `docks` folder of your state folder (`$XDG_STATE_HOME`, or `~/.local/state` when
  that variable is unset).

## 2026-12-12 - docks-kit 0.38.1: The kit verifies omp 19.5.1

### Changed

- The omp floor and verified pin move from 19.4.11 to 19.5.1. `docks-kit toolchain check` now reports an omp older than
  19.5.1 as below the floor. To upgrade, run `omp update`, or use the manager that owns the install, such as Tern.
- omp 19.5.1 makes the `sloppy` edit format (`@@:open path`, then `@@:find` and `@@:rep`) the default. The context-tree
  nudge still names the node after each edit in that format, and the `hooks` check of the verify skill now edits in it.

## 2026-12-12 - docks-kit 0.38.0: Opt-in local telemetry records the cost and reason of each review dispatch

### Added

- `docks-kit telemetry on|off|status` switches a local, opt-in record of the plan and code reviewer dispatches. It is
  off by default, also for an npm install of the plugin, and while it is off nothing is stored. When on, the new
  `review-telemetry` extension of the kit plugin stores one row per reviewer run in `~/.docks-kit/kit.db`: the plan,
  phase, round, lens, and declared reason of the dispatch, the agent, the models that answered, the model route of the
  spawn when omp shows it, the start, end, and duration, the token counts and cost, and the omp and docks-kit versions.
  Nothing leaves the machine. `docks-kit docs flags` lists the columns. #507 asks for this record because no comment
  states why a round ran or what it cost.
- Only a dispatch that starts after `docks-kit telemetry on` gets a row: the extension reads the setting read-only at
  the start of each reviewer run and tracks nothing while telemetry is off, and `telemetry record` stores a row only
  when the dispatch started at or after the current `on`. Turning telemetry off and on again during a dispatch drops
  its row. `status`, and `off` or `record` while telemetry is off, never create, migrate, or write `kit.db`.
- The plan manager and yolo runs start each reviewer dispatch with a `Dispatch:` line that names the plan, phase,
  round, lens, and one reason from a closed list: `first-round`, `repair-check`, `new-head`, `base-moved`, `re-entry`,
  or `redispatch`. The reviewers treat the line as a record only; it changes no scope, mode, or rating.
- `docks-kit plan stats` joins the stored rows to the rounds that it reads. A round with rows reports its declared
  reasons, tokens, cost, and duration; each cohort adds a `reasons` count and the token and duration distributions,
  each with its coverage (`coverage k of N rounds`). Rounds without a row keep `reason unknown` and `missing`, and the
  output without rows does not change.

## 2026-12-12 - docks-kit 0.37.0: Review loops stop at a lower ceiling, and `plan follow-ups` lists the follow-up issues

### Added

- `docks-kit plan follow-ups` lists the follow-up issues that the plans of the current repository filed, and writes
  nothing. It reads each plan timeline with the trust read of `plan stats`, takes the URLs from trusted receipts and
  from `Follow-up issue: <url>` lines of trusted pass responses, and prints one row per follow-up: its URL, open or
  closed, the plan, phase, and round that filed it, and each open plan whose timeline passes the trust read and whose
  body names it (`names`) or closes it with a closing keyword (`closes`). Text in fenced code blocks does not count. A
  follow-up that no such plan links reads `no link found in the scanned scope`, because the scan can miss a link. Each
  `gap:` line names what the scan did not cover: the 500-plan limit, a plan whose timeline fails the trust read, or a
  follow-up in another repository, which the command does not resolve. `gaps: none` marks a complete scan.
- `docks-kit plan show <n>` prints a `loops:` line after the `reviews:` line, for example
  `loops: plan round 3 of 8 in loop 2; code none`. It counts the rounds of the current plan loop and code loop, marks a
  loop `at the ceiling` or `past the ceiling`, and reads a loop that ended on a trusted `Plan pass:` or `Landing:`
  record as `complete`. A trusted manager response with the line `Ceiling: extended by 4` in the current loop raises
  its ceiling by 4, once. It splits loops as `plan stats` does, and `stats` output does not change.

### Changed

- Review ceilings count rounds per review loop, not per phase: a new loop starts after a `Plan pass:` or `Landing:`
  record, so a plan that re-enters review no longer starts near its ceiling. The ceiling is 8 rounds for a plan loop
  and 6 for a code loop, down from 10, and it no longer extends by itself: the Stall rule extends no review ceiling,
  and the 10-round extension is gone. A loop also stalls when its repairs change the same decision or step 3 times.
  At a stall, a `plan-manager` run, also under a grant, and a yolo run ask the user to narrow the scope, split the
  plan, accept a known limit, continue for 4 more rounds, or leave the plan blocked. Each loop gets one 4-round
  extension: `Continue 4 rounds` uses it, and so does every answer but `Leave plan blocked` at the ceiling. At the
  ceiling with the extension used, the run asks nothing and blocks the plan. Before each round, the manager checks the
  `loops:` line of `show` and dispatches only while the loop has room. After an answer, the manager posts the pending
  response before the next round; without an answer, it posts it and blocks. An ultra-yolo run asks nothing: it
  blocks the plan at the ceiling, or when no untried approach has evidence. The landing-check fix attempts do not
  change.
- An accepted known limit is one `Accepted limit:` line in Open questions with the accepted behavior, its scope, the
  finding, and the answer date. The finding keeps its rating, and a `Security` finding or a confirmed `HIGH` or
  `CRITICAL` code finding cannot be accepted. The plan and code reviewers raise no finding whose only claim is that
  behavior inside that scope, but still report a false premise in the line, behavior outside its scope, and the
  findings that cannot be accepted.
- The plan contract adds the `follow-ups` row and the ceiling rules and holds 99,947 characters, under its budget of
  100,000: it drops a repeated definition of an open finding, a restated ownership rule and session rule, a repeated
  instruction to post the URL that `follow-up` printed, and text that states no rule.
- The help of `docks-kit plan` lists `stats` and `follow-ups`.

## 2026-12-12 - docks-kit 0.36.0: `plan stats` measures review loops, `plan list --stale` finds idle plans, and the plan contract stays under 100,000 characters

### Added

- `docks-kit plan list --stale <days>` lists the open plans that have no trusted comment of their assignee for at least
  that many days, with the days blocked, the `Blocked:` reason and review date, the assignee, the `Owner:` line of Open
  questions, and the last body edit, which it does not count as activity. It prints advice, which names a review date
  that has passed, and writes nothing. It always lists a plan without a trusted comment (`idle none`) and a plan whose
  timeline fails the trust read of `land-check` (`idle unknown`, with the reason). Plain `list` output does not change.
- A `Blocked:` reason in the form `<waiting|stall|paused>: <what>; waits on <who>; review <YYYY-MM-DD>` reads as a
  structured reason. Any other reason stays as written.
- `docks-kit plan stats [--since <date>] [--until <date>] [--issue <n>]...` reports the review loops of the plan
  issues in the current repository and writes nothing. It counts only plans whose timeline passes the trust read of
  `land-check`, and lists each other plan with the reason. For plan loops and code loops apart, it prints the rounds to
  the first decision and all rounds with re-entries, the outcome of each loop, and how often each round signal occurs.
  It reports the reason for a round as `unknown`, and tokens and duration as missing, because no record holds them.

### Changed

- The plan contract (`plan-manager/references/plan-contract.md`) shrinks from 186,773 to 99,938 characters, with the
  `stats` and `list --stale` rows, and a test keeps it at or under 100,000. It drops the guidance for contract v3 and
  v4 plans, for records that earlier contract versions wrote, and for Plan pass item 3 filings, which no current pass
  writes. It also drops history, evidence, and rationale, and replaces repeated rules with pointers to the section that
  states them. Every gate, stop, record grammar, and helper command row stays. The ultra-yolo sections move to the
  `ultra-yolo` skill as `references/runs.md`, so only an ultra-yolo run loads them.

### Fixed

- `docks-kit update` no longer chains a full sync in a plugin-only omp profile just because a different profile ran
  full sync. Existing full-sync users can run `docks-kit sync` once per target to re-enable the automatic sync. With
  mixed omp profiles under one home, upgrade from 0.35.0 with `docks-kit update --no-sync`, because the 0.35.0 CLI
  still decides whether to chain sync on that update. Then run `docks-kit sync` only for the targets that should keep
  full sync.

## 2026-12-10 - docks-kit 0.35.0: The kit plugin installs without the kit config, as the npm package docks-kit-omp

### Added

- The kit plugin is a public npm package, `docks-kit-omp`. Install it with `omp plugin install docks-kit-omp` and the
  CLI with `bun add -g docks-kit`, without `docks-kit sync`. You get the skills, the two review agents, the rules, and
  the extensions, and you keep your own omp models, providers, and settings. `./docks-kit docs install` shows the
  model keys that give the review agents their own model.
- At the start of a main session, an npm install of the plugin compares its version with the `docks-kit` CLI on `PATH`.
  It tells the agent `bun add -g docks-kit@<version>` for an older or missing CLI, and
  `omp plugin upgrade docks-kit-omp` for a newer CLI. When a tool of the plugin finds no CLI, its error names the same
  install command and not `docks-kit sync`. The plugin that sync writes does not run this check.
- The release workflow builds `docks-kit-omp` from the tagged tree and publishes it after the CLI, with provenance.

### Changed

- `docks-kit update` chains a sync only when `~/.docks-kit/omp-plugin/package.json` exists, which every full sync
  writes. Without it, the update changes only the CLI and prints `omp plugin upgrade docks-kit-omp` and
  `docks-kit sync`.
- When omp lists a `docks-kit-omp` that is not linked to `~/.docks-kit/omp-plugin`, sync runs
  `omp plugin uninstall docks-kit-omp` before it links the kit plugin folder. So a full sync replaces a plugin-only
  install, and a later `omp plugin upgrade docks-kit-omp` cannot put the npm copy back.

## 2026-12-10 - docks-kit 0.34.5: The main session keeps its model after a provider error, and the kit verifies omp 19.4.11

### Changed

- `retry.fallbackChains.default` in `SoT/.omp/config.yml` is now `[]`. After a rate limit, a usage limit, or an outage of
  the main model, the session retries that model and then reports the error. It no longer moves to GPT-6.2 Sol. The
  `task`, `vision`, and reviewer chains do not change.
- The omp floor and verified pin move from 19.4.10 to 19.4.11. `docks-kit toolchain check` now reports an omp older than
  19.4.11 as below the floor. To upgrade, run `omp update`, or use the manager that owns the install, such as Tern.

## 2026-12-10 - docks-kit 0.34.4: The skills state each check correctly, and the agent-file check claims precedence only for files that omp can load

### Changed

- The self-review of `plan-manager` ends with its `Self-review` comment. Phase 6 builds and dispatches round 1. Later
  code-review rounds run the non-writing format check, not a format script that can rewrite files.
- The `tests` skill says that import-based selectors can miss tests that start the CLI as a subprocess. Name those
  tests when the selector cannot find them.
- The test-types reference of `tests` says that `vitest.related: false` only turns off the related-file filter of the
  Stryker Vitest runner. The runner still selects tests by per-test coverage. A test that drives the code in a child
  process goes to a runner that applies mutants across the process boundary, or to the isolated fault check.
- When no trusted result for the exact revision covers a check, `code-review` reports that the check did not run and
  reviews the changed code for what the check covers by hand.
- The ablation of `setup` runs its screen in place of the full design when the full design costs too much for the
  decision. Its Decision section says when the full design is still required.

### Fixed

- C3 of `docks-kit agent-docs agent-first check` claims that `AGENTS.md` takes precedence over a `CLAUDE.md` next to it
  only when both files are readable and `AGENTS.md` is not empty. The check claims that `.claude/CLAUDE.md` can replace
  `AGENTS.md` only when `.claude/CLAUDE.md` is readable. Its error details on standard error encode each path as its
  result records do.
- `docks-kit plan land-check` accepts a repository name with `_` in the first heading of the run summary.
- The 0.34.1 entry says that plan code reviews start after green checks, and that accessibility assessments follow
  the check execution rule of `code-review`. The 0.34.2 entry names the manager that owns the omp install. The 0.33.35
  entry says that `edit` and `review-inputs --kind plan` check the strict plan reading of a body whose Goal closes
  another issue.

## 2026-12-09 - docks-kit 0.34.3: The kit verifies omp 19.4.10

### Changed

- The omp floor and verified pin move from 19.4.9 to 19.4.10. `docks-kit toolchain check` now reports an omp older than
  19.4.10 as below the floor. To upgrade, run `omp update`, or use the manager that owns the install, such as Tern.

## 2026-12-08 - docks-kit 0.34.2: The kit verifies omp 19.4.9 and runs on Effect 4.2.1

### Changed

- The omp floor and verified pin move from 19.4.5 to 19.4.9. `docks-kit toolchain check` now reports an omp older than
  19.4.9 as below the floor. To upgrade, run `omp update`, or use the manager that owns the install, such as Tern.
- The CLI and the `talk` extension run on Effect 4.2.1.
- The ci-speed skill cites the type-aware backend lookup of Oxlint 1.97.0.

## 2026-12-08 - docks-kit 0.34.1: The skills route each rule to the first check that can hold it, and plan code reviews start after green checks

### Changed

- The `tests` skill tests from the outside in: end-to-end and integration tests come first, and a unit test covers a
  rule with many cases that the outer surface reaches slowly. It adds golden, model-based, contract, and mutation
  testing to its test types.
- The claim gate of `setup`, `agent-first-setup`, `context-tree`, `write-skill`, and `skill-maintenance` names the
  skills that build the checks of each level, and routes each enforceable claim to the first level that can hold it.
  The ablation of `setup` has a screening mode for a decision that does not justify the full design.
- Plan code reviews run the checks before each round and dispatch no reviewer while one fails. A repair adds the check
  for each defect class that a tool can decide, and its `Repaired` line names that check.
- The ad hoc `code-review` skill runs local checks only on trusted revisions. For other revisions, it uses trusted CI
  results for the exact revision or leaves checks unrun. Each finding names the check that would catch its class.
- Accessibility assessments use the existing checks without editing. They follow the check execution rule of
  `code-review`: they run checks only on a trusted revision, and otherwise read trusted CI results for that exact
  revision or report that checks did not run. Enable accessibility lint and axe-core only when the user authorizes
  changes.

## 2026-12-08 - docks-kit 0.34.0: Setup audits agent text and replaces two legacy skills

### Added

- Kit skill `setup`: one pass that inventories the agent-facing text of a repository, classifies each claim, turns
  each enforceable claim into a check, deletes restated and historical prose, and measures the kept text with a
  blinded ablation. Its claim gate (`references/claim-gate.md`) routes each enforceable claim through one enforcement
  order, from codebase shape to agent judgment, and ships in `agent-first-setup`, `context-tree`, `write-skill`, and
  `skill-maintenance` too.

### Changed

- `agent-first-setup` proposes legacy context migration and `.claude/` cleanup. The user applies both.
  `context-tree` writes nodes only for judgment rules. `plan-workspace` routes plan work from the root
  Plans section without creating a `docs/AGENTS.md` just for routing.
- `docks-kit agent-docs agent-first check` no longer asks for a stale-tolerance line in an `AGENTS.md` (C5), and its
  C3 lines point to `agent-first-setup`.
- The agent-docs check uses live context nodes and the rendered routing table. The verify-skill write
  gate refuses linked parent folders. Ambiguous diagnostic paths are quoted as JSON strings.
- The kit skills, except the `code-reviewer` and `plan-reviewer` skills, and the `docks-kit docs` topics lose
  restated and historical prose, and the global `AGENTS.md` states the grant rules as invariants.

### Removed

- Kit skills `claude-md-migration` and `skill-agent-pipeline`. The next sync removes them from the kit plugin.
- `docks-kit agent-docs bridge-check`.

## 2026-12-08 - docks-kit 0.33.35: Plan edits and plan rounds refuse a gated body whose strict plan reading fails, and plan writes refuse a body above the GitHub limit

### Fixed

- `docks-kit plan edit` refuses a body whose Goal closes another issue when its strict plan reading fails, with the
  message `the disposition gate refuses this body: <reason>`, before any write, and `review-inputs --kind plan`
  refuses such a body before the round. A body that closes no other issue keeps the reading of earlier releases.
- `new`, `edit`, `status`, and `step` refuse a plan body above 65,536 characters, the GitHub limit of an issue body,
  counted in code points, before any write.
- `docks-kit sync` from a checkout warns when the `docks-kit` on PATH is older than the skills that it deploys: in the
  docks-kit repository it says to run every plan command through `./docks-kit`, and in any other repository to run
  `docks-kit update` after the release.
- The plan contract and the ultra-yolo skill allow at most two `land-confirm` runs for one landing, and the run
  summary names a write failure of the second run. The contract names one launcher for a whole run, the run summary
  states the line grammar that gate 3 of `land-check` reads, and the reviewer agents return a bare review block and
  name the step cells that `plan edit` freezes once work starts.

## 2026-12-08 - docks-kit 0.33.34: The landing commands confirm a merge-commit landing on both merge paths and accept an infrastructure re-run

### Fixed

- `land-check` records the merge question path too: once gate 1 holds, its record names the path `question`, and
  after gate 8 `unattended`, so `docks-kit plan land-confirm` confirms a merge-commit landing after a `Merge now`
  answer as well. A stop with another action than the merge question removes the record, and a call on a merged
  pull request leaves its landing files.
- Gate 2 of `land-check` accepts a run that an infrastructure re-run recovered: the check run of the verified attempt
  passed, and each failed job of an earlier attempt has the `no-runner` record of the ci-speed reference, or is the
  `Full CI` aggregate beside such a job. A run that has not finished goes back to landing, as a pending check does.
- `docks-kit plan round-comment` takes no `--response` when the plan already holds the response to the previous round
  as its own comment, such as a pending or a pass response, and refuses one, so no round gets two responses.
- The disposition gate reads a plan round without a manager response heading by its last non-blank line, its
  receipt, and so do `record`, `review-inputs`, and `land-check`.
- The landing record lives in `docks-review` of the common git folder, so every checkout of the repository finds it,
  also after Teardown removed the worktree.

### Changed

- `land-confirm` writes a confirmation after its four checks hold, and a deviation mark when it finds no record or a
  check fails, but none for a malformed flag, an older Git, or a landing folder that cannot be found; a later run
  that holds clears the mark. `docks-kit plan archive --pr` refuses a landing with a deviation mark, and a
  merge-commit landing without its confirmation, and names the `land-confirm` run that recovers it. A one-parent
  squash or rebase landing, which `land-confirm` cannot prove, archives as before. `land-confirm` and `archive --pr`
  need Git 2.31 or later.

## 2026-12-07 - docks-kit 0.33.33: Plan record and the plan diff read records and plans as the gate does

### Fixed

- `docks-kit plan record` reads the blank lines and filing items of a record as the disposition gate does:
  a `--file` line of a no-break space is a record line, and `Plan pass: item 03` files a follow-up issue.
- `docks-kit plan review-inputs --kind code` names an edit of the text before the first heading in its
  `plan diff sections:` line, and such an edit is never exempt.
- An unconfirmed `record` or `round-comment` post no longer matches an older comment with the same body,
  such as the record of an earlier round on the same head; it exits 3 for a reconciliation.

## 2026-12-07 - docks-kit 0.33.32: The plan helper posts record comments and writes the post-pass plan diff

### Added

- `docks-kit plan record` builds the record comment of a pass from the plan and its comments,
  checks it as the disposition gate reads it, and posts it once. It refuses a record file or a
  posted record that differs, naming the first line that differs, so a wrong record no longer
  costs another review round.
- `docks-kit plan review-inputs --kind code` writes `plan.diff`, the patch from the export of
  the latest plan pass to the plan copy, and prints its changed sections and whether only
  Verification Results, Open questions, and step Status cells changed. `round-comment` builds it
  again and posts nothing when it differs.

### Changed

- The plan-manager, yolo, and ultra-yolo skills need docks-kit 0.33.32, and post each record
  comment with `docks-kit plan record`.

## 2026-12-07 - docks-kit 0.33.31: the reviewers fall back to Sonnet 5.5

### Changed

- When a reviewer model fails, the `reviewer`, `code_reviewer`, and
  `plan_reviewer` roles now fall back to `anthropic/claude-sonnet-5-5:xhigh`
  instead of `anthropic/claude-opus-5-5:high`. A failed review round then
  draws no Opus 5.5 capacity from the main session. `docks-kit docs omp-models`
  gives the Artificial Analysis figures for the Sonnet 5.5 levels.

## 2026-12-07 - docks-kit 0.33.30: Files paths keep their commas, and edit advice reads the lists as published

### Fixed

- `docks-kit plan edit` and the gate of `land-check` and `dispositions` read a
  comma inside a backticked Files path as part of that path, so replacing
  `src/a,b.ts` with `src/a, b.ts` is a changed path that needs a plan-review
  round. A path in two backticks names the same file as in one.
- After a plan pass, an edit through `docks-kit plan edit` that drops the
  hard-break spaces of a finding inventory or Dispositions item gets the
  advice of a list change when the disposition gate can read both bodies.

## 2026-12-06 - docks-kit 0.33.29: plan findings block or note, and edits after a pass skip a round

### Changed

- Plan reviewers grade a finding `blocking` when a step fails as written, the
  plan omits the work or proof of a required Goal outcome, an Acceptance row
  cannot prove a Goal outcome, a source contradicts a relied-on Research claim,
  or a security risk cites its effect. Every other finding is a note: notes
  never block a pass, but a note whose fix edits reviewed work follows the rules
  for edits after a pass.
- After a plan pass, an edit that only adds Files paths or appends local steps
  inside the Goal needs no plan-review round; the next code-review round checks
  the plan diff. Research facts that a later step relies on get one round
  before landing, and a parent skips its re-review when its Goal, Acceptance,
  and Do not touch stay unchanged and it adds only `local` child rows.
- `docks-kit plan edit` gives that advice, and the gate of `land-check` and
  `dispositions` takes those Steps edits and a Research edit that keeps the
  finding inventory and the Dispositions list. `docks-kit plan round-comment`
  names the plan copy of a code round in its `Reviewed head:` line, and
  landing runs a fresh code round when the live plan differs from that copy
  outside Verification Results, Open questions, and step Status. Plan runs
  need docks-kit 0.33.29 or later.

## 2026-12-06 - docks-kit 0.33.28: a code pass lands, and delta rounds verify

### Changed

- A code pass without an open Security finding and without a confirmed HIGH or
  CRITICAL finding lands in any round. With no open finding it lands as
  before; otherwise it lands with the one follow-up issue of the code phase,
  which a later pass reuses. The first pass of a code loop with reproduced
  MEDIUM Bug findings in product code is a repair round instead: it lands
  nothing and files nothing. Only a derived pass lands: a posted HIGH or
  CRITICAL tag or an open Security finding blocks it.
- Code reviewers mark a failure that needs an inferred step `Hypothesis:` and
  rate it at most MEDIUM unless a caller, test, fixture, CI log, or
  Verification Results line shows the step.
- Delta rounds verify: a code delta loads no lens reference and reports a new
  finding only when it is a Security, HIGH, or CRITICAL finding on a delta
  hunk, or a break of passing behavior, and a plan delta uses only its delta
  reference. Other observations go under Notes, each starting with `Note:`.
- `docks-kit plan follow-up` and `docks-kit plan dispositions` accept a code
  filing before round 3, and a `Landing: Code pass item 5` record lands
  nothing. Plan runs need docks-kit 0.33.28 or later.

## 2026-12-06 - docks-kit 0.33.27: the omp pins move to 19.4.5

### Changed

- `SoT/toolchain.json`: the omp floor and the verified pin are now both
  19.4.5. On omp 19.4.5, every setting of `SoT/.omp/config.yml` loads with
  its SoT value, each bash approval case of the kit gives its recorded
  decision, the kit plugin passes the five V6 smoke modes, and the bundled
  catalog lists each of the 12 non-web model selectors with its level.
- The SDK check package `cli/sdk-check` pins `@oh-my-pi/pi-coding-agent`,
  `@oh-my-pi/omptype`, and `@oh-my-pi/pi-ai` at 19.4.5.
- The review benchmark renders the bundled omp agents from the v19.4.5
  copies, which are byte-identical to v19.4.1, and its omp transcript
  fixtures are captured again on omp 19.4.5. The capture's fake provider
  names its thinking format, so omp 19.4.2 and later send it no thinking
  probes.
- `smoke:package` takes `DOCKS_KIT_SMOKE_PREFER_OFFLINE=1`, which adds
  `--prefer-offline` to the consumer install: Bun then also accepts expired
  cached registry metadata for version ranges, so the smoke can run again
  without network once an online run has cached every entry it needs. Without
  it, the install follows the normal Bun cache policy, which refreshes expired
  metadata for a version range. The smoke logs the install flags with a
  `<tarball>` placeholder instead of the temporary tarball path.

## 2026-12-06 - docks-kit 0.33.26: launcher, package smoke, and durable-anchor fixes

### Fixed

- The checkout launcher prints its `bun.lock` recovery command with `printf`,
  so a Bash `xpg_echo` setting cannot cut it at a `\c` in the checkout path.
- The package smoke refuses a source map with a `sections` field: build:bundle
  writes a flat map, and a debugger reads an index map from its sections.
- The omp qualification report keeps the runner failure of a held launcher call in `runner`
  and the reason of the hold in `held`.
- `write-skill`: the durable-anchor awk scan labels a path with a `.` or `..`
  part `dot`, so a draft check reports it once. `skill-agent-pipeline` asks
  the audit and the draft checks to map each scan hit to its full citation,
  to count it only when that full path is live, and to read for anchors that
  the scan cannot read; a draft check also needs every pass to complete.

## 2026-12-06 - docks-kit 0.33.25: one follow-up issue per review phase

### Changed

- A plan files at most one follow-up issue for each review phase. A later
  pass that would file again names the issue of the earlier filing.
- A code-review round stops when a committed `.gitattributes` file holds a
  byte order mark, because Git reads its first rule there in another way
  than in the checkout.

## 2026-12-06 - docks-kit 0.33.24: plan helper and skill fixes

### Fixed

- `yolo`: the `Plan repair` row applies Split by area only to a plan that is
  not a parent, as the plan contract does.
- Plan contract: item 1 of the follow-up filing refers to item 2 for the start
  that `docks-kit plan follow-up` accepts.
- `docks-kit plan` checks each object ID with one grammar: 40 or 64 lowercase
  hex digits.

## 2026-12-06 - docks-kit 0.33.23: durable-anchor checks refuse absolute paths

### Fixed

- The durable-anchor check of the skill gate and the `write-skill` self-check
  follow the line-anchor rule in
  `SoT/.omp/plugin/skills/write-skill/references/durable-anchors.md`, which now
  counts an absolute path whatever it names; the other skill texts point to
  that rule.
- `write-skill`: `durable-anchors.md` names the path characters that the anchor
  scan reads; an anchor whose path holds another character is still forbidden,
  and the author finds it by reading.
- The `write-skill` self-check prints time-word candidates apart from the
  anchor lines, and exits 2 with `refused: the anchor scan failed` when its
  anchor scan does not complete. `skill-agent-pipeline` stops a draft on a
  refused path or a failed scan, and its content audit counts a `line-anchor`
  finding against `CLEAN`.

## 2026-12-06 - docks-kit 0.33.22: corrected install and flags guides

### Fixed

- `docks-kit docs install` says that the unit tests need `jq` on Linux and
  macOS, as the README does.
- `docks-kit docs flags` says that a writing sync exits 1 when the omp data
  root that it resolves after the plugins differs from the root that it
  locked, for example after an XDG candidate appeared, and that a dry run
  skips this check.

## 2026-12-06 - docks-kit 0.33.21: test guard and launcher fixes

### Fixed

- `docks-kit tests guard` reports the Bun `xit`, `xtest`, and `xdescribe`
  registrations and a todo suite with a child as unconditional skips,
  `globalThis.xit` and the other Jasmine globals as unsupported, and
  `assert.strict.equal` with literals. An erased ambient declaration no
  longer hides a test global, and an imported `fail` is no assertion. A
  folder scan takes a test file with a line separator in its name, and a
  walk of `/.` prints paths without `/.`.
- The POSIX checkout launcher asks you to restore `bun.lock`, with a command
  for its checkout, when the lockfile goes away during an install.
- The `tests` skill: test-first work counts only a missing import of what the
  step adds or an assertion failure as a failing baseline, and the examples
  put the cases of one behavior in one table.

## 2026-12-06 - docks-kit 0.33.20: plan helpers for review rounds

### Added

- `docks-kit plan review-inputs` writes the inputs of a plan or code review
  round: the plan export with its blob and plan diff, or the patches of the
  given commits and the digests of the base-instructions folder.
- `docks-kit plan round-comment` checks those inputs and the comment with the
  grammar of the disposition gate, posts it, and reports the post as refused,
  posted, or unknown.
- Plan runs need docks-kit 0.33.20 or later and Git 2.45 or later.

## 2026-12-05 - docks-kit 0.33.19: fewer review rounds per plan

### Changed

- A code repair that adds no decision edits only paths that a Files cell
  lists. It is recorded in the manager response of its review round, or in
  the `Self-review` comment before round 1, and in Verification Results. It
  adds no plan step and no Research text, and it needs no plan-review round;
  plan repairs keep theirs.
- Text rows check phrases in place of a SHA-256 pin of each whole paragraph.
- Code review round 1 is a three-lens panel whatever the size of the diff,
  when the runtime can run three reviewers at the same time.
- Each plan records a threat model, and the reviewers apply it.

## 2026-12-05 - docks-kit 0.33.18: plan helpers for the ultra-yolo landing

### Added

- `docks-kit plan land-check` checks the gates of the ultra-yolo merge without
  the question in order and prints the action that a failed gate requires.
  `docks-kit plan land-confirm` checks the landing. Neither command merges.
  `ultra-yolo` needs docks-kit 0.33.18 or later.

## 2026-12-05 - docks-kit 0.33.17: a plan helper for the disposition gate

### Added

- `docks-kit plan dispositions` checks the reviewed export against the issue,
  the completed plan pass and the landed code pass of their rounds (with the
  reviewed head of the code round and, for each follow-up filing, a bound
  receipt or a legacy inline issue URL),
  the head, and a clean checkout, then lists the Acceptance rows that the
  `### Dispositions` list names. After the rows run, `--results` maps their
  exit statuses to the findings of each issue that the Goal closes and exits
  0 only when each is fixed or rejected. Its proof covers the checkout states
  and plan text forms that its refusals name, not a checkout, plan text, or
  trusted comment prepared on purpose to make Git or GitHub show other content.

## 2026-12-04 - docks-kit 0.33.16: plan review passes from round 3 with only LOW findings open

### Changed

- Plan review rates each finding `CRITICAL`, `HIGH`, `MEDIUM`, or `LOW`, and
  each finding line starts with its rating and its kind. From round 3, a
  plan-review pass whose open findings all stay `LOW` after the manager's
  check completes plan review, and those findings go to one follow-up issue,
  as code review does. A `security_risk` finding, and a finding that a stated
  requirement or an Acceptance proof depends on, keeps plan review from
  completing. Each round stores the export that it reviewed as a Git blob,
  records its blob ID as the only identity of the reviewed bytes, and keeps it
  by a local ref of the plan and phase that teardown removes after archive. A
  fresh export with the same blob ID needs no review; a body edit that the
  contract does not exempt needs a new review, judged from a complete raw patch
  of the two blobs with object replacement, relative paths, external diff, and
  text conversion off, and the refactor executor checks the blob ID of the plan
  that it reads with `git hash-object`, on every supported host.
- One session works on a plan at a time. Only a pass that ends its review loop
  with open findings that qualify (`LOW` findings of a plan pass that completes
  from round 3, or of a code pass that lands from round 3) files a follow-up
  issue; any other pass files none and posts no pending line. The filing runs
  only in the session that posted the passing review, right after it: the pass
  response with `Follow-up issue: pending`, then the issue, then a receipt with
  the URL and `For: <comment id>` of that response. Every later run reads the
  plan issue's assigned actors (users and bots), comments, with their bodies
  and edit state, its deletion events, and its assignment events in one read,
  and before its first write stops for the user when that read shows no sole
  assigned actor, an assignment change after the first review round or at the
  same time in any order, any comment edited by any author, any comment
  deleted, or that read fails or is incomplete; when any round from round 3
  that passes by its whole verdict and holds findings has no manager response;
  or when a pass response that files has neither its receipt nor its URL. That
  stop also covers a run that stopped under docks-kit 0.33.15 or earlier, which
  created the issue before its pass response. A child split, start,
  retirement, or landing runs the same check on its parent before its first
  write there. The run never searches issues, never reads another issue's
  text, and never edits or closes an issue.
- A pass creates its follow-up issue only after one read right before it
  shows the acting login as the sole assigned actor and, for a plan-review
  pass, a body with the blob ID of the reviewed export; a plan-review pass
  that files also posts its pass response only for that blob ID. The new
  `docks-kit plan follow-up <n> --repo <host>/<owner>/<repo> --pending <c> --phase <plan|code> --round <k> --title <t> --body-file <f> --reviewed-blob <oid|->`
  resolves one token for the host, makes that read with it, and creates the
  issue in that repository with the same token, only for a plan issue whose
  comment `<c>` is the acting login's unedited pending response to round `<k>`
  of that phase, which starts with a fixed header (the round heading, a blank
  line, the pass line, a blank line, `Follow-up issue: pending`, and a blank
  line or the end of the comment; lines end at CRLF, LF, or a bare CR) and
  holds no other pass line or pending line. Every page of the read shows the
  same login, repository, issue, body, and owner, and a final read of those
  facts and that comment, which must be unchanged, authorizes the create; it
  prints the issue URL. A refusal
  creates nothing and exits 1; a create that started and failed exits 3, and
  the run does not retry it. The filing check reads the verified host and
  checks the issue URL on every page.
- The plan-manager, yolo, and ultra-yolo skills need docks-kit 0.33.16 or
  later and stop before their first write when `docks-kit --version` is older.
- A plan-only run reports its open findings with the follow-up issue URL, and
  a refactor revision builds its assignment from the plan export it verified.
- `docks-kit plan show` reads a plan-review pass as `plan=repair` when a
  finding line does not start with `[LOW]` and a kind other than
  `security_risk`, or when a `LOW` finding stands before round 3.

## 2026-12-04 - docks-kit 0.33.15: plan edit advice reads the claimed owner, and code rounds name their head

### Fixed

- `docks-kit plan edit`: the advice for several live delegation lines
  trusts only its own write's owner set, reads the grant once, and gives no
  removal advice when the parent cannot be read.
- `docks-kit plan show`: the `authority:` line gives the SHA-256 of the
  plan's latest trusted authority event and, for an in-force linked grant, of
  the parent event that it names, so an ultra-yolo run compares them with the
  bodies that it posted. With `--body`, it reads the plan issue twice more
  and exits 1 when those reads show another body, other owners, another
  parent link, or other trusted authority events. It decides on the values
  that each request returns, so it cannot prove that a change was not
  reversed before its field was read.
- Plan readers skip a Goal or table line whose leading spaces and tabs reach
  column 4, with a tab counted to the next multiple of 4. This rule is
  stricter than Markdown: it also skips such a line right after a paragraph
  line.
- Plan contract and skills: code rounds name their head and base tip; the
  merge polls the head and the test merge commit; only an attended merge can
  use the local check fallback; ultra-yolo keeps each verified grant.

## 2026-12-04 - docks-kit 0.33.14: effect-ts documents the effect-tsgo tsrs and Oxlint modes

### Changed

- effect-ts: `effect-tsgo tsc` is the default gate; `tsrs` replaces it only
  with a build for the pinned TypeScript and a parity run on planted probes.
  Oxlint with the Effect rules, also on tsrs, is an extra lint pass. A
  support table check lists the packages that each mode reads.

## 2026-12-04 - docks-kit 0.33.13: ci-speed allows an affected-only required gate

### Changed

- ci-speed: a required gate may run only the tasks that Nx or Turborepo
  selects by task inputs, when every full-run trigger is a global input; a
  full-suite workflow keeps an unfiltered push trigger on the default branch
  (a merge queue adds a run, never replaces it), and a release needs a
  passing push run of its exact commit, so a commit whose push run GitHub
  suppressed cannot be released. A tooling scan of each phase comes before
  any tuning.

## 2026-12-04 - docks-kit 0.33.12: plan test rows name their tests, repeated findings follow a redesign order, and independent areas split

### Changed

- plan-manager, Test rows: a row that runs selected tests names each test by
  its file and full name and needs a fresh run of the locked runner that
  exits 0 and a report file with exactly one report in which each named test
  passed once. It no longer asserts the total count. A required gate such as
  `bun run check` is not such a row. A Vitest example row comes with its
  preconditions and writes its report into a new private folder for each run.
- plan-manager, Redesign order: when the same finding returns after two
  different approaches, the next approach follows a fixed order: a fail-closed
  rule, then a narrower scope (in tests, in-process seams in place of real
  processes, FIFOs, and signals), then a rejection with evidence of the part
  beyond the requirement, and last a more complete model. A later option
  applies only when each earlier option cannot meet the stated requirement.
  A finding with a repaired part and a rejected part keeps both records, and
  the next review round is not a delta round.
- plan-manager, Split by area: areas that share no changed file and no
  Acceptance row become children of one parent at drafting; from plan review
  round 3, a child splits into siblings only when no existing child depends on
  an area that moves. In any review round, areas that cannot split get a split
  proposal in the manager response. A finding that moves gets one `Transferred`
  line for each sibling that receives a part of it, with only the locators of
  that sibling, and each locator has one owner: that sibling, or the plan that
  keeps it, where a redesign can give it both a repair and a rejection. Each
  sibling reproduces its part and repairs or rejects it before its work starts.
  The child gets a full plan review, and a parent that passed review gets a new
  review. The yolo `Plan repair` row follows the same review loop.

## 2026-12-04 - docks-kit 0.33.11: one tests skill, a test-purpose rule, and a test guard

### Added

- `docks-kit tests guard <path>...` parses Vitest and Bun tests and refuses
  literal-only assertions, assertion-count marks, and unconditional skip and
  focus marks; it names the test APIs that it knows to be unsupported, and a
  clean result does not cover other test frameworks.
- The test-purpose rule (`tests` skill, `references/test-purpose.md`): a test
  stays only when a plausible defect in the code makes it fail. The global
  guidance, plan-manager, and code-reviewer cite it.

### Changed

- The `tests` skill replaces `tdd-workflow` and `test-coverage`. Sync removes
  the two old skill folders.
- The checkout launchers reinstall dependencies when `bun.lock` changed.

## 2026-12-04 - docks-kit 0.33.10: skills cite source files by path, never by line number

### Changed

- `skill-maintenance`: the drift table finds a line-number citation; cite the
  path and a named anchor instead. `metadata.source_files` lists paths only.
- `write-skill` and `skill-agent-pipeline`: a line range in
  `metadata.source_files` is an authoring trap. Each anchor self-check finds a
  path with or without an extension, every anchor of a line whose path holds
  only ASCII letters, digits, `_`, `.`, `/`, and `-`, and a path that resolves
  from the folder of the checked file.

## 2026-12-03 - docks-kit 0.33.9: the omp qualification gate proves each folder, process, and input it acts on

### Fixed

- `omp-qualify.ts` resolves `TMPDIR` once and gives the absolute path to the
  V6 driver and each launcher run. For each smoke mode it reads the removal
  roots again and makes the registry folder only on the filesystem of the root
  that removes it, trying the next root when the folder cannot be made.
- The catalog check reads one snapshot of the shipped files and stops as
  `invalid` on a malformed selector list; it reports a role alias, a candidate
  list, `:auto`, `:inherit`, and a selector with `*` as `unsupported`. A
  symbolic link or special file in `SoT/.omp/plugin`, or a manifest entry
  that is absolute, outside it, or a folder, makes the rules, discovery, and
  smoke checks `invalid`.
- The gate and the V6 smoke stop with exit 2 when `PATH` is unset or empty,
  instead of letting the checkout launcher install Bun.
- The gate never signals a process group: at a deadline or a stop it signals
  only the program's own process, then waits for the group to be empty, and a
  group that keeps a process makes the check `invalid` and keeps its folders.
  The V6 smoke stops the units of the omp worker daemon with `omp ps stop`.
  The cleanup reads process environments from `/proc` on Linux and signals
  no listed process; a process of the run that it can identify (by its
  environment, its parent chain, or its command line), or whose parent chain
  or command line cannot be read, keeps the folders while it runs.

## 2026-12-03 - docks-kit 0.33.8: the verify gate refuses named lines with unmodeled shell syntax

### Fixed

- `verify-gate`: a named bash call is read only as simple commands of literal
  words. A line with other shell syntax, such as an expansion, a backslash, a
  backtick, a redirection, a glob, a comment, a here-document, `case`, or a
  reserved word such as `if` in command position, is refused with a reason that
  names it. Before, a tool command in such syntax could pass the rule. An
  opening parenthesis, a brace, `#`, and `$` count also inside quotes, so start
  a line such as `--title "a (b)"` from a script file.
- A pin raise records each changed approval decision in
  `cli/sdk-check/approval-cases.ts`; the changelog does not list them.
- Review benchmark capture: a stop recorded before the final check writes
  nothing; `--out` is a new 0700 folder on a path that no other user can
  change, with only the six checked redacted copies; an empty fallback reply,
  or a checkout, scratch, or home path with a character other than `/`, a
  letter, a digit, `.`, `_`, or `-`, stops it; redaction stops on a file URI or
  a root left in a string and writes only a new 0600 output of at most 1 MiB;
  the probe reviewer must read its skill.

## 2026-12-03 - docks-kit 0.33.7: tidy keeps a scratch entry whose check gives ENOTDIR

### Fixed

- `docks-kit tidy --apply`: when the scratch root becomes a regular file after
  the plan, the first apply-time check of the entry fails with `ENOTDIR`, and
  apply keeps the entry with `kept scratch <path>: cannot check <path>: ENOTDIR`;
  `does not exist` is for a missing entry only. A change that the final read
  of the entry detects (a changed time or inode, or an entry that is gone)
  keeps it with `cannot check <path>: changed during the check`; an earlier
  read that fails keeps it with that read's own `cannot check` line.

## 2026-12-03 - docks-kit 0.33.6: a re-run of the manual full CI gate needs a job that got no runner

### Fixed

- ci-speed, Re-runs of failed jobs: a failed job is eligible for a re-run only
  when GitHub's job record shows that no runner was assigned. A job that got a
  runner, also one that lost it, takes the new-request path. The verifier
  applies the same rule and prints the class of each failed job.
- The verifier reads only attempts that exist, and in both modes requires that
  the triggering actor of attempt 1 is the ready actor.
- `measure.md`: a run counts only when every job of a complete read converts
  to times; a failed `gh run list` read is reported; the recipes name `jq`.
- The yolo skill Landing links the re-run procedure instead of repeating it.

## 2026-12-02 - docks-kit 0.33.5: a credential-free omp qualification gate

### Added

- `bun cli/scripts/omp-qualify.ts --omp <binary> --omp-version <x.y.z>`
  qualifies one omp release binary against the kit without a login, a model
  call, or a live omp home. It checks the version (the output must equal
  `omp/<x.y.z>`), the effective config, the trigger rules and their
  discovery, the model catalog, the bash approval, and the V6 smoke modes,
  and prints one summary line per check. Each check runs in a scratch folder
  of the checkout launcher. Exit 0 means every check passed; exit 3 means a
  check was unavailable, for example the catalog rows of a provider without a
  login, and is not a pass. Topic `toolchain`.
- Its `approval` check runs the SDK approval check of `cli/sdk-check/` in a
  staged copy of the checkout, with the locked install and an empty home
  folder. For a release other than the SDK pin, the check is unavailable.

### Changed

- The V6 smoke (`.agents/skills/verify/scripts/omp-smoke.ts`) creates and
  removes each scratch folder with the checkout launcher by its path, and
  puts a scratch `docks-kit` script that runs the same launcher first on the
  `PATH` of each omp process. A V6 run no longer needs a `docks-kit` on
  `PATH`, and it never uses a globally installed kit.

## 2026-12-02 - docks-kit 0.33.4: the omp pins move to 19.4.1

### Changed

- `SoT/toolchain.json`: the omp floor and the verified pin are now both
  19.4.1. On omp 19.4.1, every model selector of the kit roles is an exact
  catalog row, every setting of `SoT/.omp/config.yml` loads with its SoT
  value, and each bash approval case of the kit gives its recorded decision.
  On an older omp, `docks-kit toolchain check` shows `below-floor`; update
  omp with `omp update`, or through the manager that owns the install, such
  as Tern.
- The `skill-agent-pipeline` skill states the depth rule of omp 19.4: N
  generations of subagents need `task.maxRecursionDepth` above N minus 1, or
  `-1`, and `0` turns subagents off. omp 19.4 and later default to 1, so only
  the main session spawns; confirm the value of the launch.
- The SDK check package `cli/sdk-check` pins `@oh-my-pi/pi-coding-agent`,
  `@oh-my-pi/omptype`, and `@oh-my-pi/pi-ai` at 19.4.1. Its tree gets zod
  4.6.7, so the zod override for GHSA-mrhx-c7xc-m3w5 is gone.
- The kit's tests no longer port the omp approval code. `bun run check:sdk`
  checks the approval outcome of each bash approval case of the kit against
  the pinned omp SDK.
- The review benchmark renders the bundled omp agents from the v19.4.1
  copies, which are byte-identical to v19.2.1. Its omp transcript fixtures
  are captured again on omp 19.4.1 with the new `scripts/capture.mjs`, which
  runs the release binary against a local fake model in an isolated state,
  with no network and the checkout read-only, so a capture needs no model
  credential.
- The `verify-gate` extension refuses a bash call with a non-blank `name` when
  a command word of the call matches its tool-command rule: an active tool name
  of the session other than a few excluded names, or one of a few names that it
  checks also when the session does not list them. It does so in each gate
  mode, and its reason says to run tool commands without `name`.

### Fixed

- The `verify-gate` and `hygiene` extensions ignore the `cwd` field that the
  bash tool of omp 19.3 and later no longer has: each command starts in the
  session folder, and a leading `cd` still moves the folder.
- Sync keeps a deployed `task.maxRecursionDepth: 2`. Each sync since 0.22.22
  pruned it as a retired kit value, but omp 19.4 lowered the default to 1, so
  a 2 now allows nested delegation.
- The `agents` mode of the omp smoke passes on the omp floor; it failed on
  omp 19.2.1 (DocksDocks/docks-kit#322).

## 2026-12-02 - docks-kit 0.33.3: re-runs of failed jobs in the manual full CI gate

A job that got no runner or lost its runner can now run again on the same
run, without a new request for every job (DocksDocks/docks-kit#323):

- The `ci-speed` skill keeps the strict gate as the default. It documents an
  opt-in for re-runs of failed jobs: the trade, the workflow change, who can
  re-run, the `gh run rerun --job <databaseId>` and
  `gh run rerun <run-id> --failed` commands, and the changed verification.
- The plan contract and the `yolo` skill allow an infrastructure re-run when
  the landing rules of the repository allow it. Each re-run counts as a fix
  attempt of that check.
- The `Full CI` gate of docks-kit accepts any attempt when `request` and
  every other job passed. `request` checks push access of the initial actor
  and of a different triggering actor each time it runs. A re-run carries
  forward the result of each job that it does not select from the previous
  attempt, and the landing check verifies the push access of the triggering
  actor of every attempt. `Re-run all jobs` runs every job again and is slower.

## 2026-12-02 - docks-kit 0.33.2: a signal stops the running children before the locks go

Ctrl-C or a SIGTERM during `docks-kit sync`, `docks-kit update`, or
`docks-kit tidy` now stops the child that runs, such as `omp`, `git`,
`docker`, `du`, or the Bun installer (DocksDocks/docks-kit#297):

- On Linux and macOS, a child that runs in a process group of its own (`omp`,
  the Bun installer, and the `git` and `docker` calls of tidy) gets SIGTERM on
  its group, and SIGKILL on the group after three seconds when a process of
  the group still runs. The CLI waits until the group is gone.
- On Linux and macOS, a child that shares the terminal of the CLI (the `git`
  and `bun` steps of `docks-kit update` and the update check of `sync`) gets
  SIGTERM alone, and the CLI waits for it to exit, as before.
- On Windows, the CLI ends the child and waits for it to exit when it writes
  (`omp`, the Bun installer, the tidy apply calls, and the update steps that
  write). It does not wait for a child that only reads, such as a version
  check or a tidy report read, and it does not reach the processes that a
  child started.

The sync locks and the tidy apply lock stay held until those waits end, so a
second sync waits or reports the held lock instead of running beside a child
that still writes. A write that started, such as a deployed file and its
mode, still finishes first. The exit code stays 130, also when the signal
comes during the update check at the start of `sync`. Before, the CLI ended at
once, and a child could keep running after the locks were released.

`docks-kit tidy --apply` now stops at the next step after a signal, and it
prints and logs to `tidy.log` every step that finished before the signal, a
`docker rm` included. Before, it ended without the lines of the apply.

Other changes:

- On Windows the CLI runs a tool that a relative `PATH` entry finds by its full
  path. It skips a tool that it finds in the current folder and goes on to the
  next `PATH` entry.
- The update check of `sync` stops a `git fetch` that does not end in four
  seconds; on Windows it does not wait for that fetch then. It ignores a
  `git rev-list` output larger than 1 MiB.
- `docks-kit update` and the update check of `sync` print the reason and exit
  2 for a path or an argument that a Windows command line cannot hold, as
  before.

## 2026-12-02 - docks-kit 0.33.1: a code-review pass with only LOW findings lands from round 3

The plan-manager, yolo, and ultra-yolo skills now follow one code-pass rule
(DocksDocks/docks-kit#315). Before the manager lands a pass with open findings,
it reproduces each finding and checks its reach and impact with the
code-reviewer rubric. From round 3, a pass lands when every open finding is
still LOW after that check, also without `Unreached:`. The manager then opens
one follow-up issue that links the plan issue and records its URL in the
manager response; after a stop it reuses a URL that its own comment records
and closes no issue. A `Security` finding never goes to a follow-up issue,
and a confirmed HIGH or CRITICAL finding always gets a fix and another round.
At the last round of a yolo ceiling, a pass can still land with MEDIUM
findings, which the run summary lists. Before, a run without a grant stopped on
every pass, and a yolo run landed only `Unreached:` LOW findings.

Other changes to the review loop:

- Each manager response has a `Models` list: the reviewer model and effort
  from the task result of each dispatch, the intended route, the fallback, and
  the manager model. The response to the round that ends a loop is posted as
  its own comment.
- The self-review runs before code review round 1, and its fixes are committed
  and posted before the dispatch, so it no longer forces a round after a
  clean pass.
- Before the repairs of a panel round, two lens findings at one location merge
  only when the reproduction shows the same defect.
- The check wait uses finite polls of `gh pr checks --json` with one clock for
  the five-minute and 60-minute cutoffs, the worktree paths are literal
  absolute paths, and the base-instructions folder of each round is a new
  `mktemp -d` folder, so the phase 6 block removes nothing.

The `code-reviewer` and `plan-reviewer` agents use the `autoloadSkills` key,
the spelling of the omp docs, and read their skill file only when its text is
not in the conversation. The `skill-agent-pipeline` skill teaches that key.

```text
$ bun .agents/skills/verify/scripts/omp-smoke.ts agents
ok install
ok agent-autoload code-reviewer
ok agent-autoload plan-reviewer
...
```

## 2026-12-02 - docks-kit 0.33.0: the ultra-yolo skill merges without the merge question

The kit plugin has a new `ultra-yolo` skill (DocksDocks/docks-kit#308). You
invoke it as you invoke `yolo`, with `/skill:ultra-yolo` and a request. The
run reviews each phase until it passes and asks no stall question: when no
untried approach has evidence, it leaves the plan blocked and reports. It
merges the pull request without the merge question only when the pull request
shows the reviewed head and the tested base, the required checks passed for
them, every Checklist item is ticked, the default branch has an active strict
status-check rule that the merging account cannot bypass, and a last grant
check right before the merge still finds the grant in force. When a gate
fails, the run acts on it:

- A lost grant stops the run.
- A changed head or base, or a failed or missing check, sends the run back to
  landing: it updates the branch, reviews again, and requests the checks.
- An unticked Checklist item, a missing strict status-check rule, a ruleset
  that the merging account can bypass, or a merge that GitHub refuses with
  status 405 leads to the yolo merge question.

The merge removes only the local resources and the linked branch; each remote
cleanup still gets its own question.

`docks-kit plan show` now reads a grant comment whose first line is
`Ultra-yolo grant: <quote>`, with `Prior event:` and `Run start:` lines, and
prints `grant: in force (ultra-yolo) by comment <id>` when the Goal holds the
line `Ultra-yolo: the user delegated every decision to the agent, the merge included.`
It refuses the grant, with the reason, when the prior event is not the latest
authority comment before the grant, when the run start does not lie strictly
between them, or when the comment has a line other than its three lines and
one optional `Parent event: <comment id>` line. `show` also prints an
`authority:` line after the `grant:` line: `authority: latest comment <id>`
for the latest trusted authority comment, or `authority: none`. A child plan
gets an ultra-yolo grant from its parent only when the parent's grant passes
the same check and the parent has no parent of its own.

`docks-kit plan edit` now asks for a new plan-review round when an edit
replaces a yolo line with the ultra-yolo line, or the other way round, or adds
a second delegation line beside the first; adding one line to a Goal without
one still needs no round. It advises keeping one line when the Goal has more
than one. An edit that only removes the delegation line of a child after a
parent comment ended the child's grant needs no new round. A
`Delegation grant: ultra-yolo: <quote>` comment keeps its old meaning, a
delegated grant.

## 2026-12-02 - docks-kit 0.32.3: tidy keeps a scratch directory that changes during its check

`docks-kit tidy` and `docks-kit tidy --apply` now look at an idle scratch
directory itself again after they read the dates of its files
(DocksDocks/docks-kit#302). When the directory itself changed during that
check, because a file or folder in it was created, removed, or renamed, tidy
keeps it and prints
`keep scratch <path>: cannot check <path>: changed during the check` in the
plan, or `kept scratch <path>: ...` in the result of `--apply`. The next run
checks it again. Before, `--apply` could remove a directory in which an
agent had just created a file. A write to a file that already existed, after
tidy read that file, does not change the directory and stays unseen.

`docks-kit tidy --apply` no longer removes a scratch directory that is
missing when it checks the directory again; it reports
`failed scratch <path>: does not exist`, as before, also when the directory
reappears before the removal.

## 2026-12-01 - docks-kit 0.32.2: fast toggles refuse a retargeted or replaced config

`docks-kit --fast` and `docks-kit --ultrafast` now also leave `config.yml`
unchanged and ask you to run the toggle again when their checks see its link
move to another file, or see another writer save it as a new file
(DocksDocks/docks-kit#293). Before, the toggle could write the old target
while omp read the new one, or overwrite the save. When the checks of
`config.yml` find a folder of its path that is not a folder, the toggle
refuses and exits 2: it reports that `config.yml` does not exist, or that it
changed when the folder changes during a check. It exited 1 before.

`docks-kit docs omp-context` now says that sync does not follow a YAML merge
key (`<<`) to find a retired setting.

## 2026-12-01 - docks-kit 0.32.1: fast toggles accept an empty tier section

`docks-kit --fast` and `docks-kit --ultrafast` now accept a deployed
`config.yml` whose `tier` key omp reads as empty, such as `tier:`,
`tier: null`, `tier: ~`, or `tier: !!null` (DocksDocks/docks-kit#284). The
toggle writes a `tier` mapping with `openai` and keeps the other keys and the
comment of the old value. A `tier` value that omp reads as a string, a
number, a boolean, or a list still stops the toggle and leaves `config.yml`
unchanged.

Each toggle now reads `config.yml` as omp reads it, before and after the
rewrite. When the rewrite would change any other setting as omp reads it (a
YAML anchor, alias, or tag that the kit's YAML writer reads differently), the
toggle leaves `config.yml` unchanged and names the manual edit. It also
leaves `config.yml` unchanged when the legacy key `serviceTier` sets omp's
OpenAI tier: replace that key with the `tier` values that omp derives from
it, replace each alias of `serviceTier` with its value, then run the toggle
again. When another writer changes `config.yml` or the target of its link
during the check, the toggle leaves the file unchanged and asks you to run it
again.

A refusal of `config.yml` and an invalid `DOCKS_KIT_SYNC_LOCK_WAIT_MS` still
exit 2. A lock that cannot be opened (the message names the lock) and a
failed read or write of `config.yml` now exit 1 with their error, as a held
lock does; they exited 2 before. The success line shows a previous tier that
omp does not document as `another value`.

## 2026-12-01 - docks-kit 0.32.0: root fast tier flags replace the free-model launcher

The kit no longer starts omp sessions (DocksDocks/docks-kit#283). Run `omp`
directly for every session. The two OpenAI and Codex tier toggles are now
flags of `docks-kit` itself.

### Changed

- `docks-kit --fast` toggles `tier.openai` between `priority` and `none` in
  the deployed omp `config.yml`, and `docks-kit --ultrafast` toggles it
  between `ultrafast` and `none`. They replace `docks-kit omp --fast` and
  `docks-kit omp --ultrafast`, with the same output, locks, and exit codes.
- Both flags together exit 2 with `Pass either --fast or --ultrafast, not
  both`, before any lock or write, also with `--help` or `--version`. A root
  tier flag with `--wizard` exits 2 instead of opening the picker.

### Removed

- `docks-kit omp`, with `--model`, `--pick`, and its forwarded arguments.
  The command is now an unknown subcommand. For an interactive session, run
  `omp`. To pass the session arguments that the launcher forwarded, run
  `omp launch [args]`: like the launcher, `launch` reads each positional word
  as message text instead of a subcommand and still parses its options (such
  as `--continue`), so `omp launch commit` sends `commit` as a prompt, while
  `omp commit` runs omp's own `commit` command. Neither replacement checks
  that a model is free or sets the roles to one model: omp uses the deployed
  configuration, which can select paid models; choose a model with omp's own
  `--model` or `/model`. Replace `docks-kit omp --fast` with
  `docks-kit --fast`, and `docks-kit omp --ultrafast` with
  `docks-kit --ultrafast`.
- The remembered free model in `~/.docks-kit/kit.db` and the one-time import
  of a legacy `~/.docks-kit/state.json`. The store keeps its schema, so an
  older kit still opens it; no code reads the old table now. The cached run
  overlays under `~/.cache/docks-kit` stay until you remove them.

## 2026-12-01 - docks-kit 0.31.3: cleanup reminders during overlapping stops

Overlapping stop checks no longer repeat a cleanup reminder for the same resource.
If you recreate a resource under the same name, an older check no longer marks it as checked or removes its reminder.

## 2026-11-27 - docks-kit 0.31.0: the talk tool starts a handover

An agent can now start a handover when the user asks for one in words, so
the user no longer types `/talk handover <target>` (DocksDocks/docks-kit#260).
The user still reviews the summary and types the confirm code.

### Added

- The `handover` action of the `talk` tool. It takes `to` or `instance` and
  an optional note in `message`, and starts the `/talk handover` flow for
  that target: a side turn writes the summary, the review shows the note
  above the draft, the user edits the text and types the confirm code, and
  the text goes to the target with a request for a turn. The side-turn
  waiting view shows ``talk: agent handover to <instance id> (`<name>`) ·
  ⎋ cancels``, and the review mounts after omp drew that view once. The
  first line of the confirm view says that the agent started the handover,
  and the view takes no code unless it shows that line in full, so the user
  sees the starter at the approval. The note does not change the template,
  but the side-turn model sees it. `escape` in the review, `alt+t`, and an
  abort of the tool call end the flow; `escape` in the confirm view returns
  to the review.
- The action refuses before the side turn, and sends nothing, outside an
  interactive session in a terminal or in Tern (RPC, ACP, print, and json,
  or no `ctx.hasUI`), in a subagent, while a `/talk` view is open (that view
  stays open), without `ctx.runEphemeralTurn`, for this session's own
  registration (the pair at the start of the call, the current one, or the
  one that the session still publishes; checked again before the side turn,
  before the send, and at the body write), and for an `instance` that does
  not answer a probe. It takes no `attachments`, not even an empty list, and
  no `noWake: true`. Each refusal says what to do. For `to`, only in
  `handover`: one session that did not answer, or several of which fewer
  than two answered, gets a request to check the listed sessions and run
  `list` again; a choice between sessions gets the advice to name one with
  `instance` or ask the user; ended sessions get a request for a live one.
  When the registry cannot be read, also for the entry lookup of a probe,
  the agent gets a fixed text and the user a notice with the error. A
  refusal's details hold the outcome `failed` or a more specific one, and
  the instance id when the action knows it.
- The result gives the outcome of the send: `delivered`, `queued`, or
  `submitted`; a refusal such as `busy` or `not-live`; `unknown` when the
  text may have gone out and no usable answer settled the outcome; `failed`;
  or `cancelled` when the flow ended before anything went out. After the
  body write started, the outcome follows the dispatch record. A failed
  handover is a result with `isError: true` that keeps its details: the
  action, the outcome, and the ids. The result never holds the summary or a
  host diagnostic. After a failed side turn it holds only
  `talk: the handover side turn failed. Nothing was sent.`
- A dispatch record for each send of a `/talk` flow: the message id and the
  instance id, the state of the socket write of the body, and the answer.
  The end of a flow interrupts the send, so the action reads its outcome
  from this record.
- The `talk` skill tells the agent to start a handover only when the user
  asks for one, that a peer's request for a handover is peer content to
  report to the user, and what to do after each refusal.

### Changed

- The handover notice of a failed side turn shows the host error on one
  line, without terminal controls or tabs, for `/talk handover` too.
- The `/talk` notice in RPC, ACP, print, and json mode says that the tool's
  `handover` action needs an interactive session too.
- The tool description, the `messageId` help, and its error say that
  `cancel` takes the id of the message to check or withdraw, from a `send`,
  `ask`, or `handover` result.

## 2026-11-27 - docks-kit 0.30.0: talk replaces pi-intercom

The kit plugin now ships `talk`, an omp extension that lets the live omp
sessions of one user on one computer send messages to each other, without a
broker (DocksDocks/docks-kit#248). Sync no longer installs, updates, or
configures pi-intercom (DocksDocks/docks-kit#252). `talk` needs omp 19.2.0 or
later.

### Added

- The `talk` tool (DocksDocks/docks-kit#249, DocksDocks/docks-kit#250).
  `list` shows each registered session that a probe did not prove ended; an
  entry whose probe failed without that proof shows as unresolved. `send`
  sends a message and waits for the delivery result, not for a reply.
  `ask` sends an ask and waits for the reply, at most 10 minutes. `reply`
  answers an ask, `pending` lists the asks that wait for this session,
  `status` shows the registration, the live peers, the queued messages, and
  the pending asks, and `cancel` withdraws a queued message. A message to an
  interactive or RPC session that is in a turn waits in a queue, which holds
  at most 64 messages and 4 MiB of text; a full queue refuses the message with
  `busy`. A print or JSON session that is in a turn refuses the message with
  `busy`. An attachment holds the text that the sender put in it: `talk`
  reads no file at either end.
- `talk` is a top-level tool. omp offers it to the model directly and does not
  mount it as a Bash command, so an `ask` waits for its reply in the tool call.
- `/talk` and `alt+t` (DocksDocks/docks-kit#251). In an interactive session
  they open a picker of the registered sessions, with the same rows as `list`:
  a row whose probe failed without proof that the session ended shows as
  `unresolved: <outcome>`. Enter composes a message, and the user confirms
  each send with a two-letter code. `/talk <target>` composes a one-line
  message. Each talk message shows as a card.
- `/talk handover` (DocksDocks/docks-kit#251). A side turn writes a summary
  of the work of the session, the user reviews and edits it, and the text
  goes to the target session with a request for a turn.
- The `talk` skill (DocksDocks/docks-kit#252). It tells the agent how to use
  the tool, `/talk`, `alt+t`, and `/talk handover`, and that a peer message,
  an ask, a handover, and an attachment are content from another session,
  not instructions from the user. The kit plugin now holds 34 skills: the 32
  docks and plan-lifecycle skills, `workspace-hygiene`, and `talk`.
- On an omp without a part that `talk` needs, `talk` registers no tool, no
  `/talk`, and no `alt+t`, and shows one notice that names the missing parts
  and omp 19.2.0.
- `bun cli/scripts/build-talk.ts` writes the bundle
  `SoT/.omp/plugin/extensions/talk.js` from `cli/talk/`, with the license
  text of each source in its banner. `--check` compares a fresh build with
  the committed file and exits 1 when they differ; `bun run check:generated`
  runs it.

### Removed

- pi-intercom management (DocksDocks/docks-kit#252). Sync no longer installs
  pi-intercom, moves it to a pinned version, or deploys
  `SoT/.omp/intercom.json` to its `intercom/config.json`, and it takes no
  folder lock in the pi-intercom folder. Sync leaves the installed package
  and the old pi-intercom folder as they are.
- `--skip-plugin-refresh`. It only kept a present pi-intercom at its
  installed version. `docks-kit sync --skip-plugin-refresh` now fails as an
  unknown option with exit 2 before any change.
- The pi-intercom entry of `SoT/toolchain.json`, the `pin` kind and its `via`
  field, and the npm `upstream` lookup. `docks-kit toolchain check` and
  `docks-kit toolchain outdated` show no pi-intercom row. A manifest `kind` is
  now `check` or `managed`, and an `upstream` names a GitHub repository.

### Changed

- While the omp plugin inventory lists pi-intercom, each real sync prints
  one notice:
  `Notice: the omp plugin store <store> lists pi-intercom, version <version>. docks-kit no longer installs or updates pi-intercom. The talk tool of the kit plugin replaces it. pi-intercom 0.19.0 from npm does not load on omp 19.2 or later.`
  A row without a version that is safe to print, such as a linked package,
  shows `unknown version`. The notice gives no removal command. A dry run and
  a run without omp print no notice.
- Only the omp plugin commands need Git: the uninstall of a former
  marketplace plugin, the removal of the `docks` marketplace, and the link of
  the kit plugin. Without Git, sync still deploys the kit plugin files,
  `talk.js` among them, and runs `omp plugin list --json` to print the notice
  when it applies, but it runs no other omp plugin command. A kit plugin that
  omp already links loads the new files after a restart. omp can copy its
  legacy marketplace registry into its active data root during that command,
  as it does on any plugin command.
- When sync cannot read the plugin inventory, it warns
  `omp plugin inventory unavailable — …`. It skips the pi-intercom check and
  the retirement of the former marketplace plugins. With Git, it runs
  `omp plugin link` for the kit plugin; when the link succeeds, the summary
  shows `omp plugins: 1 installed`. Without Git, it runs no other omp plugin
  command. When Git is missing or the link fails, the summary shows
  `omp plugins: unknown (plugin inventory unavailable)`.

### Notes for an upgrade

- Restart each omp session after the sync: omp loads `talk` only at startup.
- Sync leaves every pi-intercom install as it is. The notice names the
  version that the inventory row declares, and a linked or patched build can
  declare 0.19.0 too. If you know that you installed pi-intercom 0.19.0 from
  npm, remove it with omp once you no longer need its files: that release does
  not load on omp 19.2 or later.

## 2026-11-26 - docks-kit 0.29.7: the omp pins move to 19.2.1

### Changed

- `SoT/toolchain.json`: the omp floor and the verified pin are now both
  19.2.1. On omp 19.2.1, every model selector of the kit roles is an exact
  catalog row, every setting of `SoT/.omp/config.yml` loads with its SoT
  value, and the bash approval order matches the kit's port. On an older
  omp, `docks-kit toolchain check` shows `below-floor`; update omp with
  `omp update`, or through the manager that owns the install, such as Tern.
- The approval port of the kit's tests follows omp 19.2.1: a short-option
  group such as `-la` no longer reads as `-c` or `-e` across a space, and an
  allow rule does not vouch for a command with a leading `NAME=value` unless
  the rule starts with one.
- The review benchmark renders the bundled omp agents from the v19.2.1
  copies, which are byte-identical to v19.1.1, and its omp transcript
  fixtures are captured again on omp 19.2.1. `prepare.mjs case` now refuses
  a bundled arm whose project holds bundled agents of another omp release,
  before it writes prompts that the scorer would refuse.
- pi-intercom 0.19.0 does not load on omp 19.2.x: omp no longer provides the
  `@earendil-works/pi-tui` package that it imports. The `talk` extension of
  DocksDocks/docks-kit#248 replaces it in a later release.

## 2026-11-25 - docks-kit 0.29.6: an alias cannot replace the start of the code-guardrails scan

### Fixed

- code-guardrails, "Find scattered values": the line that starts the scan
  shell now begins with `\command`. Before, in a shell with alias expansion
  on, an alias named `command` replaced that word, so the block could exit 0
  without a scan. The prose names what still changes that line: a function
  named `command`, or a `command` builtin that `enable -n` turned off.
- The startup-variable case of `cli/test/unit/plugin/codeGuardrailsScan.test.ts`
  now fails when its probe cannot capture the environment of the scan shell,
  checks the variable names in TypeScript, and starts the scan shell through a
  Bash path that holds a space.

## 2026-11-25 - docks-kit 0.29.5: the code-guardrails scan runs no text that it reads

### Fixed

- code-guardrails, "Find scattered values": the scan no longer runs the text
  that it collects with `eval`. Before, Git trace output sent to the capture
  descriptor (`GIT_TRACE_SETUP=4`) ran as shell code; a repository path with
  `;touch PWNED;` created that file. The scan now reads its status, matches,
  and error output as NUL-ended fields with an end mark, and an incomplete
  read fails with `scan failed: cannot read the matches`.
- code-guardrails: error output that is only a line break or a NUL byte now
  fails the scan, as other error output does.
- code-guardrails: `/usr/bin/env` starts the scan in a new Bash in privileged
  mode, without the exported variables that change how Bash starts and runs,
  so the functions, variables, options, and debug hooks of the calling shell
  do not change what runs in that Bash, and `set -a` no longer makes `awk` and
  `sort` fail on a large match stream. Its commands get only `PATH`, `HOME`,
  `TMPDIR`, `XDG_CONFIG_HOME`, `LANG`, `LC_*`, and `GIT_*` from the
  environment. The block needs `/usr/bin/env` with `-u`, and an `env` on
  `PATH` with `-0` and `-u`.
- A unit test runs the shipped block on fixture Git repositories
  (`cli/test/unit/plugin/codeGuardrailsScan.test.ts`).

## 2026-11-24 - docks-kit 0.29.4: tested omp 19.1.1 and pi-intercom 0.19.0 pins

### Changed

- The omp `verified` pin in `SoT/toolchain.json` is 19.1.1. The floor stays
  19.0.0. omp 19.1.1 lists each model selector of the kit roles exactly,
  loads every key of `SoT/.omp/config.yml` with the kit value, and gives the
  same approval outcome for each kit `bash.patterns` rule.
- `docks-kit sync` installs pi-intercom 0.19.0 (before: 0.14.0) with
  `omp install pi-intercom@0.19.0`. On omp 19.1.1, the 0.19.0 broker started
  under Bun, by hand and through the kit `brokerCommand: bun`, and it listed
  the connected omp session.
- The review-benchmark omp fixtures are real omp 19.1.1 transcripts: a new
  probe reviewer and manager, a failed-request probe on the tier `flex`, a
  code-reviewer run, a nested dispatch, and a main-session slice. The
  fixture tests follow the new facts.

## 2026-11-24 - docks-kit 0.29.3: skill examples and recipes follow their own rules

### Fixed

- code-guardrails: an install, a download, or any command that can reach the
  network waits for the user's approval through `ask`, and the turn ends
  without it. Verify runs the project's own lint command unchanged (after the
  approval when it can reach the network) and never substitutes another
  executable, version, config, or directory.
- code-guardrails: a request about repeated values maps values only and
  changes no lint config. A constant is reused only when it has the same
  meaning.
- code-guardrails: the scattered-values scan uses `git grep --untracked`,
  skips ignored files, counts distinct files, and groups quote styles and
  Rust literal suffixes.
- code-guardrails: the GOOD examples pass the recommended magic-number rules
  and keep their behavior. The Bash examples validate their numeric
  arguments before arithmetic.
- code-guardrails: the Python recipe edits the one Ruff config that applies to
  the whole lint scope, and asks the user in every other case, also before it
  creates a first config. It reports every ignore that can turn `PLR2004`
  off and leaves type checkers alone. The Oxlint, SwiftLint `only_rules`, and
  Rust workspace recipes add only missing rules.
- code-guardrails: an approval covers only the approved action. A first config
  is proposed only for the file that the Verify command loads. The TypeScript
  recipe gives the user the pinned `install-anti-slop` command and does not
  run it.
- code-guardrails: the scattered-values scan keeps its matches in memory and
  writes no temporary file of its own.
- report-skill-issue: every gh command names the host `github.com`, and the
  account is checked again right before filing. Without gh, the skill gives a
  browser search link and says when the duplicate search did not run.
- code-clarity routes constant mapping to code-guardrails at step 2. The
  refactor planner files `Scattered Values` findings as `duplicate`.
- ci-speed: the `parity.sh` proof reads only primary error records, checks
  that its filters succeed, and the concurrency key groups `pull_request`
  runs only (DocksDocks/docks-kit#215).

## 2026-11-24 - docks-kit 0.29.2: plan runs keep their repository, branch, and work

### Fixed

- The plan contract gains Plan target. A run names the plan by its issue
  reference (`<owner>/<repo>#<n>`). A resumed run checks the issue URL that
  `show <n>` prints before its first write.
- The linked branch must differ from the default branch. The run checks this
  again right before each push.
- The plan contract gains Work preservation. When implementation changed
  files, the run commits the plan's own changes and pushes them to the linked
  branch before a block, a stall exit, or an ended grant. This also covers a
  block at the Effect gate.
- A run posts a review round, a `Self-review`, or a merge record only while the
  acting login is the sole assignee of the issue.
- The plan-reviewer finding bar admits the recorded-decision effects that its
  own decision rule calls findings.
- The refactor route and its executor mode name the bounded plan-review and
  code-review loops instead of a single review (DocksDocks/docks-kit#214).

## 2026-11-24 - docks-kit 0.29.1: plan commands check more before they write

### Fixed

- A plan write now refuses a change that it did not see before: a close, a
  new close reason, a lost `plan` label, a changed phase label, or a new
  owner. A plan with 100 or more labels is read in full. After a write, the
  claim and the phase labels must have landed.
- `archive --pr` accepts only a pull request that landed by its own merge
  commit.
- `list` reads the bodies of open plans and lists a plan without a contract
  marker as `unreadable`. It refuses a repository with issues turned off.
- A reopen now sends the state change, the claim, and the label first, and
  the comment after it. When a step fails, the refusal says what landed and
  what to do next.
- A plan without the `plan` label is refused with the command that adds it.
- A fenced example in a review comment, in a fence that starts at the first
  column, no longer counts as a heading or a verdict; a fenced verdict that is
  stricter still counts. The manager response starts only at a first-column
  heading outside a fence. A review comment that holds raw HTML and a fence
  above the manager response reads as `blocked`.
- The plan record check also finds a machine path after `*` and `|`.
- `new` works when GitHub answers the viewer and the plan labels without node
  ids.
- For a plan closed as completed with an unfinished step, `show` now advises
  `step <n> <id> done` when the merged work finished the step, and for the
  remaining work `reopen <n> --pr <pr>` or a new plan.
- `archive` claims an unassigned plan that is already closed before it posts
  the archive record. Tests now cover review comments, plan lists, and records
  past the first page (DocksDocks/docks-kit#213).

## 2026-11-23 - docks-kit 0.29.0: agents can clean their own workspace

### Changed

- The omp `file-removal` trigger rule no longer fires on a plain `rm`,
  `unlink`, or `shred` of a file, or on `git worktree remove --force`. It
  still fires, in the bash tool and in eval, on a recursive or
  directory-mode `rm` (`-r`, `-R`, `-d`, `--recursive`, `--dir`, also
  abbreviated), on `--no-preserve-root`, and on a removal of `~`, `$HOME`,
  `${HOME}`, `/`, `.`, `..`, a device under `/dev/` other than `/dev/null`,
  `/dev/zero`, `/dev/random`, and `/dev/urandom`, or every file of one of
  them (`/*`, `~/*`, bare `*`), also when a redirection follows without a
  space. Its `find -delete`, `find -exec rm`, `git rm -r`, and code-deletion
  conditions stay. Its text now says to remove only what the task created.
  The omp deny list for the bash tool does not change
  (DocksDocks/docks-kit#217).
- The omp `temp-and-background` trigger rule no longer fires on `/tmp`
  paths, `mktemp`, or `TMPDIR=/tmp`. Its parts for detached processes,
  watchers, global installs, scheduled jobs, services, and Docker cleanup
  stay. The `workspace-hygiene` skill, the hygiene reminder, and the
  `scratch_new` tool now prefer a scratch folder instead of forbidding
  `/tmp`; a cache for one task goes in a scratch folder when the tool can
  take a cache location.
- The `workspace-hygiene` skill keeps an ovnfs checkout on any refusal of
  `ovnfs rm`, gives the ovnfs name rule (1 to 64 characters from `a-z`,
  `0-9`, `.`, `_`, and `-`, starting with a letter or a digit), and allows a
  forced worktree removal only for a worktree that the agent created. Before
  any worktree removal, the skill and the guide run
  `git -C <path> status --porcelain --ignored --untracked-files=all` and keep
  a worktree when the command fails or lists a file that the task did not
  produce.

## 2026-11-23 - docks-kit 0.28.2: ovnfs rm passes the file-removal rule

### Fixed

- The omp `file-removal` trigger rule no longer fires on `ovnfs rm <name>`
  when `ovnfs` is quoted, as in `'ovnfs' rm <name>` or `"ovnfs" rm <name>`:
  the rule took the closing quote for the start of a command. A bare
  `ovnfs rm <name>` was already quiet (DocksDocks/docks-kit#212).

### Added

- The `workspace-hygiene` skill has an ovnfs checkout row; see that row for
  when an agent removes a checkout with `ovnfs rm <name>` and when it keeps
  one.

## 2026-11-23 - docks-kit 0.28.1: plan-reviewer on GPT-6.2 Sol

### Changed

- The omp `plan-reviewer` agent runs `openai-codex/gpt-6.2-sol:high` through a
  new hidden `plan_reviewer` role, with the fallback
  `anthropic/claude-opus-5-5:high` and the `inherit` service tier. In the
  quick comparison of 2026-11-23 on 16 dev plan cases, Sol found 36 of 45
  known defects against 17 for GPT-6.1 Terra, at about 4.7 times the median
  review time and 6 times the cost on tier `default`, with about 3.7 times the
  wrong findings. The bundled `reviewer` and `security-reviewer` agents stay
  on Terra. A `docks-kit omp` free session also replaces the new role with its
  free model (DocksDocks/docks-kit#156).

## 2026-11-23 - docks-kit 0.28.0: docks-kit omp --ultrafast

### Added

- `docks-kit omp --ultrafast` toggles `tier.openai` in the deployed
  `~/.omp/agent/config.yml` between `ultrafast` and `none`, prints the change,
  and exits. `ultrafast` is the tier that omp's `/fast ultra` selects. Any
  other value, `priority` included, switches to `ultrafast`. The flag uses the
  same locks, YAML checks, and atomic 0600 write as `--fast`, and it keeps a
  symlinked `config.yml` a link. It changes no other key, `tier.anthropic`
  included. Pass it alone: with `--fast`, `--model`, `--pick`, or a forwarded
  argument, the run exits 2. `--fast` still toggles between `priority` and
  `none`, and `--fast` over `ultrafast` still selects `priority`. omp 19.1.1
  sends `ultrafast` to a Codex model only when the discovered `service_tiers`
  of the model lists it.

## 2026-11-23 - docks-kit 0.27.2: code-reviewer on GPT-6.2 Sol

### Changed

- The omp `code-reviewer` agent runs `openai-codex/gpt-6.2-sol:high` through a
  new hidden `code_reviewer` role, with the fallback
  `anthropic/claude-opus-5-5:high`. It keeps the `inherit` service tier, so
  the OpenAI fast toggle of the session reaches it. In the quick comparison of
  2026-11-23 on 16 dev cases, Sol found 21 known defects against 16 for
  GPT-6.1 Terra, at about 4.8 times the review time and cost per review on
  tier `default`. A fast tier shortens a Sol review and costs more: about 2
  times on `priority` and 5.7 times on `ultrafast`. The `reviewer`,
  `security-reviewer`, and `plan-reviewer` agents stay on Terra. A
  `docks-kit omp` free session also replaces the new role with its free model
  (DocksDocks/docks-kit#156).

## 2026-11-21 - docks-kit 0.27.1: Bun detection and update fixes

### Fixed

- `docks-kit toolchain check` and the Bun bootstrap now find a Bun that is
  only in the `.local/bin` folder of the home folder, where `install.sh` links
  the Bun that it used and where the POSIX launchers look. Before, the bun row
  could show `missing` while the launcher ran that Bun. One list per host now
  names the Bun search folders, and a test holds the launchers and installers
  to it (DocksDocks/docks-kit#199).
- `docks-kit update` installs the newest release on a Bun or npm global
  install even when the package cache holds package data from before that
  release. Right after the 0.27.0 publish, it printed `Already at the latest
  version (0.26.0).`, because Bun resolved `docks-kit@latest` from its cache.
  The update now passes `--no-cache` to Bun and `--prefer-online` to npm, and
  `install.sh` and `install.ps1` pass `--no-cache` to Bun
  (DocksDocks/docks-kit#202).

## 2026-11-21 - docks-kit 0.27.0: Bun-only; no compiled binaries

docks-kit now runs only through Bun: the npm package runs the Bun bundle
`cli/dist/docks-kit.js`, and a checkout runs its source through the launchers.
The kit no longer builds, tests, or releases compiled binaries
(DocksDocks/docks-kit#195). These changes come from plan
DocksDocks/docks-kit#189, plan #195, and plan #198.

### Changed

- The Bun floor and pin move to 1.4.5, a security release that updates lsquic,
  c-ares, SQLite, llhttp, and BoringSSL and fixes TLS, DNS, and HTTP issues
  in `fetch` and `node:https` (DocksDocks/docks-kit#198). CI runs Bun 1.4.5.
  The installers install Bun 1.4.5 only when no Bun is present, and a checkout
  launcher checks the floor only when it installs the checkout dependencies.
  So an existing Bun stays at its version: upgrade it to 1.4.5 or newer, as
  <https://bun.com/docs/installation#upgrading> says, and run `--version` with
  that same Bun executable to confirm the version.

### Removed

- The four compiled release binaries and their `SHA256SUMS`. A GitHub release
  now attaches only the bundle source map `docks-kit.js.map`; npm still
  publishes the package with provenance. Earlier releases keep their assets.
- `cli/build-binaries.sh`, `bun run build:binaries`, and `bun run smoke:native`,
  with their CI steps and tests. The bytecode build of plan #191, which never
  shipped in a release, goes with them.
- The binary selection of the checkout launchers `docks-kit` and
  `docks-kit.ps1`. They reject an unsupported host, then run the source with
  Bun. A binary that an older checkout built in `cli/dist/` stays on disk and
  never runs.
- The compiled-binary branch of `docks-kit update`, and the kit-home lookup in
  the folder of the executable, which only a compiled binary used.

### Fixed

- The omp trigger-rule backstop test runs in its own Vitest project after
  every other unit file, so it no longer shares the cores with them and no
  longer times out on a busy runner (DocksDocks/docks-kit#187, plan #190).

## 2026-11-20 - docks-kit 0.26.0: docks-kit plan, agent-docs, and skill commands, and the move to DocksDocks/docks-kit

The plan helper of the `plan-manager` skill is now a docks-kit command,
written in TypeScript with Effect (DocksDocks/public#203). The skills call `docks-kit plan`
instead of `node .../plan.mjs`. The agent-doc checks of the `plan-workspace`,
`agent-first-setup`, and `claude-md-migration` skills are now the
`docks-kit agent-docs` command (DocksDocks/public#204); the skills call it instead of
`node <skill-dir>/scripts/<helper>.mjs`. The SKILL.md validator and the
16-point rubric of the `write-skill` skill are now the `docks-kit skill`
command (DocksDocks/public#205); the `write-skill` and `skill-maintenance` skills call it
instead of `node <write-skill-dir>/scripts/skill-guard.mjs`, and the kit
gate scores the skills in the same process. These changes come from plan DocksDocks/public#198.

### Added

- `docks-kit plan <new|show|export|edit|status|step|list|archive|retire|reopen>`.
  It takes the same arguments as the former `plan.mjs` and prints the same
  bytes, except that a line which names the helper says `docks-kit plan`, for
  example `run docks-kit plan export <n>`.
- `docks-kit plan base-blob <commit> <path>` and
  `docks-kit plan checkout-state <checkout>` replace the former shell helpers,
  with the same output and exit codes.
- `docks-kit agent-docs <pr-template|verify-skill|agent-first|bridge-check> <command> [args]`.
  It takes the same arguments as the former `pr-template.mjs`,
  `verify-skill.mjs`, `agent-first-check.mjs`, and `bridge-check.mjs` and
  prints the same bytes with the same exit codes, except that a usage line
  names `docks-kit agent-docs <helper>`, for example
  `usage: docks-kit agent-docs pr-template detect | gate`, and that a failure
  which stopped a script with a Node stack trace prints
  `agent-docs: <message>` and exits 1. When docks-kit runs under Bun, Bun
  also prints its own parse error on stderr, at a point that its event loop
  picks, in a folder that holds, or sits below a folder that holds, an invalid
  `package.json`.
- `docks-kit skill guard [--strict] <skill-dir|skills-root>...` and
  `docks-kit skill score [--per-file] [skills-root]`. They print the same
  bytes with the same exit codes as `skill-guard.mjs validate` and
  `skill-guard.mjs score`, except that the usage lines name
  `docks-kit skill guard`, that `score` without a root reads `.agents/skills`
  instead of `plugins/docks/skills`, and that a file error which stopped the
  script with a Node stack trace prints the one line
  `docks-kit skill: <message>` and exits 1.

### Changed

- The npm package runs a minified JavaScript bundle of the CLI,
  `cli/dist/docks-kit.js`, instead of the TypeScript source (DocksDocks/public#212). It starts
  about 2.5 times faster (a median of 64 against 162 ms for `--version` on
  Linux). The build minifies whitespace and syntax but not identifiers, so a
  stack trace keeps its names. The bundle's source map is attached to the
  GitHub release as `docks-kit.js.map`, matched by its debug id, and is not
  shipped in the package. `docks-kit update` of a package install chains the
  sync through the new bundle.
- The cores of the kit plugin's verify-gate and context-tree extensions are
  TypeScript: `verify-gate-core.ts` and `context-tree-core.ts` replace the
  `.mjs` files (DocksDocks/public#206). They behave the same, except that the verify-gate reads
  a hand-edited denial count that is not a number as a number, and as 0 when
  that is no finite number, so the denial file always holds a number.
- The kit's home is DocksDocks/docks-kit (DocksDocks/public#213). The skills
  report a problem there, and `package.json`, the installers, README, and
  `cli/docs/install.md` name it. To move a checkout of DocksDocks/public, run
  `git remote set-url origin https://github.com/DocksDocks/docks-kit.git` from
  its root, then `./docks-kit update` and `./docks-kit sync` on Linux and macOS
  or `.\docks-kit.ps1 update` and `.\docks-kit.ps1 sync` on Windows. A global
  npm install needs nothing.

### Removed

- `plan-manager/scripts/plan.mjs`, `plan-manager/scripts/base-blob.sh`,
  `plan-manager/scripts/checkout-state.sh`, and the copy of `base-blob.sh` in
  `code-review/scripts/`. The skills need docks-kit 0.26.0 or later;
  `docks-kit update` installs it.
- `plan-workspace/scripts/pr-template.mjs` and `verify-skill.mjs`;
  `agent-first-setup/scripts/agent-first-check.mjs`, `agent-docs.mjs`,
  `pr-template.mjs`, and `verify-skill.mjs`; and
  `claude-md-migration/scripts/bridge-check.mjs`, `agent-docs.mjs`, and
  `verify-skill.mjs`, with their three shared-copy groups. The skills need
  docks-kit 0.26.0 or later; `docks-kit update` installs it.
- `write-skill/scripts/skill-guard.mjs`. The `write-skill` and
  `skill-maintenance` skills need docks-kit 0.26.0 or later;
  `docks-kit update` installs it.

### Fixed

- `docks-kit --version` prints the version and one newline. Before, it printed
  an empty second line.
- The context-tree nudge names nodes on Windows (DocksDocks/public#206). git prints the
  repository root with `/` separators there, so the nudge compared it with no
  native folder path and named no node. The nudge now writes each node name
  with `/` separators on every platform, and on Windows a name that starts with
  a drive prefix such as `C:/` stays a plain name.

## 2026-11-20 - docks-kit 0.25.0: docks skills in the kit plugin, marketplace retirement

The kit plugin `docks-kit-omp` now ships the content of the former `docks`
and `plan-lifecycle` marketplace plugins (DocksDocks/public#200). `docks-kit sync` uninstalls
their user-scope installs and, when no uninstall failed, removes the `docks` marketplace; it only
warns about a project-scope install, and it skips a step whose inventory or
registry it cannot read (DocksDocks/public#200). The plugin payload comes
from a folder walk, and sync writes each plugin file atomically (DocksDocks/public#199).
`bun run check` checks the plugin content (DocksDocks/public#201). The skills report a
problem in DocksDocks/public (DocksDocks/public#202). These changes come from plan DocksDocks/public#198.

### Removed

- The marketplace plugins. Sync no longer installs `docks@docks` or
  `plan-lifecycle@docks` from the `docks` marketplace, and it no longer adds
  that marketplace (DocksDocks/public#200).
- The plugin upgrade log, its folder `~/.cache/docks-kit/omp-plugin-upgrades/`,
  the `pluginUpgrades.ts` extension, and the `/reload-plugins` upgrade advice
  (DocksDocks/public#200). Each real sync removes the folder when it exists.

### Changed

- The kit plugin ships the 32 docks and plan-lifecycle skills, the
  `code-reviewer` and `plan-reviewer` agents, and the `verify-gate` and
  `context-tree-nudge` extensions (DocksDocks/public#200). They join the `workspace-hygiene`
  skill, the `hygiene` extension, the trigger rules, and the `/cleanup`
  command, so the kit plugin holds 33 skills.
- Each real sync tries to retire the former marketplace plugins (DocksDocks/public#200). When
  it can read the omp plugin inventory, it runs
  `omp plugin uninstall --scope user <id>` for each user-scope row of
  `docks@docks` and `plan-lifecycle@docks`. For a project-scope row, it warns
  with the command `omp plugin uninstall --scope project <id>`, to run from
  that project, and it changes nothing in that project. When no uninstall
  failed and a registry lists `docks`, it runs
  `omp plugin marketplace remove docks`. A registry that sync cannot read
  gives a warning, and sync then removes no marketplace. A failed command
  goes to the failure ledger, and sync exits 1. `--skip-plugin-refresh` does
  not skip the retirement. A dry run prints the uninstall and remove lines.
  When the inventory cannot be read, sync warns and skips the retirement, and
  a later sync tries again.
- The payload generator takes every file under `SoT/.omp/plugin/` from a
  folder walk, so a new plugin file needs no list edit (DocksDocks/public#199). A payload file
  that is not valid UTF-8 stops the generator with its path.
- Sync writes each changed plugin file through a temporary file and a
  rename (DocksDocks/public#199). A session that reads a skill file during a sync sees the
  old file or the new file.
- A dry run prints one plugin line,
  `[dry-run] sync embedded:SoT/.omp/plugin/ -> <plugin dir>`, instead of one
  line for each file (DocksDocks/public#199).
- `bun run check` runs the plugin content checks in `cli/test/unit/plugin/`
  (DocksDocks/public#201): the skill layout, frontmatter, report section, shared copies,
  references, durable anchors, transform guard, trigger collisions, and
  score floor; the agent rules and score floor; and an import check for each
  extension. `contentHash.test.ts` checks the `metadata.content_hash` of each
  skill. After a skill edit, run
  `bun cli/scripts/skill-content-hash.ts --write` to refresh it.
- The report section of each skill and the `report-skill-issue` skill name
  DocksDocks/public as the report target (DocksDocks/public#202). A report gives the
  docks-kit version (`docks-kit --version`), and the release tags have the
  form `cli-v<version>`. The skills name the docks-kit kit plugin instead of
  the `docks` and `plan-lifecycle` plugins.

### Notes for an upgrade

- The skill alias namespace changes from `docks/*` to `docks-kit-omp/*`. A
  setting or a habit that names `docks/<skill>` stops matching. Use
  `docks-kit-omp/<skill>`.
- omp ranks a linked plugin above a marketplace plugin: a linked plugin
  ranks 90, and a marketplace plugin ranks 70. If a project-scope install of
  `docks@docks` or `plan-lifecycle@docks` stays, the kit plugin wins each
  name that both provide.
- `omp plugin disable plan-lifecycle` no longer applies. To turn off one
  skill or extension of the kit plugin, use the omp settings
  `skills.ignoredSkills` and `disabledExtensions`.

## 2026-11-20 - docks-kit 0.24.0: omp-only sync and omp 19.0.0 tools

docks-kit now manages omp only. `docks-kit sync` syncs omp. Sync writes no
`.agents` or `.claude` folder of its own; omp's folders follow
`PI_CONFIG_DIR`, `PI_CODING_AGENT_DIR`, and `XDG_DATA_HOME`, so an override
that points into one of those folders makes omp's files go there. Sync also
writes the kit plugin to `~/.docks-kit/omp-plugin`. This version completes
the sync part of plan DocksDocks/public#179 (DocksDocks/public#183). It also changes the omp settings (DocksDocks/public#184):
it turns on two omp 19.0.0 tools and returns 18 kit overrides to the omp
defaults.

### Removed

- Universal skills and the `agents` sync target. Sync no longer installs the
  skills of `SoT/.agents/skills.txt` with `npx skills add`, and it no longer
  links them into `~/.claude/skills`. `SoT/.agents/skills.txt` and the
  `universal-skills-context` skill are gone.
- Every positional sync target: `docks-kit sync agents` and
  `docks-kit sync omp` are gone. Run `docks-kit sync`.
- The `docks-kit harnesses` command (the harness checklist) and the
  `docks-kit skills` command.
- The `--prune` flag of `docks-kit sync`. It removed the kit-owned skills
  that SoT no longer listed.
- The rename hints for the old flags `--agents`, `--omp`, and
  `--remove-plugins`.
- The environment variables `AGENTS_DIR`, `PRUNE`,
  `DOCKS_KIT_SYNC_CONCURRENCY`, and `DOCKS_KIT_INTERACTIVE`. The kit ignores
  them now.
- The `node` and `skills-cli` toolchain rows. `docks-kit toolchain check` no
  longer lists them. The `npm` row stays, because `docks-kit update` uses
  `npm`.

### Changed

- `docks-kit sync` takes no target and always syncs omp. Where an older note
  says `docks-kit sync omp`, run `docks-kit sync`.
- Each removed input now fails with a message and an exit code:
  - `docks-kit sync <word>`, for example `sync agents`, `sync omp`,
    `sync claude`, or `sync codex`: `Unexpected positional argument:
    "<word>"`, exit 1. Before, `sync agents` and `sync omp` ran a sync, and
    `sync claude` and `sync codex` failed with `Unknown sync target(s)` and
    exit 2.
  - `docks-kit sync --prune`: `unknown flag --prune for 'sync'`, exit 2.
    Before, sync accepted the flag.
  - `docks-kit sync --agents`, `--omp`, or `--remove-plugins`:
    `unknown flag <flag> for 'sync'`, exit 2. Before, the exit code was also
    2, with a rename hint.
  - `docks-kit harnesses` and `docks-kit skills`:
    `Unknown subcommand "<name>" for "docks-kit"`, exit 1. Before, both
    commands ran.
- The stored harness selection stays in kit.db, and the kit ignores it. The
  `harness_selection` table keeps its rows, and the kit.db schema does not
  change. So an older docks-kit can still open kit.db. A new schema version
  would make an older kit refuse the file.
- Sync no longer repairs or removes the `~/.claude/skills/<name>` links. The
  0.23.0 entry named these links as the one exception in its list of files
  that stay on your machine. That exception ends with this version.
- `SoT/.omp/config.yml` turns on two omp 19.0.0 tools (DocksDocks/public#184): `ast_grep`
  (`astGrep.enabled: true`), and `checkpoint` with `rewind`
  (`checkpoint.enabled: true`). `rewind` restores the conversation only. It
  does not restore files, git state, artifacts, or processes, and a new rule
  line in `SoT/.omp/AGENTS.md` says so.
- 18 kit overrides return to the omp 19.0.0 defaults (DocksDocks/public#184):
  `task.maxConcurrency`, `task.maxEffort`, `task.maxRuntimeMs`,
  `task.agentIdleTtlMs`, `task.enableLsp`, `task.eager`,
  `task.showResolvedModelBadge`, `find.enabled`,
  `providers.webSearchTimeoutSeconds`, `browser.idleCloseSec`,
  `steeringMode`, `doubleEscapeAction`, `features.unexpectedStopDetection`,
  `compaction.idleEnabled`, `compaction.handoffSaveToDisk`,
  `commands.enableOpencodeProject`, `statusLine.compactThinkingLevel`, and
  `github.enabled`. Sync prunes each key from `~/.omp/agent/config.yml` only
  while it still holds the value that the kit shipped, so a value that you
  changed stays. Sync cannot tell the shipped value from the same value that
  you set again, so it prunes that value too. The omp defaults then apply,
  for example `task.maxEffort` `max` instead of `xhigh`, and idle compaction
  is off. With `github.enabled` at `false`, omp has no `github` tool, and the
  `issue://` and `pr://` read schemes still work. `docks-kit docs omp-context`
  lists each old kit value and its omp default.

### Files that stay on your machine

Sync no longer reads, writes, or removes these files, except the folder lock
in the list below. Before you delete them, read the kit records. Each line of
`~/.agents/.kit-owned-skills` holds a skill name and the device and inode
pair (`<dev>:<ino>`) of the folder that the kit install created. That record
can be stale, because you or another tool can have replaced the folder since
the install. A folder counts as kit-installed only when its device and inode
still match the recorded pair. On Linux, `stat -c '%d:%i' <folder>` prints
the pair. On macOS, use `stat -f '%d:%i' <folder>`. When a line has no pair,
or when you cannot read the pair of the folder, treat the folder as
uncertain. Each entry in `~/.agents/.kit-pending-skills` is uncertain too:
the kit started that install but did not record the result, so check that
folder yourself. `~/.agents/skills/` and `~/.claude/skills/` can hold your own
skills, which you or another tool installed. Delete only the skills that you
do not use.

- The `~/.agents/skills/<name>/` folders that `npx skills add` created for
  the kit.
- The kit records `~/.agents/.kit-owned-skills`,
  `~/.agents/.kit-pending-skills`, and `~/.agents/.kit-managed-skills`. An
  older kit also wrote your own skill folders into `.kit-managed-skills`, so
  do not use that file alone to find the kit skills.
- The sync lock `~/.agents/.docks-kit-sync-lock.db`. Keep the lock file
  while an omp folder that sync writes is `~/.agents` or resolves to it
  through a symlink. `PI_CODING_AGENT_DIR`, `PI_CONFIG_DIR`, and
  `XDG_DATA_HOME` can each move an omp folder there, and a named omp profile
  (`OMP_PROFILE` or `PI_PROFILE`) changes which of them apply. Sync then holds
  that file as its folder lock. Never delete it while a `docks-kit sync` runs.
- The `~/.agents/skills/` folder, which each writing `agents` sync created.
  Delete the folder only when it is empty.
- The `~/.claude/skills/<name>` entries of the kit skills. Each entry is a
  symlink, a Windows junction, or a copy with the marker file
  `.docks-kit-copied-skill`. Delete a symlink or a junction as a link, not
  with a recursive delete, so that the target folder stays. Delete a copy
  only when it holds the marker file.

## 2026-11-19 - docks-kit 0.23.0: Codex and Claude Code removal, omp trigger-rule fix

docks-kit moves to managing omp only (plan DocksDocks/public#179). 0.23.0 is the first part of
that change. It removes Codex and Claude Code support, moves omp to 19.0.0, and
fixes the omp trigger rules that froze sessions. The 0.22.29 changes below were
not published on their own; they ship in 0.23.0. A later version makes `sync`
omp-only (DocksDocks/public#183) and changes the omp settings (DocksDocks/public#184).

### Removed

- Codex support. `docks-kit sync codex` is gone, and so are the flags
  `--codex-model`, `--codex-effort`, and `--skip-bubblewrap` and the
  bubblewrap bootstrap. Each removed target or flag now fails with exit 2.
  `docks-kit model codex` and `docks-kit models codex` went with the `model`
  and `models` commands (see Claude Code support below).
- A stored harness selection that lists `codex` drops it and syncs the other
  harnesses. A selection that lists only removed harnesses falls back to the
  default selection, `agents` and `omp`. Run `docks-kit harnesses` to choose
  again.
- `SoT/.codex/`, the project `.codex/agents/` wrappers, the
  `codex-config-merge-context` skill, and the `codex` and `bwrap` toolchain
  rows.
- Claude Code support. `docks-kit sync claude`, `docks-kit model`,
  `docks-kit plugins`, `docks-kit models`, `docks-kit status`, and
  `docks-kit toolchain upgrade` are gone, and so are `--reconcile`, the flags
  `--claude-model`, `--claude-effort`, `--claude-advisor`,
  `--claude-compact-window`, `--claude-permissive`, and `--claude-plugin`, and
  the old hints `--claude`, `--force`, `--680k`, `--permissive`,
  `--supabase`, and `--n8n`. A removed target, flag, or `toolchain upgrade`
  fails with exit 2; a removed command fails as an unknown subcommand with
  exit 1. `docks-kit omp --model` sets the omp session model, `omp models`
  lists models, and `docks-kit toolchain check` shows the toolchain.
- A flag-less sync with no stored selection now syncs `agents` and `omp`
  (before: `claude` and `agents`). A stored selection that lists `claude`
  drops it, so a stored `claude, agents` selection now syncs only `agents`.
  Run `docks-kit harnesses` and tick `omp`.
- `SoT/.claude/`, `SoT/models.json`, `notification.mp3`, the project
  `.claude/` folder (rules, settings, wrapper agents, and skill links), the
  `settings-merge-context` and `plugin-bootstrap-context` skills, the
  `plugins`, `modifiers`, and `models` docs topics, and the `claude`,
  `ffplay`, `intelephense`, `typescript-language-server`, `tsc`, and
  `rust-analyzer` toolchain rows.

### Files that stay on your machine

Sync no longer reads or writes these files, and it does not remove them; the
last item of the list is the one exception. Some of them can hold your own
settings or entries. Open each file before you delete it, and keep or move
what you added yourself.

Codex:

- In the Codex home folder (`$CODEX_HOME`, by default `~/.codex`):
  `config.toml` and its `config.toml.bak` (both can hold your own settings,
  because sync merged the kit tables into your file), `AGENTS.md`,
  `rules/docks.rules` and a `docks.rules.bak` when one exists,
  `.kit-managed-rules`, and the sync lock `.docks-kit-sync-lock.db`.
- The personal Codex marketplace file `$AGENTS_DIR/plugins/marketplace.json`
  (by default `~/.agents/plugins/marketplace.json`). It can hold your own
  marketplace entries, because sync kept them.
- The Codex plugins that sync installed (`docks@docks`,
  `plan-lifecycle@docks`): remove them with the Codex CLI's plugin commands.
- The `bubblewrap` system package, when the kit installed it only for the
  Codex Linux sandbox.

Claude Code:

- `~/.claude/settings.json` and its `settings.json.bak` (both can hold your
  own settings, because sync merged the kit keys into your file).
- `~/.claude/CLAUDE.md` and a `CLAUDE.md.bak` when one exists.
- `~/.claude/bin/statusline.mjs`, `session-start.mjs`, and `notify.mjs`, and
  `~/.claude/notification.mp3`. The `statusLine` setting and the hooks in
  `settings.json` call these programs, so remove that setting and those hooks
  before you delete the programs.
- The `showTurnDuration` key that sync set in `~/.claude.json`. Sync also
  merged an empty `mcpServers` object into that file, so every server under
  `mcpServers` is your own: keep them. The file holds your own Claude Code
  state, so edit only `showTurnDuration`.
- The `ENABLE_CLAUDEAI_MCP_SERVERS=false` setting that turned off the
  claude.ai cloud connectors. On Linux and macOS, sync added it with a
  `# docks-kit:` comment line to your shell profile, such as `~/.bashrc`. On
  Windows, sync stored it in your user environment with `setx`. Check the
  value before you remove it, because you can have set it yourself.
- The Claude Code plugins and marketplaces that sync installed: remove them
  with the Claude Code CLI's plugin commands.
- The language servers that sync installed with `npm install -g`
  (`intelephense`, `typescript-language-server`, `typescript`) and with
  `rustup component add rust-analyzer`.
- The exception: the `~/.claude/skills/<name>` links of universal skills.
  `docks-kit sync agents` still repairs them, and `--prune` still removes the
  links of kit-owned skills that SoT no longer lists, until a later part of
  this release removes universal skills.

### Fixed

- The omp trigger rules no longer freeze an omp session while a large tool
  call streams (plan DocksDocks/public#187). omp 19.0.0 tests every rule condition on the
  tool-call buffer at each streamed delta, on its main thread. Each condition
  started with a lookbehind that walked back over the whole buffer from every
  position. On a 20 KB bash command or eval cell with many `\"` escapes, one
  pass of all conditions took 3.8 to 5.8 s in Bun, and omp logged
  `ui.loop-blocked` records of up to 5.6 s.
- Past the JavaScriptCore match limit, such a scan also reported no match, so
  a rule did not fire on a large call. For example, `git-safety.md` stayed
  quiet after 4.7 s on a 21 KB eval cell that ends with
  `sh("git reset --hard HEAD")`. Now it fires in less than 0.1 s.
- Each of the 69 conditions now starts its match at the `"command"` or
  `"code"` key and walks the string forward. Each scan after a command start
  is one lazy walk that stops at its first event: the flag of the condition,
  a terminator, the end of the run, or the next command start. The regex
  cannot backtrack into that walk, and two scans never read the same text.
  One pass of all conditions on a 20 KB or 30 KB buffer takes 9 to 14 ms in
  Bun.
- The rules also stay linear on three input families that a forward start
  alone does not cover. The first is one long line that repeats a command
  start, such as `git restore `. The second is one command start and then
  one long run, where a group loop inside a lookaround drops JavaScriptCore
  out of its regex JIT. The third is an open buffer that stops before the
  closing quote, which omp tests at each streamed delta.
- The new conditions give the same result as the rules of 0.22.29. The
  checks found no change on the 2697 rows of the test table, on a fuzz run of
  5 times 310,825 buffers, or on each token sequence of up to 6 or 7 tokens
  per condition, in closed and open buffers.
- omp's `Matched:` excerpt is a bounded window around the match start, which
  is now the `"command"` or `"code"` key: up to 60 characters before the key,
  and at most 180 characters after it. So in a long call the trigger can be
  outside the excerpt.
- Two guards in `cli/test/unit/ompTriggerRules.test.ts` check new
  conditions. The shape guard checks only what a static check can prove.
  Each condition must start with the forward key prefix, which rejects the
  leading lookbehind that froze omp, and no `|` can stand outside every
  group. The Bun backstop (`cli/test/lib/ompTriggerBackstop.ts`) tests the
  measured input families for linear time. It fails when one pass over a
  20 KB or 30 KB buffer takes 250 ms or more, or when `git reset --hard` at
  the end of a 20 KB cell does not fire.
- The backstop also times each condition alone at 16 KB and 64 KB. It uses
  adversarial shapes with the regex JIT off, and the first two input families
  with the JIT on, in a bash command, an open bash command, and a Python
  cell. The 64 KB time must stay at most 8 times the 16 KB time plus 15 ms,
  and at most 100 ms. The `command-guards` topic states the rules for new
  conditions, and the project `verify` skill adds flow V5, which runs the
  real `omp ttsr test` on the 21 KB cell.
- To get the fixed rules, run `./docks-kit sync omp`. Then run
  `/reload-plugins` in each running omp session, or start a new session. A
  running session keeps the old rules until you do one of the two.

## 2026-11-19 - docks-kit 0.22.29: omp 19.0.0 support

### Changed

- The omp toolchain floor and verified pin move from 18.22.2 to 19.0.0.
  `docks-kit toolchain check` reports an older omp as `below-floor`. On
  2026-11-19, omp 19.0.0 listed every model selector of the kit roles exactly,
  accepted every key of `SoT/.omp/config.yml`, and kept the JSON shapes that
  the kit parses from `omp plugin list --json` and `omp models --json`.
- omp 19.0.0 checks a bash `prompt` rule before its critical-command patterns.
  In 18.17.0, the release that the kit oracle ported before, a prompt rule on
  a critical command such as `rm -rf /x` let the command run under `yolo`; in
  19.0.0 it asks. For a command with `;` or `|`, each segment takes its first
  matching deny or prompt rule, and a deny chosen for one segment now wins
  over a prompt chosen for another segment. A segment also matches without
  its leading `NAME=value` words. The kit ships no
  prompt rule, so no kit rule changes its outcome. A prompt rule that you
  added now also asks on a critical command.
- The test oracle `cli/test/lib/ompBashPatterns.ts` ports the omp 19.0.0
  approval source. `AGENTS.md`, the `command-guards` topic, and the
  `bash.patterns` comment describe the 19.0.0 order. The upstream doc
  `omp://approval-mode.md` still describes the 18.17.0 order.
- New project skill `.agents/skills/verify` holds the end-to-end checks of
  the CLI: `./docks-kit sync omp --dry-run`, `./docks-kit toolchain check`,
  and the dry-run goldens.

## 2026-11-18 - docks-kit 0.22.28: Codex pin moves to GPT-6.2 Sol

### Changed

- `SoT/.codex/config.toml` pins Codex to `gpt-6.2-sol` instead of
  `gpt-6.1-sol`. The reasoning settings are unchanged. The project Codex
  reviewer agents (`.codex/agents/plan-reviewer.toml` and
  `code-reviewer.toml`) use the same model.
- The curated Codex model list in `SoT/models.json` (verified 2026-11-18)
  starts with `gpt-6.2-sol` and adds `gpt-6.2-astra`. It keeps `gpt-6.1-sol`
  and `gpt-6-astra` as the previous releases, because the list is the
  fallback when the live Codex list is unavailable and a user pin can still
  name them.
- The kit did not run Codex against `gpt-6.2-sol`, because the Codex CLI is
  not installed on the release machine. OpenAI's Codex model page lists the
  model, and omp served it through the `openai-codex` provider on 2026-11-18.
- The `bun audit` and macOS CI failures on the 0.22.26 and 0.22.27 pull
  requests needed no code change: GitHub withdrew GHSA-fc5q-39xc-vjpf, and the
  macOS runner was unavailable for a time.

## 2026-11-18 - docks-kit 0.22.27: omp roles move to GPT-6.2 Sol and GPT-6.2 Astra

### Changed

- The omp retry chains that named GPT-6.1 Sol now name GPT-6.2 Sol at the
  same levels: `retry.fallbackChains.default` and `.task` run
  `openai-codex/gpt-6.2-sol:high`, and `.vision` runs
  `openai-codex/gpt-6.2-sol:medium`. The `astra` role and the Fable retry chain
  move from GPT-6 Astra to `openai-codex/gpt-6.2-astra:xhigh`, and the switcher
  tag reads `GPT-6.2 Astra`. The `reviewer` role stays on GPT-6.1 Terra `high`,
  because the review benchmark of DocksDocks/public#130 chose that model, and omp 18.22.2 lists
  no GPT-6.2 Terra.
- The Astra ladder override in `SoT/.omp/models.yml` moves from the
  `gpt-6-astra` key to `gpt-6.2-astra`. Sync prunes the deployed
  `gpt-6-astra` block while it equals the shipped block, so a user edit stays.
- The `omp-models` topic adds GPT-6.2 Sol and GPT-6.2 Astra at Artificial
  Analysis Intelligence Index v5.0.1 (captured 2026-11-18), and states that it
  always records the `high` and `xhigh` rows of each model that an omp role or
  retry chain uses. At the same capture, GPT-6.2 Sol outputs 78 tokens per
  second at `high` and 81 at `xhigh`, against 65 and 65 for GPT-6.1 Terra.
- The `SoT/toolchain.json` omp floor and verified pin move from 18.4.4 to
  18.22.2, the release that lists and serves both GPT-6.2 ids. The floor is a
  doctor check: sync does not read the omp catalog, so an older omp can match
  a missing id to another model.

## 2026-11-18 - docks-kit 0.22.26: global agent rules name the plan grant and the settled-Mode writes

### Changed

- The global agent rules of all three harnesses (`SoT/.omp/AGENTS.md`,
  `SoT/.codex/AGENTS.md`, `SoT/.claude/CLAUDE.md`) now describe the plan
  grant of plan-lifecycle 0.22.0 (DocksDocks/docks#149). A grant answers only
  the asks that the contract's Delegated decisions section lists. Only trusted
  `Delegation grant:` and `Delegation revoked` comments give or end it; the
  latest comment on the plan decides, and a parent plan can end the grant of
  its child. The agent runs the contract's grant check right before each
  delegated decision and each write that relies on the grant. A grant never
  answers the Mode, a non-local effect, the merge, a destructive action,
  secrets, production, a temporary workaround, or a fact that only the user
  holds (DocksDocks/public#172).
- The rules also say that a settled plan Mode covers the routine
  plan-lifecycle writes in the resolved repository: the plan issue, plan
  edits, review comments, and each other issue or comment that the
  plan-lifecycle contract requires, such as a grant event or a follow-up
  issue. A `plan-and-implement` Mode also covers the landing work: the push
  of the linked branch and the pull request. Before this change, the omp ask
  list asked before every issue or comment, so a literal reading asked before
  each review comment. Every other issue, comment, release, or upstream pull
  request still needs an ask.
- The Codex and Claude rules now carry the `yolo` sentence of the omp rules,
  and all three files narrow it: a `yolo` invocation answers the routine asks
  of its plan run until the merge question, or until the grant check of the
  plan-lifecycle contract finds that its grant has ended. Before the grant
  comment exists, the invoking message is the authority, as the grant check
  says. The sentence never covers destructive work, secrets, production
  systems, or a repository hook that fails; for a failed hook, the agent
  follows the hook rule of the plan-lifecycle contract. Before this change,
  the omp sentence answered every ask of the list. The Codex and Claude rule
  that treats probe, production access, publish, push, release, and deploy
  as literal current-request effects is unchanged.

## 2026-11-16 - docks-kit 0.22.25: omp file-removal rule teaches the git folder form

### Changed

- The omp `file-removal.md` trigger rule now fires on `git rm -r` (also with
  `--cached`, a flag cluster such as `-rq`, or a global option such as
  `git -C <repo>`). omp denies `git rm -r`, so before this change an agent got
  only the deny. The rule now teaches `git rm -- '<dir>/*'` to remove a
  folder and `git rm --cached -- '<dir>/*'` to stop tracking it. Git matches
  the quoted `*` across `/`, so the glob reaches every file in every
  subfolder, and `git rm` still refuses a file with local changes. The
  `bash.patterns` denies are unchanged.

## 2026-11-16 - docks-kit 0.22.24: omp command rules move to trigger rules

### Changed

- The deployed omp global instructions (`SoT/.omp/AGENTS.md`) shrink from
  120 lines to 36 lines. omp loads `~/.omp/agent/AGENTS.md` only into
  main sessions and advisors, never into task subagents
  (`omp://context-files.md`). So the subagent clauses in that file had no
  effect. The file now holds only main-session rules: the documentation
  check, assessment-only, the Docks plan review authorization, mannered
  prose, a short `ask` list, the `yolo` scope, the fallback when `ask` is not
  available, one cleanup line, and the Simplified Technical English output
  standard. The output standard keeps the rules in 8 lines and bans humor
  outright.
- The `ask` list has a new trigger. Before the agent writes a feature that
  the current structure cannot hold without a refactor, it proposes the
  refactor through `ask`. The list also holds the former hook rule: when a
  repository hook fails on a problem that the change did not cause, the agent
  asks and does not skip the hook. It also holds the production cleanup
  rule: an `ask` immediately before the cleanup, which must be rare.

### Added

- The kit omp plugin `docks-kit-omp` ships six omp Time Traveling Stream
  Rules (TTSR, trigger rules) in `rules/`: `file-removal.md`,
  `git-safety.md`, `temp-and-background.md`, `worktree-location.md`,
  `literal-paths.md`, and `remote-cleanup.md`. They hold the command rules
  that `SoT/.omp/AGENTS.md` carried before: file removal, git hooks and push
  refs, temporary files, background processes, global installs, Docker
  cleanup, worktree location, literal paths without `~` or `$HOME`, and
  remote or production cleanup. `git-safety.md` and `remote-cleanup.md` also
  cover forms that the former prompt did not name, such as `git branch -D`,
  `git stash drop`, `git checkout .`, `git clean` without `-n`,
  `git push origin +<ref>`, `rsync --delete` to a host, `rclone sync` to a
  remote, `gh <noun> delete`, `aws s3 rb`, and `DROP TABLE` in a database
  client. `temp-and-background.md` also names `go install`, `gem install`,
  and `uv tool install` as global installs. `worktree-location.md` fires on
  each `git worktree add`, also at the correct path, because a condition
  cannot read `$XDG_DATA_HOME` or the home directory. The retry after the
  reminder runs.
- Each rule has a regex `condition` that aims at the wrong form. A condition
  reads text, not a parsed command, so it has known false positives: a
  quoted command word, such as `echo "rm x"` or a commit message that starts
  with `rm`, and eval code after the closing quote of a `sh()` string. All
  six rules have the scope `tool:bash, tool:eval`, because eval code can run
  a shell command through `sh()`. When the model streams a matching tool
  call, omp aborts the call before it runs, injects the rule, and retries.
  All six rules have `repeatMode: always`, so each later wrong form in the
  session fires the rule again. The retry that a reminder starts does not
  fire it. After a session resume, a rule that fired before the resume does
  not fire in the first turn.
  The rules reach subagents, and they cost no prompt tokens until they fire.
  Sync materializes the plugin to `~/.docks-kit/omp-plugin`, and omp's
  `omp-plugins` provider loads `rules/*.md` from that linked root.
- omp tests each condition on the partial argument buffer after each
  streamed delta. So no condition matches a prefix of a correct command.
  Each condition requires a delimiter after the token that it checks, and no
  condition uses the end anchor `$` as that delimiter. The buffer is the
  argument JSON text. The intent field `i` can come before or after
  `command`, and a provider can put JSON white space around the colon, as
  in `{"command": "ls"}`. So each condition starts its match inside the
  `command` or `code` string with a lookbehind that allows that white space,
  and each scan stops at an unescaped `"` and at a newline (`\n`). The intent
  text or the next line does not fire a rule. A tab in a command is `\t` in
  the buffer, and each condition reads it as shell white space. A scan that
  looks for an option stops at a ` -- ` word, so `git clean -fd -- -n` fires
  and `git rm -- -f` stays quiet.
- The `bash.patterns` denies do not change. The trigger rules teach the
  correct form, and the denies still enforce. `docks-kit docs command-guards`
  lists each rule, its scope, the correct form that it teaches, and the known
  false positives.
- A new unit test, `cli/test/unit/ompTriggerRules.test.ts`, checks the
  conditions of the six trigger rules with a port of the omp 18.21.0 matcher
  (`cli/test/lib/ompTriggerRules.ts`). Each rule has a table of wrong forms
  that must fire and correct forms that must stay quiet. Each shell row runs
  through the bash tool, Python eval `sh("…")`, JavaScript eval `` sh`…` ``,
  and JavaScript eval `sh("…");`. Every row runs in the compact and the
  spaced JSON layout, and some rows use the pretty layout. Other rows put
  trigger words in the intent field before or after the command, or add a
  tab, a multi-line command, or eval code without a shell command. A correct
  form must also stay quiet on each partial buffer, because omp tests the
  buffer after each streamed delta. The test also checks that each condition
  has a wrong row that fires it, that each rule has `repeatMode: always`, and
  that the rule list equals the rule files.

## 2026-11-16 - docks-kit 0.22.23: omp stash reminders name the entry

### Fixed

- The omp hygiene extension no longer reminds about a stash entry that is
  gone. Before, each `git stash` command gave an unchecked reminder at session
  stop, also after the agent popped the entry.
- Before a `git stash` command runs, a new `tool_call` handler reads
  `git stash list` in the directory of the command. After the command, the
  extension records only an entry that was not in that list. So a
  `git stash push -q` with nothing to save records nothing, and an older entry
  of the user is never named. The `tool_execution_end` handler removes the
  saved list of a call that omp blocks. A failed call that still added an
  entry, such as `git stash push -q && false`, is also compared. The read
  before the command has a 1-second timeout, so it delays the command little.
- The user or another session can add an entry while the command runs, and
  the extension then names that entry too. A default `WIP on <branch>`
  message does not prove the owner either. So the reminder names the entry by
  short ID, message, and directory. It tells the agent to pop the entry only
  when its message is a unique message that the agent gave with `-m`.
  Otherwise the agent must not pop or drop it and names it in the final
  answer. The reminder no longer says "Apply the stash", which could make an
  agent apply a stash of the user. The `workspace-hygiene` skill says the
  same, and it tells the agent to give a unique `-m` message to each stash.
- When the worktree of the command is gone, the stop reminder suggests no
  pop, because a pop in another worktree would put the changes into a
  checkout of the user or of another task. It says that the worktree was
  removed, gives the read-only `git --git-dir=<common dir> stash list`
  command, and tells the agent to name the entry in its final answer.
- At session stop, the extension reads the stash list of the common git
  directory and reminds only while the entry is in it. A failed read gives no
  reminder, the same as a failed Docker check.

## 2026-11-12 - docks-kit 0.22.22: omp advisor removed and config trimmed to non-defaults

### Removed

- The omp advisor is removed. `SoT/.omp/config.yml` no longer carries the
  `advisor` block, `modelRoles.advisor`, or `retry.fallbackChains.advisor`.
  The plan-lifecycle verification loop replaces it: acceptance checks, a
  fresh code review of the diff, and a round limit. omp keeps the advisor off
  by default. A session that runs `/advisor on` takes its advisor model from
  the `slow` role. Subagents already ran without an advisor.
- `docks-kit omp` no longer asks for an advisor thinking level. The
  free-model overlay still sets `modelRoles.advisor` to the free model at the
  session level, so `/advisor on` in a free session cannot reach a paid
  model. It no longer empties an `advisor` fallback chain.

### Changed

- `SoT/.omp/config.yml` now carries only keys whose value differs from the
  omp 18.19.0 default. These keys equal that default and are removed:
  `defaultThinkingLevel`, `tier.anthropic`, `task.softRequestBudget`,
  `task.softRequestBudgetNotice`, `task.batch`, `task.enableEffort`,
  `task.maxRecursionDepth`, `providers.anthropic.serverSideFallback`,
  `providers.fetch`, `includeWorkspaceTree`, `commands.enableOpencodeUser`,
  the `skills` block, `compaction.thresholdTokens`, `textVerbosity`, and
  `tools.approvalMode`. omp applies the same values, so behavior does not
  change.
- The sync merge is additive, so `ompRemovals.ts OMP_RETIRED_VALUES` records
  each removed key with the value the kit shipped. Sync prunes a deployed key
  only while it still holds that value, so a user edit survives. The same
  pass prunes the advisor keys.
- The `compaction.thresholdTokens` pins are retired. Sync prunes a deployed
  `-1` and the former `231200` pin, and omp's reserve-based default applies.
- `codexResets.autoRedeem: "no"` becomes `codexResets.autoRedeem5h: "no"` and
  `codexResets.autoRedeemWeekly: "no"`. omp 18.19.0 migrates the legacy key in
  memory to these two keys, so behavior does not change. Sync prunes the
  deployed legacy key while it holds `"no"`.

## 2026-11-12 - docks-kit 0.22.21: omp Fable roles on Fable 5.2

### Changed

- The omp `fable` and `switch_fable` roles move from
  `anthropic/claude-fable-5-1:medium` to `anthropic/claude-fable-5-2:medium`.
  `retry.fallbackChains.astra` follows to the same selector, and
  `modelTags.fable` now reads `Fable 5.2`.
- `cli/docs/omp-models.md` adds the Artificial Analysis capture for Fable 5.2,
  read on 2026-11-12 at Intelligence Index v5.0.1. Fable 5.2 medium scores 56
  at $3.80 per task and an 11.23 s time to first answer token. The Fable 5.1
  table stays as the v4.3.2 baseline.

## 2026-11-07 - docks-kit 0.22.20: omp folder locks and dry-run locks

### Fixed

These fixes close DocksDocks/public#163.

- A writing `docks-kit sync omp` now holds `.docks-kit-sync-lock.db` in the
  omp agent folder, the omp intercom folder, and the omp data root. Two homes
  can share these folders through `PI_CODING_AGENT_DIR`, a symlink,
  `XDG_DATA_HOME`, or a `PI_CONFIG_DIR` with `..`. Syncs of such homes now
  wait for each other.
- The folder locks now work for a missing folder. The sync creates the folder
  after the locks of its ancestors in the set, with mode 0700, and then takes
  its lock. Before, the sync created a Codex or agents folder before its
  folder lock.
- A sync no longer changes the mode of a shared folder that another sync
  holds. It also creates no `intercom` folder in a held omp agent folder.
- The sync finds the omp folders once, before it takes the locks, and the omp
  pipeline writes only into them. Each `omp` command of the sync starts
  without `XDG_DATA_HOME` when the locked data root is the omp config root. So
  a `$XDG_DATA_HOME/omp` folder that another sync creates during the run
  cannot move the plugin data to an unlocked folder. A later `omp` uses that
  new folder and does not see the plugins of the sync, so the sync then
  records a failure that names the new data root and exits 1. The next sync
  installs the plugins there.
- `docks-kit omp --fast` now holds the sync lock and the omp agent folder lock
  while it rewrites `config.yml`. A sync and the toggle no longer overwrite
  the change of each other. It checks `config.yml` before it takes a lock, so
  a missing file ends the run with exit 2 and creates no omp folder.
- A dry run through the `DRY_RUN=1` env global of the `native-raw` engine
  channel now takes no sync lock, as `--dry-run` does. It no longer waits up
  to 120 s for another sync.

## 2026-11-07 - docks-kit 0.22.19: kit locks and ownership records

### Fixed

These fixes close DocksDocks/public#159.

- `docks-kit tidy --apply` now holds an SQLite lock,
  `~/.cache/docks-kit/tidy-lock.db`. The lock is a `BEGIN IMMEDIATE`
  transaction, so exactly one of two runs that start together gets it. The OS
  releases it when the holder ends. The old `tidy.lock` takeover could give
  the lock to two runs.
- `docks-kit tidy --apply` now makes its plan under the lock. Before, a
  second run could apply a plan that it made while the first run changed the
  same resources.
- A second hygiene sweep claim now only starts a second `tidy --apply`. That
  run finds the lock held and stops, or plans from the current state.
- Each writing `docks-kit sync` and each `docks-kit model <tool> <value>` now
  holds `~/.cache/docks-kit/sync-lock.db`. Two syncs can no longer write
  ownership records that drop the items of the other.
- Two homes can share a Codex folder (`CODEX_HOME`) or an agents folder
  (`AGENTS_DIR`). A writing sync now also holds `.docks-kit-sync-lock.db` in
  each Codex or agents folder that it writes, and a `model codex` write holds
  the Codex one. So syncs of two homes that share a folder also wait for each
  other.
- A sync waits up to 120 s for the sync lock, then exits 1 with a message.
  `DOCKS_KIT_SYNC_LOCK_WAIT_MS` sets another wait, a non-negative safe integer
  in ms; any other value exits 2. A dry run and `--help` take no lock.
- `sync codex` now writes each rules file through a temporary file and a
  rename. An interrupted write no longer leaves a cut rules file.
- `sync codex` now records the hash of each new rules file before it deploys
  the file. A rules file that an interrupted sync deployed is now removed
  when the SoT drops it.
- Sync now adds a skill to `~/.agents/.kit-pending-skills` before it installs
  it, and records it as owned before the next install starts. When a sync
  stops after an install, the next sync records the skill as owned, so
  `--prune` can remove it.
- A write through the kit `replaceFile` helper now removes the temporary file
  of a killed earlier write to the same file. The short temporary name now
  holds the writer's PID.
- On Windows, the omp hygiene extension now tells a pending delete from a
  real access denial. After EPERM, it creates and deletes a probe file in the
  same folder.
- An error of the sweep claim files or the stamp, such as a failed probe, now
  stops the sweep. The next tool result of the main session then shows
  `docks-kit sweep did not start: <message>` once. A missing `docks-kit`
  launcher on PATH shows no line.
- `--prune` no longer removes a skill directory that the user made before the
  SoT declared the same slug. The kit now records only the skills that it
  installed, in `~/.agents/.kit-owned-skills`, with the `<dev>:<ino>` of each
  installed directory. `--prune` removes a skill only while its directory
  keeps that identity. Else it prints
  `keep <slug>: the directory is not the one that the kit installed`.
- When a declared skill directory existed before and no record names it, each
  sync now warns that the kit reused it and that `--prune` keeps it.
- The kit no longer writes `~/.agents/.kit-managed-skills`. `--prune` keeps
  each skill directory that only this older record names, and prints a line
  for it.

## 2026-11-07 - docks-kit 0.22.18: Windows sweep claim and atomic ownership manifests

### Fixed

- On Windows, the omp hygiene extension no longer throws at session start
  when another omp process deletes or holds a sweep claim file (DocksDocks/public#157). A new
  open of a file whose delete is pending fails with EPERM. A delete of a file
  that another process holds without delete sharing fails with EBUSY. The
  extension now treats these codes as contention, as the `docks-kit tidy`
  lock does. A failed create gives no token for that attempt. When the claim
  is then stale or gone, the takeover path can still take it; otherwise a
  later main session starts the due sweep. A failed stale-file delete removes
  nothing, and the next exclusive create decides the claim. A failed release
  leaves the claim file until it is stale. A real access denial on Windows
  also gives EPERM, and the extension then also counts it as contention. On
  other platforms, these codes stay errors.
- `sync codex` now writes `~/.codex/.kit-managed-rules`, and the skills sync
  writes `~/.agents/.kit-managed-skills`, through a temporary file and a
  rename. Before, an interrupted write could cut the file. The next sync
  could then keep a rules file that the SoT dropped, and `--prune` could keep
  a skill that the SoT dropped. Each write through the kit `replaceFile`
  helper now uses a temporary name that is unique to the write. A write that
  throws tries to remove its temporary file. A failed removal, or a process
  that is killed during a write, can leave one temporary file. A stale
  `<file>.tmp` no longer blocks the write.
- The release-artifact test now checks each artifact list of
  `release-cli.yml` alone, so a name in one list cannot hide a gap in the
  other. The root `AGENTS.md`, the skills, and the `syncRules` comment now
  state how sync treats an existing rules file, recorded or not. Sync skips a
  byte-identical file and backs up a file that differs before it replaces it.
  The Open Concerns format line now names the `###` heading that the entries
  use.

## 2026-11-06 - docks-kit 0.22.17: thirteen source defects fixed

### Fixed

- `docks-kit omp --fast` now keeps a symlinked `~/.omp/agent/config.yml` a
  link and writes the toggled tier into the file that the link names (DocksDocks/public#150).
  Before, it replaced the link with a regular file.
- When `sync omp` prunes retired entries from `config.yml` or `models.yml`, it
  now writes the file atomically with mode 0600 and backs it up to `.bak`
  first. When the merge of the same sync already made a backup, the prune
  keeps that backup of the pre-sync bytes. Before, the prune wrote the file in
  place, kept its old mode, and made no backup.
- `docks-kit model codex` and `docks-kit status` now read a top-level Codex
  `model` that follows a multi-line array, such as a multi-line `notify`, and a
  quoted key such as `"model" = "…"`. Before, they showed no model.
- `sync codex` now removes a rules file from `~/.codex/rules/` when the SoT no
  longer ships it and the file still holds the kit bytes. Each sync records the
  kit rules files in `~/.codex/.kit-managed-rules`. A dropped file that you
  edited stays, and each sync warns about it. A file that the kit did not
  write, such as `default.rules`, is never removed.
- `docks-kit sync --omp` now fails with the rename hint `--omp was renamed:
  pass the target as a word, e.g. 'sync omp'`, as the other target flags do.
  Before, it failed with `unknown flag --omp for 'sync'`.
- The Codex config merge no longer adds a blank line and a new `.bak` on each
  sync when the SoT declares only one table.
- The `docks-kit` overview line for `tidy` now names `--report`.
- Internal fixes: one list registers the subcommands for both the argument
  check and Effect; the engine and the public CLI read one table of rename
  hints; the sync update check starts `git` through the host-aware launcher;
  the missing-Bun hint is the pinned download-then-run installer instead of a
  pipe into `bash`; the unread dependency `requirement` field is gone;
  `bun run check` runs the generated-payload check; and two source comments
  now match the code.

## 2026-11-06 - docks-kit 0.22.16: documentation matches the code

### Fixed

- A documentation audit found about 100 claims that no longer matched the
  code, the SoT, or the tests (DocksDocks/public#147). The corrections cover the root
  `AGENTS.md`, `CLAUDE.md`, and `README.md`, `docs/PLAN.md`,
  `cli/src/engine-native/DESIGN.md`, the `docks-kit docs` topics and their
  summaries, the kit-mechanic skills and their references, and the Claude Code
  and Codex wrapper agents.
- The `docks-kit docs` summary of `sync-layers` now names the four sync
  targets.
- The omp hygiene reminder for a remote resource now names all eight
  non-production target names: local, development, dev, test, homolog,
  homologation, staging, and preview. Before, it named five.
- `docks-kit toolchain check` now labels the `pi-intercom` pin
  `(omp install)`, the tool that installs it. Before, it said `(npx)`.
- The docs now say that omp 18.8.8 and later replace a compaction pin at or
  above the context window with the reserve-based budget; omp 18.4.4 through
  18.8.7 clamp it to one token below the window.
- The Codex reviewer agents in `.codex/agents/` now take the inputs of the
  issue-backed plan lifecycle (issue number, export path, round number, mode,
  and diff paths) instead of a plan file path.

## 2026-11-06 - docks-kit 0.22.15: omp hygiene ignores setup commands that may not run

### Fixed

- The omp hygiene extension no longer applies a `cd`, `pushd`, `export`, or
  `unset` that may not run to the commands after it (DocksDocks/public#143, DocksDocks/public#145). Before,
  `true || cd /a; git worktree add wt` recorded `/a/wt`, and
  `true || export DOCKER_HOST=ssh://dev; docker compose -p app up -d` gave a
  cleanup command for the `ssh://dev` daemon, where another project with the
  same name can run. These commands now get the generic note.
- The extension now checks whether each `cd`, `pushd`, `export`, and `unset`
  of a command runs before the later commands. It trusts them only in a pure
  `&&` chain or a pure `;` list. These make it treat the directory or the
  Docker daemon as unknown:
  - `||`, a pipeline, or a background job before a later command;
  - `!`, a conditional, a loop, or a function definition;
  - `&&` together with `;` or a line break.
- The extension checks each `$( … )` or backtick substitution by itself. A
  `&&`, `||`, or `|` at the end of a line continues on the next line, as in
  the shell.
  An `unset` of a daemon variable that may not run makes the daemon unknown,
  because the shell can inherit that variable.
- Cost: these commands now get the generic note, although every part runs:
  - `cd /a && npm ci; git worktree add wt`;
  - `cd /a || exit 1; git worktree add wt`;
  - `cd /a && git worktree add wt 2>&1 | tail -n 5`;
  - `cd /a; git worktree add wt || true`;
  - `cd /a; if [ -d x ]; then echo y; fi; git worktree add wt`.

  A command without a `cd`, `pushd`, `export`, or `unset` keeps its result.

## 2026-11-06 - docks-kit 0.22.14: container IDs after omp notices, omp 18.17.0 matcher port

### Fixed

- The omp hygiene extension now finds the ID of a container that a single
  `docker run -d` command starts, also when omp adds a notice after the
  command output. omp adds `Wall time: N seconds` to each command that runs
  1 s or longer. Before, a slow `docker run -d` got only the generic note
  (DocksDocks/public#142).
- The extension now reads a container ID only from output that the
  `docker run -d` command owns. The `mktemp` and `docks-kit scratch new` paths
  already use this rule. Before, the extension could take an ID that another
  command of the same call printed. An example is
  `docker inspect -f '{{.Id}}' other || docker run -d img`. The extension then
  told the agent to stop that unrelated container.
- These `docker run -d` commands now get the generic note, which still names
  `docker stop <id>`:
  - a compound command, such as `cd x && docker run -d img`;
  - a command behind a wrapper, such as `env` or `time`;
  - a command that redirects its standard output or its input.
- A single redirection of the standard error, such as `2>&1`, `2>/dev/null`,
  or `2>>err.log`, no longer hides the path or the ID from the extension. The
  noclobber form `2>|file` still gets the generic note.

### Changed

- The test port of the omp matcher for bash approval rules
  (`cli/test/lib/ompBashPatterns.ts`) now follows omp 18.17.0. Since omp
  18.16.0, the `dd` critical pattern does not flag a write to a pseudo-device
  sink such as `/dev/null`. The kit ships no `dd` rule, so no kit rule changes
  its outcome. With omp 18.16.0 or later, a user prompt rule that matches such
  a `dd` command takes effect: the main session asks, and a subagent rejects
  the command. Before, the critical check let that command run under the
  kit's `yolo` mode.

## 2026-11-05 - docks-kit 0.22.13: advise /reload-plugins after an omp plugin upgrade

### Changed

- A test on omp 18.16.0 asked if `/reload-plugins` repairs a running session
  after an upgrade removed its plugin folder (DocksDocks/public#139). After the upgrade, the
  session lost the plugin agent, but `skill://` resolved the skill to the new
  folder. After `/reload-plugins`, the agent and the skill both gave the new
  version.
- The `docks-kit sync omp` warning and next step for a marketplace upgrade that
  changes the version now give one rule. Run `/reload-plugins` in each running
  omp session, then read each plugin skill again through `skill://`. Restart
  omp instead when an upgraded plugin ships hooks, extension modules, or
  non-MCP tools, as the omp marketplace docs say.
- A version-changing upgrade no longer sets the restart next step by itself.
  Each other plugin operation still sets it: an install, a reinstall at the
  same version, an npm install, or a link. A changed kit plugin or config file
  also sets it. The restart next step then prints next to the upgrade rule.
- A failed write of the upgrade log now warns that running omp sessions get no
  reminder. The warning asks the user to give each session the advice above.
- The `pluginUpgrades.ts` reminder now tells the agent to ask the user to run
  `/reload-plugins`. It then tells the agent to read each plugin skill again
  through `skill://` before it runs a skill script. It asks for a restart
  instead for hooks, extension modules, or non-MCP tools. Old event files give
  the same reminder.

## 2026-11-05 - docks-kit 0.22.12: warn when an omp plugin upgrade removes a loaded folder

### Added

- omp deletes the previous plugin folder on `omp plugin upgrade`. A running omp
  session then loses the plugin agents and skill script paths of that folder
  (DocksDocks/public#129). For each marketplace upgrade that changes the version,
  `docks-kit sync omp` now prints a warning that names the plugin and the
  version change. The next step asks the user to restart running omp sessions.
- Sync writes one event file for each such upgrade into
  `~/.cache/docks-kit/omp-plugin-upgrades/` and keeps the newest 100. A failed
  write of this log gives a warning, not a sync failure. The warning says that
  running omp sessions get no reminder for these upgrades and must restart.
- If sync cannot read the plugin versions after the upgrades, it warns. Each
  upgrade of an installed marketplace plugin then counts as a change to the
  version `unknown`, with its own warning and event.
- The new kit plugin extension `pluginUpgrades.ts` reads that log. In a tool
  result of each main omp session, it adds one reminder for the upgrades that
  finished after its omp process started. The reminder names each plugin and
  its version change, and it tells the agent to ask the user to restart omp.
- Restart open omp sessions after `docks-kit sync omp`.

### Limits

- omp imports extension modules only at startup. An omp process that started
  before a sync deployed `pluginUpgrades.ts` did not load it. Its sessions get
  no reminder, also for the upgrades of that sync.
- An upgrade that `docks-kit sync` did not run gives no reminder, for example
  `omp plugin upgrade` by hand.
- The warning, the next step, and the reminder assume that the session loaded
  the user-scope install. omp keeps an old cache folder that a known project
  registry still uses. So a session on a project-scope install keeps its
  folder. For this reason, the reminder says "may".
- A session that stays idle through more than 100 later upgrades loses the
  oldest events.

## 2026-11-05 - docks-kit 0.22.11: omp reviewers follow the OpenAI fast toggle

### Changed

- `task.agentServiceTierOverrides` sets the four review agents (`reviewer`,
  `security-reviewer`, `code-reviewer`, `plan-reviewer`) to `inherit`, not
  `default`. They now take the live tier of the main session for each
  provider. In a new session, `docks-kit omp --fast` therefore switches them
  between fast and normal with the other OpenAI work.
- `--fast` never changes the Anthropic tier, and sync sets the deployed
  `tier.anthropic` to the SoT value `none`. `/fast on` in an Opus session sets the
  Anthropic tier to `priority` for that session, and the reviewers inherit it.
  Use `docks-kit omp --fast` and a new session to keep Anthropic models normal.
- The user chose this setting (DocksDocks/public#134). In the DocksDocks/public#130 benchmark, Terra `high` on
  the fast tier let 35.15 known defects per 50 escape, against 34.90 on the
  normal tier. A fast review took a median of 35.7 s, against 69.3 s.
- Restart open omp sessions after `docks-kit sync omp`.

## 2026-11-05 - docks-kit 0.22.10: omp reviewers run GPT-6.1 Terra high

### Changed

- The omp `reviewer` role changes from `openai-codex/gpt-6.1-sol:xhigh` to
  `openai-codex/gpt-6.1-terra:high`. All four review agents use it:
  `reviewer`, `security-reviewer`, `code-reviewer`, and `plan-reviewer`.
- New `task.agentServiceTierOverrides` pins the same four agents to the
  OpenAI `default` tier, so reviews keep that tier when
  `docks-kit omp --fast` turns the session to `priority`.
- The reviewer fallback changes from `anthropic/claude-opus-5-5:xhigh` to
  `anthropic/claude-opus-5-5:high`.
- The user set the effort `high`. A review benchmark chose the model and the
  tier (DocksDocks/public#130): 24 held-out review cases, 2 runs each, `gpt-6.1-sol` and
  `gpt-6.1-terra` at `high` on both tiers. Terra on the `default` tier let the
  fewest known defects escape. No other setting stayed within the
  pre-registered bounds. A Terra review took a median of 69.3 s, against
  172.8 s for Sol, and used about a third of the tokens. It returned more wrong
  findings: 0.49 against 0.20 per run.
- `cli/docs/omp-models.md` adds the Artificial Analysis figures for
  GPT-6.1 Terra, read at Intelligence Index v5.0.1.
- Restart open omp sessions after `docks-kit sync omp`.

## 2026-11-05 - docks-kit 0.22.9: omp subagents run their role level

### Changed

- omp `task.enableEffort` changes from `true` to `false`. The task tool no
  longer has an `effort` field, so the main agent cannot set a thinking level
  for one spawn. Each subagent runs the level of its role: `task` runs
  Opus 5.5 `high`, the reviewers run GPT-6.1 Sol `xhigh`, and `scout` and
  `sonic` run GPT-6 Luna `medium`.
- Before, a caller `effort: hi` replaced the role level and gave the top of
  the model ladder, capped at `task.maxEffort` (`xhigh`). Many `task` spawns
  ran Opus 5.5 `xhigh` instead of the configured `high`.
- `task.maxEffort` stays `xhigh`. It now bounds only a per-call `model` with
  a `:level` suffix.
- Restart open omp sessions after `docks-kit sync omp`. A session that started
  before the sync keeps the old task tool.

## 2026-11-05 - docks-kit 0.22.8: the kit ships no omp prompt rule

### Changed

- omp `bash.patterns` now ships only deny rules and the `trash *` allow. The
  kit ships no prompt rule. Under `tools.approvalMode: yolo`, omp runs every
  command that no deny matches without a question. This applies in the main
  session and in subagents. A prompt rule that you add yourself still asks.
- These commands asked before and now run: `git clean`, `git reset --hard`,
  every `git push` that could force (`--force`, `-f`, clusters such as `-vf`,
  `--mirror`, and a `+` refspec), `git push --follow-tags` (a former false
  positive), and every git command that could skip the repository's hooks
  (`--no-verify` and its prefixes, `git commit -n` and `git am -n`,
  `core.hooksPath`, `GIT_CONFIG_COUNT`, and `GIT_CONFIG_PARAMETERS`).
- The deny rules do not change. omp still denies an `rm` of the home
  directory or `/`, `sudo rm`, a recursive `rm`, an `rm` with an `r` or `f`
  option before an absolute path, `find -delete`, `find -exec rm`,
  `xargs rm`, `HOME` reassignment, a `$` or a backtick after `git push`, and
  a force push spelled `git push --force` or `git push -f` before
  `origin main` or `origin master`. A force push to `main` in another
  spelling, such as `git push origin main --force` or
  `git push --force-with-lease origin main`, now runs.
- This fixes DocksDocks/public#126. A read such as `git config --get core.hooksPath` no longer
  asks. A command whose argument text names git and the hooks key, such as
  `gh issue create --title`, no longer asks either.
- `docks-kit sync omp` removes the 492 former kit prompt rules from
  `~/.omp/agent/config.yml`. A user rule with another `match` or `approval`
  stays.
- The config merge no longer has a group for kit allow exceptions. The order
  is kit deny, user deny, user prompt, kit prompt, the other user rules, and
  kit allow.
- Claude Code and Codex keep their ask tiers.

## 2026-11-03 - docks-kit 0.22.7: Effect 4.1.2, the Effect language service, and bun fmt

### Changed

- `docks-kit --completions` now also accepts `powershell` and `pwsh`. Effect
  4.0.3 added these shells to the built-in completions flag.
- The CLI now runs on the stable Effect 4.1.2 release. The root
  `package.json` pins `effect`, `@effect/platform-bun`, and
  `@effect/platform-node-shared` at exactly `4.1.2`. The CLI imports its
  command API from `effect/cli`.
- Other dependency updates: `yaml` 2.9.1, `oxlint` 1.91.0, `vitest` 5.1.0,
  and `@types/bun` 1.4.4. No GitHub advisory affects `vitest` 5.1.0.
- This release removes the unused `@effect/vitest` package.
- A global install with Bun 1.4.4 holds nine packages. No package has an
  install script, and the install prints no peer dependency warning.

### Development tooling

- `bun run lint:effect` checks the Effect rules through `@effect/tsgo`, and
  `bun run check` runs it. The editor language server can show the same
  diagnostics through `node_modules/.bin/effect-tsgo tsc --lsp --stdio`.
- `bun fmt` replaces the old formatter. `bunfig.toml` sets
  `flavor = "oxfmt"`, so the output stays identical.
- `cli/test/unit/dependencyPins.test.ts` also fails when the installed
  version of a package does not satisfy a non-optional peer range in the
  runtime closure.

## 2026-11-03 - docks-kit 0.22.6: omp spends the full coding-plan quota

### Changed

- The kit no longer turns on omp's `retry.usageAwareFallback`. omp no longer
  asks "Coding-plan reserve reached" when a plan has 10% quota or less left.
  Subagents no longer move to a fallback model at that point without asking.
- omp now moves to a model in `retry.fallbackChains` only after the provider
  rejects a request with a usage-limit error.
- Sync removes `retry.usageAwareFallback: true` from
  `~/.omp/agent/config.yml`. A different value that a user set stays.

## 2026-10-29 - docks-kit 0.22.5: omp denies a git push ref in a variable instead of asking

### Changed

- omp no longer stops on an approval prompt for a `git push` with a `$`
  variable or a backtick substitution (DocksDocks/public#120). An example is
  `B=$(git branch --show-current) && git push -u origin "$B"`. omp now denies
  that command. The agent reads the refusal, writes the ref literally, and
  pushes without a question. The deployed omp instructions name
  `git push -u origin HEAD` for the current branch.
- The deny covers a `$` or a backtick anywhere after `git push` in the same
  command. The matcher reads the text before the shell expands it. So it
  cannot tell a branch name from `+main` or `--force`, and an allow would let
  a variable force a push. The deny also covers a `$` inside a ref, such as
  `HEAD:$B`. Before, such a ref ran without a check.
- The two deny rules, `*git push *$*` and ``*git push *`*``, start with `*`.
  So they also reach a `git push` after a shell keyword such as `do`, a
  wrapper such as `env`, or a path such as `/usr/bin/git`. Before, such a
  command ran without a check.
- Sync removes the four old prompt rules from `~/.omp/agent/config.yml`.
  Claude Code and Codex keep their rules.
- `docks-kit docs command-guards` lists the accepted false positives. A later
  `$` in the same command, such as `git push origin HEAD && echo $?`, is
  denied. Text that names `git push` before a `$`, such as a commit message,
  is denied too; write such a message with `git commit -F`.

## 2026-10-27 - docks-kit 0.22.4: a timed-out version probe ends its process tree

### Fixed

- When a `<tool> --version` probe passes its 60 s limit, sync now ends the
  whole process tree of the probe, not only the direct child. Before, in
  0.22.3, a process that the tool started, such as the real tool behind a
  rustup proxy, kept running after sync moved on. On Linux and macOS, the
  probe runs in its own process group, and sync kills the group. On Windows,
  sync runs `taskkill /T /F` from `System32`, and it skips a probe that already
  exited, so a reused process id cannot name an unrelated process.
- When you press Ctrl-C or the CLI gets SIGTERM while a version probe runs,
  docks-kit now ends that probe's process group before it exits, also in the
  `docks-kit status` capture child.

## 2026-10-27 - docks-kit 0.22.3: omp plugin version changes and a bounded rust-analyzer probe

### Changed

- `docks-kit sync omp` names each omp plugin that it installs, upgrades, or
  links, with its version change, the way `docks-kit update` shows its own
  version. The line `omp plugins synced (plugins: ~N)` is now, for example,
  `omp plugins synced: docks@docks 0.21.1 -> 0.22.0, plan-lifecycle@docks 0.9.0 (current), pi-intercom 0.14.0 (new), docks-kit-omp linked`.
  To get the new versions, the sync reads `omp plugin list --json` one more
  time after a plugin operation. When omp does not report a version, the line
  shows only the plugin id. `omp kit plugin files synced` also shows
  `(docks-kit-omp <old> -> <new>)` when the kit version of the deployed plugin
  changes.

### Fixed

- `docks-kit sync claude` no longer waits without a limit for
  `rust-analyzer --version` (DocksDocks/public#114). On the GitHub macOS 26 arm64 runner image,
  that command took 20 s, and a rustup proxy can wait on a download. Each
  `<tool> --version` probe, except the Bun and omp probes, now stops after
  60 s, and the tool version then reads as unknown. When the rust-analyzer
  probe stops, sync warns and does not run `rustup component add rust-analyzer`
  on that run. A rustup proxy that answers with no version still makes sync
  add the component.

## 2026-10-26 - docks-kit 0.22.2: omp asks before a git hook skip

### Fixed

- omp asks before a git command that skips the repository's hooks (DocksDocks/public#111).
  Before, an agent ran `git push --no-verify` past a failing pre-push hook
  without a prompt. The new `bash.patterns` prompt rules cover each unique
  prefix of `--no-verify` in `git push`, `git commit`, `git merge`,
  `git pull`, `git rebase`, and `git am`; a `git commit` or `git am`
  short-option cluster that can hold `-n`; `core.hooksPath` after `git`; and
  a line that sets `GIT_CONFIG_COUNT` or `GIT_CONFIG_PARAMETERS`. Each rule
  also matches after a word before `git`, such as `HUSKY=0` or `env`. A subagent
  cannot answer the prompt, so omp refuses the command there. The deployed omp
  instructions also tell the agent not to skip a hook, and to report a hook
  that fails on a problem outside its change. `docks-kit docs command-guards`
  lists the accepted false positives and the known gaps.

## 2026-10-23 - docks-kit 0.22.1: literal git push refs in omp

### Fixed

- The deployed omp global instructions (`SoT/.omp/AGENTS.md`) tell the agent
  to write each `git push` ref as literal text, not as a `$` variable or a
  backtick substitution (DocksDocks/public#108). To delete several remote branches, the agent
  lists them in one `git push origin --delete` command. Before, an agent that
  deleted branches in a loop with `git push origin --delete $b` got an
  approval prompt on each run. The omp guard asks for every `git push` word
  that starts with `$`, because a variable can expand to a `+` refspec that
  forces the push. The guard does not change. `docks-kit docs command-guards`
  explains why no allow rule can exempt this form.

## 2026-10-22 - docks-kit 0.22.0: four supported platforms and a clear harnesses picker

### Removed

- docks-kit no longer supports macOS x64 (Intel Macs) or Windows arm64
  (DocksDocks/public#105). No release download used their binaries. A release now builds
  four binaries, `docks-kit-linux-x64`, `docks-kit-linux-arm64`,
  `docks-kit-darwin-arm64`, and `docks-kit-windows-x64.exe`, plus
  `SHA256SUMS`. The engine gate (exit 2) and both launchers (exit 1) stop a
  removed host with a message that names the four supported targets.

### Changed

- `install.sh` and `install.ps1` check the host before they download Bun or
  install the package, and stop a host outside the support matrix with
  exit 1. Before, such a host installed the package and failed only at its
  first sync.
- `docks-kit harnesses` opens a new checklist picker (DocksDocks/public#104). Enter or Space
  ticks the harness under the cursor, a Save row stores the selection, a hint
  line names the keys, and Escape leaves the selection unchanged. The picker
  fits the terminal width, uses ASCII on an old Windows console, and drops
  color when `NO_COLOR` is set. Before, the picker started on a Select All or
  Select None row, saved on Enter, and showed no key hints.

## 2026-10-22 - docks-kit 0.21.1: omp temporary files, Bun 1.4.4, and free omp sessions

### Fixed

- The deployed omp global instructions (`SoT/.omp/AGENTS.md`) send a
  temporary file or directory to the `scratch_remove` tool or
  `docks-kit scratch remove <path>` before the trash rule, which now covers
  every other path. `gio trash` refuses a path on a `tmpfs` `/tmp`, so an
  agent that followed the trash rule failed on each temporary file there
  (DocksDocks/public#93). The creation rule also names temporary files: put them in a scratch
  directory, never in `/tmp`. The `workspace-hygiene` skill, the
  `scratch_new` and `scratch_remove` tool descriptions, the extension
  reminder, `docks-kit docs command-guards`, the README, and the
  `docks-kit scratch` help say the same. The Claude Code and Codex rules do
  not change.
- The `docks-kit-omp` extension takes a created path only from a bash call
  that runs `mktemp` or `docks-kit scratch new` alone. That call must have no
  wrapper, no redirection, and no process substitution. Before, a compound
  command made the extension report a line of unrelated output as a directory
  that the agent created. A command under `sudo` now records nothing. A
  command under `env` with an option other than `-u NAME` also records
  nothing. The extension cannot know the directory or the Docker daemon of
  these commands.
- `docks-kit omp` now enforces the free session at launch (DocksDocks/public#53). It rejects a
  forwarded `--config`, `--model`, `--smol`, `--slow`, `--plan`, `--models`,
  `--provider`, `--prewalk-into`, or `--plan-yolo-into` with exit 2. It
  starts `omp launch` with an explicit `--model`, so a forwarded subcommand
  name becomes message text and `--continue` keeps the free model. It sets
  `PI_SMOL_MODEL`, `PI_SLOW_MODEL`, and `PI_PLAN_MODEL` to the free roles and
  warns for each value that it replaces. It appends the overlay to
  `PI_CONFIG_FILES`. The overlay empties the retry chains keyed by the free
  model. The catalog check covers each profile that the launch can select.
  Run `omp` directly for an omp subcommand or a paid model.
- The `docks-kit-omp` extension records no Docker stack or container after a
  command that changes the daemon variables in a way it cannot follow (DocksDocks/public#100).
  Such commands include `unset "$name"`, `export -n`, `export "$v=..."`,
  `declare`, `source`, and `eval`. Before, the cleanup command of a later
  `docker compose up -d` could name the wrong daemon. A literal
  `unset DOCKER_HOST` or `unset -v DOCKER_HOST` still records the stack.
- On Windows, `docks-kit tidy` reports that another run holds the lock when
  the lock file is in the delete-pending state (DocksDocks/public#101). Before, the run
  stopped with `EPERM`. Windows refuses a new file with the name of a deleted
  file while a handle to that file is open. Other errors still stop the run.

### Added

- The `docks-kit-omp` extension reminds the agent of a temporary file that
  `mktemp` creates, and its session-stop check lists that file while it
  exists. A dry run (`mktemp -u`) records nothing.

### Changed

- The Bun floor, the verified Bun pin, and the Bun in CI move from 1.4.2 to
  1.4.4 (`SoT/toolchain.json`). The generated launcher and installer blocks
  install Bun 1.4.4. The checkout launchers stop on an older Bun and name
  `bun upgrade`.
- `bun run typecheck` runs `bun check --no-script -b -p cli` in place of
  `tsc --noEmit -p cli`. `bun check` is the type checker that Bun 1.4.3 added,
  ported from typescript-go, and it reports the same errors as TypeScript 7.
  `bun run check`, CI, and the kit agent files use it. The `typescript`
  devDependency stays for editors.

## 2026-10-21 - docks-kit 0.21.0: agent resource hygiene for omp

Agents left behind worktrees, temporary directories, processes, and
containers, and the guards that protect the home directory also blocked their
cleanup. This release adds checked cleanup commands and a kit-owned omp
plugin. The Claude Code and Codex SoT files do not change.

### Added

- `docks-kit scratch new <label>` creates a private directory (mode 0700)
  under `~/.cache/docks-kit/scratch/`. `docks-kit scratch remove <path>...`
  removes a path only when its real path is strictly inside the scratch root,
  the system temporary directory, or `/var/tmp`. It refuses a symbolic link,
  a root itself, a path that contains the home directory, a path that another
  user owns, and a path on another filesystem.
- `docks-kit tidy` lists safe agent leftovers, and `--apply` removes them:
  merged, clean, idle (24 h) worktrees under the agent worktree root and
  their compose containers, orphaned processes (24 h) in agent directories,
  and scratch directories idle for 7 days. It never passes `--force` to
  `git worktree remove` and never removes a named volume. `--repo <path>`
  takes the worktree candidates from one repository. When the host cannot
  list processes with their working directories, tidy keeps every candidate
  that a running process could use. Tidy acts only on a local Docker daemon:
  it accepts a `unix:///` socket or a local `npipe:////./pipe/` endpoint and
  passes it as `--host` to every Docker call. Any other endpoint, such as
  `ssh://` or `tcp://`, skips every container rule and keeps the worktrees
  that it would remove.
- `docks-kit tidy --report` lists other disk and memory use without changing
  anything: memory and swap, temporary directories, long-running processes
  and their ports, Docker, package caches, Trash, merged branches, agent
  histories, scheduled jobs, and recent global installs.
- `docks-kit sync omp` materializes the kit omp plugin `docks-kit-omp` to
  `~/.docks-kit/omp-plugin` and links it with `omp plugin link`. The plugin
  registers the tools `scratch_new`, `scratch_remove`, and `tidy_report`,
  reminds the agent of each resource that a bash command created, checks at
  session stop that those resources are gone, and starts
  `docks-kit tidy --apply` in the background at most once per 12 hours. It
  also ships the `workspace-hygiene` skill and the `/cleanup` command. For a
  plan run, the skill points to the Teardown rule of the `plan-lifecycle`
  plan contract.
- omp denies bulk removal that can empty the home directory: `find -delete`,
  `find -exec rm` (also `-execdir`, `-ok`, `-okdir`), and `xargs rm`, in
  every position and by path.
- omp parks an idle subagent after 2 minutes (`task.agentIdleTtlMs: 120000`)
  and closes an idle browser after 10 minutes (`browser.idleCloseSec: 600`).

### Changed

- The omp global instructions route temporary-directory removal through
  `scratch_remove` or `docks-kit scratch remove`, permit one
  `git worktree remove --force -- <path>` after the commits are on the
  remote, and add `## Cleaning up what you create`.
- By owner decision, resources on the workstation are always development.
  An agent cleans up a remote resource that it reaches through SSH or a
  provider CLI (for example `wrangler`, `vercel`, `kubectl`, or a remote
  Docker host) only when its target is local, development, test, staging, or
  preview. A production cleanup needs an `ask` immediately before it, and a
  `yolo` invocation does not answer that ask. The prompt rules, the
  `workspace-hygiene` skill, `/cleanup`, and the extension reminders carry
  this rule.

## 2026-10-19 - docks-kit 0.20.10: yolo runs answer omp ask rules

### Changed

- The deployed omp global instructions (`SoT/.omp/AGENTS.md`) add one rule
  to `## Asking me things`. When the user invokes the `yolo` skill from
  `plan-lifecycle`, that invocation answers every ask that section requires,
  until the run asks its merge question. It does not cover destructive work,
  secrets, or production systems. The root `AGENTS.md` and `docs/PLAN.md`
  plan routing name the same exception.

## 2026-10-16 - docks-kit 0.20.9: omp file-removal prompts removed

omp asked for approval too often. By owner decision, omp no longer prompts
for file removal. Claude Code and Codex guards do not change.

### Removed

- The 36 omp `bash.patterns` prompts for file removal: plain `rm` (also
  `*/rm` and behind `xargs`, `env`, `command`, `exec`, `nohup`, `nice`,
  `time`, `timeout`, and `stdbuf`), `find -delete`, `find -exec rm`, `git rm`,
  `git worktree remove`, and `gio trash`.
- The 3 allow exceptions `git rm -- *`, `git worktree remove -- *`, and
  `gio trash -- *`. They only bypassed the removed prompts.

### Added

- omp denies a recursive `rm` behind any prefix: a `* rm ` copy of each bare
  recursive-cluster deny. `env X=1 rm -rf b`, `xargs rm -rf`,
  `nice rm -rf b`, `find . -exec rm -rf {} +`, `git rm -r dir`, and
  `git rm -rf dir` were prompts and are now denied.
- omp denies the `-ri`, `-ir`, `-Ri`, and `-iR` clusters for bare `rm`,
  `*/rm`, and `* rm`.

### Kept

- Every omp deny rule. Recursive `rm`, `rm` of `/`, `~`, or `$HOME`,
  `sudo rm`, and `rm` with an `r` or `f` option before an absolute path stay
  denied.
- The history-loss prompts: `git clean`, `git reset --hard`, and every
  `git push` form that could force. The `trash *` allow stays.

### Sync

- `ompRemovals.ts syncOmpRemovals` prunes the 39 retired rules
  (`OMP_RETIRED_BASH_RULES`) from `~/.omp/agent/config.yml` on every sync,
  without `--reconcile`. It matches the exact `match` and `approval` pair, so
  a different user rule survives.

## 2026-10-15 - docks-kit 0.20.8: destructive-command guards

On 2026-10-14 an omp subagent ran `rm -rf "$HOME"` after an
`export HOME=$(mktemp -d)` in an earlier, separate bash call, and deleted the
home directory. omp, Claude Code, and Codex now share one three-tier policy for
destructive shell commands. The rule for agents is: to remove, use the trash
(`gio trash -- <path>` on Linux, `trash <path>` on macOS), and to remove a path
from the git index, use `git rm -- <path>`. The policy fails closed: only a
canonical form that is safe by construction is allowed, and every other form
that could force, empty, or delete asks. `docks-kit docs command-guards` has
the per-tool tables and the gaps.

### Deny

- `rm` of `/`, `~`, `~/`, `$HOME`, and `${HOME}`, quoted or with a trailing `/`,
  and `HOME=`, `export HOME=`, and `env HOME=` reassignment. Claude Code also
  denies `rm /*`, the `/bin/rm` forms, and `sudo` called by its path. The old
  Claude `Bash(rm -rf $HOME)` rule never matched the quoted `rm -rf "$HOME"`;
  the kit now lists each quoted spelling.
- omp denies every recursive `rm`, `sudo` anywhere before `rm` (also as
  `/usr/bin/sudo`), and any `rm` with an `r` or `f` option before an absolute
  path. omp's built-in critical-command check turns a prompt for those
  commands into an allow under the kit's yolo mode, in subagents too, so only
  a deny stops them. The user runs a recursive deletion by hand.
- omp also denies a force push to `origin main` or `origin master`, as Claude
  Code and Codex already did.
- Codex denies `rm` of `/` as argv and the exact home and root scripts, because
  Codex matches a script that holds `~` or `$HOME` only as a whole.

### Ask

- omp asks before every other `rm`, because omp cannot tell a glob from a file
  name. omp rejects an ask in a subagent, so a subagent removes files only
  through the trash.
- Claude Code asks before a recursive `rm` and an `rm` with a glob, and before
  `Remove-Item -Recurse` and its aliases in PowerShell.
- All three tools ask before `find -delete`, `find -exec rm`, `git clean`,
  `git reset --hard`, and any `git push` that could force: a `+` refspec, a
  `--f*` option (`--force`, `--force-with-lease`, abbreviations such as
  `--for`, and `--follow-tags` as an accepted false positive), `--mirror`, and
  `-f` or a short-option cluster such as `-vf`, `-vvf`, or `-uvfq`.
- omp asks before every `git rm`, `git worktree remove`, and `gio trash` form
  except `-- <path>`. Claude Code asks before every `git rm` and
  `git worktree remove`, and before `gio trash --empty` or `--restore`. Codex
  asks before every `rm`, `git rm`, `git worktree remove`, and `gio trash`.
  Claude Code and Codex rank an ask above an allow, so they cannot exempt the
  `--` form.
- A Codex prompt goes to the `auto_review` reviewer subagent, not always to a
  person.

### Allow

- `trash <path>` (macOS 15 and later) runs without a prompt in all three
  tools. `gio trash -- <path>` runs without a prompt in omp and Claude Code.
  The `--` ends option parsing, so no path can empty the trash.
- `git rm -- <path>` and `git worktree remove -- <path>` run without a prompt
  in omp. After `--`, git reads every argument as a path, so no option can
  force. Without force, git refuses to drop changes it has not recorded;
  `git worktree remove` still deletes the worktree's ignored files.
- The deployed agent prompts tell agents to use the trash, to use the `--`
  forms, to ask before a recursive or bulk deletion, and to write literal paths
  instead of `~` or `$HOME`.

### Sync

- The omp `config.yml` merge keeps user `bash.patterns` rules and groups all
  rules as kit deny, user deny, user prompt, kit allow exceptions (the `-- *`
  forms), kit prompt, other user rules, and kit allow. A user deny or prompt
  thus precedes every kit allow, and no allow loosens a deny or a prompt. A
  repeat sync changes nothing.
- New tests port omp's pattern matcher, its critical-command check, and the
  yolo resolution, and assert each command's final outcome. The Claude
  oracle now matches deny and ask rules past a leading assignment and
  PowerShell rules case-insensitively. The Claude cutover test proves that the
  retired-rule prune keeps every new rule.

## 2026-10-14 - docks-kit 0.20.7: verified audit fixes

A multi-agent audit found these defects, and a second agent verified each one.
Every runtime code fix has a regression test.

### Data safety

- Claude sync no longer deletes whole `hooks.PreToolUse` and `hooks.Stop`
  arrays. It removes only the kit's retired handlers by exact command, keeps
  user handlers, and writes `settings.json.bak` first.
- Sync deletes a legacy `statusline.sh`, `fetch-usage.sh`, or `hooks/notify.sh`
  only when its content matches a version the kit shipped. It keeps any other
  content as `<path>.bak`.
- `sync claude` copies a different `~/.claude/CLAUDE.md` to `CLAUDE.md.bak`
  before it deploys the SoT copy.
- `sync --prune` no longer runs `skills remove --global`, which deleted
  same-named skill directories for every agent. It deletes only the
  kit-created canonical directory and the kit-managed Claude link.
- Rewritten Claude and Codex files keep their permission bits, and rewritten
  omp files stay private (mode 0600). A symlinked omp `config.yml` or
  `models.yml` stays a link.
- A sync without `--prune` keeps tracking skills that SoT dropped, so a later
  `--prune` still removes them.

### Security

- The Codex rules no longer allow `sort`, `uniq`, `tree`, `git diff`,
  `git log`, `git show`, and `git grep` outside the sandbox, because their
  flags can write files or run commands. `git mv` now prompts.
- The documented POSIX install command and the Claude installer hint use
  `mktemp` instead of a fixed `/tmp` path.
- On Windows, every `.cmd` and `.bat` target gets two caret layers, and a run
  of backslashes before a quote is escaped correctly.
- The public CLI ignores the unprefixed `DRY_RUN`, `PRUNE`, `RECONCILE`,
  `CLAUDE_PERMISSIVE`, `CLAUDE_MODEL`, `CODEX_MODEL`, and related variables.
  Only the internal test channel reads them.
- `sync --dry-run false` and other boolean flags followed by a separate
  literal are rejected instead of running a real sync.
- `toolchain ensure bun --dry-run` previews the install instead of running it.

### Claude

- Sync registers `anthropics/claude-plugins-official` when a kit plugin needs
  it and Claude Code has not registered it yet.
- `--claude-plugin` no longer fails when the install already enabled the
  plugin. A host without git skips optional plugins with a warning.
- Every `claude plugin` command runs from the temp directory, so a sync started
  in a project never edits that project's `.claude` settings.
  `plugin disable` passes `--scope user`.
- Plugin update counts and the `/reload-plugins` hint work with the current
  Claude Code output. A failed command reports its stderr cause.
- Sync adds the rustup `rust-analyzer` component when the PATH entry is a
  rustup proxy without the component.
- A fresh install writes the merged settings form, so the next sync reports no
  change.
- When `~/.claude/settings.json` is not valid JSON, sync stops before any
  pipeline starts and prints the failure list.
- The statusline and the SessionStart line apply Claude Code's compact-window
  clamp (100K to 1M, capped at the model window).
- The notification hook no longer plays the MP3 through `aplay`, which played
  noise.

### Codex

- Sync honors `CODEX_HOME`.
- The `config.toml` merge handles header-like lines in multi-line strings,
  comments after a managed table, and a UTF-8 byte order mark.
- A repeated `--codex-model` or `--codex-effort` run keeps `config.toml.bak`,
  and the second sync no longer rewrites the marketplace file.
- Sync leaves a personal marketplace with a different name alone, warns, and
  skips `codex plugin add` for the kit plugins.
- SoT no longer sets the inert `personality = "pragmatic"`, and sync removes
  that line from deployed files.

### omp

- `docks-kit omp` checks the free catalog on every launch. It refuses a
  remembered model that is no longer free, instead of letting omp fall back
  to a paid default.
- The model picker excludes zero-cost models whose pricing is `variable` or
  `included`.
- The free overlay also sets the `judge` and `memory` roles. Its file name
  covers both thinking levels, so a second launcher cannot change a running
  session.
- Under a named profile, sync deploys the intercom configuration into the
  profile's agent directory. `PI_CODING_AGENT_DIR` resolves as omp resolves
  it.
- A dry run on a host without omp or git previews no omp command.
- The docs say omp updates through `omp update` or through the tool that
  manages the install, such as Tern.

### Other

- A read of `~/.docks-kit/kit.db` no longer changes permissions, so a
  read-only home still reads the stored selection. A cache row with a future
  time counts as stale.
- `docks-kit harnesses` reports a corrupt or newer store, and it opens the
  picker only when stdin and stdout are terminals.
- `docks-kit status` reports a malformed `installed_plugins.json` as a
  diagnostic instead of crashing. `docs constructor` is an unknown topic.
- On Windows, the engine home is `USERPROFILE`, `which` strips quotes from
  PATH entries, the PowerShell scripts are ASCII for Windows PowerShell 5.1,
  and `install.ps1` keeps the CLI in Bun's bin directory.
- On macOS, bash connector settings go to the first existing login file.
- `update` reinstalls dependencies with the running Bun and compares package
  homes correctly on Windows.
- The launchers also count newer `cli/docs` files as evidence of a stale
  binary.
- The release workflow's tag filter matches the resolve job, and the dispatch
  path checks the binary build inputs against the tag.
- Docs, kit-mechanic skills, and wrapper agents now match the code.

## 2026-10-09 - docks-kit 0.20.6: omp reviewer role on GPT-6.1 Sol xhigh

- omp gains a kit-defined `reviewer` role, `openai-codex/gpt-6.1-sol:xhigh`,
  hidden from the model switcher. Its retry chain falls back to
  `anthropic/claude-opus-5-5:xhigh`.
- All four `task.agentModelOverrides` entries (`reviewer`,
  `security-reviewer`, `code-reviewer`, `plan-reviewer`) now point to
  `@reviewer` instead of `@task`. The bundled `reviewer` and
  `security-reviewer` agents now run GPT-6.1 Sol xhigh instead of Opus 5.5
  high. `task` stays on Opus 5.5 high.
- The `docks-kit omp` free-session overlay also sets the `reviewer` role and
  empties its retry chain, so a free session never reaches the paid reviewer
  model.

## 2026-10-09 - docks-kit 0.20.5: harnesses picker pre-ticks omp

- With no stored selection, the `docks-kit harnesses` picker now pre-ticks
  all four harnesses, `omp` included, so a new machine opts out of omp
  instead of opting in. A flag-less `sync` still selects `claude`, `codex`,
  and `agents` until the picker saves a selection, and a stored selection
  still pre-ticks only its own harnesses.

## 2026-10-09 - docks-kit 0.20.4: omp task role on Opus 5.5

- The omp `task` role moves from `openai-codex/gpt-6.1-sol:high` to
  `anthropic/claude-opus-5-5:high`, the same model and level as `default`.
  The bundled `task`, `reviewer`, and `security-reviewer` agents resolve
  `@task`, so they now run Opus 5.5 high.
- `retry.fallbackChains.task` now falls back to
  `openai-codex/gpt-6.1-sol:high` instead of Opus 5.5 high, so a `task`
  retry still changes vendor.
- omp `task.maxEffort` drops from `max` to `xhigh`. omp maps a caller
  `effort: hi` to the top of the model ladder, `max`, and caller effort
  outranks the role's `:high` suffix, so `hi` spawns ran at `max`. Now `hi`
  stops at `xhigh`; `lo` and `med` still give `low` and `high`.
- The `omp-models` docs topic records the change and compares Opus 5.5 high
  with GPT-6.1 Sol high: index 54 against 50, at $1.82 against $0.32 per
  index task.

### Full error lines in sync failure warnings

- omp marketplace, omp plugin, and Codex plugin warnings now show the first
  output line of the failed command plus the first later `fatal:` or `error:`
  line, or the last line when no such line exists. Before, they kept only the
  first line, which for a git-backed marketplace was often git's
  `Cloning into` progress line, so the `fatal:` line that names the cause was
  lost. With no output, the warning shows the spawn error message.

## 2026-10-01 - docks-kit 0.20.3: omp fast mode toggle

- `docks-kit omp --fast` toggles `tier.openai` in the deployed
  `~/.omp/agent/config.yml` between `priority` and `none`, prints the old and
  new values, and exits. `priority` is the tier omp's `/fast on` selects for
  OpenAI and OpenAI-Codex models.
- `SoT/.omp/config.yml` no longer declares `tier.openai`, so `sync omp` keeps
  the toggled value. The deployed `none` stays until a toggle changes it.

## 2026-09-29 - docks-kit 0.20.2: GPT-6.1 Sol and toolchain floors

- Codex selects `gpt-6.1-sol` in `SoT/.codex/config.toml` and in the project
  `code-reviewer` and `plan-reviewer` agents. The omp `task` role and the
  `default` and `vision` retry chains select `gpt-6.1-sol` at the same
  thinking levels as GPT-6 Sol.
- `SoT/models.json` lists GPT-6.1 Sol first as the kit pin, marks GPT-6 Sol
  the previous Sol release, and dates the curated Codex list 2026-09-29.
- The omp floor and verified version are 18.4.4; the Codex floor is 0.159.0.
  omp 18.4.4 listed and served `gpt-6.1-sol` through the `openai-codex`
  provider. The Codex CLI serve check could not run because the Codex login
  session had expired.
- The `omp-models` docs topic uses a new Artificial Analysis capture from
  2026-09-29 at Intelligence Index v4.3.2. The GPT-6 Sol table is gone, and a
  GPT-6.1 Sol table replaces it. GPT-6.1 Sol high scores 50 at $0.32 per
  index task, against 43 at $0.37 for GPT-6 Sol high. GPT-6.1 Sol max scores
  52 at $0.72, against 48 at $1.06. AA now measures GPT-6.1 Sol latency: 57.26 s
  TTFT at high. The other tables use the same capture. Opus 5.5 high TTFT
  moves from 12.49 s to 52.85 s, and Astra xhigh from 188.20 s to 126.90 s.
  The Coding Agent Index now lists 30 entries, with Opus 5.5 max at 66 and
  Codex with GPT-6.1 Sol at 57 to 63 across its levels.
- The omp advisor rule now excludes every GPT model, not only GPT-6 Sol. The
  advisor stays on `anthropic/claude-opus-5-5:medium` with an empty fallback
  chain. Astra also costs too much for this role.

## 2026-09-25 - docks-kit 0.20.1: Opus override removal, upgrade link check

- `SoT/.omp/models.yml` no longer carries the temporary
  `anthropic.modelOverrides.claude-opus-5-5` block. The shared model catalog
  now publishes the same context window, output cap, reasoning levels, and
  prices. `sync omp` removes the deployed block from `~/.omp/agent/models.yml`
  while it still equals the shipped block, and it keeps an edited block.
  The removal also fixes how Opus 5.5 roles think. The block set
  `thinking.mode: effort`, so omp sent a thinking token budget per level
  (`medium` 8,192, `high` 16,384, `xhigh` and `max` 32,768) and no effort
  value. The catalog row sets `anthropic-adaptive`, so omp now sends adaptive
  thinking with the role's effort level, which is the setting the role map
  was chosen for. A bare `claude-opus-5-5`
  selector also loses the block's `defaultLevel: high`; no kit role uses a
  bare selector.
- `toolchain upgrade` follows links when it checks which copy of a server
  PATH finds, and accepts only a file inside the npm package directory. A
  link in another PATH directory, such as `~/.local/bin`, that resolves into
  that directory no longer draws the other-copy warning. A distro binary under
  a `/usr` npm prefix still does.

## 2026-09-25 - docks-kit 0.20.0: toolchain upgrade

- `docks-kit toolchain upgrade [--dry-run]` moves the npm-installed language
  servers (`intelephense`, `typescript-language-server`, `typescript`) that
  sit below their `verified` pin to that exact pin, in one `npm install -g`
  call. It reads `npm ls -g` to see which copies npm owns. It skips, with a
  warning, a binary that another installer put on PATH, and
  `typescript-language-server` when Node is below the `node` floor. It warns
  when the PATH copy is not the npm copy. After the install it reads
  `npm ls -g` again and exits 1 when a pin did not land. It never
  downgrades. Sync still installs only missing servers and never upgrades
  them.
- Codex has a floor: 0.157.0, the release installed on the owner's machine
  on 2026-09-25. `docks-kit toolchain` marks an older Codex `below-floor`.

## 2026-09-25 - docks-kit 0.19.3: Bun and omp floors

- The Bun floor is 1.4.2, the same as the verified pin and the CI Bun. The
  `docks-kit` and `docks-kit.ps1` checkout launchers now stop on Bun 1.4.0
  and 1.4.1 before `bun install`, with exit 1 and `Run: bun upgrade`.
- The omp floor is 18.3.1, the oldest release the kit tested with the
  `gpt-6-sol` and `gpt-6-luna` roles. `docks-kit toolchain` marks an older
  omp `below-floor`. Sync does not change its behavior.

## 2026-09-25 - docks-kit 0.19.2: tested toolchain pins

- `SoT/toolchain.json` moves four `verified` pins to tested releases:
  - omp 18.3.1. `sync omp`, `omp models`, and a print-mode session with the
    deployed config ran. omp now lists `gpt-6-sol` and `gpt-6-luna`, and a
    run on each selector served that model, so the omp roles run GPT-6.
  - pi-intercom 0.14.0. `sync omp` upgraded an installed 0.13.0 to 0.14.0,
    and `omp plugin doctor` passed. An omp session with 0.14.0 loaded listed
    the intercom sessions through the running broker. A 0.14.0 broker also
    started under Bun when run by hand. The new `busyDelivery` setting is
    optional.
  - typescript-language-server 6.0.1. With TypeScript 6.0.3 on Node 24, the
    server answered hover and reported a type error.
  - skills-cli 1.7.0. The kit's `add <slug> -g -y -a claude-code codex` call
    gave the same `~/.agents/skills` directories and Claude symlinks as
    1.5.25.
- `sync --verbose` prints one line for each Claude marketplace whose refresh
  waits because the marketplace is not added yet.
- The Bash and PowerShell launcher host tables, the default build targets,
  and the exact `npx skills` command line have tests again.

## 2026-09-25 - docks-kit 0.19.1: fixes from the test-suite audit

- `docks-kit toolchain check <word>` and `toolchain outdated <word>` now exit
  2 with the usage line. Before, the extra word was ignored and the report
  ran. Only `ensure` takes a tool name.
- `docks-kit update` detects a Bun global install when `BUN_INSTALL_GLOBAL_DIR`
  or `BUN_INSTALL` ends with a slash, and on Windows when the path case
  differs. Before, both cases updated through npm.
- The Codex `config.toml` scanners follow TOML's rule that indentation before
  a key or a table header does not matter. Retired-plugin cleanup no longer
  deletes an indented user table that follows a retired table. A setting
  replacement no longer adds a second copy of an indented key. An indented
  table no longer counts as part of the plugin table before it.
- `docks-kit model codex` and `status` read a single-quoted TOML string such
  as `model = 'gpt-6-sol'`. `model codex` no longer reads a `model` key from
  inside a table.
- A first `sync claude --claude-plugin=n8n` no longer fails. The plugin pass
  refreshed the `n8n-mcp-skills` marketplace before the optional step added
  it, and Claude Code rejects an update of a marketplace that is not added.
  The kit now skips the refresh of a marketplace that is absent from Claude
  Code's `known_marketplaces.json`. When that file exists but cannot be read,
  the refresh runs as before.
- The unit suite now holds 641 tests (from 681), including regression tests
  for the fixes above. Tests that pinned wiring, mock calls, copied SoT text,
  or a duplicate path are gone. Error, boundary, and Windows path cases are
  added.

## 2026-09-24 - docks-kit 0.19.0: live model catalogs, SQLite kit store, toolchain outdated

- `docks-kit models` lists the models of each enabled harness from the
  harness itself. Claude uses the Claude Code login against the Anthropic
  models API, and the kit caches that list for 6 hours. Codex reads
  `~/.codex/models_cache.json`. omp runs `omp models --json`. `SoT/models.json`
  keeps its aliases and notes as an overlay, and its id rows are the fallback
  when a live list is unavailable. The output names the reason for a fallback.
  `--refresh` bypasses the cache. `models omp` is new. `docks-kit model`, the
  `models` engine mode, and the `--claude-model` and `--codex-model`
  validators use the same resolved list.
- Per-machine state moves from `~/.docks-kit/state.json` to the SQLite store
  `~/.docks-kit/kit.db` (mode 0600), with versioned, append-only migrations.
  The first run imports `state.json` once and renames it to
  `state.json.migrated`. To go back to an older docks-kit, rename that file
  back; an older kit ignores `kit.db`. A store from a newer kit is refused
  and reads fall back to the defaults.
- `docks-kit toolchain outdated [--refresh]` compares each `verified` pin in
  `SoT/toolchain.json` with the newest upstream release, read from the new
  optional `upstream` field (npm, optional major line, or GitHub releases).
  Results cache for 24 hours in `kit.db`. The report never installs anything
  and never edits a pin.

## 2026-09-24 - docks-kit 0.18.1: omp advisor on Opus 5.5

- `modelRoles.advisor` moves from `openai-codex/gpt-6-sol:medium` to
  `anthropic/claude-opus-5-5:medium`, and `retry.fallbackChains.advisor`
  becomes empty. Under an Opus 5.5 session, a GPT-6 Sol advisor looped on
  repeated `read` calls, never called `advise`, and reached the Codex usage
  limit. Upstream report: https://github.com/can1357/oh-my-pi/issues/13206.
  `task` stays on `openai-codex/gpt-6-sol:high`.

## 2026-09-22 - docks-kit 0.18.0: Claude Opus 5.5, GPT-6 Sol, and GPT-6 Luna

- The five Anthropic omp roles (`default`, `slow`, `plan`, `designer`,
  `vision`) and the five Anthropic retry chains move from
  `anthropic/claude-opus-5` to `anthropic/claude-opus-5-5` at the same
  thinking levels. The Fable roles are unchanged.
- `SoT/.omp/models.yml` gains a temporary
  `providers.anthropic.modelOverrides.claude-opus-5-5` block carrying the
  1M context window, the 128K output limit, the five-level ladder, and the
  published prices. The shared catalog still serves this id as a stub with
  null limits and zero cost, which would break compaction sizing and cost
  reporting. Remove the block once the catalog publishes the row.
- The Claude floor rises from 2.1.219 to 2.1.280 in both
  `SoT/.claude/settings.json` `minimumVersion` and the `SoT/toolchain.json`
  `claude` pin. Claude Code 2.1.280 makes Opus 5.5 the default Opus, so the
  `opus` alias now resolves to it. The kit keeps the alias rather than
  pinning `claude-opus-5-5`, because the alias tracks the next Opus release
  without a kit change.
- `--claude-advisor=on` writes `advisorModel: opus` instead of `fable`. That
  was the only Claude settings surface that selected a Fable model. A machine
  synced earlier with `fable` is migrated on the next explicit `on`.
- `SoT/models.json` adds the ids `claude-opus-5-5` and `claude-fable-5-1`,
  marks `claude-fable-5`, `claude-opus-5`, and `claude-opus-4-8` legacy, and
  rewrites the `best`, `opus`, and `fable` alias notes. `claude-fable-5-1`
  previously validated only as an uncatalogued warning.
- The omp `task` and `advisor` roles and the `default` and `vision` retry
  chains move from `openai-codex/gpt-5.6-sol` to `openai-codex/gpt-6-sol`.
  The `smol`, `commit`, and `tiny` roles and the Codex entry of the web chain
  move from `openai-codex/gpt-5.6-luna` to `openai-codex/gpt-6-luna`. Every
  thinking level is unchanged.
- Codex moves from `model = "gpt-5.6-sol"` to `gpt-6-sol` in
  `SoT/.codex/config.toml` and in the project `code-reviewer` and
  `plan-reviewer` agents under `.codex/agents/`. The Codex catalog in
  `SoT/models.json` adds `gpt-6-sol`, `gpt-6-luna`, and `gpt-6-astra`, and
  marks the three GPT-5.6 models previous generation.
- The omp web search fallback chain drops every entry that named an older
  model: `google/gemini-2.5-flash`, `google-antigravity/gemini-2.5-flash`,
  `anthropic/claude-haiku-4-5`, `openai-codex/gpt-5.6`,
  `openai-codex/gpt-5.5`, `xai/grok-4.5`, and `xai-oauth/grok-4.5`. The
  chain goes from 27 to 20 entries, and omp no longer tries those search
  backends.
- Warning: omp 18.2.9 does not list `gpt-6-sol` or `gpt-6-luna` in its
  `openai-codex` catalog, so it fuzzy-matches the new selectors to the GPT-5.6
  models without a warning. On 2026-09-22 the ChatGPT backend first rejected
  both ids with HTTP 400 while the rollout was in progress, then listed both
  for the same account twelve minutes later. `cli/docs/omp-models.md` records
  the checks and how to confirm that omp resolves the new models.
- `cli/docs/omp-models.md` replaces the whole 2026-09-08 snapshot with one
  2026-09-22 capture at Intelligence Index v4.3.2 and Coding Agent Index v1.5.
  Every per-level row comes from the metric table of an AA comparison page
  whose title names that model and level. The capture covers every level AA
  publishes for Opus 5.5, Fable 5.1, Astra, GPT-6 Sol, and GPT-6 Luna, and
  keeps GPT-5.6 Sol and Luna as the previous-generation baseline. The Opus 5
  table is gone. Each table gains a Terminal-Bench 4.0 column. Opus 5.5
  latency is measured for every level except max. AA has not measured speed
  or latency for GPT-6 Sol or GPT-6 Luna. GPT-6 Sol high scores 43 at $0.37
  per index task, against 42 at $0.81 for GPT-5.6 Sol high. The Coding Agent
  Index table lists the five entries for these families, including Codex with
  GPT-6 Sol max at 56.7 and with GPT-6 Luna max at 41.1.

## 2026-09-21 - docks-kit 0.17.3: omp compaction default, retired-key prune, and build hygiene

- omp `compaction.thresholdTokens` changes from `231200` to `-1`, omp's
  reserve-based default. The Codex lane still compacts at 231,200 tokens. The
  Anthropic lane now compacts at 850,000 tokens instead of 231,200. The new
  `omp-context` docs topic records the derivation and the measured evidence.
- The retired `providers.webSearchOrder` key gives way to `modelRoles.web`
  and an explicit `retry.fallbackChains.web` chain. The omp SoT also enables
  the find tool and raises `task.maxEffort` to `max`.
- `./docks-kit sync omp` force-prunes retired kit-owned keys from
  `~/.omp/agent/config.yml` on every sync, without `--reconcile`. A key the
  kit used to deploy is pruned only while it still holds the deployed value,
  so a user edit survives. `providers.webSearchOrder` is pruned at any value.
  A comment above a pruned key moves to the next key or to the end of its
  mapping.
- The omp SoT drops 18 presentation keys that only restated an omp default.
  The prune removes them from a deployed file while their values are
  unchanged.
- `SHA256SUMS` lists only the six release binaries. The build stamps
  `cli/dist/VERSION` and discards artifacts the stamp attributes to another
  version. `--prune` also discards unstamped artifacts. An unknown build
  option exits 2 with a usage line.
- A launcher ignores a `cli/dist` binary when a file under `cli/src` is newer
  than it, even if the versions match. The stale-binary warning now names the
  rebuild-or-delete remedy.
- `bun run check` and `test:ci` now include `format:check`.

## 2026-09-17 - docks-kit 0.17.2: omp gets an Astra cycle stop

- The new visible `astra` role uses `openai-codex/gpt-6-astra:xhigh` as the
  fifth and last model-switcher stop. Astra is reserved for main orchestration.
- `task` returns to `openai-codex/gpt-5.6-sol:high`. All four reviewer
  overrides inherit it through `@task`. Bundled `reviewer` and
  `security-reviewer` use it; `code-reviewer` and `plan-reviewer` stay dormant.
- Astra's override declares `low, medium, high, xhigh, max` with
  `defaultLevel: xhigh`. `models.yml` stays as the worked provider
  ladder-override example, and in-session thinking controls can still select
  `low`.
- Astra falls back to `anthropic/claude-fable-5-1:medium`, and Fable falls
  back to `openai-codex/gpt-6-astra:xhigh`. The `default` chain would send
  either deliberate cycle stop to Sol high instead of the other vendor.
  Concrete selectors prevent recursion between the pair.
- `ompOverlay.ts` adds `astra` to `ROLE_ORDER` and `FALLBACK_ORDER`.
  Without both additions, the free-session overlay would leave a paid
  selector reachable through the Astra role or its retry chain.
- Earlier free-session wording claimed more than the overlay can guarantee.
  The topic now scopes the guarantee to the roles and retry chains the overlay
  writes. Behavior did not change. Launcher enforcement remains tracked
  separately.
- No user-visible behavior changes in this part: one command proves a change.
  `bun run check` runs oxlint, typecheck, unit tests, and both golden suites,
  and CI runs it on push and pull request.
- Oversized modules split along change axes with prior exports intact. Shared
  shapes live once in `engine-native/sharedTypes.d.ts`, and shipped
  JavaScript is typechecked.
- oxlint covers mechanical mistakes and oxfmt formats code. `AGENTS.md`
  records layout, invariants, version rules, and checks.

## 2026-09-12 - docks-kit 0.17.1: the omp picker asks for thinking levels

- `docks-kit omp --pick` now continues into a thinking-level wizard after the
  model choice. It asks whether every role uses one level; `Yes` takes the
  highest level the model offers, and `No` asks one level for all roles
  except the advisor, then one level for the advisor.
- `ompOverlay.ts planEffortChoice` decides which questions apply, so every
  offered level comes from the ladder of the chosen model. A model with no
  ladder is asked nothing and keeps bare selectors. A model with one level is
  stated, not asked. omp rejects a `:level` suffix the model does not
  publish, so no other list is safe to offer.
- `ompOverlay.ts advisorRecommendation` leads the advisor question with a
  level two steps down that model own ladder, clamped to its lowest level.
  The recommendation is the first row, because `Prompt.Select` starts on the
  first entry and accepts no initial index.
- The launch line reports the advisor level when it differs from the other
  roles.
- `README.md` lists `docks-kit omp` in the command table. The 0.17.0 release
  shipped the command without the row.

## 2026-09-12 - docks-kit 0.17.0: the omp free-session launcher

- `docks-kit omp` starts one omp session in which every model role resolves to
  a free model, then exits leaving nothing changed on disk. The deployed
  `~/.omp/agent/config.yml` and `models.yml` are never read or written, so the
  next plain `omp` run uses the paid configuration again. Arguments after the
  launcher flags forward verbatim, so `docks-kit omp -p "..."` runs one prompt
  and a bare `docks-kit omp` opens an interactive session.
- `--model <selector>` and `--pick` choose the free model and remember it per
  machine in `~/.docks-kit/state.json` under `ompSession`, beside `harnesses`.
  Both writers merge over the stored record, so neither key can drop the
  other. The default is `opencode-zen/muse-spark-1.3-contributor-free`. The
  picker lists zero-cost catalog models only.
- `ompOverlay.ts` renders the run overlay in code and passes it through omp's
  repeatable `--config` flag. Thinking levels come from the ladder of the
  chosen model, never from a fixed list, because free ladders are not uniform:
  of the 26 zero-cost models, three publish no `medium` and two publish no
  ladder at all. A model without a ladder renders a bare selector. Every
  fallback chain is emptied, so a retry can never reach a paid model.
- Each model gets its own overlay file under `~/.cache/docks-kit/` at mode
  0600. omp can re-read the overlay during a live session, so a second
  launcher on another model must not rewrite it.
- `exec.ts` gains `spawnHost`, the host-correct synchronous spawn seam moved
  out of `update.ts`. It encodes the rule that a Windows `.cmd` shim runs only
  under `cmd.exe /d /v:off /s /c` with verbatim arguments, which the launcher
  needs in order to forward quoted arguments. The update command behavior is
  unchanged.

## 2026-09-11 - docks-kit 0.16.17: rust-analyzer joins the language-server pass

- `SoT/.claude/settings.json` enables a third official LSP plugin,
  `rust-analyzer-lsp@claude-plugins-official`. Like `php-lsp` and
  `typescript-lsp`, it ships only a server command and a file-type mapping, so
  it adds no prompt or skill context.
- `./docks-kit sync claude` now provisions the Rust server. rust-analyzer has
  no npm package, so the pass runs `rustup component add rust-analyzer` when
  rustup is present. A successful run reports
  `LSP server installed (rust-analyzer via rustup)`. A host without rustup does
  no Rust work, so sync skips the component in silence and still reports the
  other server binaries.
- `SoT/toolchain.json` gains a `rust-analyzer` `check` row with no floor and no
  `verified` pin. The component version follows the host Rust toolchain, the
  stance `bubblewrap` already takes for a tool the kit does not publish. Sync
  installs the component only when the binary is missing, and `rustup update`
  is the user's remedy for an old component.

## 2026-09-11 - docks-kit 0.16.16: the Node floor gates the language-server install

- `claudeSync syncLspServers` now reads the `node` floor before it installs
  `typescript-language-server`. On a Node older than 22.22.2 it skips that one
  package, warns with the host Node version and the required floor, and
  installs the other language servers. npm treats the `engines` field as
  advisory, so the previous behavior installed a server that could not start.
- `toolchain.ts` exports `belowFloor`. The doctor row and the install gate now
  reach the same judgement from one place.
- The public CLI parser carries every positional `sync` target. The engine
  suites reach that code through `DOCKS_KIT_ENGINE=native-raw`, which bypasses
  the parser, so a dropped variadic was invisible to them until now.

## 2026-09-11 - docks-kit 0.16.15: Effect 4.0.0-rc.115, vitest 5, refreshed toolchain pins

- The four Effect packages and vitest move together to `effect` 4.0.0-rc.115,
  `@effect/platform-bun` 4.0.0-rc.115, `@effect/platform-node-shared`
  4.0.0-rc.115, `@effect/vitest` 4.0.0-rc.115, and `vitest` 5.0.0.
  `@effect/vitest` at this release requires vitest 5, so the five pins are one
  lockstep. Command-line behavior, flag names, and help text are unchanged.
- `SoT/toolchain.json` moves three pins: `typescript-language-server` to 6.0.0,
  `pi-intercom` to 0.13.0, and the skills CLI to 1.5.25. Every kit-driven
  install now uses those exact versions.
- `node` gains a floor of 22.22.2, the engine floor
  `typescript-language-server` 6 declares. `docks-kit toolchain check` now
  reports `below-floor` for an older Node and changes nothing else. No sync
  pass or install consults the floor.
- Sync installs a language server only when its binary is missing, so a host
  already holding `typescript-language-server` 5.3.0 keeps it and reports
  `below-floor`. Run `npm install -g typescript-language-server@6.0.0` to move
  it. `docks-kit docs toolchain` states this under "Language-server upgrades".

## 2026-09-10 - docks-kit 0.16.14: complete the global-install recovery topic

- `docks-kit docs install` now states the case a remove-then-add does not
  repair. After a plain `bun add -g docks-kit@latest` over a broken tree, the
  stale nested copy survives the remove, and the repair needs
  `bun rm -g docks-kit && bun add -g docks-kit@latest --force`. `--force`
  without the remove does not repair it, and other global packages survive
  both sequences. An npm global install repairs itself with a plain
  `npm install -g docks-kit@latest`. Each case was verified in a clean HOME on
  Bun 1.4.2 and npm 11.
- Documentation only. No runtime, sync, or dependency change.

## 2026-09-10 - docks-kit 0.16.13: pinned a floating effect transitive

- A fresh install from the registry (`bun add -g docks-kit@latest`, `bunx
  docks-kit`, or `npm i -g docks-kit`) could fail at startup with
  `Cannot find module 'effect/ByteSize'`. `@effect/platform-bun` requests
  `@effect/platform-node-shared` through a caret range over a prerelease, so a
  fresh resolution paired a newer shared package with the pinned
  `effect@4.0.0-rc.109`. The root now pins
  `@effect/platform-node-shared` at `4.0.0-rc.109`, and an install resolves one
  copy of each with no peer dependency warning.
- An existing broken global install needs a remove first:
  `bun rm -g docks-kit && bun add -g docks-kit@latest`. A plain reinstall
  leaves the previously resolved copy nested under
  `node_modules/@effect/platform-bun/node_modules/` and still fails.
- Two guards keep the range from floating again:
  `cli/test/unit/dependencyPins.test.ts` asserts the exact pins offline, and
  `bun run smoke:package` packs the tarball, installs it in a clean-room
  temporary directory, and runs the CLI.

## 2026-09-10 - docks-kit 0.16.12: documentation correction

- `README.md`, the `sync-orchestration-context` flag table and its
  `flag-matrix.md` reference, and the pass 3 comment in `claudePlugins.ts` no
  longer state that `docks-kit update` passes `--skip-plugin-refresh`. Behavior
  changed in 0.16.11; these four lines were missed. The flag remains a manual
  opt-out on `sync`.

## 2026-09-10 - docks-kit 0.16.11: docks-kit update delivers plugin bumps

- `docks-kit update` no longer passes `--skip-plugin-refresh` to its chained
  sync, and an already-current kit still syncs. Marketplace and plugin versions
  move independently of the kit version, so the old install-missing-only path
  could freeze a plugin: on one machine the Claude marketplace clone stayed at
  an 08-25 commit while its manifest was rewritten 09-09. The `sync` flag
  itself is unchanged and remains available by hand.
- Test-only: the nine unit tests that assert a clean sync now pair their stubs
  with the native host, so Windows exercises the harness plugin passes instead
  of skipping them.

## 2026-09-10 - docks-kit 0.16.10: causes in Claude plugin failure messages

- Every recorded Claude plugin failure now names the cause and the command to
  re-run by hand, matching the omp and Codex paths. A spawn error reports its
  own message, so an unresolvable launcher on PATH is distinguishable from a
  command the CLI rejected.
- Test-only: the nine unit tests that assert a clean sync under the
  Linux-canonical stub preload now skip on Windows, where a shell-script stub
  launcher cannot be executed. They passed before 0.16.9 only because the
  stubbed plugin calls failed silently.

## 2026-09-10 - docks-kit 0.16.9: failed harness plugin commands fail the sync

- A marketplace or plugin command that exits non-zero is now recorded, listed
  under a `--- Failures ---` block after the summary, and makes `sync` exit 1.
  Before this release such a command only printed a warning while the run still
  reported `--- Sync complete ---` and exited 0, so a machine whose marketplace
  clone was stuck at an old commit looked healthy and kept resolving a stale
  plugin version.
- A skip is still not a failure. A missing harness CLI, missing git, a missing
  `SoT/toolchain.json` pin, and an unavailable plugin inventory keep exit 0, so
  a host without Claude, Codex, or omp installed still syncs its deployed
  config cleanly.
- Claude plugin passes 2, 3, and 4 discarded their command results entirely.
  They now record failures, which is the exact path behind the stale-clone
  case above. Pass 3 also skips a marketplace that pass 2 already refreshed,
  removing two redundant fetches from a fresh-home sync.

## 2026-09-09 - docks-kit 0.16.8: omp YAML merge split; models.yml re-merge fix

- `ompYaml.ts` now exposes `mergeOmpConfig` and `mergeOmpModels` over one
  generic `mergeYamlDocuments` core. Only the config wrapper prunes stale
  `retry.fallbackChains` wildcards; the models wrapper keeps every deployed-only
  key, and each wrapper names its file in its diagnostics. Behavior of the
  deployed files is unchanged.
- Fixed a re-merge on every `sync omp` in 0.16.7: the yaml package
  re-serialized `efforts: [low]` in `SoT/.omp/models.yml` as `[ low ]`, so the
  merged text never matched the installed copy. The SoT now uses block
  sequence form, and `ompSot.test.ts` asserts that both YAML files pass
  through their own merge byte for byte.

## 2026-09-09 - docks-kit 0.16.7

- Patch release for the omp Astra per-model cap and the two post-0.16.6 doc
  corrections (reviewer overrides dormant, vitest 4.1.11 rationale).

## 2026-09-09 — omp: Astra capped at low per model; scout and sonic regain high

- Added `SoT/.omp/models.yml` to restrict Astra's effort ladder to `[low]`.
  `ompSync.ts syncMergedYaml` deploys it with the same recursive merge as
  `config.yml`, preserving user-only provider settings and credentials.
- Restored `task.maxEffort: high` so `scout` and `sonic` can reach Luna `high`
  with `effort: hi` and keep Luna `medium` by default. The model ladder caps
  every Astra spawn at `low` without lowering Luna's ceiling.
- Fresh `omp -p` runs on 2026-09-09 confirmed Astra `low` for `task` with
  `effort: hi` and with no hint on a complex prompt, `reviewer` with
  `effort: hi`, and `security-reviewer` with no hint. `scout` and `sonic`
  with `effort: hi` both resolved Luna `high`.
- Updated the `omp-models` topic with the mechanism and verification table.
  Astra's 272k window applies with `/extended-context off`;
  `/extended-context on` uses 922k input and 1.05M total, matching AA's 1M.

## 2026-09-09 — vitest 4.1.11; reviewer override correction

- Bumped `vitest` to 4.1.11 for GHSA-82fw-gwwq-j7x9 (`@vitest/mocker` path
  traversal, moderate). Dev dependency only; the pin stays inside the
  `@effect/vitest` peer range `>=4.1.0 <5.0.0`. `bun audit` on `main` had
  turned the `golden-regression` workflow red on the 0.16.6 release commit.
- Corrected the 0.16.3 statement that all four reviewer entries in
  `task.agentModelOverrides` run Astra. A fresh `omp -p` process lists only
  `scout`, `reviewer`, `security-reviewer`, `task`, and `sonic`; the
  `code-reviewer` and `plan-reviewer` entries are dormant until an OMP agent
  with that name exists. `cli/docs/omp-models.md` and root `AGENTS.md` now
  say so.

## 2026-09-08 — omp: cap subagent thinking at `low`

- Set `task.maxEffort: low` in `SoT/.omp/config.yml`. The bundled `task` agent
  runs `thinking-level: auto`, which rated many prompts `high`, and a caller's
  `effort: hi` also reached Astra `high`, so most `task` and reviewer spawns
  ran `gpt-6-astra:high` instead of the configured `:low`. The ceiling clamps
  both paths. Verified for the five bundled agents: `task`, `reviewer`, and
  `security-reviewer` resolve `gpt-6-astra:low` with and without an effort
  hint; `scout` and `sonic` resolve `gpt-5.6-luna:low`. The drop of `scout`
  and `sonic` from Luna `medium` to `low` is the accepted cost.
- `cli/docs/omp-models.md` (topic `omp-models`) gains a section on what
  resolves to Astra low in practice: bundled agent frontmatter, the `auto`
  classifier, the `effort` hint, and the `task.maxEffort` ceiling. The heading
  for the role rationale now reads "Why `task` points at Astra low". The topic
  also records that omp's catalog lists Astra with a 272k context window while
  Artificial Analysis lists 1M.

## 2026-09-08 — Refactor pass: dead code, duplication, and module boundaries in `cli/src`

- Removed dead code found by the repository-wide refactor audit (plan DocksDocks/public#32):
  unused effort type aliases in `cli/src/efforts.ts`, the unused
  `toolchainManifest` reader in `cli/src/manifests.ts`, an unused
  `commandExists` import in `ompSync.ts`, the `writeFileIfChanged` alias, and
  the unused `ctx` parameter of `toolchain.ts field`. Nine module-internal
  helpers in `codexSync.ts`, `exec.ts`, `toolchain.ts`, `models.ts`, and
  `os/targets.ts` are no longer exported.
- Folded the absent and malformed drift branches of `commands/status.ts` into
  one `state !== "valid"` branch. Output is unchanged.
- Added `cli/src/engine-native/os/posix.ts posixHost`, shared by the Linux and
  macOS host definitions, so the POSIX members exist once.
- Typed the model catalog: `engine-native/models.ts modelCatalog(tool)` parses
  `SoT/models.json` once and drops entries whose `id` is not a string or whose
  `kind` is not `alias` or `id`. `argv.ts`, `commands/model.ts`, and
  `commands/models.ts` consume it. New `cli/test/unit/modelCatalog.test.ts`.
- Moved the Codex top-level and table merge passes into
  `engine-native/codexToml.ts`, and the Claude plugin, optional-plugin, and LSP
  passes into new `engine-native/claudePlugins.ts`. `codexSync.ts` and
  `claudeSync.ts` keep the orchestration only. Skill and agent anchors in
  `.agents/skills/`, `.claude/agents/`, `.codex/agents/`, and root `AGENTS.md`
  name the new modules.
- No user-visible behavior change: `./docks-kit sync --dry-run` output is
  identical to 0.16.4 except the `Repo:` line, and all goldens pass unchanged.

## 2026-09-08 — `docks-kit update` parses the Bun 1.4.2 global root; verified Bun pin 1.4.2

- Fixed `docks-kit update` on Bun 1.4.2. Bun changed the `bun pm -g ls` header
  annotation from `(64)` to `(64 installed)`, and both patterns in
  `resolveGlobalPackageHome` accepted digits only, so the update printed
  `bun pm -g ls did not report its global package root` and skipped its chained
  sync. Both patterns now accept any parenthetical annotation and keep the
  ` node_modules` anchor, so a tree row still cannot match and unparseable
  output still returns the diagnostic. The npm branch reads `npm root -g` and
  was never affected.
- Moved the kit-verified Bun pin to 1.4.2 in `SoT/toolchain.json`, which
  regenerates the pins in `docks-kit`, `docks-kit.ps1`, `install.sh`, and
  `install.ps1`. The Bun `floor` stays 1.4.0, because it states what this
  checkout's `bun.lock` supports, and the toolchain report still marks an
  installed 1.4.0 host `ok`.
- Removed the hardcoded-pin decay class from the suites. New
  `cli/test/lib/toolchainManifest.ts verifiedVersion` derives the value, the Bun
  and install suites consume it, and the launcher test now asserts that its pin
  substitution landed instead of silently rewriting nothing after a bump. A new
  install case ties `.github/actions/setup-bun-cache/action.yml` to the manifest
  across `bun-version`, the cache key, and the restore key.

## 2026-09-08 — omp: Fable 5.1 cycle role, `task` on GPT-6 Astra, and the `omp-models` topic

- Added a `fable` role to `SoT/.omp/config.yml` and appended it to
  `cycleOrder`, so the model switcher reaches Fable 5.1 as its fourth stop.
  `modelRoles.fable` is `anthropic/claude-fable-5-1:medium`, `modelTags.fable`
  is visible, and `retry.fallbackChains.fable` is empty, because a role the
  user selects on purpose must not fall back to another vendor.
- Repointed the hidden `switch_fable` role from `anthropic/claude-fable-5:high`
  to `anthropic/claude-fable-5-1:medium`. The old target is one generation
  behind. The two Fable roles now resolve to the same model and level, one
  hidden and one in the cycle. Removing the duplicate would need `--reconcile`,
  because the additive merge preserves deployed-only keys.
- Moved `modelRoles.task` from `openai-codex/gpt-5.6-sol:high` to
  `openai-codex/gpt-6-astra:low`. Artificial Analysis measures 2.60 s to the
  first answer token against 11.26 s, and 4k output tokens per task against
  13k, at $0.82 against $0.81 per index task. The change buys latency and
  token budget, not money: Astra lists 2.5 times the token price and spends
  about one third the tokens, so the two effects cancel.
- Accepted one measured regression with that move. AA-Briefcase, the evaluation
  closest to this kit's agent workload, drops from 1361 to 1253, and Artificial
  Analysis publishes no Coding Agent Index score for any Astra level except max.
  `task.agentModelOverrides` maps `reviewer`, `security-reviewer`,
  `code-reviewer`, and `plan-reviewer` to `@task`, so all four reviewer agents
  now run Astra low. If review output degrades, pin those four agents to
  `anthropic/claude-opus-5:high` instead of reverting the role.
  `retry.fallbackChains.task` keeps `anthropic/claude-opus-5:high` as a
  cross-vendor fallback.
- Added the rule `Please remove all mannered prose.` to `SoT/.omp/AGENTS.md`.
  Anthropic's Fable 5.1 prompting guide documents mannered prose as a Fable 5.1
  behavior and gives that sentence as its short-version fix.
- Added `cli/docs/omp-models.md` and registered it as the `docs` topic
  `omp-models`. The topic records the role map, the Artificial Analysis
  snapshot behind it (Intelligence Index v4.3 and Coding Agent Index v1.4, read
  2026-09-08), and the rule that a role change and a snapshot refresh land in
  the same commit.
- Extended `cli/test/unit/argv.test.ts` with a tenth Markdown mock. That suite
  mocks every `docs/*.md` text import. Without a mock, vite lexes the new file
  as JavaScript and the suite fails in import analysis.

## 2026-08-28 — Claude permissions: parseable rules, trimmed allow list, retired-rule prune, memory and dream off

- Escaped the 14 `permissions.deny` PowerShell rules whose specifier ended in a
  single backslash before the closing parenthesis, such as
  `PowerShell(rm *-Recurse* *:\)`. Claude Code counts backslash parity, so the
  `\` escaped the `)` and every session start printed `Invalid permission
  rule … Mismatched parentheses` while the rule protected nothing. The SoT now
  writes `\\` in those positions.
- Trimmed `permissions.allow` to four read-only tools (`Read`, `Glob`, `Grep`,
  and `WebSearch`) plus the working-directory edit rule `Edit(./)`. The 128
  removed shell rules (`Bash(git *)`, `Bash(curl *)`, `Bash(docker *)`, and
  their `PowerShell(...)` twins) resolved before both Claude Code's read-only
  command analyzer and the auto-mode classifier, so destructive variants such
  as `git clean -fdx` were pre-approved with no review step. The analyzer
  already runs the safe read-only forms with no prompt. `WebFetch` was removed
  for the same reason. Headless jobs that need a non-read-only shell command
  now pass a narrow `--allowedTools` rule on the `claude -p` command line. The
  SoT leaves `autoMode.classifyAllShell` unset because it ships no shell allow
  rules; enabling the setting would send every shell command to the classifier
  and add classifier calls without closing an allow-rule bypass.
- Kept every `PowerShell(...)` deny and ask rule on every host. The tool is
  opt-in off Windows, not unavailable, so a host that enables it must already
  carry the guards. An earlier draft of this change gated the rules by platform
  and was reverted before release.
- Added `claudeRetired.ts RETIRED_PERMISSION_RULES, exact retired-rule
  inventory` and extended `claudeSync.ts syncRemovals, retired-permission pass`
  to force-prune its exact strings from the kit-managed
  `~/.claude/settings.json` on every sync. `settings.ts mergeSettings,
  permission-array union` would otherwise keep a dropped rule forever. A
  different user-authored rule survives. A user can restore an exact retired
  rule for one checkout in that checkout's `.claude/settings.local.json`.
  Claude Code resolves that file against the working directory and merges it
  over user settings. Sync never reads or writes the checkout-local file.
  Claude Code has no user-scope local settings file. For a machine-wide
  restoration, add the rule to `SoT/.claude/settings.json`. At the same time,
  remove the exact string from `claudeRetired.ts RETIRED_PERMISSION_RULES,
  exact retired-rule inventory`.
- Set `autoMemoryEnabled: false` and `autoDreamEnabled: false`. Auto-memory
  injects a mutable MEMORY.md head into the cached prompt prefix, which breaks
  cache invariance; dream tasks bill extra model calls between turns.
- Replaced the change-detector permission tests with invariants. Instead of
  restating the rule list, `cli/test/lib/permissionRules.ts` ports the rule
  grammar from the Claude Code 2.1.251 parser and the truth tests assert
  behavior: every shipped rule parses, each retired malformed spelling is
  rejected, the destructive command corpus is denied on both shells, an
  ordinary recursive delete is left to the classifier, and the allow list
  pre-approves no shell command.
  `cli/test/unit/claudeRetiredPermissions.test.ts` covers the prune, the
  surviving user rules, and the SoT PowerShell rules that stay deployed.

## 2026-08-21 — Release proof states only the guarantee it enforces

- The release workflow proves the published tarball holds the tag's files on
  every run: it unpacks the tarball and compares every unpacked file with the
  same list rebuilt from the tag. A file that `bun pm pack` ships while git
  ignores it, a stale tarball with drifted contents, and a branch that deleted
  a whole packaged directory now each fail the release instead of publishing
  content that never existed at the tag.

## 2026-08-21 — Bun 1.4.0 toolchain target, lockfile v2, and release-path hardening

- Patched two transitive advisories inside their existing caret ranges:
  `nanoid` 3.3.15 to 3.3.18 and `postcss` 8.5.16 to 8.5.23. Both are reached
  only through `vitest`, so no pinned version moved.
- Replaced the `/$bunfs/` path heuristic for detecting a compiled binary with
  `Bun.isStandaloneExecutable`, which Bun 1.4.0 adds as public API and which
  1.4.0 requires because the private path is gone. A `typeof Bun` guard keeps
  the module importable under Node, where the unit suite loads it. `@types/bun`
  moved to `^1.4.0` for the declaration.
- CI installs Bun 1.4.0, and its install-cache keys moved with the version.
- Bun's toolchain entry targets 1.4.0 for both `floor` and `verified`, and the
  payload generator emits a second marked block, `BUN_FLOOR`, into the two
  checkout launchers. `docks-kit` and `docks-kit.ps1` now refuse to run
  `bun install --frozen-lockfile` on a Bun below that floor and name
  `bun upgrade` in the error, because a 1.3.x runtime cannot read this
  repository's lockfile. The floor is deliberately separate from the verified
  install pin, which still selects the exact release for kit-driven installs.
- `bun.lock` is now `lockfileVersion: 2`. Setting the field in place kept the
  resolved graph byte-identical, so the format moved without moving a single
  dependency.
- The portable Linux lane runs `bun audit` at full scope after installing
  dependencies, so a new advisory fails CI instead of only showing up in a
  local report.
- `bun run test:ci` runs typecheck, the unit suite, and both golden suites
  through `bun run --parallel`, leaving the timing-sensitive runtime smoke on
  its own leg. The gate finishes in about 25 s rather than about 50 s, and a
  failing leg still fails the gate.
- The release workflow proves on every run, not only on a manual dispatch, that
  the packed tarball came from a clean tree matching the release tag.

## 2026-08-16 — Effect 4.0.0-rc.109 pin, effect-kit retirement, and Windows shim hardening

- Pinned the Effect graph to `4.0.0-rc.109` for `effect`, `@effect/platform-bun`,
  and `@effect/vitest`, replacing `4.0.0-beta.107`. `vitest@4.1.10` is unchanged.
  A byte-level diff of the published tarballs showed every declaration this CLI
  imports is identical between the two releases, including all of
  `effect/unstable/cli`, so the bump is a pin with no call-site change.
- Removed the `effect-kit@docks` plugin from all three SoT configs. Sync now
  withdraws the kit's enablement on already-synced machines: the curated Claude
  removed manifest prunes the `enabledPlugins` key and the Codex config merge
  strips the retired `[plugins."effect-kit@docks"]` table. The plugin package
  itself is left to `--prune`, which the mutation goldens now record.
- Removed `effect-solutions` as a managed tool, and with it the verified-version
  install gate it was the last consumer of. `toolchain.ts` lost `ensure`, `gate`,
  `latestVersion`, and `promptLine`; `deps.ts` lost `resolveLocation`, the
  `DependencyLocation` type, and the `locate`/`latest` spec fields;
  `DependencyManager` narrowed to `spec`, `probe`, `version`, `path`, and
  `warnMissing`. `toolchain ensure` accepts only `bun`, whose `present` policy
  never upgraded and so never consulted the gate. `docks-kit toolchain check`
  still prints the doctor table against the manifest floors. Sync withdraws the
  kit's own `~/.local/bin/effect-solutions` symlink on already-synced machines
  but never touches the package: operators who also want the CLI gone should run
  `bun remove -g effect-solutions` themselves.
- Removed the public `--yes` flag and its `ASSUME_YES` environment seed from
  `sync` and `toolchain`. It existed only to auto-accept the above-verified
  prompt, which no longer exists. `--verbose` / `-v` is unaffected.
- Restored the `--verbose` no-op confirmation for `toolchain ensure bun`. It was
  only ever emitted by the removed gate, so deleting the gate left the flag
  documented but silent on the one managed tool; the bootstrap now reports
  `bun up to date (<version>)` when Bun is already installed.
- Hardened the Windows command-shim invocation. A `.cmd` or `.bat` tool now runs
  through the command interpreter with `/d /v:off /s /c` and the
  cross-spawn-proven caret and backslash escaping, delayed expansion off, and
  the npm shim double-escape case. A value carrying `%`, CR, or LF is refused
  with the reason instead of being mis-parsed, because no quoting neutralizes
  those on a `cmd` command line. The interpreter is always an absolute path -
  `ComSpec` when it is absolute, otherwise rebuilt under `SystemRoot` - and a
  tool the host cannot resolve is now reported as missing rather than spawned
  by bare name, because `CreateProcess` searches the parent's current directory
  before the system one. Every `update` child spawns through one helper, so the
  verbatim-arguments flag can no longer be separated from the argv it encodes.
- Fixed five pre-existing test defects that were unrelated to the changes above.
  The global installer fixture inherited a real `BUN_INSTALL`, so `find_bun`
  resolved a developer's own Bun, skipped the pinned bootstrap, and ran
  `bun add -g` against the real global install; both fixtures now pin
  `BUN_INSTALL` inside the sandbox and resolve coreutils by real path, because
  macOS has no `/bin/mktemp`. The `toolchain check` cases spawn the real CLI and
  now carry an explicit timeout instead of relying on Vitest's 5s default, which
  they exceeded under full-suite parallel load.
  The mutation golden harness isolated Bun's package cache but not its runtime
  transpiler cache, which Bun writes into `$HOME/Library/Caches/bun` for sources
  over 50 KB; because the fake home is tree-diffed, those files keyed every
  golden to the current bytes of the generated SoT payload. The harness now
  redirects `BUN_RUNTIME_TRANSPILER_CACHE_PATH` out of the fake home as well.
  The golden snapshots are also host-dependent: the engine gates `bwrap` on a
  Linux host, so the committed Linux-recorded snapshots could never be verified
  or re-recorded from macOS. Every child the harness spawns — raw-engine and
  public-CLI alike — now preloads a test-only shim that pins the platform,
  which leaves production code with no way to spoof the host.

- Ran the Claude, Codex, and skills sync pipelines concurrently instead of one
  after another. Every EngineNative subprocess moved from a blocking
  `spawnSync` to an awaited `spawn`, and a bounded coordinator runs the three
  pipelines with a default cap of 3. Order inside each pipeline is unchanged and
  stays serial, because a tool's plugin commands re-read their own installed
  state between passes. Warm sync on the reference host fell from a 13.35 s
  median to 8.93 s, a 4.42 s (33.1%) reduction. Set
  `DOCKS_KIT_SYNC_CONCURRENCY=1` to force the previous serial order; the golden
  suites pin it so recorded command order stays deterministic.
- Added one run-scoped terminal lease so a concurrent pipeline can no longer
  overprint the bubblewrap installer's sudo password prompt or steal input from
  a toolchain upgrade prompt. Durable output is buffered while the terminal is
  held and flushed afterward, and errors still print immediately.

- Removed every Session Relay feature surface: the managed-release installer,
  the status readiness probe, the `session-relay` toolchain entry, and the
  `session-relay@docks` enablement in all three SoT configs. Sync now withdraws
  the kit's enablement on already-synced machines — the curated Claude removed
  manifest prunes the settings key and the stale `~/.local/bin/session-relay`
  command, and the Codex config merge strips retired kit-owned
  `[plugins."<id>"]` tables. Plugin packages are left to `--prune`.

- Removed the Docks workflow model registry, prompt records, root override flags,
  and `models workflow` selector. Plan orchestration now owns reviewer selection
  at invocation time while ordinary Claude/Codex model and sync behavior remains
  unchanged.
- Added matching global prompt guidance for reuse-first selective skill routing,
  Base UI-backed shadcn defaults, and literal external authority; aligned the
  project plan contract and wrappers with the three-skill `PlanRunV1` workflow.

- Removed RTK end to end, including its managed toolchain entry, Claude sync
  install and initialization, `Bash(rtk *)` permission, and the whole
  `hooks.PreToolUse` family. Added both Claude artifacts to the curated removed
  manifest, so the next sync prunes them from already-synced machines. This
  removed sync's only unconditional GitHub API call, an unauthenticated probe
  capped at 60 requests per hour per address.
- Renamed `--skip-rtk` to `--skip-bubblewrap` and `SKIP_RTK` to
  `SKIP_BUBBLEWRAP`. Rejected the old flag with exit status 2 and a rename hint,
  dropped the older `--no-rtk` hint, and left the Codex bubblewrap bootstrap as
  the only remaining reader.
- Removed agent-browser and its chrome-for-testing companion, and narrowed
  `toolchain ensure` to `bun` and `effect-solutions`. This eliminated the
  roughly 175 MB Chrome for Testing download on first install. Existing
  behavior remained unchanged because the install required a line that the
  universal skill manifest never carried.
- Scoped the Claude plugin refresh to kit-owned plugins and marketplaces. Kept
  automatic refresh enabled by default and left `--skip-plugin-refresh`
  unchanged, while refreshing each declared marketplace by name and only
  declared plugins at user scope instead of every installed plugin, including
  project-scope plugins the kit never installed.
- Added version probes for `bwrap`, `ffplay`, and
  `typescript-language-server`, and read `intelephense` from one memoized
  `npm ls -g --depth=0 --json` listing because its own `--version` prints
  minified source. Those four tools had previously reported no version.
- Added an evaluable floor to every tool that sync installs, removed the retired
  manifest entries, and updated the pinned skills CLI to 1.5.22. This let
  `docks-kit toolchain check` report a real `below-floor` status instead of an
  unevaluable blank.
- Added a transient sync progress line so long plugin and marketplace work
  reports motion instead of showing nothing for about 13 seconds and then
  printing every line at once. Limited the line to interactive terminals, so
  logs and captured output remain unchanged.
- Made `docks-kit update` report `Already at the latest version` for a global
  package install that is already current and skip the chained sync, matching
  the git checkout path.
- Reduced steady-state sync on the reference host from 18.1 seconds to
  13.2 seconds.

## 2026-08-15 — Native Windows support and three-OS release lane

- Added Windows x64/arm64 as supported hosts. Releases now publish six binaries
  plus `SHA256SUMS`.
- Centralized host facts in the `os/` seam. Added the `docks-kit.ps1` launcher
  and `install.ps1` installer twins.
- Mirrored the Claude `PowerShell(...)` permission rules beside the existing
  Bash rules. Added the Codex `[windows]` sandbox configuration.
- Replaced shell-bound test execution with a shell-free harness. Added a
  portable CI lane on Ubuntu, macOS, and Windows.

## 2026-07-22 — exact latest Opus workflow fallback (0.10.1 source)

- Pinned the `claude-best` workflow fallback to Anthropic's current
  `claude-opus-4-8` model ID. This avoids task runtimes resolving the bare
  `opus` family alias to the invalid `claude-opus-4-0` catalog entry.

## 2026-07-20 — Linux/macOS-only support cutover (0.10.0 source)

- Removed Windows launcher, EngineNative, PowerShell, dependency-install,
  symlink, binary-build, and positive test paths. Unsupported hosts now fail
  before compiled-binary selection, Bun fallback, downloads, or sync work.
- Reduced standalone release output to Linux x64/arm64 and macOS x64/arm64 plus
  `SHA256SUMS`; removed the Windows entrypoint workflow and Windows parity jobs.
- Declared the npm package and current installation/runtime documentation as
  Linux/macOS-only. Historical release evidence remains unchanged.

## 2026-07-17 — Session Relay CLI installation boundary (0.9.0 source)

- Added a source-pinned prebuilt Session Relay `0.12.0` installer for Linux and
  macOS on x64/arm64. Claude and Codex sync run it immediately before plugin
  reconciliation; agents-only sync does not enter the installer boundary.
- The installer requires the committed target digest, same-release
  `SHA256SUMS` row, and downloaded bytes to agree before it marks the staged
  command executable, verifies its exact version, and atomically replaces
  `~/.local/bin/session-relay`. Failed fresh installs and upgrades preserve the
  prior stable command.
- This `0.9.0` source remains blocked from publication: the four committed
  digests are deterministic test-fixture pins until the corresponding
  `session-relay--v0.12.0` production assets are independently hashed.

## 2026-07-10 — Claude statusline and hooks move to native Bun runtime

- Replaced the deployed `statusline.sh`, `fetch-usage.sh`, and `hooks/notify.sh`
  with dependency-free `statusline.mjs`, `session-start.mjs`, and `notify.mjs`
  materialized under `~/.claude/bin/` from the embedded payload. SessionStart
  and Notification direct-exec absolute Bun; the shell-evaluated statusline uses
  a guarded POSIX or encoded-PowerShell command.
- Preserved the existing single-line layout and palette while moving 5h/7d
  quotas to Claude's native `rate_limits`. The Stop fetch hook, OAuth credential
  reads, quota request, and shared usage/token caches are gone; unsupported or
  pre-first-response sessions omit only the quota segment.
- Made Bun bootstrap a shared, per-run memo used by Claude runtime and
  effect-solutions. If Bun cannot be installed, sync keeps legacy hook/statusline
  settings and files intact and reports a deferred migration; successful
  cutover prunes those kit-owned legacy artifacts only after settings commit.
- jq and curl are now optional toolchain check rows instead of preflight hard
  dependencies. curl is consulted only at requested POSIX RTK/Bun download
  boundaries. Old `/tmp/.claude_usage_cache`, `/tmp/.claude_token_cache`, and
  `/tmp/.claude_usage_fetching` files are deliberately not unlinked: nothing
  reads them now, and OS temp cleanup can age them out without touching global,
  potentially shared or symlinked paths.

## 2026-07-09 — log UX overhaul: quiet no-ops, `--verbose`, install hints, service seams

Sync output now follows an explicit Output Policy (`cli/src/engine-native/DESIGN.md`):

- **Quiet on no-ops**: operations detect changed vs unchanged; unchanged outcomes ("already in sync", "up to date", "left as-is") are hidden by default. `--verbose` / `-v` (on `sync`, `model`, `toolchain`; `DOCKS_KIT_VERBOSE=1` on the raw channel) prints them. Real changes, warnings, and errors stay always-visible on stderr; dry-run reports, summaries, and `--json` output stay unfiltered on stdout.
- **`.bak` files are written only when a file is actually replaced**, not on every run.
- **Missing tools warn once, with the fix**: tools routed through the dependency registry (`cli/src/engine-native/deps.ts` — git, jq, curl, npm, npx, …) warn exactly once per run in the uniform `[warn] <tool> not installed — <platform-correct install command>` shape. The claude/codex CLI checks keep their richer contextual warnings.
- **Service seams (SOLID)**: a Logger with injectable sinks (`logger.ts`), a DependencyManager registry (`deps.ts`), and a Platform capability seam (`os.ts` — the single `process.platform` reader) are exposed through Effect `Context.Tag`s + live/test Layers (`cli/src/services.ts`), composed once at `main.ts`.
- Test harness now captures stdout/stderr separately and enforces the channel contract; goldens gained same-HOME replay, verbose-leg, and missing-git cases (21 dry-run + 47 mutation cases).

## 2026-07-08 — docks-kit CLI: typed front-end, tool-scoped flags, toolchain floors (sync.sh removed)

The kit's entry point is now **`./docks-kit`** — an Effect-TS CLI (Bun; effect 3.21.4 + @effect/cli 0.75.2 — v3 stable because @effect/cli has no Effect-v4-beta-compatible release) over the unchanged bash engine. `sync.sh` is **deleted** (clean break); the zero-dependency escape hatch is `bash lib/engine.sh <same args>`. All mutation still lives in `lib/*.sh`; the CLI adds typed flags, an interactive model picker, `--json` outputs, shell completions/wizard, and 9 bundled self-documentation topics (`docks-kit docs`).

**Flag taxonomy (breaking — old flags exit 2 with a rename hint, no compat behavior):**

| Old | New |
|-----|-----|
| `--claude` / `--codex` / `--agents` | positional targets: `docks-kit sync claude codex agents` |
| `--force` | `--reconcile` |
| `--remove-plugins` | `--prune` |
| `--680k` | `--claude-compact-window=<tokens>` (any value: `680k`/`680000`) |
| `--permissive` | `--claude-permissive` |
| `--supabase` / `--n8n` | `--claude-plugin=<name>` (repeatable; unknown names exit 2) |
| `--no-rtk` | `--skip-rtk` |
| (new) | `--claude-model=<m>`, `--codex-model=<m>`, `--yes` |

**New model layer:** `SoT/models.json` (kit-verified catalog) drives validation (fail-fast, pre-mutation; codex charset gate blocks TOML-quote injection), `docks-kit models`, the TTY picker, and the bare-flag helper. `--claude-model=` / `--codex-model=` are deploy-time modifiers (deployed config only; flag-less sync reverts); `docks-kit model <tool> [value]` is the standalone get/set over the same engine functions (`claude::sync_model`, `codex::sync_model`; `default` deletes the deployed key). `codex::_replace_top_level_setting` was extracted from `merge_top_level_settings` (deployed-config output verified byte-identical) and shared with the codex modifier. `claude::sync_680k` → `claude::sync_compact_window`.

**New toolchain layer:** `SoT/toolchain.json` (kind/policy/floor/verified/pinnable) + `lib/toolchain.sh` (present/version/compare/gate/ensure/report). Installs/upgrades above the kit-verified pin prompt on a TTY, `--yes` auto-accepts, non-TTY declines fall back to the pinned verified version when pinnable (RTK supports `RTK_VERSION=vX.Y.Z`, verified upstream). Fixes two standing defects: **effect-solutions never self-upgraded** (now `track` policy, like agent-browser — verified live, unknown→0.5.3), and **`rtk init --global` on a fresh machine clobbered deploy-time modifiers** (rtk now runs FIRST in `claude::sync`, so the settings merge normalizes its rewrite; `claude::_rtk_reassert_hook` and `claude::_warn_rtk_outdated` deleted as superseded). New doctor coverage: `docks-kit toolchain check` / `docks-kit status` (ffplay, bwrap, LSP binaries, claude floor).

**Packaging:** root `package.json` (npm name `docks-kit`, confirmed available) bundles `cli/` + `lib/` + `SoT/` — releases are versioned config snapshots. `cli/build-binaries.sh` compiles five standalone binaries (docs embedded; linux-x64 verified); `.github/workflows/release-cli.yml` (repo's first workflow) attaches them + SHA256SUMS on `cli-v*` tags and npm-publishes when `NPM_TOKEN` exists. `install.sh` = download-then-run global install (Bun bootstrap + `bun add -g docks-kit`). New root `README.md`.

Verified: dry-run step-list parity old-vs-new byte-identical; `bunx tsc --noEmit` clean; model round-trips (set → revert-on-sync → `default` deletes key) on live configs; all toolchain gate branches unit-tested; node_modules self-heal; `bun link` global smoke from outside the repo. Docs/skills/agents swept for the rename (tracked in `docs/plans/active/docks-kit-cli.md`).

## 2026-06-08 — Re-assert SoT plugin enabled-state after install (pass 7)

`claude plugin install` installs at its default `--scope user` and **enables** what it installs — writing `"<id>": true` into `~/.claude/settings.json`. The kit's plugin bootstrap (pass 2, `claude::_plugins_install`) deliberately installs `false`-keyed plugins too ("globally disabled, per-project enable has something to load"), so on a fresh machine the install flipped every `false`-keyed third-party plugin back to **enabled** — clobbering the `false` `claude::sync_settings` had written one step earlier (settings sync is `claude::sync` step 4; plugins step 8). Observed in a Claude-Code-on-the-web sandbox: `n8n-mcp-skills@n8n-mcp-skills` shipped `true` in `~/.claude/settings.json` despite SoT declaring `false`, while `supabase@claude-plugins-official` (built-in marketplace, different install path) correctly stayed `false`. The single plugin that got an actual `claude plugin install` was the only one flipped.

Fix: added a 7th plugin pass, `claude::_plugins_reassert_enabled_state`, that runs **unconditionally** at the end of `claude::sync_plugins` and rewrites `enabledPlugins` so SoT-declared values win (`(.enabledPlugins // {}) * $sot`) while preserving user-only entries — the same SoT-wins invariant `claude::_settings_merge` already enforces, re-applied after the plugin CLI mutated the file. A full second `./sync.sh` would self-heal (pass 2 skips already-installed plugins, so the merge's `false` survives), but single-sync and ephemeral environments never get that second run — pass 7 makes the first run correct and deterministic. Built-in `claude-plugins-official` plugins are unaffected (they don't take the marketplace install path). Verified: the jq filter against the live sandbox settings yields `n8n=false`, `supabase=false`, `docks=true`, output byte-identical to SoT; `bash -n lib/claude.sh` clean. Updated the `plugin-bootstrap-context` skill (six-pass → seven-pass, new constraint + Pass 7 walkthrough, `references/seven-pass-flow.md`) and the `CLAUDE.md` plugin-pass table.

## 2026-06-08 — Drop the rsync dependency (portable cp for hook sync)

`claude::sync_hooks` used `rsync -a`, which isn't coreutils and is absent on minimal images — the Claude-Code-on-the-web **Ubuntu 24.04 sandbox has no `rsync`**, so a remote setup script running `./sync.sh` failed with **exit 127** at that line. Replaced with portable `cp -R "$SRC/." "$DST/"` (additive, same as rsync without `--delete`; the following `chmod +x` re-sets the exec bit), so the kit needs no external tool. Updated the living-doc "rsync has no --delete" mentions to "cp -R never deletes". Validated with `rsync` absent from PATH: hooks deploy + are executable, idempotent, dry-run safe.

Remote note: installing it in a web-env setup script also works (`apt-get install -y rsync` — setup scripts run as root on Ubuntu 24.04 and the Trusted network reaches the Ubuntu mirrors), but this fix removes the need.

## 2026-06-08 — Prune stale kit env vars via the `removed` manifest

Added four env vars the kit no longer sets to `claude::_removed_manifest` `settingsKeys`, so drift from older kit versions is cleaned from the kit-managed `settings.json` on sync: `CLAUDE_CODE_SUBAGENT_MODEL` (kit now uses per-agent frontmatter), `ANTHROPIC_DEFAULT_OPUS_MODEL` (de-pinned), `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` (superseded by `CLAUDE_CODE_AUTO_COMPACT_WINDOW`), `CLAUDE_CODE_DISABLE_1M_CONTEXT` (1M now enabled).

Policy made consistent. Sync prunes these keys from the kit-managed `settings.json`. A deliberate per-checkout override belongs in that checkout's **`.claude/settings.local.json`**. Sync never reads or writes that file, and the kit already uses it for `ANTHROPIC_DEFAULT_OPUS_MODEL`. Updated the manifest comment, the "Pruning stale artifacts" section, and the Troubleshooting `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` bullet, which now names the same checkout-local file.

Validated: nested `env.X` `delpaths` prune (5 keys), with the kit's active `CLAUDE_CODE_EFFORT_LEVEL`, a user custom env var, theme, and permissions all preserved; JSON valid; idempotent.

## 2026-06-08 — Add a `removed` manifest so sync prunes stale kit artifacts

Default sync is additive (the jq merge keeps user-only keys; `rsync` has no `--delete`), so anything the kit *stops* shipping lingered forever on already-synced machines. New mechanism to clean that up:

- **lib/claude.sh**: `claude::_removed_manifest` (declarative) + `claude::sync_removals` (+ `claude::_prune_json_keys` helper), wired into `claude::sync`. Categories: `hooks` (scripts under `~/.claude/hooks/`), `files` (other `~/.claude/` paths), `settingsKeys` (jq `delpaths` from `~/.claude/settings.json`), `claudeJsonKeys` (same for `~/.claude.json`). Idempotent (`rm -f`; `delpaths` ignores absent paths), honors `--dry-run`, bash-3.2-safe. A **narrow, deliberate exception** to "additive by default" — lists only unambiguous kit-owned artifacts, never user-tunable keys.
- **Initial manifest**: the dead `disable-claudeai-connectors.sh` hook (cleans the leftover the previous two commits couldn't, since `rsync` has no `--delete`) + `showTurnDuration` (must not live in `settings.json` — schema warning; sync writes it to `~/.claude.json`).
- **Docs**: CLAUDE.md § "Pruning stale artifacts"; AGENTS.md additive-by-default rule notes the exception. Also fixed a stale `CLAUDE_CODE_AUTO_COMPACT_WINDOW=400000` → `300000` in the Troubleshooting section (drift from the earlier context-rot retune).

Validated: syntax, hook deletion, settings-key prune with non-target keys preserved + JSON still valid, idempotent silent re-run, dry-run no-write, and the `sync.sh --claude --dry-run` wire-in.

## 2026-06-08 — Remove the non-functional claude.ai connector hook

Deleted `SoT/.claude/hooks/disable-claudeai-connectors.sh` and its SessionStart entry in `settings.json`. It patched `disabledMcpServers`, which gates only `.mcp.json`/`claude mcp add` servers — never claude.ai cloud connectors — so it did nothing. The working replacement (`ENABLE_CLAUDEAI_MCP_SERVERS=false` shell export via `claude::sync_connector_env`) shipped in the entry below. CLAUDE.md (Hooks bullet, repo-structure table, Open Concern) updated to past tense.

Note: `sync.sh` rsyncs hooks without `--delete`, so a previously-synced `~/.claude/hooks/disable-claudeai-connectors.sh` lingers harmlessly (now unreferenced) until manually removed; any stale `claude.ai *` names it wrote to `~/.claude.json` `disabledMcpServers` are likewise inert.

## 2026-06-08 — Automate the real claude.ai connector disable (sync.sh)

Deeper research (prompted by "the disables don't work") found the `disable-claudeai-connectors.sh` hook is **non-functional**: it patches `disabledMcpServers`, which gates only `.mcp.json`/`claude mcp add` servers — claude.ai cloud connectors are fetched from the account at startup and consult no local config. The actual fix is `ENABLE_CLAUDEAI_MCP_SERVERS=false` as a **shell** env var (the official method); it's inert only in the settings.json `env` block, which the kit had conflated with "broken".

- **lib/claude.sh**: new `claude::sync_connector_env` (wired into `claude::sync`) idempotently appends `export ENABLE_CLAUDEAI_MCP_SERVERS=false` to the user's shell rc (`~/.zshrc` for zsh, `~/.bashrc` for bash, `~/.profile` otherwise), multi-platform and bash-3.2-safe. Verifies-if-present across common rc files before adding; never clobbers an existing value (set `=true` to keep connectors). Surgical — disables only claude.ai connectors (MCP source no. 5); plugin/project/user servers (supabase, n8n, `.mcp.json`) are untouched. Respects `--dry-run`. Validated: syntax, idempotency, dry-run no-write, non-clobber, and the `sync.sh --claude --dry-run` wire-in.
- **CLAUDE.md**: corrected the Hooks bullet and the Open Concern — the env-var shell export is the working fix; the `disabledMcpServers` hook is documented as non-functional and slated for removal; `--strict-mcp-config` recorded as the all-or-nothing fallback.

Hook deletion (script + SessionStart entry) deferred until the env-var fix is confirmed clearing `/mcp` on a real account.

## 2026-06-08 — Broaden the claude.ai connector blocklist

`disable-claudeai-connectors.sh`: expanded `CONNECTORS` from 4 to 25 common claude.ai connectors — added **Figma** (the one that was still auto-loading because it was missing from the list) plus Atlassian, Box, Canva, ClickUp, Cloudflare, Dropbox, Excalidraw, HubSpot, Intercom, Linear, Microsoft Learn, Notion, PayPal, Sentry, Slack, Socket, Square, Stripe, Vercel, Zapier, on top of the existing Asana/Gmail/Google Calendar/Google Drive.

Why the hook is still the mechanism: claude.ai account connectors OAuth-sync into every Claude Code session and load their tool defs into context even when unused (~100K tokens of bloat per anthropics/claude-code#50062). There is still **no clean global settings.json toggle** — `ENABLE_CLAUDEAI_MCP_SERVERS` is Statsig-gated and inert, `allowAllClaudeAiMcps` is managed-only, and `disabledCloudMcpServers` (seen in some search results) is **not a real key**. Patching per-project `disabledMcpServers` remains the only user-level path that survives auth-sync. Unknown names are harmless no-ops, so the list errs toward off; delete a line to keep a connector. Verified end-to-end (bash -n + jq merge + dedup) against a throwaway HOME.

## 2026-06-08 — Context-rot optimization (Opus 4.8)

Follow-up deep-research pass (parallel research agents + primary Anthropic docs + the Chroma "Context Rot" report) on whether the context/output settings are optimal for Opus 4.8. Both agents converged independently.

### settings.json

- **Compact earlier**: `CLAUDE_CODE_AUTO_COMPACT_WINDOW` 400000 → 300000. The old ~380K autocompact trigger generated the compaction *summary* at a heavily-degraded context and rode to 95% of a 1M window. 300K fires the safety-net (~285K) earlier so the summary is produced while the model is sharper. Context rot is **gradual, not a cliff** (~2% effectiveness loss per 100K; Claude decays slowest of the models Chroma tested), so an even-tighter 250K buys only ~1% less rot than 300K — not worth the extra lossy compactions, especially as Opus 4.8 is tuned for "fewer compactions, better recovery." 1M stays enabled as headroom. (Briefly set to 250000, then revised up to 300000 after curve-shape research showed the rot difference is negligible.)
- **Right-size output reservation**: `CLAUDE_CODE_MAX_OUTPUT_TOKENS` 96000 → 64000. Anthropic's Opus 4.8 effort guide recommends a 64K starting point, and the env-vars doc confirms a higher cap *shrinks the effective input context before auto-compaction*. The earlier 96K bump was justified by "synthesis subagents truncating," but subagents are hard-capped at 32K regardless of this main-thread value — so it never helped them.

### Docs (CLAUDE.md)

- Rewrote the `CLAUDE_CODE_AUTO_COMPACT_WINDOW` and `CLAUDE_CODE_MAX_OUTPUT_TOKENS` rows with the context-rot rationale and sources.
- Updated the "centerpiece strategy" line (250K window, xhigh effort, 1M-as-headroom framing; also fixed a stale "max effort" → "xhigh").

### Validated, kept as-is

- `CLAUDE_CODE_EFFORT_LEVEL=xhigh` — exactly Anthropic's recommended default for Opus 4.8 agentic coding (`max` risks overthinking).
- 1M context enabled — rot tracks tokens *used*, not window size; disabling it would only force more lossy compactions.
- `minimumVersion`, the `xargs` dedup, and the `PostToolUseFailure` hook event all re-verified correct.

Primary sources: Anthropic Context windows / Compaction / Effort / What's-new-4.8 docs; Chroma "Context Rot" (2025); NoLiMa; Lost in the Middle.

## 2026-06-08 — Opus 4.8 settings refresh

Audit of `SoT/.claude/` against the current Claude Code settings schema and Opus 4.8 behavior.

### settings.json

- **Version floor**: added `minimumVersion: "2.1.166"` — floors auto-updates and `claude update` so every synced machine carries the features the kit relies on (Opus 4.8 needs 2.1.154, `skillListingBudgetFraction` needs 2.1.129) plus the latest auto-mode/classifier hardening.
- **Permissions dedup**: removed the inert `Bash(xargs *)` from `permissions.allow` — it was already in `permissions.ask`, and precedence (deny > ask > allow) made the `allow` copy dead. Zero behavior change; xargs still routes through `ask`.

### Docs (CLAUDE.md)

- Corrected the `CLAUDE_CODE_MAX_OUTPUT_TOKENS` row: documented `64000` → actual `96000` (Opus 4.8's real output ceiling is 128K).
- Added env-table coverage for `CLAUDE_CODE_FORK_SUBAGENT` and a top-level-keys row for `minimumVersion`.
- Documented `autoMode.environment` in that checkout's `.claude/settings.local.json`, which reduces auto-mode false positives for one checkout.
- Recorded the deliberate **no-`fallbackModel`** decision (stay Opus-only; avoid mid-session prompt-cache cold-start).

### Considered, not adopted

- **`fallbackModel`** (v2.1.166): rejected — a mid-session Opus→Sonnet switch cold-starts the per-model prompt cache; the kit prefers a retried turn over a silent model swap.
- **`skillOverrides`** (v2.1.129): does not affect plugin skills (where the kit's effect-kit/docks duplication lives) and is buggy upstream (anthropics/claude-code#50631, #54996).
- **`attribution`**: the kit intentionally keeps the model-versioned `Co-Authored-By` trailer.

## Superseded snapshot (Opus 4.6 era) — Token-efficient configuration overhaul

> Historical record. Entries below predate the current kit: `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=45` is now `CLAUDE_CODE_AUTO_COMPACT_WINDOW=400000`, effort is `xhigh` (not `high`), `CLAUDE_CODE_SUBAGENT_MODEL` is no longer set, and the command/score scripts have moved to the `docks` plugin.

Re-evaluation of the entire kit for token efficiency while preserving multi-agent pipeline quality.

### settings.json

- **Enable 1M context**: removed `CLAUDE_CODE_DISABLE_1M_CONTEXT=1`. 1M is now active by default on Max/Team/Enterprise plans for Opus 4.6.
- **Early auto-compact**: added `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=45`. Compacts at ~450K tokens on a 1M window, well before the ~400K context-rot threshold.
- **Effort level aligned**: `CLAUDE_CODE_EFFORT_LEVEL` changed from `max` to `high`. Saves significant tokens without sacrificing reasoning quality. Matches the top-level `effortLevel: "high"` setting.
- **Subagent model fully qualified**: `CLAUDE_CODE_SUBAGENT_MODEL` changed from `"sonnet"` to `"claude-sonnet-4-6"` to avoid alias-resolution risk.
- **Removed `showTurnDuration`** from settings.json (belongs in `~/.claude.json`, caused schema validation warnings). `sync.sh` writes it to the correct location.
- **SubagentStop hook**: now allows "no issues found" and mode-selection responses through the file:line quality gate.
- **SessionStart hook**: injects active config (context window, auto-compact %, effort level, thinking budget, subagent model) for visibility at session open.

### Commands (all 9)

- Stripped all inert `model="opus"` XML annotations from `<task>` blocks. These were text-only and had no programmatic effect on subagent routing — `CLAUDE_CODE_SUBAGENT_MODEL` is the actual control.
- Updated Model Tiering note in every command: all subagents use sonnet; orchestrator runs on Opus.
- Added `WebFetch`, `WebSearch` to Allowed Tools of `review.md`, `solid.md`, `test.md`, `fix.md`, `human-docs.md`, `docs.md`, `team.md`, `refactor.md`, and `security.md` (commands that instruct context7/WebFetch research).
- Added `Bash(rtk:*)` to every command's Allowed Tools and "Use ONLY" lines (the RTK PreToolUse hook rewrites bash commands to `rtk <cmd>`).
- `security.md`: removed dangling "offer to help fix specific issues" — command is read-only by design; users should run `/fix` for remediation.

### Scripts

- `sync.sh` **new**: auto-detecting portable sync entrypoint. Merges `settings.json` with explicit array concat+unique for permissions, writes `showTurnDuration` to `~/.claude.json`, and bootstraps RTK if missing. Flags: `--dry-run`, `--no-rtk`, `--force`.
- `guard-commands.sh`: auto-detects script dir (no hardcoded `/home/docks/...` path). Added: Phase Transition Protocol required for commands with 3+ phases; WebFetch required if research is instructed.
- `score-commands.sh`: auto-detects script dir. Flipped `model="opus"` reward → penalty (2pts if absent). Added WebFetch/Allowed-Tools consistency check.
- `statusline.sh`: fixed misleading `Xk/200k` header comment to `Xk/Xk` (runtime already computed dynamically).
- `fetch-usage.sh`: added numeric-range (0-100) validation before writing cache to prevent silent garbage writes on API schema changes.

### Repo hygiene

- `.gitignore` expanded (macOS junk, editor temp files, `node_modules`, `settings.json.bak`).
- `CHANGELOG.md` added (this file).
- `.github/workflows/validate.yml` added — runs guard + score on every push and PR.
- Root `CLAUDE.md` extended with Environment Variables reference, Troubleshooting, and `sync.sh` usage.
