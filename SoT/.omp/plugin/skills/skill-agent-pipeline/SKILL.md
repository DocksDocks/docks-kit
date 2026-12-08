---
name: skill-agent-pipeline
description: "Use when bootstrapping or auditing a project's skills and agents — skill health (CSO descriptions, caps, staleness, coverage gaps), ref/snippet accuracy audit vs current source, pattern extraction with evidence, SKILL.md + references/ authoring with durable anchors. Emits omp task agents (.omp/agents/*.md); phases gate through the plan lifecycle. Not for AGENTS.md nodes (use context-tree), single-skill refresh after source changes (use skill-maintenance), one-shot full repo setup (use agent-first-setup), or README prose."
user-invocable: true
metadata:
  pattern: pipeline
  updated: "2026-12-08"
  content_hash: "15732154645fa6296872d124ea35ea14daa07156e86645aab85a2d20bff392d6"
---

# Skills & Agents Pipeline

Bootstrap and audit a project's skills (`.agents/skills/`) plus its omp task agents (`.omp/agents/*.md`) in one sequential pass: explore, propose the skill-set delta, extract codebase patterns, draft skills, verify, then either report or implement according to the current request. The pipeline needs no slash command, no subagent dispatch, and no Plan Mode. Each phase's expertise lives in `references/<phase>.md`; this body is the orchestration.

<constraint>
Single-agent sequential. Execute the phases IN ORDER, in THIS context. Before running each phase, read its `references/<phase>.md` and apply it. Hand each phase's output to `plan-manager` under the exact `### Phase` subheading shown as you finish it, so a mid-run compaction can resume from the issue body.
</constraint>

<constraint>
One agent format: omp task agents. Phases 4a/4b/5 draft each logical agent as `.omp/agents/<name>.md` with omp frontmatter (`references/agents-builder.md`, which also owns the `spawns` and `task.maxRecursionDepth` rules). omp discovers project agents only in `.omp/agents/` and skips `.claude/agents/`, so Phases 0 and 1 report each `.claude/agents/*.md` as legacy and route it to `agent-first-setup` (`convert-agent`). This pipeline does not read `.codex`.
</constraint>

<constraint>
Intent controls the plan handoff, not Plan Mode. Hand the full skills/agents report to `plan-manager`, which files it as a plan issue with `docks-kit plan new --title <t> --goal <g>`. Route label and workspace setup to `plan-workspace`; the unified `plan-manager` owns canonical-plan creation, fresh review, lifecycle, implementation/delegation, verification, and finish/archive. An audit-only or plan-only request stops after the reviewed report. A bootstrap, refresh, or implementation request continues directly into Phase 7 after the manager records the reviewed start checkpoint; no additional user lifecycle command is required.
</constraint>

Prerequisite: the docks-kit kit plugin (`docks-kit-omp`) must be installed. If `plan-workspace` or `plan-manager` is unavailable, STOP, name the missing docks-kit kit plugin, and do not create or mutate a plan.

## When to use

- Standing up `.agents/skills/` and `.omp/agents/` in a project that has none, or auditing existing skills and agents for drift.
- After a refactor changed documented patterns and skills need a refresh.
- When skill descriptions stopped triggering (CSO drift) or a SKILL.md outgrew its size budget.

## When NOT to use

