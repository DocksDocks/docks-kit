---
name: write-skill
description: "Use when authoring a new skill for the docks-kit kit plugin skill tree or a kit that follows docks conventions. Guides the `Use when…` description, body size and `references/` split, constraint blocks, BAD/GOOD pairs, baseline and trigger checks, and the `docks-kit skill` scorer and validator. Not for refreshing an existing skill after source changes (use skill-maintenance) or measured benchmarks and description optimization (follow the agentskills.io guides)."
metadata:
  updated: "2026-12-22"
---

# Write a Skill (docks conventions)

The description is the only text the agent sees when choosing a skill. This
skill encodes docks conventions: `docks-kit skill score` (`cli/src/skills/rubric.ts`),
kit checks (`cli/scripts/pluginContent/`), body budget, `<constraint>` blocks,
and `references/` splits.

<constraint>
Description-first. The description loads in every session's skill listing; the
body loads only on invocation. CSO rules: (1) start with `Use when ...`; (2)
stay at or under 500 chars (guard warns above 500, fails above 1024; kit check
fails above 500); (3) name categories of user intent and state what the skill
does as well as when, using concrete nouns (commands, file types, error text)
over abstract capability prose; (4) zero slop words (`comprehensive`, `robust`,
`elegant`, `seamless`). Never grow a keyword list one missed query at a time;
name the intent category and rerun the full trigger check. Done when the
trigger check passes and `docks-kit skill score --per-file <skills-root> | grep <name>`
awards its points.
</constraint>

<constraint>
Body sweet spot: 80-310 lines. Guard fails above 500 lines; the docks-kit check
also fails bodies over 30,000 bytes. Past ~310 lines, move detail into
`references/<topic>.md` and leave a concise routing pointer in `SKILL.md`
(pattern: `react-component-patterns/SKILL.md`).
</constraint>

<constraint>
Bookkeeping is part of the edit. `metadata.updated` is the last-change date of
the skill folder (`SKILL.md`, `references/`, `scripts/`, `assets/`). In
docks-kit, run `bun run regen` instead of setting it by hand (`bun run check`
enforces it). Elsewhere use project metadata tooling or update the date in the
same edit; do not invent a hash if none exists.
</constraint>

## Minimum viable docks skill

```yaml
---
name: <kebab-case-name>           # must match directory name
description: "Use when <specific trigger words and contexts>. <Concrete pattern keywords>. <When NOT to use to narrow match surface>."
metadata:
  updated: "YYYY-MM-DD"           # date of last change of the skill folder
---

# Skill Name

<short paragraph framing the problem this skill addresses>

<constraint>
<non-negotiable rule the agent must follow when this skill is active>
</constraint>

## Quick BAD/GOOD or Decision Tree
<concrete pattern matching the agent can do without reading paragraphs>

## When to Use / NOT to Use
<crisp triggers + exclusions>

## References
<links to references/ files, companion skills, official docs>
```

## Score and authoring loop

`docks-kit skill score --per-file <skills-root>` scores each skill out of 16
(`scoreSkill` in `cli/src/skills/rubric.ts`); CI enforces `floors.skills` in
`cli/scripts/pluginContent/config.json`. Aim for 14+ on new skills.

0. **Record gaps first.** Give 2-3 realistic prompts to a fresh agent without
   the skill; record what it gets wrong or guesses. Target only those gaps, and
   keep the prompts and outputs as the "without" arm of the baseline check.
1. **Draft description.** Write 3 candidates; verify <=500 chars with
   `echo -n "$desc" | wc -m` (characters, not bytes).
