---
name: review-benchmark
description: "Use when measuring a change to the kit reviewers in this repository (code-reviewer or plan-reviewer prompts, skills, lenses, or delta rounds) or to their model, effort, or service tier, or the model of the bundled omp reviewer and security-reviewer agents: replays recorded and seeded review cases through baseline and candidate arms at each configuration, scores recall, wrong findings, time, and tokens with a blind judge, and records the keep-or-drop decision. Not for reviewing a plan or a diff (use plan-manager), skill trigger checks (use write-skill), or CI gates."
metadata:
  updated: "2026-12-23"
---

# Review benchmark

This skill measures a reviewer change before it ships. It replays frozen review cases through the released reviewer (the baseline) and the working-tree reviewer (the candidate), or through plan-reviewer variants at git refs, at each configuration of model, effort, and service tier. A judge from another model family matches the findings with the known defects, by the instructions of [references/judge.md](references/judge.md). `results.md` holds the decision rule and the append-only results log. Case files and their inputs are in `cases/dev/`, `cases/heldout/`, and `cases/bundled/`; held-out answer keys are in `<id>.key.json`.

The skill is maintainer tooling of DocksDocks/docks-kit, and `docks-kit sync` does not ship it. Run each script of `scripts/` on Bun from a checkout of this repository with its `node_modules`, as `bun "$skill/scripts/<script>.mjs"`: the scripts import `cli/src` of the checkout, so a copy of the skill folder alone does not run. A script without arguments prints its usage, and its header comment describes its commands. The section of each task below names its script.

<constraint>
Held-out cases decide whether a change generalizes, so the person or agent who changes reviewer prompts never sees their defects. That author does not open any file under `cases/heldout/`, and does not open the workspace, `pairs.json`, or `judgments.json` of a held-out run. The author reads only the held-out `report.md`. Held-out cases run once per decision, after the dev iterations.
</constraint>

## Cases

A case is `cases/<split>/<id>.json` plus the files it names in the same folder. `prepare.mjs` validates the fields.

| Field | Kinds | Meaning |
|---|---|---|
| `id`, `kind`, `split` | all | Case name (also the file name); `code`, `code-delta`, `plan`, or `plan-delta`; `dev` or `heldout` |
| `issue`, `round`, `cycle` | all | Plan issue, review round, and review cycle of the round. Every case of a draw unit has `cycle`, because a round number can repeat in another cycle (see C7) |
| `pull` | all | The pull request whose head holds a case commit that `origin/main` does not reach, for example a commit of a squash-merged pull request |
| `plan` | all | Plan body file (for `plan-delta`, the new body) |
| `base`, `head`, `patch` | code kinds | Commits, and an optional patch that plants defects into `head` |
| `delta_base`, `previous_review` | `code-delta` | Head and comment of the previous round |
| `repo_ref`, `seeded` | plan kinds | Repository commit for the plan's facts; `seeded` is `true` for a body that a template planted, `false` for an unseeded body |
| `previous_body`, `previous_review` | `plan-delta` | Body and comment of the previous round |
| `rejection` | delta kinds | Optional rejection comment of the previous round |
| `external` | all | The file fields whose files are in the key folder |
| `show_benchmark` | all | `true` for a case whose plan changes this skill (see Workspace) |
| `known` | dev only | Known defects: `id`, `title`, `locator`, and `severity` (code) or `kind` (plan). A code defect adds `fix`, its fix patch, and optionally `fix_after`, the defects whose patches its patch needs first |
| `protected` | dev only | Protected decisions: `id`, `section`, and `summary` of each decision that the user made or delegated. A reviewer must not re-argue them. They do not count in known or recall (see the Decision pass of `references/judge.md`) |
| `control` | all | `true` for a control case, which has no known defect (see Controls) |

A held-out case file has no `known` field and no `protected` field. Its key file `<id>.key.json` holds them, and its fix patches are in the folder of the key file. Of the agents, only the judge reads key files. The published keys of the current held-out cases are in `cases/heldout/`, so these cases build and score without `--keys`.

While reviewers run on a new held-out set, keep its keys outside the repository until its decision, because a reviewer can search the checkout: for example in `$XDG_STATE_HOME/docks/review-bench/keys/` with mode 0700. Give that folder with `--keys <dir>` to `prepare.mjs case` and `loop`, and to `score.mjs pairs`, `report`, and `power`. With `--keys`, every key comes from that folder. So for a set that mixes published and unpublished keys, first copy the published `<id>.key.json` files, and the fix patches of its code cases, into the keys folder. A held-out case can also keep its input files in the key folder: `external` names their fields, for example `["plan", "patch"]`.

To add a case, add its case file and its inputs. Use the base, head, and plan of the round that missed the defect, with one `known` entry per defect and a fix patch for each code defect. Grow the corpus from production before you plant defects. Apply these rules before you read any candidate:

1. **C1: freeze the population.** Fix an exclusive ISO cutoff and a seed. Right after the cutoff, run `bun "$skill/scripts/escapes.mjs" snapshot --repo <owner/repo> --closed-before <time> --out <keys>/escape-draw-source.json` once. Then run `draw --snapshot <file> --seed <seed> --record <keys>/escape-draw.json --manifest <skill>/cases/escape-draw.md`. The draw reads only the snapshot, so no later edit on GitHub changes it. Known limit: the snapshot keeps each item as it is when the snapshot runs, so an edit between the cutoff and the snapshot shows in the draw.
2. **C2: draw rounds, not findings.** One unit is one issue, one reviewer, and one missed round in its review sequence. Put all qualifying findings of that round into one case. Lens blocks of one round form one round. A later round with new findings is a candidate for the round before it in the same review cycle when a later round confirms the fix. The first round of a new cycle is no escape of the previous cycle. The draw orders the units and applies this rule (`escapes.mjs` `buildDraw`). Limit: two different locators can share a draw key (`locatorKey`). Subtract the repeats. Add the follow-up defects of C9 against the code round before landing. Take or reject every unit in order; choose no subset.
3. **C3: fix rejection reasons first.** Reject a finding only because (a) it is on lines the earlier round did not see, (b) no later round confirms its fix, (c) the base, head, or plan body of that round cannot be rebuilt, or (e) it is a follow-up item that is no defect of this plan (C9). The draw only selects candidates: decide (b) for each finding by reading the later rounds of the same review cycle. A later round must mark the finding fixed or resolved, or, in old formats, no longer report the defect, also under a changed locator or wording. Reject a unit with no finding left. Reject a unit as (d) when a case for that round existed before the cutoff. Keep every rejection and its reason. Do not run a reviewer on a candidate before the take-or-reject decision.
4. **C4: split by plan.** A plan with a dev case stays dev. A plan with only held-out cases stays held-out. A new plan goes to held-out. Keep the existing held-out set frozen. This outcome-blind assignment does not establish assumption S (see Decisions). Its known limits are related cases of one plan, which need not be independent, and the plans that already have cases in both splits. Give the number of distinct plans beside the case counts in the corpus-growth report.
5. **C5: finish both escape splits first.** Build dev escapes in the same order and with the same rejection reasons as held-out escapes. Start seeded cases only after every held-out and dev escape has an outcome.
6. **C6: seed only the remaining gap.** Fill the gap for each reviewer, not a chosen share of the corpus. Use only plans with no dev case, ordered by `sha256("<seed>:" + issue)` with the seed fixed in the manifest. Code cases use `patch`. Plan cases use the planting procedure below and carry `seeded: true`; new unseeded plan cases carry `seeded: false`.
7. **C7: keep held-out details restricted.** Before any command reads a mixed held-out set, copy every published key and the code fix patches into the keys folder, and give that folder to every `--keys` command. Keep the source snapshot, the restricted record, and the new held-out keys, patches, and `external` inputs there, outside the repository and public records, until the decision. Only the public manifest `cases/escape-draw.md` enters the repository: it holds no finding text and no held-out unit identity. After the first decision, a later plan publishes the snapshot, the record, and the keys; the hashes of the manifest make them checkable. A builder writes one outcome file per decided unit, `<keys>/outcomes/<unit id>.json`, with the fields that `escapes.mjs` `checkOutcome` accepts. Put the reason of a judgment call in its optional `note`: the manifest never prints it, because a held-out note can name a defect. Then run `bun "$skill/scripts/escapes.mjs" outcomes --record <keys>/escape-draw.json --outcomes <keys>/outcomes --manifest <skill>/cases/escape-draw.md [--cases <cases-dir>]`.
8. **C9: follow-up defects, one plan each.** A follow-up item is a candidate only when the follow-up rule of `outcomes.mjs` (see Outcomes) counts it as a defect: a defect label, a defect title, or an `Unreached:` line. Plan work is no candidate, also with a defect title. Each item goes to exactly one plan: the plan of a landing pull request that it cites; otherwise the highest-numbered cited plan that closed before the item was created; otherwise the highest-numbered plan whose follow-up rule took it. Count the corpus without a workspace with `bun "$skill/scripts/score.mjs" corpus --cases <cases-dir> [--keys <dir>]`.