| Situation | Use instead |
|---|---|
| AGENTS.md context nodes | `context-tree` (README and other human prose are out of the kit's scope) |
| One-shot full repo setup (root `AGENTS.md`, CLAUDE.md migration, `.claude/` cleanup, context tree, agent-first check) | `agent-first-setup` |
| Writing one skill by hand | `write-skill` |
| Legacy `CLAUDE.md` or `.claude/CLAUDE.md` content to move into `AGENTS.md` | `claude-md-migration` |
| A missing root `AGENTS.md`, or `.claude/` skills, agents, and settings to clean up | `agent-first-setup` |
| Security / refactor analysis | `security` / `refactor` |

## Pipeline

Run in order. Each phase reads its reference, then hands its output to `plan-manager` under the exact subheading shown. The plan helper accepts only its fixed `##` sections (see `skills/plan-manager/references/plan-contract.md` inside the installed docks-kit kit plugin) and rejects any other `##` heading. So every phase writes a `###` subheading inside `## Research`, and each block inside a phase uses `####` or lower. Phases 0–6 are an assessment before any change, so all of their output is research. The Skills Plan and the Agents Plan also go in `## Research`: they hold full drafted file bodies, and the contract's `## Steps` holds only its one-row-per-task table, so `plan-manager` writes Steps rows that point at the drafts. Phase 6 checks drafts, not landed files, so `## Verification Results` stays for Phase 7 evidence. Phase 0 is inline (no reference). The subheading is the resume anchor — keep it verbatim.

| # | Phase | Reference | Output section → subheading |
|---|---|---|---|
| 0 | State detection (counts, today) | — | `## Research` → `### Phase 0: State` |
| 1 | Exploration (profile, enumerate skills/agents, knowledge areas) | `references/explorer.md` | `## Research` → `### Phase 1: Exploration Results` |
| 2a | Skills categorization (the delta) | `references/categorizer.md` | `## Research` → `### Phase 2a: Categorizer Proposals` |
| 2c | Content-accuracy audit (every ref/snippet/identifier vs current source) + prompt-style sub-check | `references/content-auditor.md` | `## Research` → `### Phase 2c: Content-Accuracy Audit` |
| 2b | Pattern scan (file:line evidence) | `references/pattern-scanner.md` | `## Research` → `### Phase 2b: Pattern Scanner Findings` |
| 3 | Skills builder (draft SKILL.md + references/) | `references/skills-builder.md` | `## Research` → `### Phase 3: Skills Plan` |
| 4a | Agent role mapping | `references/role-mapper.md` | `## Research` → `### Phase 4a: Role Mapper Proposals` |
| 4b | Agent pattern extraction | `references/pattern-extractor.md` | `## Research` → `### Phase 4b: Pattern Extractor Content` |
| 5 | Agents builder (draft `.omp/agents/<name>.md`) | `references/agents-builder.md` | `## Research` → `### Phase 5: Agents Plan` |
| 6 | Verification (skills + agents + cross-layer + behavioral grading) | `references/verifier.md` | `## Research` → `### Phase 6: Verification` |

## How to run each phase

1. Anchor the date once (`date "+%Y-%m-%d"`) and record scope (a path argument, or the whole project).
2. **Phase 0** (inline): count `.agents/skills/*/SKILL.md`, `.claude/skills/*/SKILL.md`, `.omp/agents/*.md`, and legacy `.claude/agents/*.md` (omp does not load them; each one routes to `agent-first-setup` `convert-agent`); note whether a local `skill-maintenance` exists and whether the plugin skill `skill-maintenance` is available (a stale local copy is flagged for REMOVAL in Phase 2a, not regenerated); write the counts + today under `### Phase 0: State` in `## Research`.
3. Ask `plan-manager` to create the canonical issue with `docks-kit plan new --title <t> --goal <g>` and own every lifecycle write. In a repository without a GitHub remote, use `docs/skills-audit-<YYYYMMDD>.md` as an untracked fallback. Run Phases 1→2a→2c→2b→3. **Phase 2c is mandatory and always runs** — it audits every existing skill and agent claim against current source (git history and `metadata.updated` are never accuracy evidence; its prompt-style sub-check uses git history only to find where a rule came from); write its table even when all-clean, never skip. After 2c, **reconcile**: amend the `### Phase 2a` block in place to escalate each non-CLEAN skill to REFRESH/REWRITE (`→ escalated by 2c: …`), and route each non-CLEAN agent to the Phase 5 regenerate list — so the handoff reads one delta.
4. **Agent track:** run Phases 4a→4b→5 — they draft each agent as `.omp/agents/<name>.md`.
5. Run Phase 6 (verifier). It validates skills and the omp agent files, plus cross-layer integrity, and grades any behavioral check of a drafted or refreshed skill (quoted evidence, no partial credit).
6. Before starting each phase, confirm the prior `### Phase` subheading is present. If a phase found nothing, write "no changes" under its subheading — never silently skip.
7. After Phase 6, hand off the plan (see Review handoff + implementation).

## The plan record (IPC + deliverable)

The plan issue holds the whole run — inter-phase memory and the implementation spec.

```text
GitHub issue <owner>/<repo>#<n> labeled plan, plan:drafting (created and managed by plan-manager)
```

Hand phase output to `plan-manager` as you go — never hold all of it in context and dump it at the end. Downstream phases first confirm the plan target as the plan contract's Plan target says, then read the issue with `docks-kit plan show <n> --body` and locate prior output by grepping for the `### Phase` subheadings above. Never add a new `##` heading: the helper rejects any `##` heading outside its fixed sections.

## Skill description quality (Phase 2a / 3)

Every proposed description follows the CSO identifier rule of `references/categorizer.md`: it starts `Use when…`, ends with a `Not for …` clause, is a quoted YAML string of ≤1024 chars, and carries ≥5 identifiers specific to THIS project. Every drafted body follows the durable-fact rules in `references/skills-builder.md` § Durable anchors; Phase 6 hard-fails a body that breaks them.

| | Example |
|---|---|
| BAD | "Use when working with the API and database operations in the project." |
| GOOD | "Use when editing `routes/checkout.ts`, touching the `STRIPE_WEBHOOK_SECRET` env var, handling the `CartExpiredError`, or running `pnpm seed:orders` — covers the order-state machine and idempotency keys. Not for generic React UI work (use frontend-patterns)." |

## Review handoff + implementation

Phases 1–6 are read-only. After Phase 6:

1. Hand the Skills delta + Agents delta + cross-layer summary + every file to create/modify/delete to `plan-manager` for the plan issue.
2. For an audit-only or plan-only request, report the reviewed plan issue and counts, then stop. For a bootstrap, refresh, or implementation request, give the complete report to the unified `plan-manager`; after it files the report, completes its bounded review, and records the reviewed start checkpoint, continue immediately into Phase 7 without a manual lifecycle prompt.
3. Run **Phase 7 — Implementation**: write the SKILL.md + `references/` files and the agent files as `.omp/agents/<name>.md` (never a `.claude/agents/` file); for regenerated agents AND any SKILL.md being split into `references/`, back up the original first (`<name>.md.bak`, plus each new `references/*.md` for a split) and copy relocated prose **verbatim** (reformat OK, reword NOT); apply any 1024-char description fixes flagged in Phase 2a; if a stale local `skill-maintenance` was flagged, remove it only after explicit user approval (the plugin skill `skill-maintenance` already covers it). Bump `metadata.updated` only on real content change. If the project documents a `metadata.content_hash` contract and the matching tool exists, sync it after all content changes, not before. Record the Phase 7 check commands and their results (for example the split check of the Verification section) under `## Verification Results`.
4. Do NOT touch `AGENTS.md` / `CLAUDE.md` here. Nested `AGENTS.md` nodes and the root routing table belong to `context-tree`; the content of legacy `CLAUDE.md` files belongs to `claude-md-migration`; a missing root `AGENTS.md` and the `.claude/` cleanup belong to `agent-first-setup`, which is also the one-pass setup.

## Verification (Phase 6 + after any SKILL.md split — fail loud)

Splitting a `SKILL.md` into `references/` is a content transform: guard against silent loss with **per-section presence**, not a byte-percentage. Before the split, copy the original `SKILL.md` outside the skill folder. After the split, run the check of `references/verifier.md` § SKILL.md split preservation for every split skill. Any `LOST SECTION` / `NET SHRINK` line ⇒ restore the original and locate the content; no content loss across the split.

## Gotchas

| Gotcha | Consequence | Right move |
|---|---|---|
| Treating an implementation request as plan-only | Makes the user schedule an internal lifecycle transition | After manager review, continue into Phase 7 automatically; stop only for assessment-only intent or a real blocker |
| Bumping `metadata.updated` on a no-op regeneration | Timestamp churn; defeats staleness triage | Bump only on real content change; sync hashes only when the current project documents that contract |
| Declaring a skill accurate from a git-delta or a 5-ref spot-check | Pre-baseline drift and fictional APIs ship unseen | Phase 2c opens EVERY ref/snippet/identifier vs current source and states the count verified; `metadata.updated` is not accuracy evidence |
| Unquoted `description:` contains `: ` or `#` | A YAML loader cannot read the description, or reads a cut-off one | Quote every generated description and parse the frontmatter with a YAML parser; `omp skill list --json` lists a project skill with invalid YAML or a description over 1024 chars without a warning |

## Report a problem with this skill

When this skill gives a wrong, outdated, or unsafe instruction, or a script that it ships fails, report the problem in the public DocksDocks/docks-kit repository. Use the `report-skill-issue` skill of the docks-kit kit plugin for the report. If that skill is not installed, do not file anything: give the user a draft instead. The draft names this skill and the docks-kit version, quotes the instruction, and states what happened and what you expected. Leave out secrets and private names.
