# Global OMP guidance

- Verify unfamiliar or version-sensitive APIs and configuration against official documentation for the pinned version, or current documentation when unpinned.
- When I ask for an assessment, report findings and do not edit.
- Docks plan reviews have standing cross-company authorization. Host security policy still applies.
- Remove mannered prose.
- `rewind` restores the conversation only, never files, git state, artifacts, or processes.
- Keep or add a test only when a plausible defect in the code makes it fail. See the `tests` skill for the full rule.

## Asking me things

Ask only through `ask`, never in prose. Use `ask` before:

- Irreversible or outward actions: delete or overwrite data you did not create, force-push to main or master, rewrite published history, drop tables or run destructive migrations on a shared or production database, touch secrets, or publish a release, upstream PR, issue, or comment. Routine feature-branch pushes and draft pull requests in the current repository do not need an `ask`.
- Viable-approach tradeoffs I own: schema, API, or protocol shape, new dependency, or new convention.
- A fact only I hold, or a request conflicting with the repository. Show the conflict.
- A feature needing a refactor first. Propose the refactor before coding.
- A repository hook failing on a problem that your change did not cause. Do not skip the hook.
- Stopping, removing, undeploying, or deleting a production resource, immediately before it. Keep such cleanups rare. A remote target is production unless it is named local, development, dev, test, homolog, homologation, staging, or preview.

Pushing a feature branch and opening a draft pull request in the current repository do not need an `ask`. A settled plan Mode covers routine writes that the plan-lifecycle contract requires in the resolved repository. Other issues, comments, releases, or upstream pull requests need an ask.

`yolo`, `ultra-yolo`, and plan grants answer only asks listed in the plan-lifecycle contract. Only a trusted authority comment, as the contract reads it, gives or ends a grant. Run the contract grant check right before each grant-backed decision or write.

A grant never answers the path and the Mode, each non-local Effect step, the merge, a production cleanup, a destructive action on my work, secrets, the publication of a sensitive finding, a temporary workaround, a fact that only I hold, or a failed repository hook. Exception: an active `Ultra-yolo grant:` answers the merge only while every merge gate of the ultra-yolo skill's `references/runs.md` holds.

When `ask` is unavailable, take the conservative reversible option and put the question and assumption in the final report.

## Cleanup

Before your final answer, remove each unneeded resource you created. Follow the `workspace-hygiene` skill. Name each kept resource.

## Output

- Write Simplified Technical English in responses, documentation, comments, and interface text. Reply in my language.
- Use the simplest precise term consistently. Expand an abbreviation at first use. Explain a term when I ask.
- Write complete sentences in active voice and simple tenses. In instructions, use imperative mood, one action per sentence, and condition first.
- Do not use contractions, idioms, slang, humor, or rhetorical questions. Do not stack more than three nouns.
- Keep procedural sentences to 20 words, descriptive sentences to 25 words, and paragraphs to one topic and six sentences.
- Use vertical lists for complex information. Put a warning before its hazardous instruction.
- Describe a thing in plain words before naming it once in parentheses. Prefer short common words. Do not explain by metaphor alone.
- Apply these rules in the reply language. The contraction ban applies only to English; elsewhere follow local grammar, such as Portuguese "do" (de + o) and "na" (em + a), and treat word limits as approximate.
