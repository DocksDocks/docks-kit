# Phase 6 — Verification

Validate the Phase 3 Skills Plan and the Phase 5 Agents Plan before the user sees the plan. Verify only the phases that ran — skills always; agents only if present.

<constraint>
Per-finding reproduction is mandatory. Before any finding lands in the `#### Issues to Fix` block: re-check the claim against the actual artifact — list the path to confirm a "missing path" claim; read the cited `file:line` to confirm an accuracy claim; confirm a `line-anchor` finding against the drafted text and the rule that the Durable anchors row points to, not against the cited source; re-count identifiers for a CSO-vague flag; re-read frontmatter for a rule violation. DROP anything that fails reproduction; log it under the `#### Dropped (failed reproduction)` block with a reason.
</constraint>

## Skill checks (every Phase 3 skill)

| Check | Rule |
|---|---|
| Frontmatter | valid YAML; `name` (lowercase+hyphens), quoted `description`, `user-invocable`, `metadata.pattern`, `source_files`, `updated` |
| CSO | starts `Use when…`; ends with a `Not for …` clause; ≥5 project-specific identifiers; ≤1024 chars; no unquoted `: ` or `#` hazards |
| Existing-skill cap | any ON-DISK skill whose parsed `description` >1024 chars that Phase 2a did NOT flag `rewrite-description` → **hard fail** (the agentskills.io specification caps `description` at 1024 chars, and a loader that validates against the specification rejects the skill) |
| Size | body ≤500 (hard cap). **Hard fail** 310–500 lines with NO references/ — split required |
| Content accuracy | apply `references/content-auditor.md` to every drafted/refreshed skill — verify EVERY ref, code snippet, and asserted identifier against current source, **not a sample**. State claims-checked; pass only at zero unreproduced drift |
| Durable anchors | A drafted file whose path has a symbolic link in any component is refused and not scanned. Otherwise run three passes over each drafted `SKILL.md`, frontmatter included, and every file of its references/: the Self-check block of `../../write-skill/references/durable-anchors.md`, with each draft first and its intended path second; the awk scan of that block alone, without its file test (the standalone awk pass), because a file the plan creates counts as a file and Phase 7 writes it only after this check; and the manual read, a read of each draft for a citation that the scan does not print because its path holds a character that the scan does not read. Each hit of the three passes is a candidate, not a finding. Map each candidate to its full citation in the line: when the scanned path is the tail of a longer citation, such as `notes.md:4` of `docs/release notes.md:4`, the full citation is the candidate. Then apply the line-anchor rule of the Self-check section of `../../write-skill/references/durable-anchors.md` to each full citation, with the intended path of its draft, so the rule looks a relative path up from the repository root and from the folder of the intended path; a file the plan creates counts as a file there. The rule decides alone: a `url` candidate of the standalone awk pass is never an anchor. A tail that names a file proves nothing about the full path. Report each live citation as one `line-anchor` finding: convert to the durable grammar (`path` — `symbol` — purpose — `verify:` command). A refused path or a failed pass is a **hard fail** for that draft: the block printing `refused: the anchor scan failed` or `refused: the time-word scan failed`, the standalone awk pass exiting other than 0, or a manual read that did not cover every draft; a failed standalone pass is run again itself, not replaced by a run of the block. Approve a draft only when its intended path has no link, the block and the standalone awk pass both exited 0 and the manual read covered every draft. **Hard fail** a plan that ships live line anchors |
| Durable facts | apply `references/skills-builder.md` § Durable anchors to each drafted body + references/: each time-word candidate that the Self-check block of the Durable anchors row prints, outside a BAD example; a version, count, size, or port with no `verify:` command; a hand-maintained list of routes/tables/skills/nodes; a fact copied from an `AGENTS.md` node or config file instead of pointed at; a backticked path that does not resolve → `volatile-fact` finding. `grep -qF 'Pointers here name concepts, not coordinates'` must hit once per drafted `SKILL.md`. **Hard fail** a plan that ships any of these |
| Maintenance skill | use the plugin skill `skill-maintenance` when available; local copy only for project-specific rules; `pattern: reviewer`, `user-invocable: false`; **hard fail** if body references kit-internal validators that do not ship downstream |
| Prompt style | apply `references/content-auditor.md` § Prompt-style sub-check to each drafted/refreshed body + references/, keep list included. Each kept finding goes to `Issues to Fix` as should-fix with its proposed rewrite. It is not a hard fail, because a removal stays a hypothesis until a baseline check confirms it |
| No prose-config edits | Phase 3 must contain no AGENTS.md / CLAUDE.md edits |

## Agent checks (every Phase 5 agent — `.omp/agents/<name>.md`)

| Check | Rule |
|---|---|
| Path | the file is `.omp/agents/<name>.md`; no `.claude/agents/` file is drafted |
| `name` | a YAML string, kebab-case, ≤64 chars, equal to the file name; not `main` or `sub` (omp reserves them and skips the file); not a bundled agent name (`task`, `scout`, `sonic`, `reviewer`, `security-reviewer`) unless the plan states the override |
| `description` | a YAML string, ≤1024 chars, 3rd person, specific; starts `Use when` and has a `Not for` clause |
| `tools` | omp tool names only, minimal; or omitted for the default set. The report states that omp adds MCP, extension, and custom tools to an explicit list |
| `spawns` | present only on an agent that delegates, and then it names its child agents; a nested delegation chain needs `task.maxRecursionDepth` above the number of generations minus 1 (default 1; `-1` removes the limit; confirm the value of the launch) |
| Skill sources | the body names each source it needs (`autoloadSkills`, a `skill://<name>/…` read, or an explicit file read); no rule that depends on `AGENTS.md`, which a subagent does not get |
| Forbidden keys | no `model` (a user pin goes to `task.agentModelOverrides.<agent>`), no `maxTurns`, no `disallowedTools` |
| Body | system prompt <200 lines; no scope overlaps with another agent |

