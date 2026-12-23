# Skill behavioral checks, structure patterns, and authoring traps

Detailed behavioral checks, trigger collision examples, progressive-disclosure
bundle rules, constraint discipline, degrees of freedom, durable-doc checks,
and authoring traps for `SKILL.md`.

## Contents

- [Behavioral checks](#behavioral-checks)
- [Fresh-instance QA](#fresh-instance-qa)
- [Near-miss negatives (trigger collision)](#near-miss-negatives-trigger-collision)
- [When to add references, scripts, and assets](#when-to-add-references-scripts-and-assets)
- [Constraint block discipline and degrees of freedom](#constraint-block-discipline-and-degrees-of-freedom)
- [Durable docs and agent-first output](#durable-docs-and-agent-first-output)
- [Common authoring traps](#common-authoring-traps)
- [Transforming skills](#transforming-skills)

## Behavioral checks

Two checks decide whether a skill works. Both use fresh agents with no
authoring context (an omp task subagent or a new omp session). For measured
trigger rates, repeated runs, and variance, follow
https://agentskills.io/skill-creation/optimizing-descriptions and
https://agentskills.io/skill-creation/evaluating-skills (same `query` /
`should_trigger` fields).

**Baseline check.** Run 2-3 realistic prompts (from step 0) in a fresh agent
without the skill (for a rewrite, with the old version) and in a fresh agent
with the new skill. Compare against assertions written before reading the
"with" outputs. Pass when the "with" runs close recorded gaps without breaking
what "without" got right.

**Trigger check.** Write 8-10 should-trigger queries and 8-10 messy near-miss
should-not-trigger queries (file paths, typos, casual phrasing, no skill
named). Hold back about a third of each set and do not tune against them.

```json
[
  { "query": "bun audit says lodash is vulnerable, can you sort it out", "should_trigger": true },
  { "query": "the lodash merge call in src/utils.ts is exploitable, patch it", "should_trigger": false }
]
```

Judge each query in a fresh session with the full skill listing installed (or
as a cheaper proxy, give one fresh subagent all skill names and descriptions
plus one query and ask which skill it would load, or none). Pass when every
held-back near-miss routes away and held-back should-trigger queries load the
skill with at most one miss. Fix misses at the intent-category level and rerun
the whole set.

**Assertions.** Each assertion must be checkable from output and cite evidence
(quoted line, file path, command result). Surface compliance (right file name,
empty content) fails. Test each assertion against the "without" output; if that
passes too, replace or drop it. Compare subjective outputs side by side.

## Fresh-instance QA

The author fills gaps from memory that the text omits. Hand the finished skill,
agent, or substantive plan to a fresh reviewer with no authoring context (an
omp task subagent). It acts on the artifact using only what is written; every
place it must guess is a handoff defect.

## Near-miss negatives (trigger collision)

Test near-misses that share keywords with this skill but belong to a sibling:

| Near-miss prompt | Must route to | Via |
|---|---|---|
| "bun audit flags lodash, fix it" | `dep-vuln-workflow`, not `fix-workflow` | "Not for fixing the vulnerable code path itself" |
| "i renamed the source file, update the skill that cites it" | `skill-maintenance`, not `write-skill` | "Not for refreshing an existing skill after source changes" |
| "the CI test job takes 20 minutes, speed it up" | `ci-speed`, not `tests` | "Not for slow CI or test runs" |
| "review this diff for SQLi" | `code-review`, not `security` | "Not for full security audits" |

If a near-miss has no clean route, fix the `Not for...` clause in the
description, not the prompt.

## When to add references, scripts, and assets

| Trigger | Action |
|---|---|
| Body crosses ~310 lines OR you are about to add ~50 lines | Move detailed material into `references/<topic>.md` and keep a 1-2 line pointer in `SKILL.md` |
| Multiple languages share a principle with per-language code | Explain the principle in `SKILL.md`, put per-language BAD/GOOD in `references/<lang>-<topic>.md` |
| Exception-only scenario | Keep in `references/` out of per-session loaded body |

Give every reference over 100 lines a `## Contents` TOC at the top.

| Bundle | Ship it when | Cost model |
|---|---|---|
| `scripts/<tool>` | Every invocation would re-derive the same helper | Execution is token-free; only stdout enters context |
| `assets/<file>` | Output needs a template or binary copied, never read | Zero until copied |

State intent explicitly: "Run `scripts/x.py`" (execute) vs "Read `scripts/x.py`"
(reference).

## Constraint block discipline and degrees of freedom

Promote at most 3 judgment rules (claim-gate class no tool can decide) into
`<constraint>` blocks; leave softer guidance as prose.

| Promote to `<constraint>` when | Leave as prose when |
|---|---|
| Violation has shipped a real bug or wasted user time | "Generally a good idea" |
| Training pulls the model toward the wrong default | Aligns with default behavior anyway |
| Silent mistakes cost user trust | Cosmetic preference |
| Concrete consequence is statable ("because X breaks Y") | Vague "this is cleaner" |

Match prescriptiveness to fragility:

| Freedom | When | Form |
|---|---|---|
| High (goal + constraints) | Many valid paths; context decides (reviews, refactors) | Prose goal, `<constraint>` non-negotiables, no step choreography |
| Medium (preferred pattern) | One good default, variation acceptable | Template or pseudocode with parameters, escape hatch named |
| Low (exact sequence) | Fragile, one safe path (migrations, releases) | Exact commands, "do not modify", validation between steps |

Avoid caps-lock ALWAYS/NEVER: state the concrete consequence instead.

## Durable docs and agent-first output

Skill bodies, `references/`, and generated AGENTS.md or README docs are durable
docs. Rules and self-check live in [`durable-anchors.md`](durable-anchors.md).
A skill emitting docs states its needed rules inline, except the line-anchor
rule (the Self-check section: its prose and its block): other skills point to
`skill://write-skill/references/durable-anchors.md` using `skill://<skill>/<path>`
and do not restate it.

| Check | Applies to | Pass when |
|---|---|---|
| A. Durable vs point-in-time | Skills writing docs | Durable outputs follow B and C; point-in-time outputs (findings, plan evidence, audits) carry a date and keep `file:line` |
| B. One fact, one home | Skills writing docs | Each fact has one owner; other files cite backticked repo-relative path; `@path` only when always needed in context; copy only when deleting from source |
| C. Durable facts only | Skills writing docs | No live `path:NN` (`durable-anchors.md`), no bare version/count/size/date, no "currently"/"as of today"/"now has"/"recently", no unchecked hand lists of changing items; volatile values carry `(verify: <command>)` or the producing rule; one stale-tolerance line per generated durable doc |
| D. Agent-first | Skills changing user repo files | Findable (root `AGENTS.md` routes to nested nodes; skills in `.agents/skills/` with no `.claude/skills` link); fast to understand (root holds commands and repo-wide rules, folder rules live in folder `AGENTS.md`); trustworthy (C holds, behavior claims carry a probe); verifiable (ends with runnable commands); no `CLAUDE.md` files |

A failed row is a defect in the skill, not one output: fix the template or
instruction.

## Common authoring traps

| Trap | Fix |
|---|---|
| Description = "Skill for working with X" | Replace with triggers: "Use when running X, fixing Y, debugging Z" |
| Body restates general knowledge ("TypeScript is a typed superset...") | Cut; keep only project-specific knowledge the agent lacks |
| Unannotated BAD/GOOD snippets | Add `// BAD: <reason>` and `// GOOD: <reason>` comments |
| Every paragraph in `<constraint>` | Demote past 3 blocks so non-negotiables keep signal |
| Mixed terminology ("field"/"box"/"element") | Pick one term and use it consistently |
| Dated conditionals ("before Aug 2025...") | Document the current method; move history to changelog |
| Bare MCP tool names (`create_issue`) | Fully qualify as `Server:tool` (`GitHub:create_issue`) |
| Line range in `metadata.source_files` (`lines: "1-726"`) | List paths only; cite code inside files by symbol (`durable-anchors.md`) |

## Transforming skills

A skill that moves, splits, or rewrites existing files can drop content
silently. Read [`data-preservation.md`](data-preservation.md) before authoring
one (inventory -> per-section approval table -> two-phase write -> read-back
verification). Copy two non-negotiables inline into `SKILL.md` (never
cross-linked): a preservation `<constraint>` near the top, and a
`## Verification` block checking per-section presence plus a net-shrink
tripwire (not a byte-percentage floor). In docks-kit, add the skill to
`transformingSkills` in `cli/scripts/pluginContent/config.json`.
