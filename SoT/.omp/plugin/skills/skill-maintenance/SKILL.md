---
name: skill-maintenance
description: "Use when project-local SKILL.md files need validation or refresh after source changes, a skill has invalid YAML or a description over 1024 chars, omp does not list a skill or warns about it, a .claude/skills copy shadows .agents/skills, stale source_files/metadata.updated/content_hash need no-op maintenance, review rules need pruning, or a skill rewrite needs a blind old-vs-new comparison. Not for authoring new skills (use write-skill) or a whole-repository audit of agent text (use setup)."
metadata:
  updated: "2026-12-22"
---

# Skill Maintenance

Maintain project-local skills as living, loadable artifacts: keep existing
`SKILL.md` files accurate, loadable by omp, valid against the agentskills.io
spec, and idempotent when re-run on unchanged content.

<constraint>
Do not rewrite a skill just because it exists. First identify the source change,
frontmatter failure, broken reference, or loader warning that makes maintenance
necessary. A no-op scan must report "no changes" and leave files untouched.
When a refresh would rewrite a prose section (not just fix a path, count, or
typo), show the before/after diff and get explicit confirmation before writing.
Relocate verbatim; reword only on approval so authored intent is never dropped.
</constraint>

<constraint>
Frontmatter validity is a hard gate. Every maintained `SKILL.md` passes the
frontmatter checks of Verification. Quote descriptions that contain `: `, `#`,
brackets, quotes, or code-like punctuation.
</constraint>

## Workflow

1. **Locate skill roots.** Prefer `.agents/skills/`; also inspect
   `.claude/skills/` for symlinks or legacy copies. In a plugin repository,
   inspect each plugin's skill folder when asked about shipped skills.
2. **Read the warning or diff.** Capture exact loader errors, changed source
   paths, or user-reported drift. Without a trigger, run a read-only audit.
3. **Parse frontmatter.** Validate YAML before judging content (unquoted `: `
   or `#` breaks YAML).
4. **Map changes to skills.** Use `metadata.source_files` when present;
   otherwise search the body and `references/` for paths, exported names, CLI
   commands, env vars, routes, tables, and errors.
5. **Update only affected skills.** Run the
   [`claim-gate.md` of the `setup` skill](skill://setup/references/claim-gate.md)
   on touched claims: delete claims restating code or history, turn enforceable
   claims into checks, and refresh changed judgment claims, references,
   examples, and triggers. Leave unrelated skills alone. Relocate verbatim;
   reword prose only on approval.
6. **Refresh metadata only on meaning change.** Ignore pure formatting no-ops
   (see idempotency rules in [`references/drift-and-pruning.md`](references/drift-and-pruning.md#idempotency-rules)).
   Treat `references/` edits as meaning changes. In docks-kit, run
   `bun run regen`; elsewhere use project hash tooling or bump
   `metadata.updated` manually.
7. **Verify loading.** Run the narrowest validator below and report residual
   risk.

## Compatibility matrix

| Check | omp / agentskills.io rule | Fix |
|---|---|---|
| `name` | Lowercase hyphen-case, max 64 chars, matches folder | Rename folder or frontmatter |
| Description length | 1-1024 chars | Move detail to body or `references/` |
| Trigger quality | Every name and description loads in system prompt | Start with concrete "Use when..." triggers |
| `user-invocable` | omp ignores it | Delete it; use `disable-model-invocation: true` to hide from model listing |
| `metadata.source_files` | Optional | List repo paths only (no line ranges) |
| Body length | Under 500 lines and 5000 tokens | Split detail into `references/` |

## Frontmatter rules

```yaml
# BAD - invalid YAML because "routes:" starts a mapping value
description: Use when editing routes: checkout, account, webhook.

# BAD - YAML treats everything after # as a comment
description: Use when fixing eslint-disable / # noqa / # type: ignore.

# GOOD - same text is one quoted string
description: "Use when editing routes: checkout, account, webhook, or fixing eslint-disable / # noqa / # type: ignore."
```

## Drift, review-rule pruning, and local cleanup

- **Drift detection.** Check invalid YAML, >1024-char descriptions, changed
  `source_files` paths, banned `path:NN` or `lines:` citations
  (`skill://write-skill/references/durable-anchors.md`), missing references,
  trigger collisions, contradictory body rules, and superseded claims.
- **Review-rule pruning.** List triggered checks (`REVIEW.md` / reviewer
  skills), flag unmatched, one-incident, or now-enforced rules, measure
  removals with a benchmark when one exists (keep unmeasured rules), and ask
  for explicit approval per rule.
- **Local cleanup & blind comparison.** Propose deleting generic/stale local
  `skill-maintenance` copies only with approval; run optional blind old-vs-new
  comparisons when a rewrite needs measurement. Full tables and steps live in
  [`references/drift-and-pruning.md`](references/drift-and-pruning.md).

## Verification

Use the narrowest available command (never depend on `docks-kit skill`; fall
back to generic checks and the Compatibility matrix if absent). Run explicit
YAML validity and 1024-char description length checks in addition to the omp
loader check, because `omp skill list --json` reads past invalid YAML and
overlong descriptions without warning:

```bash
# project validator/loader-check if shipped, or portable kit validator (--strict for kit conventions):
docks-kit skill guard .agents/skills

# full YAML and length check without project tooling: see references/REFERENCES.md (Validation Without Project Scripts)

# omp loader check: lists each skill and its "warnings"; a missing skill is not
# in "skills". It does not check YAML validity or the 1024 cap of a project
# skill (it reads past both without a warning), so run the checks above too.
omp skill list --json

# generic filesystem check
find .agents/skills .claude/skills -name SKILL.md -maxdepth 3 -print 2>/dev/null
```

## References

| Reference | Load when |
|---|---|
| [`references/drift-and-pruning.md`](references/drift-and-pruning.md) | For the 14-signal drift catalog, idempotency rules, review-rule pruning steps, local cleanup rules, and BAD/GOOD table |
| [`references/REFERENCES.md`](references/REFERENCES.md) | When maintaining multiple skill roots, targeting via `source_files`, running full YAML validation without project scripts, or debugging non-quoting loader warnings |
| [`references/blind-comparison.md`](references/blind-comparison.md) | When running a blind old-vs-new rewrite comparison (judge/analyzer prompts, rubric, decision table) |

## Report a problem with this skill

When this skill gives a wrong, outdated, or unsafe instruction, or a script that it ships fails, report the problem in the public DocksDocks/docks-kit repository. Use the `report-skill-issue` skill of the docks-kit kit plugin for the report. If that skill is not installed, do not file anything: give the user a draft instead. The draft names this skill and the docks-kit version, quotes the instruction, and states what happened and what you expected. Leave out secrets and private names.
