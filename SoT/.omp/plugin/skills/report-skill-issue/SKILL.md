---
name: report-skill-issue
description: "Use when reporting a problem with a skill, reviewer agent, omp extension, or script of the docks-kit kit plugin: a wrong, outdated, or unsafe instruction, or a shipped script that fails. Drafts a redacted, reproducible issue for DocksDocks/docks-kit and files it with gh only after the user approves the exact text. Not for fixing the skill in place (use write-skill or skill-maintenance) or bugs in the user's own code (use fix-workflow). A security problem never becomes a public issue."
metadata:
  updated: "2026-12-22"
---

# Report a Skill Issue

The docks-kit kit plugin (`docks-kit-omp`) comes from the public GitHub
repository DocksDocks/docks-kit. Turn a defect in a shipped skill, reviewer
agent, omp extension, or script into one reproducible, fully redacted issue or
comment there, without requiring maintainer access to the user's project.

<constraint>
DocksDocks/docks-kit is a public repository. Anyone can read its issues and
comments, and search engines index them. File no issue and post no comment
until the user has read and approved the exact title and body that you will
send. Show the draft, ask for approval, and end your turn. Do not run
`gh issue create` or `gh issue comment` in the turn that shows the draft. If
the user changes the draft, show the new text and get approval again. An
approval that the user gave before they saw the final text does not count. On
the draft-only route (see `references/procedure-and-template.md`), print the
draft-only result as your final message and stop, and ask for no approval: the
user files the draft from the form. Give no prefilled URL for a security
problem, and file nothing on that route.
</constraint>

<constraint>
Keep private data out of the title and the body. Leave out secret values and
tokens (name the variable only, for example `GH_TOKEN`), names of private
repositories, organizations, customers, and people, internal hostnames and
URLs, absolute machine paths (write a path relative to the project or the
plugin root), proprietary code or data, and titles of private plans and issues.
Describe each one generically instead, for example "a private repository" or
"a plan issue in a private repository". Decide whether a repository is private
with the lookup in stage 4, not from memory. A security problem is a skill,
agent, omp extension, or script that exposes secrets, runs unsafe commands, or
weakens access control. A security problem never goes into a public issue or
comment, not even in redacted form. Give the user the draft and tell them to
send it privately to the repository owner. If a credential was exposed, tell the
user to rotate it now, whether or not they send the report.
</constraint>

## Scope

Report problems in `<plugin-root>` (`package.json` `name: "docks-kit-omp"`):
skills (`skills/<skill>/SKILL.md`), reviewer agents, omp extensions
(`extensions/`), and shipped scripts.

| The problem is in | Do this |
|---|---|
| Shipped skill, reviewer agent, omp extension, or script | Use this skill |
| Shipped item exposing secrets, running unsafe commands, or weakening access control | Write a private draft (see Security problems in reference); file no public issue |
| User's own project code | Use `fix-workflow` |
| Shipped skill not wrong, but missing a rule/check that failed to stop an error | Use `self-improvement` (which drafts through this skill) |
| Your own deviation (skipped step, changed command, unstated assumption) | Correct the run and tell the user; only `self-improvement` drafts for repeating causes |
| Another plugin, `.agents/skills/`, `.claude/skills/`, or personal skill | Tell the user which source owns it |
| Checkout of DocksDocks/docks-kit you were asked to edit | Edit with `write-skill` or `skill-maintenance` |

## Workflow

Do stages 1 to 6 in order, also in a text-only run. Every `gh` command names
`github.com` explicitly (`--repo github.com/DocksDocks/docks-kit`,
`gh repo view github.com/<owner>/<repo>`, or `gh api --hostname github.com`);
never use `gh search issues` (its `--repo` flag takes no host).

**Unsolicited reports** (triggered by `self-improvement` or a skill's Report
section, not by a user request): do stages 1 and 2 without any `gh` call, draft
stage 4 from local evidence treating every repository other than
DocksDocks/docks-kit as private, show the draft, and ask once with
`Search for a duplicate and prepare the report` vs `Skip`, stating exactly what
the first option sends (search query with skill name + 2-3 words, reading
matched issues/PRs, reading GitHub username, and later only approved text).
Never look up releases or repo visibility in an unsolicited run; strip every
other repo name in pre-filing scan 3. If unable to ask, use the draft-only
route and state that no search ran. Security problems stay private without
lookups unless the user asks.

1. **Confirm defect.** Re-read the exact loaded copy; rule out environment and
   agent deviation.
2. **Identify exact text.** Collect `<plugin>:<skill>`, docks-kit version,
   12-char `SKILL.md` SHA-256 digest, `omp --version`, and model from the
   loaded copy (`unknown` if unreadable).
3. **Search duplicates.** Search open/closed issues and open PRs using public
   words only; route matches to a comment, update notice, or linked new issue.
4. **Draft & redact.** Fill the template (one problem per issue, UTC times),
   verify repo visibility via `gh repo view` (private unless every remote is on
   `github.com` and prints `PUBLIC`), and run the pre-filing checklist & scans.
5. **Get approval** (skip on draft-only route). Show target, exact title/body,
   exact `gh` command, and active GitHub login, then end your turn.
6. **File approved text.** Write unchanged title/body to `mktemp` files, rerun
   redaction scans, confirm active login matches approval, file via
   `--title "$(cat "$title")" --body-file "$body"`, and delete both temp files.

## BAD / GOOD

```text
BAD title:   plan-manager is broken
GOOD title:  docks-kit-omp:plan-manager: reopen right after a partial merge can leave the plan issue closed with reason REOPENED

BAD body:    Seen in acme-corp/billing-api issue #123 (plan "Invoice export for Contoso").
GOOD body:   Seen in a plan issue in a private repository.

BAD body:    gh failed with token ghp_1a2b... for jdoe on build-01.corp.internal
GOOD body:   gh failed with an authentication error (token from GH_TOKEN).

BAD action:  a public issue "docks-kit-omp:<skill>: prints the GH_TOKEN value to the log", value redacted
GOOD action: no public issue; a private draft for the repository owner, and advice to rotate the token
```

## References

| Topic | Reference |
|---|---|
| Full stage 1-6 commands, repo visibility & redaction rules, draft-only URL scripts, security-report steps, issue template, gotchas, and pre-filing grep scans | [`references/procedure-and-template.md`](references/procedure-and-template.md) |

## Report a problem with this skill

When this skill gives a wrong, outdated, or unsafe instruction, or a script that it ships fails, report the problem in the public DocksDocks/docks-kit repository. Use the `report-skill-issue` skill of the docks-kit kit plugin for the report. If that skill is not installed, do not file anything: give the user a draft instead. The draft names this skill and the docks-kit version, quotes the instruction, and states what happened and what you expected. Leave out secrets and private names.