2. **Collision-check triggers.** Test 3 should-trigger and 3 near-miss prompts
   against the 2-3 closest sibling skills; route every near-miss via `Not for...`
   (see [`references/checks-and-patterns.md`](references/checks-and-patterns.md#near-miss-negatives-trigger-collision)).
3. **Gate claims and draft body.** Run [`claim-gate.md` of the `setup` skill](skill://setup/references/claim-gate.md)
   on planned claims: turn enforceable claims into checks or scripts; when most
   planned claims restate code or are enforceable, do not write the skill.
   Write only judgment claims (80-310 lines, at least one `<constraint>`,
   BAD/GOOD pair, table, and tagged fenced code block). For transforming skills
   that move, split, or rewrite files, follow
   [`references/data-preservation.md`](references/data-preservation.md).
4. **Behavioral checks and fresh-instance QA.** Run baseline check, trigger
   check, and fresh-reviewer QA per
   [`references/checks-and-patterns.md`](references/checks-and-patterns.md#behavioral-checks).
5. **Score, structural, and docs checks.** Run `docks-kit skill score`,
   `docks-kit skill guard <skill-dir>` (`--strict` outside docks-kit),
   `bun run test:unit cli/test/unit/plugin/skills.test.ts` (in docks-kit), and
   the self-check in [`references/durable-anchors.md`](references/durable-anchors.md)
   on the complete `SKILL.md` (frontmatter included) and on every reference. If
   the skill writes docs, its own write step must run the claim gate on its
   generated output (separate from step 3 gating the skill itself), and
   durable-doc checks A-C in
   [`references/checks-and-patterns.md`](references/checks-and-patterns.md#durable-docs-and-agent-first-output)
   must hold for emitted docs. For any skill that writes or changes files in a
   user repo, check D (Agent-first) must hold regardless of whether it writes
   docs.
6. **Targeted checks while iterating and full CI once.** In docks-kit, run
   `bun run test:unit cli/test/unit/plugin` after each meaningful change, then
   run `bun run check` once at the pre-commit gate (it must be green before
   commit). Stop when behavioral checks pass; do not add boilerplate only for
   rubric points.

## BAD / GOOD descriptions

```yaml
# BAD: abstract capability prose, no triggers, slop words
description: A comprehensive, robust solution for working with dependencies in your project.

# GOOD: intent categories + concrete nouns + "Not for" exclusion
description: "Use when running bun/pnpm/npm/yarn audit, pip-audit, cargo audit, or govulncheck; responding to a CVE/GHSA advisory; bumping framework majors (next/react/typescript/django/fastapi/tokio/axum); handling peer-dep or version-resolution conflicts after an upgrade; investigating transitive vulnerabilities; deciding auto-patch vs hold-back; setting dependency-update cadence. Not for fixing the vulnerable code path itself (use fix-workflow) or full security audits (use security)."
```

## When this skill does not apply

- Authoring an **agent** (not a skill): follow `cli/scripts/pluginContent/agents.ts`.
- Refreshing an existing skill: use `skill-maintenance`.

## References

| Reference | Load when |
|---|---|
| [`references/checks-and-patterns.md`](references/checks-and-patterns.md) | At steps 2-5 for behavioral checks (baseline, trigger, assertions), fresh-instance QA, near-miss table, `references/`/`scripts/`/`assets/` rules, constraint discipline, degrees of freedom, durable-doc checks A-D, authoring traps, and transforming skills |
| [`references/durable-anchors.md`](references/durable-anchors.md) | At step 5 for the line-anchor rule, durable references, BAD/GOOD pairs, and the inline self-check |
| [`references/data-preservation.md`](references/data-preservation.md) | At step 3 whenever authoring a transforming skill that moves, splits, or rewrites existing files |

Step 0, baseline/trigger checks, stop condition, and assertion rules adapt
Anthropic's `skill-creator` (Apache-2.0); see `THIRD_PARTY_NOTICES`.

## Report a problem with this skill

When this skill gives a wrong, outdated, or unsafe instruction, or a script that it ships fails, report the problem in the public DocksDocks/docks-kit repository. Use the `report-skill-issue` skill of the docks-kit kit plugin for the report. If that skill is not installed, do not file anything: give the user a draft instead. The draft names this skill and the docks-kit version, quotes the instruction, and states what happened and what you expected. Leave out secrets and private names.
