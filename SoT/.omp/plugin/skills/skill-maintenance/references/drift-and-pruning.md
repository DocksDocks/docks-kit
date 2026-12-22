# Drift detection, idempotency, review-rule pruning, and cleanup

Detailed maintenance catalogs, idempotency rules, review-rule pruning, local
cleanup, and optional rewrite evaluation for `SKILL.md`.

## Contents

- [Drift detection](#drift-detection)
- [Idempotency rules](#idempotency-rules)
- [Is the rewrite better? (optional)](#is-the-rewrite-better-optional)
- [Review-rule pruning](#review-rule-pruning)
- [Local skill-maintenance cleanup](#local-skill-maintenance-cleanup)
- [BAD / GOOD maintenance actions](#bad--good-maintenance-actions)

## Drift detection

| Signal | Read/search step | Maintenance action |
|---|---|---|
| Loader says invalid YAML | Read `SKILL.md` frontmatter | Quote/fix frontmatter, then re-validate |
| Description over 1024 chars | Count parsed description chars | Move enumerations to body or references |
| Source path changed | Compare `metadata.source_files` with filesystem | Update paths; run the claim gate on the claims that cite them |
| Line-number citation: a `lines` range in `metadata.source_files`, a `path:NN` anchor that the line-anchor rule of `skill://write-skill/references/durable-anchors.md` reports, or a line range of a cited file in the text | Search the frontmatter, the body, and `references/` for a line number next to a cited path | Cite the path and a named anchor (module, function, heading) instead, as `skill://write-skill/references/durable-anchors.md` says; never cite such an anchor or another value that changes with ordinary edits |
| Reference file missing | List `references/` and links from body | Restore file or remove pointer |
| Skill no longer triggers | Inspect first 150 chars of description | Put concrete trigger words first |
| Wrong sibling skill fires for a task | Compare both descriptions with near-miss prompts that share keywords | Sharpen triggers; route the near-miss via a "Not ..." clause |
| Two body rules contradict each other | Read the full body (and its references) once end-to-end; list rule pairs giving incompatible instructions for the same case | Reconcile: keep the stricter or newer rule, scope or delete the other; never leave both |
| Claim superseded by a newer source | Re-open each cited source/URL/doc; compare the claim against current behavior, not the version remembered at writing time | Run the claim gate on the claim; update it only when it stays a judgment claim; drop citations that no longer support it |
| Pressure language without a reason (caps MUST/NEVER, "CRITICAL") | Search the body for caps-lock imperatives; check each has a stated reason | State the rule once, plainly, with its reason |
| History narrative (incident, PR, or session story) | Search for incident IDs, PR numbers, dates, "this caught" stories | Keep the rule, move the story to the changelog. Keep source references of a review rule, because Review-Rule Pruning reads them |
| Enumerated trigger list in the description | Check whether the description grew one missed query at a time | Name categories of intent; confirm with the `write-skill` trigger check |
| One-incident rule (a single stumble made permanent) | Ask whether the rule still prevents a repeat failure in current use | Generalize it or delete it; removal is a hypothesis, so re-run a baseline check. For a review rule, use Review-Rule Pruning |
| A local `skill-maintenance` copy exists | Compare it to the plugin skill | Follow Local Skill-Maintenance Cleanup |

The four prompt-style rows above are spot checks for a skill already being
maintained. For an audit of all agent text in the repository, use `setup`.
These rows adapt Anthropic's claude-api prompt-audit guide (Apache-2.0); see
`THIRD_PARTY_NOTICES`.

## Idempotency rules

- Normalize before deciding a skill changed: ignore trailing spaces, repeated
  blank lines, and bookkeeping-only timestamp edits.
- If a project uses `metadata.content_hash`, recompute it from the same content
  surface the project documents. Do not invent a hash contract without telling
  the user.
- If there is no hash contract, use a plain diff: no semantic diff means no
  write.
- If a skill's `references/` changed, treat that as a skill meaning change even
  when `SKILL.md` itself is unchanged.

## Is the rewrite better? (optional)

Use when a refresh rewrote instructions and the user asks whether the new
version works better.

1. Snapshot the old skill folder as the baseline, outside every skill root.
2. Run the same 2-3 realistic prompts with the old and new versions, each in a
   fresh agent or session (the `write-skill` baseline check).
3. Label outputs A and B at random. A fresh judge agent seeing only the prompt
   and both outputs scores content and structure against a short rubric and
   picks a winner.
4. An analyzer agent sees both skills, both transcripts, and the mapping; it
   explains why the winner won and lists ranked suggestions.
5. Keep, revert, or revise from the result. Do not tune the skill to the test
   prompts only.

Judge and analyzer prompts, rubric, and decision table live in
[`blind-comparison.md`](blind-comparison.md).

## Review-rule pruning

A review rule is a row of `## Triggered checks` in a `REVIEW.md`, or a rule in
a reviewer skill or agent. Each rule costs reviewer attention on every diff, so
remove rules that no longer find defects:

1. **List the rules.** Record each rule or triggered check with its id,
   trigger, and source (cited issues or pull requests).
2. **Flag candidates.** Flag a rule when:
   - Its trigger matched no diff in recent kept reviews (plan-issue review
     comments or pull-request reviews).
   - Its source is a single change (one-incident rule applied to review rules).
   - A validator, linter, type check, or test now enforces the same check.
3. **Measure the removal.** A removal is a hypothesis. When the project has a
   reviewer benchmark, run an ablation and propose removal only when the result
   is not worse.
4. **Keep unmeasured rules.** When no benchmark exists, keep the flagged rule
   and report that removal is unmeasured.
5. **Ask for approval.** Print the flagged rules as your final message and
   stop, giving evidence and proposed action (remove, or keep unmeasured) for
   each. Remove only rules the user approves, one decision per rule.

## Local skill-maintenance cleanup

When `.agents/skills/skill-maintenance/` or `.claude/skills/skill-maintenance/`
already exists:

1. Read its `SKILL.md` and references. Fix invalid YAML or an overlong
   description first.
2. Classify each rule as generic maintenance, project-specific, or stale.
3. If every rule is generic or stale and the `skill-maintenance` of the
   docks-kit kit plugin is available, propose deleting the local copy and name
   each stale rule. Without the plugin skill, keep it.
4. If project-specific rules exist, either keep the local skill or move those
   rules into a project-specific skill such as `project-skill-maintenance`.
5. Never delete the local copy without explicit approval.

## BAD / GOOD maintenance actions

| BAD | GOOD |
|---|---|
| Rewrite all skills after touching one source file | Update only skills whose `source_files` or references mention the changed area |
| Shorten a long description by deleting trigger words | Move secondary detail to `references/`, keep the first trigger concrete |
| Fix the YAML by removing `# noqa` from the trigger list | Quote the YAML string so the trigger remains visible |
| Cite `src/orders.ts` with `lines: "1-400"`, or `src/orders.ts:212` in the body | Cite `src/orders.ts` and a named anchor such as `orders.ts createOrder`; a line number moves with every edit above it |