## Cross-layer integrity (critical)

Every skill path (`<skills-dir>/…` or `skill://<name>/…`) and every `autoloadSkills` name referenced by a Phase 5 agent MUST exist in the Phase 3 Skills Plan. omp also reads the `autoloadSkills` key in kebab case, so check the names of that spelling too. `<skills-dir>` is the directory `skills-builder.md` writes to. Split→two skills or merged→sibling: flag for path update. Path neither on disk nor proposed: **hard fail**, regenerate Phase 5.

## Replaced-skill sentinel

For each split, merge, or replaced skill in Phase 3, the gate presentation MUST include the cleanup of the old skill: `git rm -r <skills-dir>/<old-name>`. When `<skills-dir>` is `.agents/skills` and `.claude/skills/<old-name>` is a symlink into `.agents/skills`, the cleanup MUST also remove that link, with no trailing slash so the command removes the link and not its target: `git rm .claude/skills/<old-name>` when git tracks the link (`git ls-files .claude/skills/<old-name>` prints it), else `rm .claude/skills/<old-name>`. Flag a missing cleanup. Report each `.claude/skills/<name>` symlink whose target does not exist as a dangling link, and route it to `agent-first-setup`.

## SKILL.md split preservation (per-section, not byte-%)

For every Phase 3 split of a `SKILL.md` into `references/`, verify no content was lost — splitting adds pointers, so output ≥ input; a byte-% floor is the wrong check. Per-section presence + a net-shrink tripwire (POSIX sh):

```bash
# original snapshot taken before the split (e.g. /tmp/skill.before). POSIX sh; no bash-only syntax.
# Strip the leading #s so a promoted/demoted heading (### → ##) still matches.
grep -E '^#{1,3} ' /tmp/skill.before | sed -E 's/^#{1,3} +//' | while IFS= read -r h; do
  grep -rqF "$h" <skill>/SKILL.md <skill>/references/ || echo "LOST SECTION: $h"
done
before=$(wc -c < /tmp/skill.before); after=$(cat <skill>/SKILL.md <skill>/references/*.md | wc -c)
awk -v b="$before" -v a="$after" 'BEGIN{ if (a < b) print "NET SHRINK after split" }'
```

Any `LOST SECTION` (relocated prose must be verbatim) / `NET SHRINK` ⇒ **hard fail**, restore the original.

## Behavioral grading (drafted or refreshed skills)

Apply these rules whenever the pipeline checks a drafted or refreshed skill behaviorally, for example a baseline check (see `write-skill`) that runs realistic prompts with and without the skill. Each run is a fresh subagent from the omp `task` tool or a fresh session, so no conversation history helps the run. The static checks above prove the text is well formed; only a behavioral run shows that the skill changes what the agent does. Grade each expectation of each run, ideally in a separate agent that did not produce the run:

1. **Quoted evidence for every verdict.** A pass needs a quote from the transcript or the output files that shows the expectation is true. Read the output files themselves, not the run's own summary of them. With no quote, or when you are unsure, the expectation fails: the expectation must prove itself.
2. **No partial credit.** Each expectation is pass or fail. "Mostly done" is a fail with the missing part named in the evidence.
3. **Surface compliance fails.** The right file name with empty or wrong content, a required heading with a wrong body, or a command that is printed but never run is a fail. The pass must reflect the real task outcome, not a match by coincidence.
4. **Flag non-discriminating assertions.** An assertion that a clearly wrong output also passes gives false confidence, which is worse than no assertion. Also flag an important outcome (good or bad) that no assertion covers, and an assertion that the available output cannot show. Raise only clear gaps, not style preferences.

Output, under `### Phase 6: Verification` → `#### Behavioral Grading`:

| Skill | Prompt | Expectation | with skill | without skill (or old version) | Evidence (quoted) |
|---|---|---|---|---|---|

Then an `Assertion critique` list. A drafted skill that does not beat its baseline on the expectations it exists for goes to `Issues to Fix` as should-fix. Write "not run" with the reason when no behavioral check ran; never leave the heading out.

## Output (write under `### Phase 6: Verification`)

Write this subheading inside `## Research`. Use `####` or lower for every block inside it; never write a `##` heading (the plan helper rejects it).

`Skills Report` · `Agents Report` · `Cross-Layer Integrity` · `Replaced-Skill Sentinel` · `Behavioral Grading` · `Issues to Fix` (hard fail → should-fix → minor) · `Dropped (failed reproduction)`.

## Gotcha

| Gotcha | Fix |
|---|---|
| Flagging a path "missing" from a stale earlier scan | Re-list it now — paths drift between scan and verify |
| Passing an agent file that has `model`, `maxTurns`, or `disallowedTools` | omp has no `maxTurns` or `disallowedTools` key, and the pipeline emits no `model`; remove the key before the plan reaches approval |
| Letting an overlong or invalid YAML description through because the body is good | Fix frontmatter first — a loader skips a skill with invalid frontmatter before it reads the body |
| Passing a freshly-drafted skill on a 5-ref spot-check | Newly authored skills hallucinate APIs too — run `content-auditor.md` over every drafted/refreshed skill, all claims not a sample |
| Passing a baseline-check expectation because the output file exists | Open the file and quote the content that proves the expectation; existence alone is surface compliance |

## Sources

The behavioral grading rules adapt the grader agent from the Anthropic `skill-creator` skill (Apache-2.0), paraphrased for the docks plan record: https://github.com/anthropics/skills/blob/main/skills/skill-creator/agents/grader.md
