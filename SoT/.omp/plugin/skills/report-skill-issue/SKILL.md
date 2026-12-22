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

**Unsolicited reports** (when the user did not ask you to report, such as
`self-improvement` or a skill's Report section): ask before the first request
to GitHub. Do stages 1 and 2 without any `gh` call, draft stage 4 from local
evidence treating the project and every other repository as private, show the
draft, and ask one question with `Search for a duplicate and prepare the
report` and `Skip`. State what the first option sends: a search of
DocksDocks/docks-kit with the skill name and two or three words of the problem,
a read of the matched issues and pull requests, a read of the user's GitHub
account name, and later only the text that the user approves. Proceed to GitHub
requests only if the user chooses `Search for a duplicate and prepare the
report`; after they choose it, these are the only requests to GitHub: the
commands of stage 3, the read of the account in stages 5 and 6, and the filing
of the approved text. Never look up a release or repository visibility in an
unsolicited run: every repository other than DocksDocks/docks-kit stays private
to the end, and in pre-filing scan 3 remove every other repository name instead
of looking it up. If unable to ask, use the draft-only route
([`references/procedure-and-template.md`](references/procedure-and-template.md#without-gh-or-without-a-way-to-ask))
and state that no search ran. Security problems keep their private route
([`references/procedure-and-template.md`](references/procedure-and-template.md#security-problems))
without the step-4 lookup unless the user asks.

1. **Confirm defect.** Re-read the exact loaded copy; rule out environment and
   agent deviation (see
   [`references/procedure-and-template.md`](references/procedure-and-template.md#stage-1-and-2-confirm-and-identify-the-loaded-copy)).
2. **Identify exact text.** Using the commands in
   [`references/procedure-and-template.md`](references/procedure-and-template.md#stage-1-and-2-confirm-and-identify-the-loaded-copy),
   collect `<plugin>:<skill>`, docks-kit version, 12-char `SKILL.md` SHA-256
   digest (and, when the offending instruction lives in an extracted reference
   file under `references/`, that reference file's path relative to the plugin
   root and its own 12-char SHA-256 digest), `omp --version`, and model from
   the loaded copy (`unknown` if unreadable). Skip release lookups on an
   unsolicited run.
3. **Search duplicates** (on an unsolicited run, only after the user chooses
   `Search for a duplicate and prepare the report`). Load the search commands
   and routing table in
   [`references/procedure-and-template.md`](references/procedure-and-template.md#stage-3-search-for-an-existing-report);
   search open/closed issues and open PRs using public words only.
4. **Draft and redact.** Load the template, visibility lookup, and pre-filing
   checklist and redaction scans in
   [`references/procedure-and-template.md`](references/procedure-and-template.md#template)
   (and `#stage-4-decide-which-repositories-are-public` and
   `#check-before-filing`). Fill every section (one problem per issue, UTC
   times). On a user-requested run, verify repo visibility via `gh repo view`
   (private unless every remote is on `github.com` and prints `PUBLIC`); on an
   unsolicited run, keep every repo other than DocksDocks/docks-kit private
   without calling `gh repo view`. Run all pre-filing checks and redaction
   scans.
5. **Get approval** (skip on draft-only route; security problems stop here with
   a private draft). Following
   [`references/procedure-and-template.md`](references/procedure-and-template.md#stage-5-and-6-approval-and-filing),
   show target, exact title and body, exact `gh` command, and active GitHub
   login, then end your turn.
6. **File approved text.** Using the commands in
   [`references/procedure-and-template.md`](references/procedure-and-template.md#stage-5-and-6-approval-and-filing),
   write unchanged title and body to `mktemp` files, rerun the redaction scans
   (`#check-before-filing`), confirm active login matches approval, file via
   `--title "$(cat "$title")" --body-file "$body"`, delete both temp files, and
   give the user the resulting issue or comment URL that `gh` prints.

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

| Reference | Load when |
|---|---|
| [`references/procedure-and-template.md`](references/procedure-and-template.md) | At stage 2 for identification commands, stage 3 for search commands and match routing, stage 4 for repo visibility lookups, issue template, and pre-filing redaction scans, stages 5-6 for approval/filing commands, or on the draft-only or security-problem route |

## Report a problem with this skill

When this skill gives a wrong, outdated, or unsafe instruction, or a script that it ships fails, report the problem in the public DocksDocks/docks-kit repository. Use the `report-skill-issue` skill of the docks-kit kit plugin for the report. If that skill is not installed, do not file anything: give the user a draft instead. The draft names this skill and the docks-kit version, quotes the instruction, and states what happened and what you expected. Leave out secrets and private names.
