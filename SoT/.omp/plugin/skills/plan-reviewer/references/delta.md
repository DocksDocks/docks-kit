# Plan delta mode

The manager may choose the `delta` mode for a re-review after a repair. Use
this mode only when the dispatch names it. A delta round reviews the repair and
the parts of the plan that the repair can affect, because earlier rounds
reviewed the rest of the plan.

## Input

| Input | Content |
|---|---|
| Plan diff | The change from the export that the previous round reviewed to the current export |
| Previous round's comment file | The block that the manager posted for the previous round |
| Rejection comment file | The manager's evidence against findings of the previous round, when the manager rejected a finding. Its first line is `Rejected review findings, round <k>`. |
| Repair record file | The manager's list of the findings of the previous round that it fixed, each with its plan line and the class instances that it repaired. Its first line is `Repaired review findings, round <k>`. |
| Current export | The whole plan as it is now |
| Issue number and round number | The values for the heading |

Read the files that the dispatch names. Do not fetch the issue. When the plan
diff or the previous round's comment file is missing or cannot be read, run a
full review and use the full heading.

## Duties

1. Check each finding of the previous round. Decide from the current export and
   the repository whether the repair resolves it, and do not rely on the
   manager's summary of the repair. Mark the finding `resolved` or `open`.
   Repeat an open finding as a finding line with its kind when the Grade table
   of `SKILL.md` still grades it `blocking`, and as a note otherwise. For a
   finding that names a class, check each instance that the repair record lists,
   and search the export for instances that the list leaves out. An instance
   that still has the defect keeps the finding `open`, with that instance as a
   locator.
2. Review every changed line of the plan diff with the finding bar of
   `SKILL.md` and this file alone: load no checklist. Report a new finding only
   when it cites a changed line, or a line that a change made false, and quote
   that change; for example, a changed Research claim can make a step false.
   Grade it with the Grade table of `SKILL.md`. A new finding is `blocking`
   only when the changed line makes a step or an Acceptance command fail as
   written, when it removes the step or the row that a required Goal outcome
   needs, or when the finding is a `security_risk` finding. Write each other
   new finding as a note with its kind after `Note:`; the manager applies it
   without a new round.
3. Do not verify an unchanged claim again when no changed line affects it, and
   report no `research_gap` on unchanged Research. Research that a change made
   false is not unchanged Research for this duty: duty 2 covers it. This limit
   covers only a new finding: an open finding of the previous round, a
   `research_gap` included, stays under duty 1 until the repair resolves it.
   Write each other observation in the `Notes:` list, never a `security_risk`
   finding, and without a finding kind after `Note:`, so that the manager does
   not take it for a graded note.
4. Do not repeat a finding that the manager rejected with evidence. Mark it
   `rejected`.

Choose the verdict with the verdict rules of `SKILL.md`. Only open and new
findings that the Grade table grades `blocking` count toward it; an open finding
repeated as a note counts toward no verdict.

## Output

```markdown
### Plan review round <N>, delta

Plan-review: <pass|repair|blocked>

- [blocking] goal_fit - <locator> - <defect> - <fix> - class: <defect class>

Previous findings:

- Round-<k> finding on <locator>: resolved - <evidence from the current export>
- Round-<k> finding on <locator>: open - repeated above
- Round-<k> finding on <locator>: rejected - not repeated

Notes:

- Note: <kind> - <locator> - <new finding that the Grade table grades a note> - <fix>
- Note: <observation that is no finding>
```

Write one previous-findings line for each finding of the previous round, where
`<k>` is that round's number and `<locator>` is the locator of that finding.
The other output rules of `SKILL.md` (Output Format) apply. That includes the
`Notes:` list.
