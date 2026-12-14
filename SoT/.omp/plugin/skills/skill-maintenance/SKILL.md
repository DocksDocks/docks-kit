---
name: skill-maintenance
description: "Use when project-local SKILL.md files need validation or refresh after source changes, a skill has invalid YAML or a description over 1024 chars, omp does not list a skill or warns about it, a .claude/skills copy shadows .agents/skills, stale source_files/metadata.updated/content_hash need no-op maintenance, review rules need pruning, or a skill rewrite needs a blind old-vs-new comparison. Not for authoring new Docks plugin skills (use write-skill), a whole-repository setup or audit of agent text (use setup), or prose docs."
metadata:
  updated: "2026-12-14"
---

# Skill Maintenance

Maintain project-local skills as living, loadable artifacts. The job is not to
invent new skills; it is to keep existing `SKILL.md` files accurate, loadable
by omp, valid against the agentskills.io spec, and idempotent when re-run on
unchanged content.

<constraint>
Do not rewrite a skill just because it exists. First identify the source change,
frontmatter failure, broken reference, or loader warning that makes maintenance
necessary. A no-op scan must report "no changes" and leave files untouched.
</constraint>

<constraint>
Frontmatter validity is a hard gate. Every maintained `SKILL.md` passes the
frontmatter checks of Verification. Quote descriptions that contain `: `, `#`,
brackets, quotes, or code-like punctuation.
</constraint>

<constraint>
Project-local `skill-maintenance` copies are disposable only after inspection.
If the installed docks-kit kit plugin (`docks-kit-omp`) already provides `skill-maintenance`, compare the
local skill for project-specific rules. Propose removal only when it adds no
local behavior, and wait for explicit user approval before deleting files.
</constraint>

## Workflow

1. **Locate skill roots.** Prefer `.agents/skills/`; also inspect
   `.claude/skills/` for symlinks or legacy copies. In plugin repos, inspect
   `plugins/*/skills/` when the user asks about shipped skills.
2. **Read the warning or diff.** Capture exact loader errors, changed source
   paths, or user-reported drift. If there is no trigger, run a read-only audit.
3. **Parse frontmatter.** Validate YAML before judging content. A line like
   `description: Use when editing routes: checkout` is invalid YAML because of
   the unquoted colon-space.
4. **Map changes to skills.** Use each skill's `metadata.source_files` when
   present. If absent, search the skill body and `references/` for paths,
   exported names, CLI commands, env vars, routes, table names, and error names.
5. **Update only affected skills.** Run the claim gate in
   [`claim-gate.md` of the `setup` skill](../setup/references/claim-gate.md) on each claim that
   the source change touches: delete a claim that restates code or records
   history instead of refreshing it, and turn an enforceable claim into a
   check. Refresh the judgment claims, references, examples, and trigger
   descriptions that changed. Leave unrelated skills alone. When a
   refresh would **rewrite a prose section** (not just fix a path, count, or
   typo), show the before/after as a diff and get explicit confirmation before
   writing — silently auto-rewriting prose can drop authored intent. Relocate
   verbatim; reword only on approval.
6. **Refresh metadata only on meaning change.** When the project provides
   content-hash tooling, use it to re-sync `metadata.content_hash` and
   `metadata.updated` after normalized body or reference content changes.
   In the docks-kit repository, run `bun run regen`: it sets
   `metadata.updated` of each changed kit skill. Otherwise, bump
   `metadata.updated` manually. Do not update metadata for a pure formatting
   no-op.
7. **Verify loading.** Re-run the narrow validator or startup command available
   in the project, then list any residual risk.

## Is the Rewrite Better? (optional)

Use this step when a refresh rewrote instructions and the user asks whether
the new version works better. A diff shows what changed; only agent runs show
whether the change helps.

1. Snapshot the old skill folder as the baseline, outside every skill root.
2. Run the same 2-3 realistic prompts with the old and the new version, each
   in a fresh agent or session (the write-skill "baseline check").
3. Label the outputs A and B at random. A fresh judge agent that sees only the
   prompt and the two outputs scores content and structure against a short
   rubric and picks a winner. Ties are rare, because a tie gives no signal.
4. An analyzer agent then sees both skills, both transcripts, and the mapping.
   It explains why the winner won and lists ranked suggestions.
5. Keep, revert, or revise from the result. Do not tune the skill to the test
   prompts only.

