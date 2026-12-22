# AGENTS.md

docks-kit is a configuration kit for the Oh My Pi (`omp`) coding agent. `./docks-kit sync` deploys the omp SoT in `SoT/.omp/` to the omp agent folder and the kit plugin to `~/.docks-kit/omp-plugin`. The kit aims at fewer tokens with no loss of correctness: test each change to shipped text against that aim.

Checks enforce most repository rules, and each failure message names the fix. This file holds only the rules that no check can catch.

## Rules

- Edit the SoT under `SoT/`. Never edit the deployed copy under `~/.omp/agent/`.
- Preview each SoT change with `./docks-kit sync --dry-run` before a real `./docks-kit sync`.
- Bump the `package.json` version only for a change of user-visible behavior.
- Raise a `SoT/toolchain.json` `verified` pin only after you tested that release. For omp, follow the `Pin bump` section of `.agents/skills/verify/SKILL.md`.
- Pin a new third-party install source in `SoT/toolchain.json` before the kit uses it. Download an installer script to a file, then run it.
- Keep secrets out of `SoT/`: every file there is committed and shipped.
- Write shipped prompts and agent instructions as rules an agent acts on. Put rationale and provenance in `CHANGELOG.md` or the commit message.
- Split an engine change and a configuration change into separate pull requests, unless one needs the other.
- Iterate with the focused test files. Read your whole diff, then run `bun run check` once, before the commit. Do not edit the checkout while it runs: a pass then proves other bytes than the commit holds.
- In a shallow clone, run `git fetch --unshallow` first: the review-benchmark tests need `origin/main`.

## Landing changes

- Open a draft pull request for every change to `main`, also for prose. Never push to `main`, and never rewrite its published history. Correct a routing mistake with a follow-up commit.
- Update the branch. Before marking it ready, review the exact head and base (an agent review is sufficient), including workflows, local actions, and CI commands. Repeat the review if either commit changes. Merge only after `Full CI` (`.github/workflows/parity.yml`) passes for the latest ready event and those commits. Follow [Verify a gate result](SoT/.omp/plugin/skills/ci-speed/references/github-actions.md#verify-a-gate-result).
- For a failed `Full CI` job, follow the section "Re-runs of failed jobs" of `SoT/.omp/plugin/skills/ci-speed/references/github-actions.md`.

## Plans

Read `docs/PLAN.md` before plan work. Use the `plan-manager` skill, except for a clear, reversible, low-risk local change with one acceptance path.
