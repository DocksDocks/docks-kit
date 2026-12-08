# AGENTS.md

docks-kit is a configuration kit for the Oh My Pi (`omp`) coding agent. `./docks-kit sync` deploys the omp SoT in `SoT/.omp/` to the omp agent folder and the kit plugin to `~/.docks-kit/omp-plugin`. The kit aims at fewer tokens with no loss of correctness: test each change to shipped text against that aim.

Checks enforce most repository rules, and each failure message names the fix. This file holds only the rules that no check can catch.

## Context tree

Open the node of the folder that you edit. `cli/test/unit/repoRules.test.ts` keeps this table equal to the tracked nodes.

|Node|Governs|
|---|---|
|`docs/AGENTS.md`|Plan records|
|`cli/AGENTS.md`|CLI, sync engine, docs topics, tests, and the SoT|
|`.agents/skills/AGENTS.md`|Project skills|

## Rules

- Edit the SoT under `SoT/`. Never edit the deployed copy under `~/.omp/agent/`.
- Preview each SoT change with `./docks-kit sync --dry-run` before a real `./docks-kit sync`.
- Bump the `package.json` version only for a change of user-visible behavior.
- Raise a `SoT/toolchain.json` `verified` pin only after you tested that release. For omp, follow the `Pin bump` section of `.agents/skills/verify/SKILL.md`.
- Pin a new third-party install source in `SoT/toolchain.json` before the kit uses it. Download an installer script to a file, then run it.
- Keep secrets out of `SoT/`: every file there is committed and shipped.
- `SoT/.omp/AGENTS.md`, the trigger rules, the review agents, and the skill descriptions load into the prompt of every user session. Write in them only rules that an agent acts on. Put rationale and provenance in `CHANGELOG.md` or the commit message.
- Split an engine change and a configuration change into separate pull requests, unless one needs the other.
- Iterate with the focused test files. Run `bun run check` once, before the commit.
- In a shallow clone, run `git fetch --unshallow` first: the review-benchmark tests need `origin/main`.

## Landing changes

- Open a draft pull request for every change to `main`, also for prose. Never push to `main`, and never rewrite its published history. Correct a routing mistake with a follow-up commit.
- A maintainer marks the draft ready to request `Full CI` (`.github/workflows/parity.yml`). Only a passing `Full CI` on the reviewed head and base authorizes a merge. A local pass or an earlier run does not.
- For a failed `Full CI` job, follow the section "Re-runs of failed jobs" of `SoT/.omp/plugin/skills/ci-speed/references/github-actions.md`.

## Plans

Read `docs/PLAN.md` before plan work. Use the `plan-manager` skill, except for a clear, reversible, low-risk local change with one acceptance path.