Judge and analyzer prompts, the rubric, and the decision table are in
`references/blind-comparison.md`.

## Compatibility Matrix

| Check | omp / agentskills.io rule | Fix |
|---|---|---|
| `name` is lowercase hyphen-case | required, max 64 chars, equal to the folder name | Rename folder or frontmatter so they match |
| Description length | 1-1024 chars | Move detail to body or `references/` |
| Description trigger quality | omp puts every name and description in the system prompt | Start with concrete "Use when..." triggers |
| `user-invocable` | omp does not read it | Delete it; to keep a skill out of the model's listing, set `disable-model-invocation: true` |
| `metadata.source_files` | optional | List repository paths only, with no line range; use it for maintenance targeting |
| Body length | under 500 lines and 5000 tokens | Split detailed material into `references/` |

## Frontmatter Rules

Use quoted descriptions by default. This avoids the two most common YAML
failures: invalid YAML from colon-space and accidental comment truncation from
`#`.

```yaml
# BAD - invalid YAML because "routes:" starts a mapping value
description: Use when editing routes: checkout, account, webhook.

# BAD - YAML treats everything after # as a comment
description: Use when fixing eslint-disable / # noqa / # type: ignore.

# GOOD - same text is one string
description: "Use when editing routes: checkout, account, webhook, or fixing eslint-disable / # noqa / # type: ignore."
```

## Drift Detection

| Signal | Read/search step | Maintenance action |
|---|---|---|
| Loader says invalid YAML | Read `SKILL.md` frontmatter | Quote/fix frontmatter, then re-validate |
| Description over 1024 chars | Count parsed description chars | Move enumerations to body or references |
| Source path changed | Compare `metadata.source_files` with filesystem | Update paths; run the claim gate on the claims that cite them |
| Line-number citation: a `lines` range in `metadata.source_files`, a `path:NN` anchor that the line-anchor rule of `../write-skill/references/durable-anchors.md` reports, or a line range of a cited file in the text | Search the frontmatter, the body, and `references/` for a line number next to a cited path | Cite the path and a named anchor (module, function, heading) instead, as the durable-anchor rules of the write-skill skill say (its `references/durable-anchors.md`); never cite such an anchor or another value that changes with ordinary edits |
| Reference file missing | List `references/` and links from body | Restore file or remove pointer |
| Skill no longer triggers | Inspect first 150 chars of description | Put concrete trigger words first |
| Wrong sibling skill fires for a task | Compare both descriptions with near-miss prompts that share keywords | Sharpen triggers; route the near-miss via a "Not ..." clause |
| Two body rules contradict each other | Read the full body (and its references) once end-to-end; list rule pairs giving incompatible instructions for the same case | Reconcile: keep the stricter or newer rule, scope or delete the other — never leave both |
| Claim superseded by a newer source | Re-open each cited source/URL/doc; compare the claim against current behavior, not the version remembered at writing time | Run the claim gate on the claim; update it only when it stays a judgment claim; drop citations that no longer support it |
| Pressure language without a reason (caps MUST/NEVER, "CRITICAL") | Search the body for caps-lock imperatives; check each has a stated reason | State the rule once, plainly, with its reason |
| History narrative (incident, PR, or session story) | Search for incident IDs, PR numbers, dates, "this caught" stories | Keep the rule, move the story to the changelog. Keep the source references of a review rule, because Review-Rule Pruning reads them |
| Enumerated trigger list in the description | Check whether the description grew one missed query at a time | Name categories of intent; confirm with the write-skill trigger check |
| One-incident rule (a single stumble made permanent) | Ask whether the rule still prevents a repeat failure in current use | Generalize it or delete it; removal is a hypothesis, so re-run a baseline check. For a review rule, use Review-Rule Pruning |
| Local maintenance skill exists | Compare to the docks-kit kit plugin skill | Keep only if it adds project-specific rules |

The four prompt-style rows above are spot checks for a skill already being
maintained. For an audit of all agent text in the repository, use the `setup`
skill. These rows adapt the prompt-audit guide of Anthropic's
claude-api skill (Apache-2.0):
https://github.com/anthropics/skills/blob/main/skills/claude-api/shared/prompt-audit.md

## Idempotency Rules

- Normalize before deciding a skill changed: ignore trailing spaces, repeated
  blank lines, and bookkeeping-only timestamp edits.
