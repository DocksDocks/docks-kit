# Practices for every plan run

These practices apply to every plan run: a `plan-manager` run and a `yolo` run.
The contract (`plan-contract.md`) states what a record holds and what must
happen. This reference states how to do the work. A grant in the contract's
Delegated decisions answers some questions in these practices. A `yolo` run
holds that grant. Each practice names the question that the grant answers.

## Contents

- [Safety rules](#safety-rules)
- [Research order](#research-order)
- [Split by area](#split-by-area)
- [Decisions and corrections](#decisions-and-corrections)
- [Engineering standards](#engineering-standards)
- [Red baseline](#red-baseline)
- [Test rows](#test-rows)
- [Text rows](#text-rows)
- [Commits](#commits)
- [Checks that fail outside the goal](#checks-that-fail-outside-the-goal)
- [Delegated work](#delegated-work)
- [Self-review in code review](#self-review-in-code-review)
- [Work during a round](#work-during-a-round)
- [Plan repairs](#plan-repairs)
- [Redesign order](#redesign-order)
- [Run summary](#run-summary)
- [Recover after compaction](#recover-after-compaction)

## Safety rules

- Do not force-push or rewrite history.
- Do not skip or turn off a repository hook.
- Do not stash, move, commit, or delete work that the user made.
- Do not merge without a fresh `Merge now` answer. Only an ultra-yolo run
  merges without it, when every gate of Merge without the question
  (`skill://ultra-yolo/references/runs.md`) holds.
- Before each issue, comment, commit, or pull request write, remove secrets,
  tokens, credentials, private hostnames, environment values, and absolute
  machine paths. Name a secret by its variable name, not its value. The
  repository can be public, so treat every published word as public.

## Research order

Answer each open question in this order. Stop at the first step that settles it.

1. Codebase: read callers, tests, configuration, and local instructions. Use
   language server references before you change an exported symbol.
2. Web: read official documentation, release notes, specifications, or
   upstream issues for the version pinned in the repository, such as
   `package.json`, a toolchain manifest, lockfiles, or CI workflows. Fall back
   to current official documentation only when the repository pins no version.
   Do this for every claim about a library, framework, API, tool, standard, or
   version. Record each URL.
3. Experiment: when sources disagree or say nothing, test the behavior in the
   scratch directory `$(git rev-parse --git-path docks-review)/plan-<n>/`.
   Record the command and its output. Write the scratch expression, not its
   absolute path.

When the work changes a format, a location, a key, a default, or a rule text,
or moves text from one file to another, list each reader of the old form before
you edit: scripts, tests, fixtures, stored records, text that states the rule
again, and the tools or agents that load the text. For each reader, record what
it does with the new form. Record also what it does when a record, a snapshot,
or a diff from before the change meets the new form. Update each reader that
fails, in the same pull request.

Read the instruction files that apply to each path in the Files cells:
`AGENTS.md`, `CLAUDE.md`, and `CONTRIBUTING.md` in that folder and its parent
folders. Add one Acceptance row for each check that they require for the change.
Each test that an Acceptance row names meets the test-purpose rule of the
`tests` skill (`references/test-purpose.md`).

When the plan has an Acceptance row that drives a surface end to end (the
contract's Steps, acceptance, and effects), run
`docks-kit agent-docs verify-skill detect` from the
repository root. The `references/verify-skill-template.md` of the installed
`plan-workspace` skill describes
the lines. Record the output in Research.
A flow of the project `verify` skill is the preferred way to run such a row,
because the next plan can reuse it. A plan step can run the Create or
re-verify section of that reference. Such a step creates the skill, verifies
it again, or adds a flow. Ask whether the plan adds such a step when the skill
is missing, is not verified, or has no flow for a row. A grant answers this
question (the contract's Delegated decisions). Some facts only the user holds,
such as a start command or a test account. When the run cannot ask for such a
fact, add no such step, and record why. A row that runs the surface directly
is still proof. Do not keep an end-to-end check only in the review scratch
directory. Put its command in the Acceptance row. Keep each script that the
command runs in the repository: in a flow of the skill, or in a file that a
step of the plan adds.

## Split by area

An area of a plan is a group of its requirements, such as its Goal outcomes or
the IDs of its finding inventory, with the steps that carry them out and the
Acceptance rows that prove them. Leave out the landing work that each landing
pull request repeats: the version bump and its changelog entry, the files that a
step regenerates, and the checks that the repository instructions require for
every change. Two areas are independent when no file changes for both and no
Acceptance row proves both. When a step of one area needs the output of another,
that other area lands first: its child row comes first, and the Depends cell of
the consuming child row names it. Areas that need each other's output are one
area.

At drafting, independent areas become one parent with one child per area, as the
contract's Record and mode says.

After a round without a pass from round 3, before the repairs of that round
(item 4 of the contract's review loop) and before work starts, split only a
child of an existing parent `<p>`, and only when every existing Depends cell of
`<p>` stays correct after the scope moves, so no existing child depends on an
area that moves. Before the first `new --parent <p>` and before any edit of a
row of `<p>`, run the filing check of the contract's Follow-up issues on `<p>`;
when it stops, stop. Create and link each sibling with `new --parent <p>`,
under the contract's rules for a new child, its grant event included (Authority
events); `new` adds no row, so append the sibling's Steps row to `<p>` with a
separate `edit`. The split changes the scope, so without a grant ask
the user first (item 5 of the contract's review loop). Move the Goal outcomes,
Steps rows, Acceptance rows, Research, decisions, and open findings of each
moved area, with the history of its returning classes (approaches, evidence, and
returns), and give each plan only the landing work that the repository
instructions require for its files, such as regeneration, the required checks,
and a version and changelog entry where those instructions ask for one. For
each open finding that moves, write one line `Transferred: <finding> to
#<sibling>` for each sibling that receives a part of it, in the `Transferred`
list of the manager response. Each line names the finding by its original round
and lists only the locators that move to that sibling, and that sibling records
them with their history. Each locator of the finding has one owner: the one
sibling whose line lists it, or the child when it stays. The child reproduces
each locator that stays in the same round and gives it its `Repaired` line, its
`Rejected` line, or both when a redesign fixes one part and rejects another
(item 4 of the contract's review loop). A transfer closes no finding:
before the first plan review of the sibling, reproduce each finding that it
received, then repair it in the plan of the sibling or reject it with evidence,
and record that result with the finding. The work of the sibling starts only
when each transferred finding has its repair or its rejection. The next round of
the child is a full plan review of the changed plan, not a `delta` round, and
each new sibling gets its own plan review. When `<p>` passed plan review before
the split, review the amended parent again before any work that depends on the
split starts, unless the edit falls under the parent exemption of the contract's
edits after a plan pass: only `local` child rows added, and Goal, Acceptance,
and Do not touch unchanged. Otherwise, such as when an existing child depends on
an area that would move, and for a plan without a parent, do not split: record a
split proposal, with the areas and the reason, in the manager response, and
continue the current plan. Do the same when the user does not approve the split.

A plan review can show independent areas in any round. When they cannot split,
because the round is before round 3 or for a reason above, record the split
proposal in the manager response to the round that shows them, as soon as it
shows them, and continue the current plan. A proposal moves no scope and
changes no other plan; only a split as above, or the user, moves an area.

Example (hypothetical): a child of a parent holds a date parser (`parse.ts`, row
`parse_test`) and a log rotation (`rotate.ts`, row `rotate_test`), with no
shared file or row outside the landing work, and no other row of the parent
depends on it. Round 3 ends without a pass, and all of its findings are about
the rotation, as in round 2. The child keeps the parser, which passes and lands,
and a new sibling, appended to the parent, takes the rotation with its review
history.

## Decisions and corrections

Record each decision in Research: the decision, its evidence, and the rejected
options. A repository fact needs no web source. Every other claim needs one.
Record the tool facts and the threat-model line that the contract's Record and
mode asks for.

When the request has a flaw, record a request correction under
`### Request corrections` in Research. A flaw is a wrong premise, a conflict
with the repository, a security risk, or a weak practice. Use this line:

```text
Asked: <what the request said>. Did: <what the run does>. Reason: <evidence>.
```

A decision that only the user can make goes through Open questions and `ask`,
as plan-manager phase 4 says. When a grant is in force (the contract's
Delegated decisions), decide each question that the grant answers, and record
it with a full deliberation record. Ask only the questions that the grant does
not answer.

### Deliberation record

Think each decision through before you act on it, and write the result down.
Write the record before you act on the choice. A full record has these parts:

1. Question: the decision to make.
2. Options: at least two real options. Include "keep the current state" when
   it applies.
3. Evidence for each option: code, official documentation with its URL, or an
   experiment with its command and output.
4. Failure modes and second-order effects of each option.
5. Reversibility and cost.
6. Durability test: the option fixes the root cause, keeps clean architecture
   and layer boundaries, defines one owner with bounds and an explicit
   invalidation or staleness contract when caching applies, moves every caller,
   and leaves no shim, alias, or temporary workaround.
7. Pre-mortem: assume that the choice failed after six months. Name the most
   likely cause and the guard against it.
8. Choice: the chosen option, and each rejected option with its reason.

Choose the depth of the record:

- One line, with the choice, the reason, and the rejected option: a cheap,
  reversible, local choice.
- The full record: a choice that is hard to reverse, such as a public contract,
  published text, data, a dependency, a new convention, or a non-local effect;
  a choice that the user would otherwise own; each delegated decision; and each
  `Redesigned` entry.

Put the record in Research decisions, in the `Redesigned` entry of a manager
response, or, for a wrong spec test (Red baseline item 4), in a Verification
Results entry. The run summary lists each delegated decision with the locator
of its record. Write each part as short bullets. A long record pushes the body
toward the split advice of the contract's Normalization, advice, and refusals.

A full record:

```text
- Question: how the `--since` option parses a date.
  - Options: (a) keep `Date.parse`; (b) the strict ISO 8601 parser that three
    other commands use; (c) a new date library.
  - Evidence: (a) accepts formats that each engine defines
    (<https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Date/parse>);
    the scratch run `node -e "console.log(Date.parse('2026-1-2'))"` printed a
    local-time value. (b) the parser and its tests exist. (c) adds a dependency.
  - Failure modes: (a) a date shifts by the time zone of the machine. (b) a
    user who typed `2026-1-2` gets an error. (c) a supply-chain risk and an
    upgrade cost.
  - Reversibility: (b) and (c) change the accepted input, a public contract.
  - Durability: (b) moves the last caller to the shared parser and removes the
    second path.
  - Pre-mortem: (b) failed because users pass dates without zero padding.
    Guard: the error names the expected form `YYYY-MM-DD`.
  - Choice: (b). Rejected: (a), because of the time-zone shift; (c), because
    (b) covers every form that the commands accept.
```

A one-line record:

```text
Choice: name the flag `--since`, as the other commands do. Rejected: `--from`, because no command uses it.
```

## Engineering standards

Load each matching docks skill when the runtime has it. A runtime can show it as
`docks-kit-omp:<name>` or as `<name>`. Read each matching skill during Research, before
you write Steps. Under `### Engineering standards` in Research, record which
skill each step applies. When a standard defines completion, put it in that
step's `Done when`. Apply each step's skills again while you implement that
step. Run the self-review before code review round 1, as Self-review in code
review says.

Apply `code-clarity` to every step that changes code, tests, comments, or error
messages, together with the other matching skills. Record it for each such
step, and check its rules again in the self-review. When the docks skills are not
installed, the rules at the end of this section replace the docks skills,
`code-clarity` included.

| Work in a step | docks skill |
|---|---|
| New behavior specified by inputs and outputs | `tests`. The Red baseline below sets the order. |
| Tests for code that already exists | `tests` (`references/backfill.md`) |
| A bug, regression, or review finding | `fix-workflow` |
| Architecture, layering, module, class, or service boundaries | `solid` |
| Cross-layer impact, blast radius, or architectural framing | `zoom-out` |
| Every change to code, tests, comments, or error messages | `code-clarity` |
| Identifier types, input parsing, tagged unions | `type-safety-discipline` |
| A linter or type-checker error | `lint-no-suppressions` |
| Lint rules or repeated literal values | `code-guardrails` |
| Dependency upgrades or advisories | `dep-vuln-workflow` |
| Commits | `commit-discipline` |
| React components | `react-component-patterns` |
| Colors, tokens, and themes | `design-tokenization` |
| Keyboard, focus, and ARIA | `accessibility` |
| Visual polish and motion | `make-interfaces-feel-better` |
| Self-review before code review round 1 | `code-review` |

- Under an active grant (the contract's Delegated decisions), a full
  deliberation record replaces a companion skill's user ask for design
  tradeoffs, fix tiers, local reproduction proofs (such as in `fix-workflow`),
  or prerequisite refactors.
- In code that a step adds or moves, keep domain logic, application
  orchestration, and IO or infrastructure adapters separated along the
  repository's existing layering; apply `solid` before introducing a new layer
  or adapter.
- Add a cache only at an explicit architectural boundary with one owner, a
  bounded size or expiry, and a clear invalidation or staleness contract; fix
  redundant work or query shape before adding a cache.
- When a durable change needs a prerequisite refactor, schedule the refactor
  before dependent implementation: put it first in Steps before work starts;
  after work starts, append a planned step or extend an unfinished step
  without changing frozen fields (the contract's Repairs item 4), rather than
  bolting a workaround onto a broken boundary.

Do not start `security` or `refactor`. Each one opens
its own plan. Put that work into the Steps of this plan.

When the docks skills are not installed, apply these rules:

- Write a test only for behavior that a consumer sees: results, boundaries,
  errors, and transitions.
- Do not test wiring, copies, forwarding, mock echoes, or source text. Put a
  second case of the same path into the data provider of its test.
- Fix each lint or type error. Do not add a suppression comment.
- Reuse the pattern that the repository has. Do not add a second convention.
- Leave no dead code, compatibility alias, or shim.
- Name things with domain words. Write comments that give the reason, not the
  mechanics. Make each error name the failed operation, its subject, and the
  recovery.
- Keep domain logic separate from application orchestration and IO or
  infrastructure adapters. Fix redundant work before caching, and place any
  cache at an explicit boundary with one owner, bounded size or expiry, and a
  clear invalidation or staleness contract.

## Red baseline

The main context owns the red baseline of each step that adds new behavior
specified by inputs and outputs (the first `tests` row above), also when the docks skills
are not installed. A subagent can write the spec tests.

1. Write the spec tests before the production code of the step. Each spec test
   meets the test-purpose rule of the `tests` skill
   (`references/test-purpose.md`): name the defect that it catches, and add a
   case of a tested behavior as a row of that test's data provider.
2. Run them. Each new test must fail because the behavior is missing: on an
   assertion, or on an export or symbol that this step adds. A failure from any
   other import, setup, or syntax error is not a red baseline. Do not add an
   empty stub to change a missing export into an assertion failure.
3. Stage the spec tests with `git add`. Add this line to Verification Results:
   `Red baseline, step <id>: <command>: <k> failed, <m> passed`. When a missing
   export stops a test file, write `<file> failed: missing <symbol>` instead of
   the counts for that file.
4. Keep the staged spec tests unchanged while you write production code:
   `git diff -- <spec files>` prints nothing. When a spec test is wrong, stop
   and ask the user, as the `tests` skill also says. Record the answer and the
   reason in Verification Results, fix the test, and run the baseline again.
   When a grant is in force (the contract's Delegated decisions), do not
   ask: write the full deliberation record in a Verification Results entry,
   fix the test, run the baseline again, and list the decision under
   Delegated decisions in the run summary. That record replaces the user
   escalation that the `tests` skill asks for.
5. A review fix that changes a spec assertion follows item 4. Run the changed
   test against the code before the fix. It must fail on the changed assertion.
   Add this line to Verification Results:
   `Red baseline, step <id>, review round <r>: <command>: <k> failed, <m> passed`.

## Test rows

A test row is an Acceptance row that runs selected tests to prove a named
outcome. It names each test that proves the outcome by its file and its full
name, and it does not assert the total count of tests, so a test that a repair
adds to the same file leaves the row as it is. A row that runs a gate that the
repository instructions require for every change, such as the full check
command, is not a test row: it proves the gate by its exit status and the result
line that the plan names.

A test row passes only when all of these hold, with any test runner:

- A fresh run of the project's own locked runner exits 0, and the configuration
  of that run lets a run-level error, such as an unhandled error, fail it.
- The report file of that run holds exactly one machine-readable report, such as
  one JSON object or one JUnit XML document, so an empty file fails.
- The report shows no failed test and no failed suite.
- Each named test appears exactly once in the report under its file, and passed.
  A skipped, todo, missing, or repeated test fails the row.

Write the report into a new private folder that the row creates for each run and
removes when it exits, so that a run that writes no report fails the row, and an
older report or a concurrent run of the same row never passes it. Keep `|` out
of the command, so that it stays one cell of the Acceptance table and a command
that reads the cell gets it whole.

The Vitest example below holds under these preconditions, which the plan
reviewer checks in the configuration: the run executes the tests (no report
merge or replay), and the configuration sets its error policy and its project
selection as fixed values that depend on no condition, such as an environment
variable, a process argument, the terminal state, or another runtime input. It
runs in its own subshell, so that its exports and its `EXIT` trap end with the
row and do not change the caller's shell. It exports `VITEST`, `TEST`,
`NODE_ENV`, and `FORCE_COLOR` once, for its configuration check and its run. It
writes the report into a new private folder from `docks-kit scratch new` and
removes that folder when the subshell exits. It runs `node_modules/.bin/vitest`
and refuses when it is absent, because a package runner such as `bun x` can pick
a cached or global copy. Its check refuses `dangerouslyIgnoreUnhandledErrors`,
`onUnhandledError`, `mergeReports`, a blob reporter, browser mode, and a run
that does not resolve to exactly one project; a project name must match
`[A-Za-z0-9._-]+` and name exactly one project. It reads the report only when
`jq --slurp` finds exactly one JSON object, because jq 1.6 exits 0 on empty
input. The JSON report names a test file by its absolute path and a test by its
`describe` titles and its own title, joined by spaces.

Example row for two tests of `test/parse.test.ts`, run from the project root
with the configuration file `vitest.config.ts`, which has one project. It prints
`vitest exit 0` and `named tests passed: 2`, and exits 0:

```sh
( export VITEST=true TEST=true NODE_ENV="${NODE_ENV:-test}" FORCE_COLOR=0 && t=$(docks-kit scratch new test-row) && trap 'docks-kit scratch remove "$t" > /dev/null' EXIT && j="$t/report.json" && if test -x node_modules/.bin/vitest; then :; else echo 'refused: no node_modules/.bin/vitest; install the locked dependencies'; false; fi && node --input-type=module -e 'const { createVitest } = await import("vitest/node"); const [config, name] = process.argv.slice(1); const any = (...xs) => xs.some(Boolean); const v = await createVitest("test", { config, watch: false }); const c = v.config; const names = v.projects.map((p) => p.name); const bad = []; if (any(c.dangerouslyIgnoreUnhandledErrors, c.onUnhandledError)) bad.push("an option that ignores unhandled errors"); if (any(c.mergeReports, ...(c.reporters ?? []).map((r) => [r].flat()[0] === "blob"))) bad.push("report replay"); if (any(c.browser?.enabled, c.browser?.instances?.length, ...v.projects.map((p) => p.config.browser?.enabled))) bad.push("browser mode"); if (name ? any(!/^[A-Za-z0-9._-]+$/.test(name), names.filter((n) => n.toLowerCase() === name.toLowerCase()).length !== 1, !names.includes(name)) : names.length !== 1) bad.push("no single project " + JSON.stringify(name) + " in " + JSON.stringify(names)); await v.close(); if (bad.length) { console.log("refused: " + config + ": " + bad.join(", ")); process.exit(1); }' vitest.config.ts '' && { node_modules/.bin/vitest run --config vitest.config.ts test/parse.test.ts --reporter=json --outputFile="$j" > /dev/null; s=$?; echo "vitest exit $s"; } && if jq --slurp --exit-status 'map(type) == ["object"]' < "$j" > /dev/null; then :; else echo 'refused: the report is not one JSON object'; false; fi && jq --raw-output --exit-status --arg root "$(pwd -P)" --args 'def n: reduce $ARGS.positional[] as $x (0; . + 1); def statuses($doc; $f; $t): reduce $doc.testResults[] as $r ([]; if $r.name == $root + "/" + $f then reduce $r.assertionResults[] as $a (.; if $a.fullName == $t then . + [$a.status] else . end) else . end); def bad($doc): reduce range(0; n; 2) as $i ([]; if statuses($doc; $ARGS.positional[$i]; $ARGS.positional[$i + 1]) == ["passed"] then . else . + [$ARGS.positional[$i + 1]] end); if .success and .numFailedTests == 0 and .numFailedTestSuites == 0 and n > 0 and bad(.) == [] then "named tests passed: \(n / 2)" else "failed tests: \(.numFailedTests), failed suites: \(.numFailedTestSuites), named tests not passed once: \(bad(.))", false end' test/parse.test.ts 'parse reads a date' test/parse.test.ts 'parse refuses an empty date' < "$j" && test "$s" = 0 )
```

## Text rows

A text row is an Acceptance row that proves that a changed text, such as a
skill, an agent, or a changelog, holds a changed rule. Check only the text
that a behavior depends on: a command, a flag, a field, a marker, a number, or
a line that a reader parses. Read the whole file as one line: change each
carriage return, line feed, and tab to a space, then join runs of spaces, so
that a new line wrap or a CRLF line ending does not fail the row. Do not
select a Markdown section: a heading in a fenced example or a nested `BAD`
subsection moves the boundary of the section.

Count the occurrences of each phrase in the file, and compare the exact list
of counts. A presence check expects the count after the change, and an
absence check expects 0. Each phrase holds the words that decide the
behavior, such as a mode name, a number, a condition, or a destination, so
that a swapped mode or a dropped condition changes a count. The row as a
whole fails on the file before the change: the count of each changed phrase
differs there, and a guard against a removed wording can count 0 on both.
When an example, a historical section, or another rule also holds the
phrase, its occurrences are part of the expected count. A count detects an
added or a removed phrase, not a moved one: code review checks that each
counted phrase states the rule where it stands. Counts do not prove the
meaning: an edit in place can reverse a rule and keep each count, so code
review checks the meaning of each changed rule. A count that the tool could
not make fails the row: the list differs, or `set -e` stops the shell. Check
that the row read the file, because every absence check passes on a text
that it could not read.

Do not pin a whole paragraph by its SHA-256 digest: each word that a repair
changes then needs a new digest, an Acceptance edit, and a plan-review round.
Pin exact bytes only when a program reads those exact bytes, and pin only
those bytes. Code review checks the rest of the changed text.

Example row for two new phrases and one removed phrase of `docs/rules.md`,
where a `BAD` example also holds the second phrase once. It needs bash for its
here-strings, runs as written under `set -e`, prints `1 2 0`, and exits 0:

```bash
f=docs/rules.md; if test -s "$f" && t=$(tr '\r\n\t' '   ' < "$f"); then t=$(tr -s ' ' <<<"$t"); o=''; for p in 'first new phrase' 'second new phrase' 'removed phrase'; do o="$o $(P=$p awk '{ p = ENVIRON["P"]; n = 0; s = $0; while (p != "" && (i = index(s, p)) > 0) { n++; s = substr(s, i + length(p)) } print n }' <<<"$t")"; done; o=${o# }; else o="unreadable $f"; fi; echo "$o"; test "$o" = '1 2 0'
```

## Commits

1. Commit each step on the linked branch when its proof passes, as
   `commit-discipline` says when the runtime has it. Each commit must pass the
   focused tests, the type check, and the lint for its files. When a commit
   hook fails, follow the contract's Repository hooks.
2. When you split finished work into commits, check each commit in a temporary
   worktree: `git worktree add --detach <path> <sha>`, run the checks, then
   `git worktree remove -- <path>` and `git worktree prune`. `<path>` is the
   literal absolute path
   `<data>/agent-worktrees/<repository-name>/check-<short-sha>`, with
   `<data>` as item 4 of the Worktree steps of the contract's Linked branch
   defines it.
   Do not put it under `/tmp` or inside `.git`.
3. Commit the candidate before each code-review round, as the contract's
   Code-review rounds says. Leave no staged, unstaged, or untracked change of
   the candidate.
4. Add each review fix as a new commit. Do not amend, squash, or rebase.
5. The reviewed head is `HEAD` after the last passing code-review round.

## Checks that fail outside the goal

When a required check fails on files that the plan does not change:

1. Check the default branch name as plan-manager phase 6 says, then run
   `git fetch origin -- "+refs/heads/<default>:refs/remotes/origin/<default>"`
   and `git rev-parse --verify "refs/remotes/origin/<default>"`. When the fetch
   or `git rev-parse --verify` fails, stop and classify nothing. Then run the
   same check on `refs/remotes/origin/<default>` in a temporary worktree, as
   Commits item 2 says.
2. When it fails the same way there, it is a baseline failure. Record the
   command, the failing files, and the default-branch result in Verification
   Results. Do not fix it unless the Goal covers it.
3. When it passes there, this change causes the failure. Fix it in this plan.

A repository hook that fails, such as a pre-push hook, is a required check too.
Follow the contract's Repository hooks for it.

## Delegated work

Follow this practice for each subagent that the run dispatches, in every phase.

1. Give each subagent the absolute path of the plan worktree. Require an
   absolute path in each read and edit, and `cd <worktree> &&` at the start of
   each shell command, so that redirects and later commands also run there.
   `git -C <worktree>` moves git only, not a redirect. Require a report of the
   absolute path of each file that the subagent changed. Before the plan
   worktree exists, as in plan review or in a plan-only run, the session
   checkout is the working folder: use the absolute path of the session
   checkout in this item. From the creation of the plan worktree on, use the
   worktree.
2. Items 3 to 8 apply only when the plan worktree exists and the session
   checkout and the plan worktree are different folders, as the contract's
   Linked branch says. When the session checkout holds the plan branch, plan
   work changes it by design.
3. Before a dispatch, or before a group of dispatches that run at the same
   time, write the listing of the session checkout. Use one `<label>` per
   group. `<checkout>` is the absolute path of the session checkout. The
   command `docks-kit plan checkout-state <checkout>` prints one
   line per tracked or untracked path with the raw state on disk, so a dirty
   checkout or a filter does not hide a change. It does not list ignored files.

   ```sh
   checkout='<checkout>'
   dir=$(git -C "$checkout" rev-parse --path-format=absolute --git-path docks-review) &&
     mkdir -p -m 0700 "$dir" &&
     state="$dir/checkout-state-<n>-<label>" &&
     { docks-kit plan checkout-state "$checkout" > "$state.txt.part" &&
       mv "$state.txt.part" "$state.txt" ||
       { rm -f "$state.txt.part"; false; }; }
   ```

   The listing gets its name only when the command exits with status 0. When a
   setup command or `docks-kit plan checkout-state` fails, the block removes the
   `.part` file, writes no listing, and exits with a status other than 0; follow
   item 8. A shell that does not keep variables between commands needs
   `checkout`, `dir`, and `state` again, with the same values, before each
   later block.
4. After each agent of the group returns, write the listing again and compare
   it with the first listing of the group. Each changed line names a path that
   changed during the group. The user can edit the checkout at the same time,
   so a change is a signal to inspect, not proof. Also check each path that the
   subagent reported: a path outside the worktree is a stray edit, also when
   the listing did not change. The block writes the new listing to its own
   `.part` file, gives it the name `checkout-state-<n>-<label>.now` only when
   the command exits with status 0, and compares the two files byte for byte.
   An empty listing stays empty, so two equal listings give no diff.

   ```sh
   if docks-kit plan checkout-state "$checkout" > "$state.now.part" &&
     mv "$state.now.part" "$state.now"; then
     diff "$state.txt" "$state.now"
   else
     rm -f "$state.now.part"
     false
   fi
   ```

   Status 0 means no change, and status 1 with diff lines means a change. When
   the command or `mv` fails, the block removes the `.part` file, runs no
   `diff`, and exits with status 1; follow item 8. Status 2 means that `diff`
   could not read a file; also follow item 8. After you report the changes as
   item 6 says, remove the `.now` file with `rm -f "$state.now"`.

5. Undo nothing in the session checkout: no edit tool, no `git restore`, no
   shell redirect from `HEAD`, and no trash. Redo in the worktree, with
   absolute paths, each reported change that the subagent made outside the
   worktree and that the worktree still lacks.
6. Report each changed path to the user in the first report after the group,
   and in the run summary under Kept resources, with the subagent that reported
   it, if any. The user decides what to do with it.
7. Keep each listing until Teardown. In Teardown, for each complete listing,
   `checkout-state-<n>-*.txt`, set `state` to its path without `.txt`, compare
   it again as item 4 says, and report each new path as item 6 says. Ignore
   each `.part` file and each `.now` file: they are not baselines. Then remove
   this plan's listing, `.part`, and `.now` files, `checkout-state-<n>-*`, and
   no other file.
8. When a block of item 3 or 4 fails before `diff` runs, or `diff` exits with
   status 2, the check has no result. Undo nothing, check each reported path as
   item 4 says, and report the failure and each change that this leaves under
   Kept resources.

## Self-review in code review

Run the self-review before code review round 1. Commit the candidate, then
review your own candidate diff as one self-review per lens of the code-review
panel: `correctness`, `spec-and-tests`, and `text-and-safety`. Run the three at
the same time, or one after another when the runtime cannot. Give each one the
full candidate diff and its lens scope from the `code-reviewer` skill of this
plugin.

The manager supplies the check results for the exact candidate. Each lens
reviews read-only and runs no project checks.

- With the docks skills installed, run each self-review with the docks `code-review`
  skill, and apply `code-clarity` in each.
- Without the docks skills, apply the lens reference of this plugin's `code-reviewer`
  skill in each self-review: `correctness.md`, `spec-and-tests.md`, and
  `text-and-safety.md` in `skill://code-reviewer/references/`. Apply the rules at
  the end of Engineering standards in each.

Reproduce each finding before you fix it. Fix each
reproduced finding, with `fix-workflow` when the runtime has it, reject a wrong
one with evidence, and commit the fixes.

Then post one issue comment whose first line is `Self-review`, with one
section per lens. List each finding with the commit that fixes it or the
evidence that rejects it, and write `No findings.` for a lens that finds
nothing. The helper does not read that comment as a review, so it is not a
round. The self-review does not replace round 1. A fix that adds no decision
follows the contract's Repairs item 4, with this comment as its record in
place of a manager response.
Then continue at phase 6, which builds and dispatches round 1.

## Work during a round

While any review round runs, do the work that does not depend on its verdict,
such as the acceptance records and the run summary draft.

## Plan repairs

Repair a plan finding with the smallest plan that meets the stated requirement.
For each finding, take the first option that meets it:

1. Remove the claim, the row, or the step that the finding names, when no
   stated requirement needs it.
2. Narrow it to what the stated requirement needs.
3. Correct it in place.
4. Only then add a guard, a row, a step, or a Research fact.

Do not drop or weaken a requirement, layer boundary, cache invalidation
invariant, or prerequisite refactor that the goal needs just to quiet a
finding; fix the root cause.

A change to a Goal outcome or to the scope needs the user (item 5 of the
contract's review loop). A note on the strength of a proof (the Grade section
of the `plan-reviewer` skill) changes no section that a plan pass reviews. Add
one line to Verification Results,
`Proof note: <round and locator> - <input or state that a test or a check must cover>`,
and cover it in the code. Code review reads these lines. A note whose fix must
edit Goal, Research, Steps, Acceptance, or Do not touch of a passed plan
follows the contract's rule for edits after a pass.

## Redesign order

This order has one trigger: the same finding returns after two different
approaches (item 5 of the contract's review loop). A finding returns when a
later round reports a finding of the same defect class (`class:`), also under
another name, after a repair of it. For that finding, take the next approach in
this order, and take a later option only when each earlier option cannot meet
the stated requirement:

1. A fail-closed rule: one shared rule that refuses each input or state that the
   code cannot model, with a message that names what it refuses. One rule for
   the whole class replaces a special case for each form.
2. A narrower scope that meets the stated requirement and no more. In a test
   design, use in-process seams, such as injected functions and promises that
   the test settles, in place of real processes, FIFOs, and signals.
3. A rejection, with evidence, of the part of the finding that goes beyond the
   stated requirement.
4. Only then, a more complete model of the input or the state.

Never use option 2 to trade away the goal's root-cause fix, layer separation,
or cache correctness. When repeated findings come from a broken boundary, take
the earliest option that repairs the boundary; when options 1 to 3 cannot
preserve the required invariants, take option 4, where the more complete model
can be a corrected boundary.

Record the choice in the `Redesigned` entry with the full deliberation record
(Deliberation record): name the option that you took and, for each earlier
option, why it cannot meet the requirement. List the part that a change fixed
under `Repaired`, with that change, and the part that option 3 rejects under
`Rejected`, with its evidence. Keep both lines: the next round is then not a
`delta` round, as the contract's manager response lists say. A finding that
option 3 rejects whole gets only its `Redesigned` entry and its `Rejected` line,
and no `Repaired` line. Other stalls, such as failed dispatches, a round
ceiling, a third repair of one decision or step, or a red check, follow the
contract's review loop item 5 and Stall rule.

## Run summary

The run summary is the whole pull request description. Do not add the
`commit-discipline` description sections. Write it from
[`run-summary.md`](run-summary.md) to a file in the review scratch directory.
Write `pending` for the pull request URL and the checks. Include Kept
resources, as the template says. Under Delegated decisions, list each decision
that a grant answered, as the template says, or write `none`. Fill its
`## Checklist` section as the contract's Pull requests says: tick an item only
with its evidence on the reviewed head, and end each unticked item with its
reason. End the file with the closing footer of the contract's Disposition
gate: `Closes #<n>` on its own line, and for a gated plan one
`Closes <identity>` line per closed issue after it. After the checks finish, write the pull request
URL and the check result into the file, and update the body with
`gh pr edit <pr> --repo <owner/repo> --body-file <file>`. In an ultra-yolo
run, the final report after the merge lists what the run removed, as
[`run-summary.md`](run-summary.md) says.

## Recover after compaction

The issue is the run record. Name it by its issue reference (`<owner>/<repo>#<n>`),
not by its number alone. Run `show <n>` for the status and verdicts, and
confirm the plan target as the contract's Plan target says before any write.
Then run the filing check of the contract's Follow-up issues before any write;
when it stops, stop and report. `plan=pass` ends plan review only when the
contract's Plan pass finds plan review done, and `code=pass` ends code review
only when its Code pass finds code review done for the current reviewed head:
the trusted pass response of that round holds the `Landing:` line for that
head, and the `Reviewed head:` line of the trusted round comment names that
head and the current base tip. Otherwise follow those rules: they say when to
resume a round and when to run a fresh one, also when an update from the
default branch left the head unchanged or the head cannot be established.
Find the branch as the contract's Linked branch defines the plan's branch: the
issue link with its repository URL, or, after the pull request exists and
GitHub lists no branch there, the head of the open pull request whose head
repository is the plan repository. Only then run `git worktree list`, and use
a worktree only when it holds that branch. Count review rounds from round
comments: a comment whose first line names the review kind. One round comment
can hold several lens blocks and the manager response to the previous round.
A `Self-review` comment, an authority event (`Delegation grant:` or
`Delegation revoked`), or a comment that holds only a pending manager response
or a pass response, is not a round. Check the latest trusted authority event,
as the contract's Delegated decisions says, before you act on a grant. In an
ultra-yolo run, run the Verified-grant check
(`skill://ultra-yolo/references/runs.md`) of each plan; a plan that fails it
stops. For a parent, `show <n>` lists each child; run `show <c>` for each child
to find the one that this run works on.

When the review scratch folder of the session checkout holds complete listing
files of this plan, `checkout-state-<n>-*.txt`, set `checkout` and `dir` as
Delegated work item 3 says. For each file, set `state` to its path
without `.txt`, and run the block of Delegated work item 4. Ignore each `.part`
file and each `.now` file: they are not baselines. Report each changed path
and leave it, as Delegated work says. Keep each listing, and compare it again
in Teardown, because an agent that still runs can change the checkout later.
