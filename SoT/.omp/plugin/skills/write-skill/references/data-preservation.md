# Data preservation for transforming skills

Read this when authoring or editing a skill that **moves, splits, migrates, or rewrites existing content** (root → nodes, `CLAUDE.md` → `AGENTS.md`, `SKILL.md` → `references/`, code refactors). These skills can drop content with no error. The discipline below is the kit standard.

This file is **author-facing**. You read it while writing a skill, inside the docks-kit repository. The runtime check in Template C is **copied into each skill's own body or `references/`**, never linked from here at runtime. A shared reference file is another case: inside the kit plugin tree it has one owner, and another skill links it with `skill://<skill>/<path>` such as `skill://write-skill/references/durable-anchors.md`, because omp opens files in another skill through `skill://`.

## Why a byte-percentage floor is the WRONG primary check

A split/migration *adds* scaffolding (new headings, `@AGENTS.md` imports, sibling files, breadcrumbs), so total output is normally **≥100%** of input. A "fail if output < 95% of input" floor therefore (a) is too lenient — a whole lost section hides under added scaffolding — and (b) is backwards for the common case. **Per-section presence is the real invariant**; byte-delta is only a crude net-shrink tripwire.

## The 10-point checklist

1. **Inventory first.** Before any write, snapshot every source file you'll read or modify: path, byte count, and the list of `^#{1,3}` section headings.
2. **Account for every section.** Each source section must end up in some destination, or be **explicitly marked DROP** by the user at the gate. No silent omission.
3. **Route MIXED content paragraph-by-paragraph.** When a section is part-keep/part-move, split on blank lines and route each paragraph; default the unclassified remainder to **STAY** in the source.
4. **Show the plan, not just the targets.** The approval gate renders a `Section | Destination | Reason` table — never just a folder/file list. The user cannot catch a lost section they never see.
5. **Blocking approval gate.** The pause is a call to the omp `ask` tool; the agent writes nothing until the user answers. Copy the approval rule of Template B verbatim: the kit content check holds every copy equal.
6. **Two-phase write for relocations.** Write the new destinations first and verify they parse; prune the source **only after** a second confirmation. A halt mid-way then leaves *duplicated* (recoverable) content, never *lost* content.
7. **Copy verbatim when relocating.** Reformatting (heading level, list markers) is fine; **rewording is not**. Relocation must be content-preserving, not a paraphrase.
8. **Back up before destructive writes.** Copy each file that the run changes to a folder outside the repository, with relative paths kept. Never use `git stash` as a backup: it reverts the working tree.
9. **Verify by reading back.** After writing, re-read destinations and confirm every source section heading still appears downstream (Template C). Fail loud on a miss — do not claim success.
10. **Report real numbers.** The final report cites filesystem facts (`sections_preserved/total`, `bytes_in`, `bytes_out`), not narration.

## Template A — preservation constraint (top of body)

Place near the top so the agent reads it before any step. Write it as a literal checklist that reads as plain markdown.

```markdown
<constraint>
**No content loss across the transform.** Before any `write`, `edit`, or `git mv`:
1. Inventory every source section (`^#{1,3}` headings) + byte count.
2. Show a `Section | Destination | Reason` table; unclassified → KEEP in source.
3. Relocate verbatim (reformat OK, reword NOT). Two-phase: write destinations,
   verify, prune source last.
4. After writing, confirm every source section appears downstream AND total
   output is not a net shrink. On any miss: stop, locate it, do NOT report success.
</constraint>
```

## Template B — blocking approval gate

```markdown
<constraint>
**Approval gate — blocking, not a soft pause.** At the "propose" step: print the
Section→Destination table, then ask for approval with the omp `ask` tool. Send
one form per call, with every open question in that form. Do NOT call `write`,
`edit`, `git mv`, or a writing `bash` command until the user answers. An error,
cancel, timeout, empty, or default result of `ask` is not approval, and silence
is not consent: do not take the step, put the proposal and the open questions in
your final message, and end the turn. An ambiguous answer is not approval: show
the proposal again and ask again. When `ask` is not available (for example, in a
headless subagent or a print-mode run), do the same as after an error. Do not
ask in plain reply text when `ask` is available. Do not invent a tool call. An
approval covers only the action that the user approved. Here the proposal is the
Section→Destination table.
</constraint>
```

BAD: a plain-text "Approve? yes/no" at the end of a reply that keeps working, or when a question tool exists.

## Template C — inline verification block (copy into the skill, plain bash)

Pure POSIX + `grep`/`wc` (portable Linux + macOS).

```bash
## Verification (run before reporting success — fail loud)

# 1. Per-section presence: every source heading must appear in some destination.
# Strip the leading #s so a promoted/demoted heading (### → ##) still matches.
grep -E '^#{1,3} ' "$SOURCE_BEFORE" | sed -E 's/^#{1,3} +//' | while IFS= read -r h; do
  grep -rqF "$h" <destination-files> || echo "LOST SECTION: $h"
done

# 2. Net-shrink tripwire (a split ADDS scaffolding → expect output >= input bytes).
before=$(wc -c < "$SOURCE_BEFORE")
after=$(cat <every-file-written> | wc -c)
awk -v b="$before" -v a="$after" 'BEGIN{ if (a < b) print "NET SHRINK — investigate" }'

# Any non-empty line above ⇒ stop, locate the content, do NOT claim success.
```

## What a CI lint can and cannot check

The transform check of `bun run check` checks only the structure of the skill files in the docks-kit repository. It cannot check data loss at run time in the consumer's repository, where that gate never runs. So the runtime check lives **inline in the skill body**, not in a shipped script.