- If a project uses `metadata.content_hash`, recompute it from the same content
  surface the project documents. Do not invent a hash contract without telling
  the user.
- If there is no hash contract, use a plain diff: no semantic diff means no
  write.
- If a skill's `references/` changed, treat that as a skill meaning change even
  when `SKILL.md` itself is unchanged.

## Review-Rule Pruning

A review rule is a check that a reviewer applies to a diff. It is a row of
the `## Triggered checks` table in a `REVIEW.md`, or a rule in the text of a
reviewer skill or agent. Each rule costs reviewer attention on every diff, so
remove a rule that no longer finds defects.

1. **List the rules.** Record each rule or triggered check with its id, its
   trigger, and its source (the issues or pull requests that it cites).
2. **Flag candidates.** Flag a rule when one of these conditions is true:
   - Its trigger matched no diff in the recent reviews that the project keeps,
     such as plan-issue review comments or pull-request reviews.
   - Its source is a single change. This is the one-incident row of Drift
     Detection, applied to review rules.
   - A validator, linter, type check, or test now enforces the same check.
3. **Measure the removal.** A removal is a hypothesis. When the project has a
   reviewer benchmark, run an ablation: remove the rule or rule group, run the
   benchmark, and compare the result with the baseline run. Propose the
   removal only when the result is not worse.
4. **Keep unmeasured rules.** When no benchmark exists, keep the flagged rule,
   and say in the report that the removal is unmeasured.
5. **Ask for approval.** Print the flagged rules as your final message, and
   stop. For each rule, give the evidence and the proposed action: remove, or
   keep unmeasured. Remove only the rules that the user approves, one
   decision for each rule.

## Local Skill-Maintenance Cleanup

When `.agents/skills/skill-maintenance/` or `.claude/skills/skill-maintenance/`
already exists:

1. Read its `SKILL.md` and references.
2. Classify each rule as generic maintenance, project-specific, or stale.
3. If every rule is generic or stale and the `skill-maintenance` of the docks-kit kit plugin is available,
   propose deleting the local copy.
4. If project-specific rules exist, either keep the local skill or move those
   rules into a project-specific skill such as `project-skill-maintenance`.
5. Never delete the local copy without explicit approval.

## BAD / GOOD

| BAD | GOOD |
|---|---|
| Rewrite all skills after touching one source file | Update only skills whose `source_files` or references mention the changed area |
| Shorten a long description by deleting trigger words | Move secondary detail to `references/`, keep the first trigger concrete |
| Fix the YAML by removing `# noqa` from the trigger list | Quote the YAML string so the trigger remains visible |
| Delete local `skill-maintenance` because the plugin ships one | Compare first; preserve project-specific rules or ask before deleting |
| Cite `src/orders.ts` with `lines: "1-400"`, or `src/orders.ts:212` in the body | Cite `src/orders.ts` and a named anchor such as `orders.ts createOrder`; a line number moves with every edit above it |

## Verification

Use the narrowest available command:

```bash
# if the project ships a skill validator/loader-check, run it

# the `docks-kit skill guard` command of the kit CLI is a portable validator
# that needs no project tooling (--strict for kit conventions):
docks-kit skill guard .agents/skills

# full YAML check: the parser command in references/REFERENCES.md
# (Validation Without Project Scripts)

# omp loader check: lists each skill and its "warnings"; a missing skill is not
# in "skills". It does not check YAML validity or the 1024 cap of a project
# skill (it reads past both without a warning), so run the checks above too.
omp skill list --json

# Generic filesystem check
find .agents/skills .claude/skills -name SKILL.md -maxdepth 3 -print 2>/dev/null
```

If the `docks-kit skill` command is absent, fall back to the generic checks and
the Compatibility Matrix. Never depend on the command.

## References

Read `references/REFERENCES.md` when a maintenance run involves several
skill roots, source-file targeting, local `skill-maintenance` cleanup, or a
loader warning that is not fixed by quoting the description.

Read `references/blind-comparison.md` when running the optional old-vs-new
comparison.

## Report a problem with this skill

When this skill gives a wrong, outdated, or unsafe instruction, or a script that it ships fails, report the problem in the public DocksDocks/docks-kit repository. Use the `report-skill-issue` skill of the docks-kit kit plugin for the report. If that skill is not installed, do not file anything: give the user a draft instead. The draft names this skill and the docks-kit version, quotes the instruction, and states what happened and what you expected. Leave out secrets and private names.