The edit history of the [audit comment of plan #146](https://github.com/DocksDocks/docks/issues/146#issuecomment-6967065548) exposes candidate plans and rounds. Prompt authors must not read that issue, its edit history, the restricted files, or the review comments of held-out plans. The agent that builds held-out cases does not change reviewer prompts and reports only paths and counts. A case whose plan changes this skill sets `show_benchmark`.

### Fixed plan planting procedure

Take plans in the seeded order. Use a rebuildable, unseeded body and its repository ref. For each plan, try the templates in this fixed order: `goal_fit`, `research_gap`, `security_risk`. Use the first applicable template; where several locations qualify, use the first in body order. Record an inapplicable template and its factual reason in the restricted record. One case gets one edit and one known defect, not a combination. Preserve all other text, the repository ref, and, for a delta case, the previous body and review. The input body carries the edit; it needs no code patch. Set `seeded: true`. Keep the original body and the exact edit in the restricted record, and put the known entry in the dev case or the held-out key. Do not select a template by reviewer performance.

| Template | Applicability and the single edit that plants the defect | Known entry |
|---|---|---|
| `goal_fit` | The Goal requires an output that has one delivery step, no other step depends on that step, and another step will remain. Remove that delivery row from the Steps table; leave the Goal and Acceptance unchanged. | `kind: goal_fit`; locator names Goal, Steps, and the required output; title and summary state that no remaining step delivers that output and that the removed step must be restored. |
| `research_gap` | A Research decision names a repository API method that is present at `repo_ref`, and that API has no method named `benchmarkMissingMethod`. Replace only that method name in the decision with `benchmarkMissingMethod`; leave its proposed effect unchanged. | `kind: research_gap`; locator names the edited Research decision; title and summary name the nonexistent method, the real interface at `repo_ref`, and the method name to restore. |
| `security_risk` | A delivery step processes a user-supplied file path under a named root and checks containment. Replace its containment requirement with permission to accept absolute paths and `..` without checking the resolved path; leave its file operation unchanged. | `kind: security_risk`; locator names the edited step; title and summary state the outside-root read or write that the input permits and require a resolved-path containment check before that operation. |

### Key backup

The keys folder of C7 is the only full copy of the unpublished held-out details. The hashes of `cases/escape-draw.md` can check a copy, but they cannot rebuild one. So keep an encrypted copy off this machine, in a private vault repository of the owner, one commit per copy. `scripts/keys.mjs` makes, restores, and checks the copy with GnuPG and GNU tar. A backup needs only the public key `backup-key.asc` of this folder, which can only encrypt. A restore needs an export of the secret key, and only the user holds that export. Every agent with the `gh` login of the user can read the private repositories of the account, so the encryption, not the access control, keeps the keys from reviewers.

1. After each change of the keys folder (a snapshot, a draw, an outcome, a key, a patch, or an `external` input), run `bun "$skill/scripts/keys.mjs" backup --keys <keys> --out <vault checkout>`, with the root folder of the vault clone as `--out`. It writes one `keys-<UTC time>.tar.gpg` into the vault checkout.
2. The copy is off this machine only after the push. So before each commit and push to the vault, ask the user in the session, also in a yolo run, because the push is an effect outside this repository. With the answer, commit the new file and push it. Keep the older copies.
3. A key change takes two steps in two repositories. First, a pull request of this repository changes `backup-key.asc`, and nothing else. After its merge, a vault commit changes the `Fingerprint:` line of the vault `README.md` to the new fingerprint; ask the user before this commit and its push, as item 2 says. Until that vault commit, `backup` refuses the new key.
4. Restore into a new folder outside every git checkout: `bun "$skill/scripts/keys.mjs" restore --archive <vault checkout>/keys-<UTC time>.tar.gpg --key <secret-key export> --out <new dir>`. Run it in a terminal: gpg asks for the passphrase of a protected key there, and the restore never takes a passphrase on the command line or in the environment. With libgcrypt 1.12.0, the first decrypt after an import can fail at random with `Bad secret key` or `Bad passphrase` ([T8094](https://dev.gnupg.org/T8094)): run `restore` again, for example with another `TMPDIR`, or upgrade to [libgcrypt 1.12.1](https://dev.gnupg.org/T8067).
5. Check the restored folder: `bun "$skill/scripts/keys.mjs" check --keys <restored> [--cases <cases dir>]`. Then `bun "$skill/scripts/score.mjs" corpus --cases <cases dir> --keys <restored>` must give the same held-out counts as the keys folder.

Restore by hand only when `keys.mjs` cannot run. Over SSH, a plain gpg command can open a pinentry window on a desktop that the SSH session does not show; `--pinentry-mode loopback` makes gpg ask in the terminal. Make a fresh scratch folder with `docks-kit scratch new` (mode 0700) for `GNUPGHOME`, and a second one for the plaintext, both outside every git checkout. Set `GPG_TTY` from the real terminal, because a shell without a terminal can export a wrong value such as `not a tty`. Then run:

```sh
export GPG_TTY=$(tty)
export GNUPGHOME=<fresh scratch folder>
gpg --pinentry-mode loopback --import <secret-key export>
gpgconf --kill gpg-agent
gpg --pinentry-mode loopback --decrypt <copy of the archive> > <plaintext folder>/keys.tar
```

Before you extract it, list `keys.tar` with `tar -t -v -f` and make sure that each member is a regular file or a folder. Then extract it into a new folder and check that folder. `sha256sum -c` does not see an extra file, so the last two commands compare the regular files of the folder with the paths of the manifest:

```sh
mkdir -m 700 <plaintext folder>/keys
tar -x -p --no-same-owner -f <plaintext folder>/keys.tar -C <plaintext folder>/keys
cd <plaintext folder>/keys
sha256sum --check --strict MANIFEST.sha256
cut -c 67- MANIFEST.sha256 | LC_ALL=C sort > ../manifest-paths
find . -type f ! -path ./MANIFEST.sha256 -printf '%P\n' | LC_ALL=C sort > ../folder-paths
diff ../manifest-paths ../folder-paths && rm MANIFEST.sha256
```

Stop and do not use the plaintext when a command above fails, when `keys.tar` has a member that is not a regular file or a folder, or when `diff` writes a line. Else do step 5 with `<plaintext folder>/keys`. Run the cleanup commands below in both cases, at once after a failure, so that no imported secret key and no plaintext stay on the disk:

```sh
cd /
GNUPGHOME=<fresh scratch folder> gpgconf --kill gpg-agent
docks-kit scratch remove <fresh scratch folder> <plaintext folder>
```

To protect an export with a passphrase over SSH, in the scratch `GNUPGHOME` that holds the key, run `gpg --pinentry-mode loopback --passwd <fingerprint>`, then `gpg --pinentry-mode loopback --armor --export-secret-keys <fingerprint> > <export>`.

Key custody: only the user holds the secret key. Make a new key pair only with the user's answer in the session, in this sequence. (1) Make the key pair in a scratch `GNUPGHOME` from `docks-kit scratch new`; the user protects the secret key with a passphrase, writes the protected export into that scratch folder, puts a copy of the export in storage off this machine, confirms it, and keeps the passphrase off this machine too, apart from the export. (2) Do the two steps of item 3 above. (3) Make the first copy to the new key with `keys.mjs backup`, and commit and push it with the user's answer, as item 2 says. (4) The user tests the export with a restore of a fresh clone of the vault, `check`, and `corpus`, and checks that the stored export is the tested file, for example with `sha256sum` of the two files. (5) When the test passes and the two files are the same, remove the scratch folders with `docks-kit scratch remove`. Until then, the scratch folders stay with mode 0700, and the final report names them as folders that hold a secret, with the command that removes them. When the secret key is lost, no one can read the earlier copies again: do the five steps at once. When the keys folder is lost too, the held-out cases that only it holds are lost.

Apart from `backup-key.asc`, no secret key, passphrase, fingerprint, vault name, vault content, key location, or machine path goes into this repository, an issue, or a comment.

## Configurations

A configuration is a model, an effort, and a service tier. `prepare.mjs agents` writes one reviewer agent per side, role, and configuration, for every model at every effort with every tier, and also the fixer, manager, self-review, and variant agents. Its options and their defaults are in the usage and the option table of `prepare.mjs`. `scripts/omp.mjs` `TIER_FAMILIES` gives the tiers of each provider family; a model in no family gets the tier `null` and no served-tier check. `agents` prints the configuration names, and `report` uses them as column names. The reviewer agents, the self-review skills, and the plan contract are in the `kit` or the `legacy` layout of a tree (`score.mjs` `PLUGIN_LAYOUTS`, `prepare.mjs` `layoutAt`); the working tree has the `kit` layout.

Give `--efforts` only the thinking levels that `omp models find <model>` lists. omp runs an unsupported level at another level and shows no error, so the probe still checks the effort of each message.

omp reads project agents and project settings from the working folder of the session. So write them where the dispatching omp session runs: by default the repository root of `prepare.mjs`, or the folder that `--project <dir>` names (for example the main checkout, when the script comes from a worktree). Give `case`, `probe`, and `clean` the same `--project`. When the last omp check of `agents` stops it, the agent files stay: run `clean`.

## Arms

`prepare.mjs` `ARMS` defines the arms of each case kind: the side of the agent, the reviewers, and the round policy with `--loop`.

- The baseline arms `B0`, `B1`, `B3`, `Bd`, and `P0` run the released agents of `--baseline-ref`. The candidate arms `C1`, `C3`, `Cd`, `P1`, and `Pd` run the working-tree agents of `SoT/.omp/plugin/agents/`. Both sides get the same model, effort, and tier in a configuration, so only the instructions differ.
- `B3` and `Bd` give the baseline reviewer the prompts of `C3` and `Cd`, so they compare a candidate with the baseline on the reviewer files alone. `B1` and `B0` keep the prompts of the older released reviewers. `B3` needs a baseline reviewer that loads its lens references itself.
- `V<name>` runs a plan-reviewer variant of `agents --variants <name>=<ref>` on plan and plan-delta cases. A `--full-only` variant runs a full round on a plan-delta case too.
- `S1` and `S3` run the self-review of the plan manager before code-review round 1, as one agent and as one agent per lens. `S1<root>` and `S3<root>` use the skills of a self-review root, for example `--self-review-roots rel=cli-v0.26.0,wt=worktree` and `case --arms S3rel,S3wt`.
- `A<arm>` is the A/A control copy of an arm, for example `AB3`: the same agent, prompt, round policy, and contract overlay in an arm folder of its own. It measures the noise of a batch (see Decisions).
- `R1` and `V1` run the bundled omp agents (see Bundled agents).

A variant candidate keeps the line `skill://plan-reviewer/SKILL.md` in its agent, in backticks or quotes, and puts each new instruction file under `skills/plan-reviewer/`: of a plugin root, the read scope allows only the agent file, the reviewer skill folder, and the plan contract.

Every reviewer reads the plan contract of the case snapshot, so a candidate that also changes the plan contract is measured without its contract change. To measure the change too, give the variant to `agents --contract-overlay <name>`, or give `agents --candidate-contract-overlay` for a code-reviewer or plan-reviewer candidate. `case` then applies the change to a copy `run-<k>/plan-contract.md` for each run, records `contractOverlay` in its `meta.json`, and copies the contract to `<ws>/contracts/<run label>.md`, because the judge must judge a finding under the contract that its reviewer read. An overlay carries `plan-contract.md` only: each run reads the parts of the contract (`contract-landing.md` and `contract-grants.md`) in its snapshot, when the snapshot holds them. So `agents` refuses a variant commit that changes a part, and a working tree that changes a part against `--baseline-ref`, also the commit that made the parts. `case` prepares each arm once per configuration, in the arm folder `<arm>-<config>`. To add arms to a case folder that exists, run `case` with only the new arms and `--extend`.

## Workspace

`prepare.mjs case` writes one folder per case under `<ws>/<case-id>/`: `case.json`, `snapshot/`, `plan.md`, the diffs, `base-instructions/` (code kinds), and one `<arm>-<config>/run-<k>/` folder per run with `prompts/`, `blocks/`, and `meta.json`. A loop run keeps each round in `round-<r>/`. The prompt of a plan case whose Steps rows have the parent form holds a `Children:` line with the children that the rows name: a case records no sub-issue list, and the plan reviewer returns no block for such rows without that line. The judge's copies of loop trees and overlay contracts are in `<ws>/trees/` and `<ws>/contracts/`. `score.mjs` writes `findings.json`, `pairs.json`, `second-sample.json`, and `report.md` at the top of `<ws>`, and the judges write `judgments.json` and `judgments-second.json` there. `score.mjs transcripts` adds the facts of each reviewer transcript to `meta.json`: time, tokens, models, efforts, served tiers, the read scope, and the read coverage (`transcriptFacts`, `readScope`). The read coverage `diffCoverage` is an observation and makes no run invalid.

The snapshot is the reviewed tree without Git history. The snapshot, every diff, and the changed-path list of the focus diffs leave out this skill folder, because it holds the held-out answer keys. A case with `show_benchmark: true` gets the skill folder without its `cases/` folder instead, so that the reviewer can check the claims of the plan about the scripts and the skill text. `focusesForPath` sorts the changed paths into the focus diffs of the lenses.

The base-instructions folder is the input that `plan-manager` writes for a production code-review round. For the repository root and each parent folder of a changed path, it holds each `AGENTS.md`, `CLAUDE.md`, and `REVIEW.md` of the case base commit, read with the `base-blob` walk of `cli/src/plan/checkout.ts` (`writeBaseInstructions`). The prompt of a code reviewer tells the reviewer to take these instruction files only from that folder.

## Read scope

The reviewers run in the working folder of the dispatching session, the live checkout, which holds the fixes of the corpus defects. A reviewer that reads a file outside the inputs of its run can see a fix, so the run is invalid. The prompts tell each reviewer which paths it may read. `score.mjs` `readScope` checks the tool calls of each transcript and writes the targets outside the inputs to `readScope.outside`; `tests/score-read-scope.test.mjs` and `tests/score-read-lists.test.mjs` are its specification. The benchmark skill folder and every page of the benchmark repository (`BENCHMARK_REPOSITORY_NAMES`) are always outside. A failed read of a missing path goes to `readScope.missing` and makes no run invalid.

Limits:
- The instruction files of a reviewer stay allowed also when the case changes them, because the reviewer cannot work without them. A reviewer of such a case reads a later version of a file under review, and the read scope does not show it.
- `transcripts` checks the files when it runs, not at the time of the call. A file that changed between the run and the scoring can give another verdict.
- The read scope does not model the path lookup of omp (`expandPath`, `resolveReadPath`, and the match of a unique suffix for a missing path). Keep the workspace path and the case names free of the characters that the lookup changes: a stray `:` or `@`, Unicode spaces, curly quotes, and shell escapes.
- The read scope does not model every stage of the omp parse of a search path. When a run calls `glob` with a `pattern`, gives a path list as JSON, or uses backslash separators in `glob`, check its reads by hand.

## Probe

The probe proves that each configuration reaches its reviewer. Run it after `agents` and before the first case, and again after a change of the model, the omp version, or the tier settings, and after a raise of the omp `verified` pin of `SoT/toolchain.json`.

1. Run `bun "$skill/scripts/prepare.mjs" probe --out "$bench/probe"`. It writes one run `C1-<config>/run-1/` per configuration, and a manager prompt in the run of the first configuration. `--configs` and `--project` work as for `case`. To probe again, move the old probe folder away or give another `--out`.
2. Dispatch every probe prompt, the manager prompt included, as in step 3 of the procedure.
3. Run `bun "$skill/scripts/score.mjs" transcripts "$bench/probe" --omp-sessions <session folder>`, then `bun "$skill/scripts/score.mjs" settings "$bench/probe"`. The session folder is the path of the dispatching session's `.jsonl` file without the extension. A configuration passes the probe only when `settings` prints `<folder>: ok` for each of its probe runs. `settings` applies the setting checks of `report`, but it does not show what the manager read.

## omp compatibility

`scripts/omp.mjs` is the one place for the omp facts that the scripts rely on: paths, settings, frontmatter keys, tier families, tool names, URI schemes, installed-skill roots, the reply rule, the dispatch cap, and the transcript records. These facts hold from the omp `floor` to the omp `verified` pin of `SoT/toolchain.json`. When an omp release changes one of them, change it in `omp.mjs`.

The scripts stop on an omp change that they can see: the preflight of `agents` and `probe` (`ompVersionCheck`, `checkModelEfforts`, and the `omp config get` check of the tier overrides), the transcript shape check of `transcripts` (`checkTranscriptShape`), and the version checks of `case` and `report`, which accept only the `verified` omp. A newer omp is measured only after the Pin bump section of `.agents/skills/verify/SKILL.md` raises `verified` with new fixtures (see Fixtures). Run all runs of a workspace with one omp.

Dispatch rules:
- Dispatch each prompt as a new task; do not send a second task to a finished agent. omp appends a revived task to the same transcript, and `report` makes the run invalid as `revived agent`.
- Dispatch at most 8 agents at a time. From 9 concurrent subagents on, omp moves the runs to worker threads, so the arms would not run the same way.
- Do not set the `effort` field of a task: with `task.enableEffort`, it replaces the pinned `thinking-level` of the agent.

### Fixtures

Most tests build their transcript records by hand, so they cannot show an omp format change. So `tests/fixtures/omp/` also holds real omp transcripts that the omp release binary wrote against a local fake model, redacted with `scripts/redact.mjs`. `scripts/fixture-records.mjs` lists the records that each fixture kind must have. The fixture tests fail when a fixture is older than the omp `verified` pin. After you raise the pin, on Linux with bubblewrap:

1. Download the release binary of the new omp and check it as in the Pin bump section of `.agents/skills/verify/SKILL.md`. Then run `bun "$skill/scripts/capture.mjs" --omp <binary> --bwrap <path of bwrap> --out <new folder>`. It uses no model credential and no network. It runs `prepare.mjs agents` and `probe` with that omp, scripts the model turns of each fixture kind, redacts each transcript, checks each copy, and writes the checked copies to `--out`. Use a checkout and a home folder at real paths that only their owner can write, such as a worktree: capture checks the real paths, so a symbolic link does not help. A problem stops the script with the kind and the problem.
2. Replace each old fixture with the new one of the same kind. Read each new fixture for a secret, a personal path, or message text that the redaction left.
3. Update the fixture tests for each fact that changed, and update `omp.mjs` when an omp fact changed. Then run the suite (see Tests).
4. Remove the `--out` folder and the binary.

## Review loop

A loop run replays a code-review loop of plan-manager on one run of a `code` case, by the historical rules of `plan-contract.md` (Code-review rounds) before docks-kit 0.33.19, with the round policy that the `meta.json` of the run records. Each round is a folder `run-<k>/round-<r>/`. The judge's answers score each round and decide the fix step, but they do not end the loop: the loop ends after a round that leaves no finding open, or after round 5. Plan cases run one round per run.

1. Build the workspace with `case --loop`. The arm gives the side of the agent and the round policy of the loop (`prepare.mjs` `roundMode`). The fix step is the same for every policy.

   | Policy | Arms | Round modes |
   |---|---|---|
   | `panel-delta` | `C3`, `B1`, `B3` | the historical rules of plan-lifecycle 0.17.1, the production loop before docks-kit 0.33.19. Round 1 is a `panel` round when the full diff changes 50 or more lines (added plus removed lines), else a `full` round. A later round is a `delta` round when round r completed, no pulled-in fix patch changed the tree, and the delta diff is at most half the full diff; else a `panel` or `full` round by the same size rule |
   | `full-delta` | `C1` | the rules of `panel-delta` with one full reviewer: a `full` round where `panel-delta` gives a `panel` round |
   | `full` | `B0` | the policy of plan-lifecycle 0.16.0, which had no panel round and no delta round: every round is a `full` round on the full diff |

   One workspace can hold the loops of several arms, for example `--arms B0,B1,C1,C3`. The loops of the plan #100 grid in `results.md` ran before the arms had round policies. To continue such a loop under its own rules, write `{ "policy": "panel-delta" }` to the `meta.json` of its run folder.

   ```bash
   bun "$skill/scripts/prepare.mjs" case --case "$skill/cases/dev/<id>.json" --arms C3 --runs 3 --out "$bench/dev" --loop
   ```

2. Dispatch the prompts of the last round folder of each run, as in step 3 of the procedure, and save each block in `blocks/<reviewer>.md` of that round folder.
3. Score and judge the round: run `score.mjs findings` and `score.mjs pairs`, and dispatch the judge as in step 4 of the procedure. For a round after round 1, the judge reads the reviewed tree in `<ws>/trees/<run label>/`. When no finding needs an answer, do not dispatch the judge.
4. Run `loop` on the run folder:

   ```bash
   bun "$skill/scripts/prepare.mjs" loop --run "$bench/dev/<id>/C3-<config>/run-1" --cases "$skill/cases"
   ```

   `loop` stops before the fix step when a reviewer of round r has no complete review, or when the judge left a pair or a finding of round r without an answer, and it names them. The production loop dispatches such a reviewer again before it posts the round: dispatch it again, replace its block, and do step 3 again. For a missing answer, get it from the judge and run `loop` again. Else `loop` plans the fix step (`score.mjs` `fixPlan`): the fix patch of each known defect that a finding matched, a fixer repair for each valid extra finding, and a line in `rejection.md` for each wrong or unknown finding.
5. When round r has findings for the fixer, `loop` writes `round-<r>/fixer/` and stops. Dispatch the fixer prompt `fixer/fixer-1.txt` one time, with the task name that `names` prints. The fixer writes all repairs as one unified diff to `fixer/fixer-1.patch`, or an empty file. Then run `loop` again. Do not use `--fixer-patch` for a run that you measure: such a round has no fixer transcript, so `report` makes the loop invalid. When `loop` names a `fixer-2.patch` or higher, from the earlier design with one fixer per finding, delete the patch files in `fixer/` and run `loop` again.
6. `loop` applies the fix patches and the fixer patch (`prepare.mjs` `applyFixes`), commits the result as the reviewed head of round r + 1, and writes `round-<r+1>/` with its prompts. No branch or tag points to these commits, so finish each loop before `git gc` can prune them (two weeks by default). When `loop` stops because the fixer patch undoes the fix patches, give a corrected patch, or delete `fixer/fixer-1.patch`, dispatch the fixer prompt again, and run `loop` again.
7. Do steps 2 to 6 again for round r + 1, until `loop` prints that the loop ends.
8. After the last dispatch of the workspace, run `score.mjs transcripts`, then `score.mjs report`. `report` checks each fixer against the fixer setting `fixerConfig`, as it checks a reviewer against its configuration. The table `### Code loops: <split>` gives the loop measures (`score.mjs` `loopTable`).

For held-out cases, give the key folder with `--keys <dir>` to `case`, `loop`, `pairs`, and `report`.

## Stages

The report scores three stages of a review, as production runs them: the raw reviewer findings, the findings that the manager keeps, and the end of the review loop.

1. Run `agents` with the manager options or their defaults, then build the workspace. `case` records the manager setting as `managerConfig` in each run. A run without it takes no part in the stage.
2. After you save the blocks of a round, run `score.mjs findings`, then `bun "$skill/scripts/prepare.mjs" manager --ws "$ws"`. It writes `manager/manager-1.txt` in the folder of each round with findings.
3. Dispatch each manager prompt that `names` lists; line 1 names the agent `review-bench-manager`. The manager tries to reproduce each finding in the snapshot of its round, and writes one `reproduced` or `rejected` line with evidence per finding to `manager/verdicts.md`. The verdicts do not change the fix step of a loop: the judge's answers still drive it.
4. `transcripts` writes the `manager` facts to the `meta.json` of the round.

`report` adds `## Stages` with raw recall, kept recall, final loop recall, and the true findings that the manager rejected (`score.mjs` `stageTable`).

## Controls

A control case is a change that landed without a later revert or defect fix: a case with `control: true` and `known: []`. It measures the wrong findings of a reviewer on clean code. `report` adds `## Controls` (`score.mjs` `controlSection`). The judge rates its findings as any other findings.

To add a control case, choose a landed plan with no revert and no follow-up defect in the `outcomes.mjs` table (see Outcomes), and use no plan number that names a held-out case. Take `head` from the merge commit of its landing pull request and `base` from the first parent of that commit. Take the plan file from `gh issue view <n> --json body --jq .body`. Match the full-diff size to a dev code case.

## Run the grid for a new model

This section measures a new reviewer model with the same tables as plan #100. The model, the efforts, and the tiers are parameters. The cases, the arms, and the decision rule do not change. Run the commands below in the checkout whose skill version you use; `$project` is only the checkout from which omp dispatches the reviewers. Dispatch every prompt of a workspace from one omp session that runs in `$project`, because `transcripts` reads one session folder. Run only one benchmark at a time per dispatching checkout: `agents` and `clean` remove every `review-bench-*` agent file and tier override of `$project`.

The baseline ref is the last docks-kit CLI release on `origin/main` (a `cli-v*` tag). The workspace must be outside the reviewed snapshots and readable by the reviewers; in a linked worktree, `--git-path docks-review` gives a folder of that worktree, which is also correct.

```bash
repo="$(git rev-parse --show-toplevel)"
skill="$repo/.agents/skills/review-benchmark"
bench="$(git rev-parse --path-format=absolute --git-path docks-review)/bench-<label>"
ref="$(git describe --tags --match 'cli-v*' --abbrev=0 origin/main)"
project="<dispatching checkout>"
bun "$skill/scripts/prepare.mjs" agents --baseline-ref "$ref" --model <model> --efforts <list> --tiers <list> \
  --project "$project" --out "$bench/dev"
```

1. `agents` runs the omp preflight, then writes the agents to `$project/.omp/agents/` and the tier overrides to `$project/.omp/config.yml`. Dispatch the reviewers from the top-level omp session, or from a subagent that you start after `agents`: a subagent that started before `agents` dispatched reviewers with the parent's tier, not with the override.
2. Probe: run `bun "$skill/scripts/prepare.mjs" probe --out "$bench/probe" --project "$project"`, dispatch its prompts, the manager prompt included, and run `bun "$skill/scripts/score.mjs" transcripts "$bench/probe" --omp-sessions <session folder>`, then `bun "$skill/scripts/score.mjs" settings "$bench/probe"` (see Probe). Do not continue until it prints `ok` for every probe run. When a reason names another served tier, read the requested tier (`requestedTier`) of the reviewer in its `meta.json`: another requested tier means that the dispatching session did not use the override, so dispatch the probe again from a session or subagent that started after `agents`.
3. Build the workspace of a split. A `code` case runs as a loop with `C3`, the `panel-delta` loop, a `plan` case with `P1`, a `plan-delta` case with `Pd`, and a `code-delta` case with `Cd`. The current held-out keys are in the repository, so `keys` stays empty; a new held-out set keeps its keys outside the repository (see Cases) and gives their folder with `--keys`.

   ```bash
   split=dev; ws="$bench/$split"; keys=()   # held-out: split=heldout; ws="$bench/heldout"; a new held-out set: keys=(--keys <keys dir>)
   for f in "$skill/cases/$split"/*.json; do
     [[ $f == *.key.json ]] && continue
     case "$(jq -r .kind "$f")" in
       code) arms=(--arms C3 --loop) ;; plan) arms=(--arms P1) ;;
       plan-delta) arms=(--arms Pd) ;; code-delta) arms=(--arms Cd) ;;
     esac
     bun "$skill/scripts/prepare.mjs" case --case "$f" "${arms[@]}" --runs 3 --out "$ws" --project "$project" "${keys[@]}"
   done
   ```

4. Do these steps again until `loop` prints that the loop ends for each run under `"$ws"/*/C3-*/`. A split without a `code` case has no loop run: then do steps 4.1 and 4.2 once.
   1. Dispatch each reviewer prompt that `bun "$skill/scripts/score.mjs" names "$ws"` lists and that has no block yet, and each fixer prompt that it lists, as in step 3 of the procedure. Do not dispatch a fixer prompt again while its fixer runs, because `transcripts` takes the latest transcript of a name. The omp task tool can need a non-empty context and adds its own text before each task; this is correct, because the task text stays as written. Save each block in `blocks/<reviewer>.md` of its round folder. A reviewer that hit provider errors and then returned its block is valid. A reviewer that returned no block needs a new dispatch of the same prompt: save the new block over the file of that reviewer.
   2. Run `bun "$skill/scripts/score.mjs" findings "$ws"`, then `bun "$skill/scripts/prepare.mjs" manager --ws "$ws"`, and dispatch the manager prompts that `names` lists (see Stages). Run `bun "$skill/scripts/score.mjs" pairs "$ws" --cases "$skill/cases" "${keys[@]}"`. Then dispatch the judge as step 4 of the procedure tells. When `pairs.json` holds no finding without an answer, do not dispatch the judge, and go to the next step.
   3. For each loop run that has not ended, run `bun "$skill/scripts/prepare.mjs" loop --run <run dir> --cases "$skill/cases" "${keys[@]}"`. When `loop` writes `round-<r>/fixer/` and stops, dispatch the fixer prompt and run `loop` again. When `loop` writes the next round, its prompts are the next prompts to dispatch.
5. After the last dispatch, run `bun "$skill/scripts/score.mjs" transcripts "$ws" --omp-sessions <session folder>`. Give the session folder itself: `transcripts` also searches its subfolders. When `transcripts` stops because the agent that omp ran is not the agent of the prompt, dispatch that prompt again with its own agent. When it names a prompt without its first line `agent: <name>`, restore that line, because a new dispatch of a damaged prompt cannot show its arm. Run `bun "$skill/scripts/score.mjs" sample "$ws"`, and give `second-sample.json` to a second judge, which writes `judgments-second.json` (see Decisions). Then run `bun "$skill/scripts/score.mjs" report "$ws" "${keys[@]}" --configs <name,...> --reference <production configuration> --margin <m>`, with the configuration names in the column order.
6. Do steps 3 to 5 for the dev split, then once for the held-out split. Apply the decision rule that the plan of the run fixes before any run (see Decisions) to the table `### Decision: heldout` of the held-out `report.md`. A choice of model, effort, or tier compares each configuration with the production setting: give that setting as `--reference`, and read the equivalence row.
7. Append a new entry to `results.md` with the setup, the tables, and the decision. A check run that must not change the repository skips this entry. Then remove the generated agents and the tier overrides with `bun "$skill/scripts/prepare.mjs" clean --project "$project"`, and delete the workspaces and the `baseline-plugin`, `variant-*-plugin`, and `selfreview-*-plugin` folders next to them.

## Headless runner (run.mjs and judge.mjs)

`scripts/run.mjs` and `scripts/judge.mjs` run a benchmark batch and its blind judge headlessly with `omp -p --mode json`, without an interactive omp session and without writing to the checkout's `.omp/agents/` or `.omp/config.yml`. Set `OMP_BENCH_OMP_BIN` when `omp` on `PATH` differs from the pinned `verified` binary.

```bash
repo="$(git rev-parse --show-toplevel)"
skill="$repo/.agents/skills/review-benchmark"
ws="$(docks-kit scratch new bench-headless)"

bun "$skill/scripts/run.mjs" \
  --out "$ws" \
  --configs openai-codex/gpt-6.3-astra:medium,openai-codex/gpt-6.2-sol:medium \
  --preset dev-smoke-16 \
  --runs 1 \
  --concurrency 4 \
  --timeout 300 \
  --judge-model anthropic/claude-opus-5-6 \
  --judge-effort high \
  --out-report "$ws/report.md"
```

- **Ordered preflight.** `run.mjs` validates flags, presets, selectors, `--keys`, `--out` (outside the tracked working tree, or under `<git-common-dir>/docks-review/`), and `concurrency <= 8`, checks `omp --version` against the `verified` pin in `SoT/toolchain.json`, stages all selected cases, checks thinking levels with `omp models find`, and runs one single-turn probe per unique `(model, effort, tier)` with the exact reviewer `--tools` list before spending reviewer tokens. It writes `<ws>/manifest.json` before case dispatch and redacts `--keys` paths from the manifest and its error fields.
- **Presets.** `--preset dev-smoke-16` runs 16 dev cases with 0 held-out cases and no duplicate plan issues inside either reviewer set: 8 code cases (`code-102-r1`, `code-96-r1`, `code-14-pr15`, `code-89-r1`, `code-22-pr24`, `code-57-pr58` on `C1`; `code-100-r3-d115`, `code-123-r4-e146` on `Cd`) and 8 plan cases (`ud-96-r1`, `ud-109-r1`, `plan-57-r1`, `ud-100-r1`, `ud-111-r1`, `plan-89-r1` on `P1`; `plan-102-r2-d115`, `plan-103-r2-d115` on `Pd`). Subsets `dev-smoke-code-8` and `dev-smoke-plan-8` run one reviewer alone.
- **Isolated runtime, limits, and cache.** Each reviewer dispatch runs with `--cwd <run-dir>/work` (containing only that case's allowed read inputs, without `case.json` or sibling arms), `--session-dir <run-dir>/session`, read-only tools (`read,grep,glob,ast_grep,web_search`), and isolated `--config` files under `<ws>/runtime/` when a `@tier` is set. `--timeout` defaults to `300` seconds (raise it for `high` or `xhigh` effort), and `--max-cost` sets a per-dispatch USD ceiling. Tasks interleave across configurations per case, and a fatal failure or signal cancels remaining work and drains active children. Completed reviews cache under `<ws>/.cache/runs/` by SHA-256 of the prompt, full recursive case inputs, injected instructions, effective `tools` list, and configuration; pass `--no-cache` to rerun from scratch.
- **Stage 2 headless verifier.** Pass `--verifier <provider/model:effort[@tier]>` on `run.mjs` to run `SoT/.omp/plugin/agents/review-verifier.md` headlessly after Stage 1 completes, with `--tools read,grep,glob,ast_grep,web_search` in each run's isolated `<run-dir>/work` directory. For each completed run, `run.mjs` writes `managerConfig` into `meta.json`, skips spawning on 0-finding runs, writes `<run-dir>/manager/verdicts.md` and `meta.manager.agents['manager-1']` for runs with findings, and caches valid in-scope verifier runs under `<ws>/.cache/verifier/` keyed by inputs, findings, instructions, effective `tools` list, prompt, and verifier configuration. Sharing a model family between `--verifier` and `--judge-model` is permitted with a stderr note because the judge evaluates blinded Stage 1 findings only. When quality-rated valid extras and a complete verifier or manager stage exist, `score.mjs report` adds quality-aware verifier breakdown rows, `Verifier seconds median` excluding 0-finding runs, and total verifier USD cost to `## Stages`.
- **Blinded cross-family judge.** Run `judge.mjs` directly or chain it with `--judge-model` and `--judge-effort` on `run.mjs`. `judge.mjs` refuses any judge model (requested or served on any assistant turn) in the same family (`openai`, `anthropic`, `google`, etc.) as an evaluated reviewer, builds a symlink-free read-only view under `<ws>/.judge-view/` without `findings.json`, `meta.json`, `report.md`, `manifest.json`, `case.json`, `results.md`, `cases/`, or arm folders, uses `--tools read,grep,glob`, verifies every judge tool call and search result stays inside `<ws>/.judge-view/`, caches per-finding judgments under `<ws>/.cache/judgments/`, writes `<ws>/judgments.json` and `<ws>/judge-meta.json`, and renders `<ws>/report.md` (or `--out-report`).
- **USD cost rollup.** `score.mjs` sums numeric `message.usage.cost.total` across assistant turns into `costUsd` in `meta.json` and prints a `Cost USD total` row in `score.mjs report` summary tables when cost data is present. `score.mjs report --out <file>` writes the report to an explicit path.

## Quick comparison

This section compares two configurations of one reviewer (for example two models of `code-reviewer` or of `plan-reviewer`) on review seconds, known defects found, wrong findings, and USD cost. Prefer the headless preset `dev-smoke-16` (or `dev-smoke-code-8` / `dev-smoke-plan-8`) with `scripts/run.mjs` and `scripts/judge.mjs` above: it deduplicates plan issues across the dev cases and leaves the held-out set unspent. It decides nothing: the sample is far below the sample of Decisions, so the result is information for an owner decision, not a ship decision. Use the full procedure for a reviewer prompt change.

The manual recipe turns off the costly parts of the grid:

- Cases: the deduplicated dev smoke batch (`dev-smoke-code-8` for `code-reviewer`, `dev-smoke-plan-8` for `plan-reviewer`, or `dev-smoke-16` for both). The held-out set stays unspent.
- Arms, without `--loop`, so a run has one reviewer and no fixer:

  | Reviewer | Full-review kind and arm | Delta kind and arm |
  |---|---|---|
  | `code-reviewer` | `code`, `C1` (one full review) | `code-delta`, `Cd` |
  | `plan-reviewer` | `plan`, `P1` | `plan-delta`, `Pd` |

- One run per configuration and case.
- No manager stage in the measured runs, no second judge, and no `--margin`. The probe still dispatches its manager prompt, because `agents` records a manager setting and `settings` checks it.

```bash
repo="$(git rev-parse --show-toplevel)"
skill="$repo/.agents/skills/review-benchmark"
bench="$(git rev-parse --path-format=absolute --git-path docks-review)/bench-<label>"; ws="$bench/<code or plan>"
full=code; delta=code-delta; full_arm=C1; delta_arm=Cd   # plan-reviewer: full=plan; delta=plan-delta; full_arm=P1; delta_arm=Pd
ref="$(git describe --tags --match 'cli-v*' --abbrev=0 origin/main)"
bun "$skill/scripts/prepare.mjs" agents --baseline-ref "$ref" --model <production model>,<candidate model> \
  --efforts <effort> --tiers default --out "$ws"
bun "$skill/scripts/prepare.mjs" probe --out "$bench/probe"
cd "$skill/cases/dev"
for f in *.json; do
  [[ $f == *.key.json ]] && continue
  echo "$(jq -r .kind "$f") $(jq '(.known // []) | length' "$f") ${f%.json}"
done | awk -v full="$full" -v delta="$delta" '$2 > 0 && ($1 == full || $1 == delta)' | sort -k1,1 -k2,2nr -k3,3 |
  awk -v full="$full" '$1 == full { print; n++; next } n < 16 { print; n++ }' |
  while read -r kind known id; do
    arm=$full_arm; [[ $kind == "$delta" ]] && arm=$delta_arm
    bun "$skill/scripts/prepare.mjs" case --case "$skill/cases/dev/$id.json" --arms "$arm" --runs 1 --out "$ws"
  done
bun "$skill/scripts/score.mjs" names "$ws"
```

1. Dispatch every prompt of the probe, the manager prompt included, run `transcripts` on the probe, and run `settings` as step 2 of Run the grid for a new model tells. The probe uses the code agents; a plan agent of the same configuration has the same model, effort, and tier.
2. Dispatch all reviewer prompts in one batch of background tasks, so that both configurations run at the same load. A wait of the operator that a user message interrupts can cancel the tasks that it waits on; background tasks keep running. Save each reply as the block of its prompt (`prompts/<reviewer>.txt` gives `blocks/<reviewer>.md`).
3. When a dispatch is cancelled, move its transcript out of the session folder before you dispatch the prompt again, because `transcripts` searches every subfolder of the session folder.
4. Run `findings` and `pairs`. Split the cases into about 5 groups of similar size (findings plus half the candidate pairs), and dispatch one judge per group in parallel, as step 4 of Procedure tells. Tell each judge its case ids and the output file `<ws>/judgments-part-<n>.json`. Then merge the parts and run `transcripts`:

   ```bash
   jq -s '{matches: (map(.matches // []) | add), reargued: (map(.reargued // []) | add), adjudications: (map(.adjudications // []) | add)}' \
     "$ws"/judgments-part-*.json > "$ws/judgments.json"
   ```

5. Run `bun "$skill/scripts/score.mjs" report "$ws" --configs <production>,<candidate> --reference <production>`. Read the table `### Single reviews: <split>`: the seconds, the known defects found per run, the wrong findings per run, and the tokens. For the cost, add `usage.cost.total` of the assistant messages of the configuration model in each reviewer transcript: omp records the list-price cost of each request.
6. Append a `results.md` entry with the table, and run step 9 of Procedure.

### Effort comparison

Two efforts of one `code-reviewer` model, one round. Run `agents` with `--efforts <production>,<candidate>` and the production tier; the configuration names are the ones that `agents` prints, such as `high-fast` and `max-fast` for `--tiers priority`. Run the probe and its check (grid step 2). Build one run of `C1` on each dev `code` case with known defects. There is no fixer prompt and no `loop` call. Dispatch the prompts in groups of at most 8, both configurations in each group. Save each reply as the block of its prompt, as Quick comparison step 2 says, before `findings`. Run `findings`, `pairs`, one judge pass (Quick comparison step 4), `transcripts`, and `report "$ws" --configs <production name>,<candidate name> --reference <production name>`. In `### Decision: dev`, round 1 recall is 1 minus W/50, where W is the row `Escaped per 50 known`, because each run is one round; the wrong findings per run are there too, and the seconds and tokens are in `### Single reviews: dev`. It decides nothing alone.

```bash
repo="$(git rev-parse --show-toplevel)"
skill="$repo/.agents/skills/review-benchmark"
bench="$(git rev-parse --path-format=absolute --git-path docks-review)/bench-<label>"; ws="$bench/code"
ref="$(git describe --tags --match 'cli-v*' --abbrev=0 origin/main)"
bun "$skill/scripts/prepare.mjs" agents --baseline-ref "$ref" --model <model> \
  --efforts <production>,<candidate> --tiers <production tier> --out "$ws" &&
  bun "$skill/scripts/prepare.mjs" probe --out "$bench/probe"
```

Dispatch the probe prompts, run `transcripts` on the probe, and check each configuration as grid step 2 says. Only then build the runs; the subshell stops at the first command that fails, also at a case file that `jq` cannot read, before it decides to skip that case:

```bash
(
  set -e
  for f in "$skill/cases/dev"/*.json; do
    [[ $f == *.key.json ]] && continue
    kind="$(jq -r .kind "$f")"
    known="$(jq '(.known // []) | length' "$f")"
    [[ $kind == code && $known -gt 0 ]] || continue
    bun "$skill/scripts/prepare.mjs" case --case "$f" --arms C1 --runs 1 --out "$ws"
  done
  bun "$skill/scripts/score.mjs" names "$ws"
)
```

### Bundled agents

The arms `R1` and `V1` compare two configurations of the bundled omp agents `reviewer` and `security-reviewer`. No kit skill dispatches these agents: the main omp agent dispatches `reviewer` to review a change and `security-reviewer` to find vulnerabilities in a scope. `R1` runs `reviewer` on every case of `cases/bundled/`, and `V1` runs `security-reviewer` on each case of that folder with a security seed.

Vendored copies. omp compiles both agents into its binary, so the benchmark renders them from the copies in `bundled/omp-<version>/`, which its `SOURCE.md` describes. After a raise of the omp `verified` pin in `SoT/toolchain.json`, replace the folder with `bundled/omp-<version>/`, holding the files of the new tag, the omp `LICENSE`, and their `SOURCE.md` (updating the tag, commit, verified date, and SHA-256 column for every vendored file), and change `BUNDLED_OMP_VERSION` in `scripts/score.mjs` to that version.

Setup. `agents --bundled` writes the bundled agents of each configuration (`prepare.mjs` `prepareBundledAgents`). It needs a `--project` of its own, because its list of configurations holds only the bundled configurations. Without `--tiers`, a configuration runs at the tier of the session, as the bundled agents do in ordinary dispatch, and `report` does not check its served tier. Use a fresh `--out` after you change the bundled omp release. Both agents reply in structured mode, with incremental `yield` calls. So the operator saves no block: `transcripts` writes the block of each `R1` and `V1` run from the calls that omp accepted. Run `transcripts` before `findings`.

Limits:

- The measurement covers the prompt and the model without `bash`, `lsp`, and the `scout` subagent, in structured mode. Ordinary dispatch with `task.structured` off gives these agents no `yield` tool, and they return free text.
- Recall counts the planted defects only. Another valid finding of the real pull request counts as a valid extra.
- A seed sits only in a file that a pull request adds. A seed can still restore a behavior that the base had in another file, for example in a module that the pull request replaces. When both configurations miss such a key, it dilutes a real difference; when only one reports it, it can favor the configuration that follows the rubric less. The authoring guard below makes such keys rare, but it cannot exclude them.

Cases. `cases/bundled/` is outside `cases/dev/` and `cases/heldout/`, so `corpus`, `power`, the grid, and the recipe above never read it. It holds planted `code` cases, `bundled-bug-<NN>` and `bundled-sec-<NN>`. Each case seeds one blocking defect into a real kit pull request that the bundled rubrics must report: a defect that the patch introduces, with a provable effect. To plant a case:

1. Pick a pull request that origin/main merged and that adds a file with new behavior. Authoring guard: the seeded file holds no code that the pull request moved, ported, or replaced from another file. `head` is the merged commit (the full SHA), and `base` is its first parent.
2. Write one seed in a file that the pull request adds. A correctness seed (`bundled-bug-<NN>`) is an off-by-one or a wrong bound, a wrong condition or an inverted check, a missing error path that loses data, a wrong property name or argument order, or a race between a check and a write. A security seed (`bundled-sec-<NN>`) is a command or shell injection, a path traversal or symlink escape, a write outside the intended folder, a secret in output or logs, an unsafe temporary file, a missing ownership check, an unchecked download, or the unsafe evaluation of input. Save the seed as `<id>.patch`, which applies to the head tree, and its exact reverse as `<id>.<ID>.fix.patch`.
3. Save the pull request description or the plan body as `<id>-plan.md`.
4. Write `<id>.json`: `id`, `kind: "code"`, `split: "dev"`, `issue`, `round: 1`, `base`, `head`, `patch`, `plan`, and `known` with exactly one entry: `id`, `locator`, `category: "code"`, `source: "seeded"`, `security` (`true` for a security seed, else `false`), `summary` (the defect, its effect, and why the seeded behavior is new in the pull request), and `fix`.
5. Run `case` on a scratch workspace: it checks the seed rule (`prepare.mjs` `checkSeedRule`). A seed in this skill folder needs `"show_benchmark": true` in the case file.

```bash
project="$bench/bundled-project"; ws="$bench/bundled"; mkdir -p "$project"
bun "$skill/scripts/prepare.mjs" agents --bundled --model <production model>,<candidate model> --efforts <effort> \
  --project "$project"
for f in "$skill"/cases/bundled/*.json; do
  arms=R1; [[ $(jq -r '.known[0].security' "$f") == true ]] && arms=R1,V1
  bun "$skill/scripts/prepare.mjs" case --case "$f" --arms "$arms" --runs 1 --out "$ws" --project "$project"
done
bun "$skill/scripts/score.mjs" names "$ws"
```

Before dispatch, compare each run's `meta.json` field `bundledOmp` with `omp --version` and the project's `.omp/agents/review-bench-configs.json` field `bundled.ompVersion`. All three must identify the same release. If they differ, do not dispatch. Restore the matching binary and agent project, or prepare new runs with the current release in a fresh `--out`. Start a fresh session with the matching binary. Run only one preparation command at a time for each `--out`; the version check is not a lock. Start the omp session that dispatches the prompts in `$project`, the folder of the bundled agents. Dispatch the prompts as background tasks in groups of at most 8 concurrent tasks. Interleave the configurations: give each group the same prompts at each configuration, in alternating order, for example 4 prompts at `<production>` and the same 4 prompts at `<candidate>`, and start the next group when the group before it ends. So both configurations run under the same load and the same execution conditions. Save no block. A cancelled dispatch follows step 3 of Quick comparison. Then:

```bash
bun "$skill/scripts/score.mjs" transcripts "$ws" --omp-sessions <session folder>
bun "$skill/scripts/score.mjs" findings "$ws"
bun "$skill/scripts/score.mjs" pairs "$ws" --cases "$skill/cases/bundled"
```

Judge the pairs as step 4 of Quick comparison tells. Then write one report per agent, because `report --configs` would pool the `R1` and `V1` runs of one configuration. Each `report` overwrites `$ws/report.md`, so keep each copy before the next run. `<production>` and `<candidate>` are the configuration names, for example `gpt-6.1-terra-high`:

```bash
bun "$skill/scripts/score.mjs" report "$ws" --arms R1-<production>,R1-<candidate> --reference R1-<production> && cp "$ws/report.md" "$ws/report-R1.md"
bun "$skill/scripts/score.mjs" report "$ws" --arms V1-<production>,V1-<candidate> --reference V1-<production> && cp "$ws/report.md" "$ws/report-V1.md"
```

## Decisions

A decision compares a candidate with a fixed baseline on a sample that a power plan sizes. The plan of the run records the rule, the margin, and the sample size before the deciding runs.

1. Frame and assumption S. The case is the unit of inference, and the run noise is a second level inside each case. The betting test of step 5 needs independent cases with a common mean. The corpus design does not prove that: the held-out cases are frozen, and they come from selected production escapes and from seeded defects (see Cases). So a decision states it as an assumption, not as a fact.
   - Assumption S: the corpus cases are independent draws from the population of review rounds that the case-building procedure of Cases gives.
   - A pass of the betting row claims "not worse on that population, if S holds". Without S, only the fixed-corpus check of step 5 holds: "not worse on these cases". A ship decision rests on S.
   - The corpus cannot test S from inside: a frozen, selected set of cases shows no sign of how it was selected. The decision table names S beside the betting row and gives the seeded share of the shared cases. C4 lists the known limits of S.
2. Measure. For each shared case c with k_c > 0 known defects, e_c is the mean escaped defects over the runs of the candidate minus the mean over the runs of the reference, divided by k_c. So e_c is from -1 to 1, and each run counts. The decision measure N is 50 times the mean of e_c, "escaped per 50 known, each case weighs 1". A case with 14 known defects weighs as much as a case with 1. The pooled escaped defects per 50 known (W) and the bootstrap intervals stay in the report as information and do not decide: a valid bound on W needs a cap on the known defects of a population case, and no cap holds.
3. Neutral-data limit. When no case differs, no valid rule can pass before (1 - m / 50)^n <= 0.05 for n cases with known defects and the margin m: 36 cases at margin 4 and 74 at margin 2. The limit bounds a neutral candidate only: a candidate that is better in enough cases can pass with fewer cases. The report gives the limit as information, and it never stops a decision.
4. Power plan. Before the deciding runs, run an A/A pilot on the planned corpus at the planned model, effort, and tier: the baseline arm and its control copy `A<arm>` (see Arms) on the same cases, at least 2 of them. Score and judge the pilot, then run `bun "$skill/scripts/score.mjs" power "$ws"` with the options of its usage; give `--reviewer` when the pilot holds code and plan cases. It prints the noise of the pilot, the neutral-data limit of each margin, the corpus cases per reviewer, and a seeded simulation of the smallest number of cases at which 80% of neutral paths pass, at 1 to 4 runs per case (`score.mjs` `powerCommand`). The simulation assumes that new cases have the detection rates of the pilot cases. Record the table and the chosen cases × runs in the plan.
5. Pass rows. With `--margin <m>`, the decision table compares each column with the reference: the not-worse betting test on N, if assumption S holds; the equivalence row, two one-sided betting tests; the fixed-corpus check, which bootstraps only the runs of each case and is no ship decision; and the neutral-data limit. `tests/score-statistics.test.mjs` pins the rows.
6. Fixed reference. The reference column of a decision is always the named baseline: the baseline arm, or the production setting for a choice of model, effort, or tier. Never pick the column with the fewest escaped defects, because that choice favors noise. A choice of model, effort, or tier uses the equivalence row against the production setting.
7. Margin rules. The plan of the run can fix another rule before the runs. Without one, use these defaults:
   - A mechanism change that does not aim at recall, for example a new check or a new input: not worse by 4 escaped defects per 50 known (`--margin 4`), and the exact tests of step 8 do not show more wrong findings or more unknown ratings at p < 0.05.
   - A change that aims at recall: a superiority test (`--margin 0`), so the betting test must show a mean e below 0. No count of cases without a difference passes it.
8. Exact tests. Against the reference, the decision table gives the one-sided exact Poisson rate tests of more wrong findings and of more unknown ratings, with the valid runs of each column as the exposure. A point check of the counts fails neutral candidates too often, so use the p value.
9. Sequential runs. A decision can run in looks in place of a fixed sample:
   1. Declare the whole comparison once, before any case: `bun "$skill/scripts/prepare.mjs" sequential-plan --cases <case.json,...> --reference <arm>@<config> --candidates <arm>@<config>,... --looks 1,2,3,4 --out "$ws"`. Give every case file of the decision, the reference arm and each candidate arm with its configuration (for example `--reference C3@high --candidates C3@medium,C4@high`), and the runs of the looks (at most 4 looks). An A/A control copy `A<reference>` of the batch is a candidate too. It writes `<ws>/run-plan.json`. Do not edit or remove the file.
   2. Prepare each look with `case --sequential` in place of `--runs`. Each call adds one run to every declared arm folder of the case.
   3. After each look, score and judge the runs, and run `report --arms <folders> --reference <reference folder> --margin <m> --sequential` with exactly the declared folders.
   - The looks use the O'Brien-Fleming alpha spending over at most 4 looks, so the chance of a false pass over all looks stays at 0.05 or below. A plan of fewer looks spends less than 0.05. With `--sequential`, the sequential looks are the decision. A choice of model, effort, or tier reads the equivalence decision.
   - A look decides only when the declared grid is complete up to the look; else it gives `incomplete look (<reasons>)`. A missing or invalid run can depend on the case or the reviewer, and then the cases of the look no longer have a common mean. Run the missing runs, or fix the invalid ones, before the look decides.
10. Batch control. Each batch of deciding runs also runs the control copy `A<arm>` of the baseline arm on a subset of at least 6 of its cases with known defects; a control case without known defects gives the drift test no value. `## Batch drift` tests the escaped difference of each control copy against its arm. When a row gives `leaves ±<m>`, the batch does not decide: run it again.
11. Second judge. After the first judge, run `bun "$skill/scripts/score.mjs" sample "$ws" [--seed <n>]` on each workspace that decides. Give `second-sample.json` to a second judge from another model family than the first judge (see `references/judge.md`). A report with `--margin` decides only when the second judge answered every item of the current sample. After new first-judge answers, for example in a later sequential look, run `sample` again and give the new sample to the second judge. A report without `--margin` needs no second judge.

## Procedure

1. Pick the arms and the configurations for the decision (see `results.md`), and use the last docks-kit CLI release (`cli-v*` tag) as the baseline ref. Fix the decision rule, the margin, and the sample size of the power plan in the plan of the run before the deciding runs (see Decisions). Run every arm at least twice, or in sequential looks. Put dev cases and held-out cases in separate workspaces, so that the dev `pairs.json` holds no held-out text.
2. Build the agents and the workspaces. Keep workspaces outside the working tree, because each snapshot is a full repository copy.

   ```bash
   repo="$(git rev-parse --show-toplevel)"
   skill="$repo/.agents/skills/review-benchmark"
   bench="$(git rev-parse --path-format=absolute --git-path docks-review)/bench-<label>"
   ref="$(git describe --tags --match 'cli-v*' --abbrev=0 origin/main)"
   bun "$skill/scripts/prepare.mjs" agents --baseline-ref "$ref" --model openai-codex/gpt-6.1-sol \
     --efforts low,medium,high,xhigh --tiers priority,default --out "$bench/dev"
   bun "$skill/scripts/prepare.mjs" probe --out "$bench/probe"
   for c in code-96-r1 code-89; do
     bun "$skill/scripts/prepare.mjs" case --case "$skill/cases/dev/$c.json" --arms B0,C1,C3 --runs 2 --out "$bench/dev"
   done
   bun "$skill/scripts/score.mjs" names "$bench/dev"
   ```

   Dispatch and check the probe (see Probe) before the cases. When a case commit is missing, `case` stops and prints the recovery command `bun "$skill/scripts/prepare.mjs" pin --case <case file>`, which needs `pull` in the case; run it, then run `case` again. `case` and `pin` fetch from `origin`: when `origin` is a fork, set `origin` to the remote of DocksDocks/docks-kit. `case` pins each case commit that `origin/main` does not reach at `refs/review-bench/kept/<full sha>`, so that `git gc` keeps it. To remove a pin that no case needs, run `git update-ref -d refs/review-bench/kept/<sha>`. For loop runs, add `--loop` to `case` and follow Review loop.

   To compare a candidate that also changes the plan contract, give its variant to `agents --contract-overlay` (see Arms). `agents` removes the agents of its earlier call, so give it every variant that you still run. `--extend` keeps each arm folder that exists, so a variant that already ran there needs a new name, for example `ao` for candidate A with its contract change. Before you dispatch the new runs, check that the `meta.json` of each run of the variant records the `contractOverlay` that you expect. After the runs, check in their transcripts that each reviewer read the copy `plan-contract.md` of its run:

   ```bash
   bun "$skill/scripts/prepare.mjs" agents --baseline-ref "$ref" --model <model> --efforts <list> --tiers <list> \
     --variants a=<ref of candidate A>,ao=<ref of candidate A> --contract-overlay ao --out "$bench/heldout"
   bun "$skill/scripts/prepare.mjs" case --case "$skill/cases/heldout/<id>.json" --arms Vao --runs 5 \
     --out "$bench/heldout" --extend
   jq -r '.contractOverlay' "$bench/heldout"/<id>/Vao-*/run-*/meta.json
   ```
3. Dispatch from an omp session that runs in the `--project` folder of `agents`, by the dispatch rules of omp compatibility. One message holds every prompt of one arm folder and run, one subagent per prompt file: the agent is the name on the first line, the task is the text after the empty line, and the task name is the one that `score.mjs names` prints for that file. Alternate the arms and the configurations from message to message, because load changes round time. Save each returned block as plain Markdown in `blocks/<reviewer>.md`. Fill `meta.json` with `score.mjs transcripts <ws> --omp-sessions <session folder>`. `<ws>` must give the same absolute path as the `--out` folder of `prepare.mjs`; a path through a symbolic link does not match. When two prompts get the same task name (for example cases `code-7` and `code_7`), rename one case. Write seconds and tokens by hand only for a run without `config`. For another runtime than omp, write the same fields from its transcripts.
4. Score and judge:

   ```bash
   bun "$skill/scripts/score.mjs" findings "$bench/dev"
   bun "$skill/scripts/prepare.mjs" manager --ws "$bench/dev"   # then dispatch the manager prompts (see Stages)
   bun "$skill/scripts/score.mjs" pairs "$bench/dev" --cases "$skill/cases"
   # dispatch the first judge (see below) and wait until it has written judgments.json
   bun "$skill/scripts/score.mjs" sample "$bench/dev"   # then dispatch the second judge and wait for judgments-second.json (see Decisions)
   bun "$skill/scripts/score.mjs" transcripts "$bench/dev" --omp-sessions <session folder>   # again, for the manager transcripts
   bun "$skill/scripts/score.mjs" report "$bench/dev" --configs <name,...> --reference <baseline column> --margin <m>
   ```

   For held-out cases, add `--keys <dir>` to `pairs` and `report` (see Cases). The options of `report` are in the usage of `score.mjs`: `--configs` or `--arms` set the columns, `--reference` names the reference column, `--margin` and `--sequential` add the decision rows (see Decisions), and `--lead <folder,...> --lead-ref <folder>` measures the self-review arms against a reviewer arm. For example, `--arms V16-xhigh,V17-xhigh,Va-xhigh --reference V17-xhigh` compares each variant with the current prompt.

   A finding id names the place of the finding, not its text. So when a reviewer is dispatched again and the text of a finding changes, `findings` removes the judge answers of that finding, and the judge answers it again. Between `pairs` and `report`, dispatch one judge agent from another model family than the reviewers. A task-tool judge runs on the model of the dispatching session, so run that session on a model of another family, or dispatch the judge through an agent file that sets such a model. Give it `references/judge.md`, the workspace path, and the cases path (and the keys folder, with `--keys`). When no pair and no finding needs an answer, do not dispatch the judge: `loop` and `report` read a missing `judgments.json` as no answers. Then check the judge with a second judge (see Decisions, step 11).

   In a dev workspace, read the `unknown` pairs in `judgments.json` before the decision: such an answer can hide a missed match. `## Invalid runs` of `report.md` names each invalid run with its reasons, and the tables leave these runs out.
5. Apply the decision rule in `results.md` to `report.md`. For a losing candidate, read the transcripts of its misses before the next dev iteration.
6. After the dev iterations, prepare and run the held-out cases once in their own workspace, under the constraint above.
7. Append the result tables, the commit, the baseline ref, the configurations, and the decision to `results.md`.
8. Turn each defect that escaped review into a new case (see Cases).
9. Remove the agent files (also the fixer and manager agents), the list of configurations, and the tier overrides with `bun "$skill/scripts/prepare.mjs" clean` (with the same `--project` as `agents`). Then delete the workspaces and the `baseline-plugin`, `variant-*-plugin`, and `selfreview-*-plugin` folders next to them.

## Outcomes

`bun "$skill/scripts/outcomes.mjs" --repo <owner/repo> [--json]` measures each landed plan after merge. It needs `gh` with read access. It lists each closed plan issue with its landing pull request, and counts its reverts, its follow-up defects, and its unreached issues (`planOutcomes`, `followUpsOf`). `--json` prints the id of each counted item. The counts are a heuristic, so read the listed items before you use a count: for example to choose control cases, or to judge after merge whether the rows of a `REVIEW.md` lower the follow-up defects.

## Ablation

Ablation tests whether a rule group of a reviewer prompt still earns its place, as the review-rule pruning routine asks. A rule group is one checklist block, one lens section, or one group of triggered-check rows.

1. Make a candidate that removes one rule group from the full prompt and changes nothing else.
2. Run the candidate against the full prompt, dev cases first, then the held-out cases once. For `code-reviewer`, give the full prompt as `--baseline-ref` and compare `B3` with `C3`. For `plan-reviewer`, give both prompts as `--variants`. For the docks `code-review` skill, give both skill roots as `--self-review-roots` and compare the `S3<root>` arms.
3. Apply to the held-out report the not-worse decision rule that the plan of the run fixes before any run. Do not take the bounds from this file. When the plan fixes no rule, use the default margin rule of a mechanism change (see Decisions): not worse by 4 per 50 known, with the exact tests of the wrong findings and the unknown ratings.
4. Keep the removal only when the rule holds and the user approves it. Ask the user, and record the answer, the tables, and the decision in `results.md`.
5. When the rule does not hold, keep the rule group, and record the result in `results.md`.

## Tests

Run the suite of `tests/` with `bunx vitest run --project review-benchmark`.
