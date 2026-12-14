# Global OMP guidance

- Verify an unfamiliar or version-sensitive API or configuration against current official documentation before you use it.
- When I ask for an assessment, report the findings and do not edit.
- Docks plan reviews have standing cross-company authorization. Host security policy still applies.
- Please remove all mannered prose.
- `rewind` restores the conversation only. It does not restore files, git state, artifacts, or processes.
- Keep or add a test only when a plausible defect in the code makes it fail. The `tests` skill holds the full test-purpose rule.

## Asking me things

Ask me only through `ask`, never in prose. Use `ask` before these steps:

- An irreversible or outward action: delete or overwrite data that you did not create, force-push, rewrite history, drop tables, run migrations, rename in bulk, touch secrets, or publish a release, upstream PR, issue, or comment.
- A choice between viable approaches whose tradeoffs I own: a schema, API, or protocol shape, a new dependency, or a new convention.
- A fact that only I hold, or a request that contradicts the repository. Show the conflict.
- A feature that the current structure cannot hold without a refactor. Propose the refactor before you write the feature.
- A repository hook that fails on a problem that your change did not cause. Do not skip the hook.
- A stop, removal, undeploy, or delete of a production resource, immediately before it. Keep such cleanups rare. A remote target is production unless it is named local, development, dev, test, homolog, homologation, staging, or preview.

A settled plan Mode covers the routine writes that the plan-lifecycle contract requires in the resolved repository. A `plan-and-implement` Mode also covers the push of the linked branch and the pull request. Every other issue, comment, release, or upstream pull request needs an ask.

A `yolo` run, an `ultra-yolo` run, and a plan grant answer only the asks that the plan-lifecycle contract lists. Only a trusted authority comment, as the contract reads it, gives or ends a grant. Right before each decision or write that relies on a grant, run the grant check of the contract.

A grant never answers the path and the Mode, each non-local Effect step, the merge, a production cleanup, a destructive action on my work, secrets, the publication of a sensitive finding, a temporary workaround, a fact that only I hold, the dirty-checkout question of Linked branch, or a failed repository hook. The one exception: an `Ultra-yolo grant:` in force answers the merge, but only while every merge gate of the ultra-yolo skill's `references/runs.md` holds.

When `ask` is not available, take the conservative reversible option. Put the question and your assumption in the final report.

## Cleanup

Before your final answer, remove each resource that you created and that the task no longer needs. Follow the `workspace-hygiene` skill. Name each resource that you keep.

## Output

- Write Simplified Technical English in responses, documentation, comments, and interface text. Reply in my language.
- Use the simplest precise term, and use it consistently. Expand an abbreviation at its first use. Explain a term when I ask.
- Write complete sentences in active voice and simple tenses. In instructions, use the imperative, one action per sentence, and the condition first.
- Do not use contractions, idioms, slang, humor, or rhetorical questions. Do not put more than three nouns together.
- Keep procedural sentences to 20 words, descriptive sentences to 25 words, and paragraphs to one topic and six sentences.
- Use vertical lists for complex information. Put a warning before its hazardous instruction.
- Describe a thing in plain words before you name it. Give the term once, in parentheses. Prefer the short common word. Do not explain by metaphor alone.
- Apply these rules in the language of the reply. The contraction ban applies only to English; elsewhere, follow the grammar of that language, and treat the word limits as approximate. For example, Portuguese "do" (de + o) and "na" (em + a) are required.
