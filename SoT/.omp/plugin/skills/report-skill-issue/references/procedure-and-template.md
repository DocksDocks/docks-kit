# Skill issue reporting procedure, template, and pre-filing scans

Detailed commands, draft-only URL builders, security-report steps, issue
template, gotchas, and pre-filing redaction scans for `SKILL.md`.

## Contents

- [Stage 1 and 2: confirm and identify the loaded copy](#stage-1-and-2-confirm-and-identify-the-loaded-copy)
- [Stage 3: search for an existing report](#stage-3-search-for-an-existing-report)
- [Stage 4: decide which repositories are public](#stage-4-decide-which-repositories-are-public)
- [Stage 5 and 6: approval and filing](#stage-5-and-6-approval-and-filing)
- [Without gh, or without a way to ask](#without-gh-or-without-a-way-to-ask)
- [Security problems](#security-problems)
- [Template](#template)
- [Gotchas](#gotchas)
- [Check before filing](#check-before-filing)

## Stage 1 and 2: confirm and identify the loaded copy

Re-read the instruction or file that failed in the copy that the runtime
loaded. Copy the instruction verbatim with its heading. For a script, record
its path relative to the plugin root and the failing command. Rule out user
environment issues (missing tool, old CLI, permission or network failure,
uncovered project setting) and your own deviation (compare word by word).

Report when the instruction, followed as written, gives a wrong or unsafe
result, names a nonexistent command or option, contradicts another shipped
instruction, or when a shipped script fails on valid input. If you cannot find
the cause, say so; do not guess. If the quoted text does not say what the user
reports, do not draft a defect report: quote what the skill actually says and
look for the real source (another skill, a project file, or injected text).
Incident advice (such as rotating an exposed credential) still applies.

Read only the copy that the runtime loaded, not a checkout of
DocksDocks/docks-kit or another copy. For an earlier session, use the copy its
log shows; otherwise use the installed copy and state that in the draft. In
that copy, the plugin root holds `skills/<skill>/SKILL.md` (or `package.json`
for an agent, omp extension, or script). Write `unknown` for any unreadable
fact; never guess a version or digest.

| Fact | Where to read it |
|---|---|
| `<plugin>:<skill>` | `name` in plugin root `package.json` and `name` in skill frontmatter (or path relative to plugin root for agent/extension/script) |
| docks-kit version | `version` in plugin root `package.json` (equals `docks-kit --version`; if they differ, report both) |
| SKILL.md digest | First 12 characters of SHA-256 of the read `SKILL.md` (`unknown` if neither `sha256sum` nor `shasum` exists) |
| Reference file and digest | When the offending instruction lives in an extracted reference file under `references/`, that file's path relative to the plugin root (`skills/<skill>/references/<file>.md`) and the first 12 characters of its own SHA-256 digest (`none` if the instruction is in `SKILL.md`) |
| omp version | Output of `omp --version` |
| Model | Model name if the runtime shows it |

```bash
# Run in the plugin root.
grep -m1 '"name"' package.json
grep -m1 '"version"' package.json
docks-kit --version
{ sha256sum skills/<skill>/SKILL.md 2>/dev/null || shasum -a 256 skills/<skill>/SKILL.md; } | cut -c1-12
# When the offending instruction lives in a reference file, hash it too:
{ sha256sum skills/<skill>/references/<file>.md 2>/dev/null || shasum -a 256 skills/<skill>/references/<file>.md; } | cut -c1-12
```

Maintainers compare the digest with
`git show cli-v<version>:SoT/.omp/plugin/<relative-path> | sha256sum` (for
`skills/<skill>/SKILL.md` and, when applicable,
`skills/<skill>/references/<file>.md`). Release tags use `cli-v<version>`
(`gh release list --repo github.com/DocksDocks/docks-kit` lists them; skip this
lookup on an unsolicited run). If the user's version is older than the latest
release, note that in the draft.

## Stage 3: search for an existing report

Search open and closed issues using only public words (the skill name and two
or three words from the symptom):

```bash
gh issue list --repo github.com/DocksDocks/docks-kit --state all --search "<skill name> <key words>"
gh issue view <n> --repo github.com/DocksDocks/docks-kit --comments
gh pr list --repo github.com/DocksDocks/docks-kit --state open --search "<skill name> <key words>"
gh pr view <n> --repo github.com/DocksDocks/docks-kit
```

| Search result | Action |
|---|---|
| Open issue describes the same problem | Draft a comment adding only new facts (version, runtime, or new reproduction) |
| Open pull request fixes the problem | File nothing new; give the user the PR URL. If a fact is missing, draft a comment on the issue the PR closes, or give the user the fact as text with the PR URL if it closes no issue |
| Closed issue fixed it in a later docks-kit version | File nothing; tell the user to run `docks-kit update` |
| Closed issue matches and problem remains in latest version | Draft a new issue linking the closed one |
| No match | Draft a new issue |

If `gh` is missing or fails (not logged in, network error, rate limit), search
at `https://github.com/search?q=repo%3ADocksDocks%2Fdocks-kit+is%3Aissue+<url-encoded key words>&type=issues`.
If neither search works, write the draft anyway, note that duplicate search did
not run, and give the search URL for the user to open before filing. Never
claim no report exists.

## Stage 4: decide which repositories are public

Put one problem per issue (two problems get two drafts). Keep quotes exact,
trim command output to failing lines, and give times in UTC.

Before naming any repository, check whether it is public from `git remote -v`
(not gh's default repo). Parse host, owner, and name from each remote URL. For
each `github.com` remote, run:

```bash
gh repo view github.com/<owner>/<repo> --json visibility --jq .visibility
```

Write the host and repo explicitly so `GH_REPO` and `GH_HOST` cannot redirect
it. The project is public only when it has at least one remote, every remote is
on `github.com`, and every lookup prints `PUBLIC`. No remote, another host,
unreadable URL, or failed lookup means private. For a private project:

- Omit every remote's owner and name.
- Omit project issue/PR titles and branch names.
- Write issue/PR numbers without `#` in prose (e.g. "issue 123 in a private
  repository") so GitHub does not cross-link to DocksDocks/docks-kit#123.
  Inside code spans and fenced blocks `#123` does not link, so numbers there
  may keep `#`, but still replace private owners, repo names, titles, and
  branch names with placeholders like `<private-repo>`.

Check every other repository named in the draft the same way. Without `gh`,
every repository other than DocksDocks/docks-kit is private.

## Stage 5 and 6: approval and filing

On the draft-only route, skip stage 5. Otherwise show in the final message of
your turn:

- the target (new issue in DocksDocks/docks-kit, or comment on issue #n);
- the exact title and body;
- the exact command you will run and the active GitHub account
  (`gh auth status --hostname github.com --active`).

Ask the user to approve or change each draft, then end your turn.

After approval, write the approved title and body unchanged to two new
temporary files, run the scans in [Check before filing](#check-before-filing),
and verify `gh api --hostname github.com user --jq .login` prints the exact
approved account (otherwise remove both files, tell the user, and stop). Then
file the text, delete both temporary files, and give the user the issue or
comment URL that `gh` prints:

```bash
title=$(mktemp)
body=$(mktemp)
# Write the approved title to "$title" and body to "$body" with your file tool, then:
gh issue create --repo github.com/DocksDocks/docks-kit --title "$(cat "$title")" --body-file "$body"
# Or for a comment:
gh issue comment <n> --repo github.com/DocksDocks/docks-kit --body-file "$body"
rm -- "$title" "$body"
```

Use `--body-file` (never `--body`) and `$(cat "$title")` so the shell never
alters backticks, `$`, or quotes. Do not add labels or assignees. If private
data ever lands on a public issue or comment, edit it out and tell the user to
delete the old revision in the GitHub web UI ("edited" -> select revision ->
"Delete revision from history"), because no API call deletes revisions.

## Without gh, or without a way to ask

Use the draft-only route when `gh` is missing, not logged in to `github.com`,
unavailable, or the run cannot ask the user (headless, scheduled, or isolated
subagent). File nothing, ask for no approval, do not install `gh`, and do not
ask for a token. Print the draft and a prefilled URL (built via script from
temporary files, which you remove afterward) as your final message and stop:

```bash
# Node
node -e 'const fs = require("fs"); const [t, f] = process.argv.slice(1); const title = fs.readFileSync(t, "utf8").replace(/\r?\n$/, ""); console.log("https://github.com/DocksDocks/docks-kit/issues/new?title=" + encodeURIComponent(title) + "&body=" + encodeURIComponent(fs.readFileSync(f, "utf8")))' "$title" "$body"
# Python
python3 -c 'import sys, urllib.parse as p; t, f = sys.argv[1:]; t = open(t, encoding="utf-8").read(); t = t[:-1] if t.endswith("\n") else t; print("https://github.com/DocksDocks/docks-kit/issues/new?title=" + p.quote(t, safe="") + "&body=" + p.quote(open(f, encoding="utf-8").read(), safe=""))' "$title" "$body"
```

If no script can run or the full URL exceeds ~6,000 characters, provide title
and body as text to paste at `https://github.com/DocksDocks/docks-kit/issues/new`.
For a comment on an existing issue, provide the text and
`https://github.com/DocksDocks/docks-kit/issues/<n>`.

## Security problems

A skill, agent, omp extension, or script that exposes secrets, runs unsafe
commands, or weakens access control never becomes a public issue or comment,
even redacted. Instead:

1. Tell the user to rotate every exposed credential immediately.
2. Draft the report with every section of the template below and put
   "Private security report" above the title.
3. Give the draft to the user to send privately to the DocksDocks account on
   GitHub (not an issue, comment, discussion, or PR). Give no prefilled URL.
4. If private vulnerability reporting is enabled
   (`gh api --hostname github.com repos/DocksDocks/docks-kit/private-vulnerability-reporting`
   prints `{"enabled":true}`), the user can submit via the repository's
   Security tab instead.

## Template

First line is the title; body starts at `## Summary`. Write `none` in any empty
section; never drop a section.

```markdown
Title: <plugin>:<skill>: <symptom in one line>

## Summary

<Two or three sentences: what the skill told the agent to do, what went wrong, and the effect on the work.>

## Skill

- Skill: `<plugin>:<skill>` (or the agent, omp extension, or script path relative to the plugin root)
- docks-kit version: <x.y.z or unknown>
- SKILL.md digest: <first 12 characters of the SHA-256 digest, or unknown>
- Reference file: <path relative to plugin root, e.g. skills/<skill>/references/<file>.md, or none>
- Reference digest: <first 12 characters of the SHA-256 digest of that reference file, or none>
- omp: <version or unknown>
- Model: <model name or unknown>

## What the skill says

Under "<heading>" in `<file path relative to plugin root>`:

> <the instruction, quoted exactly>

## What happened

<What the agent did when it followed the instruction as written. Exact error text and trimmed output in fenced blocks. UTC timeline table when timing matters.>

## Expected

<What the instruction should have produced.>

## How to reproduce

1. <Minimal steps in a generic project, with no private names.>

## Workaround

<What worked instead, or none.>

## Suggested change

<Optional: the change to the skill text or script that would fix the problem.>
```

## Gotchas

| Gotcha | Do instead |
|---|---|
| Redacted secret still shows prefix or length (`ghp_1a2b...`) | Name the variable only (`GH_TOKEN`); show no part of the value |
| Full command output carries paths, hostnames, user names | Trim to failing lines; use paths relative to project or plugin root |
| Search query carries private words | Search with skill name and words from the instruction only |
| Private branch name from `gh issue develop` carries issue title | Leave the branch name out |
| Reproduction relies on private project | Reduce to a generic project or minimal setup |
| Temporary title or body file remains on disk | Remove both temporary files after filing |

## Check before filing

Verify before showing the draft and again before filing:

- Title has form `<plugin>:<skill>: <symptom>` and names one problem.
- Every template section is present (`none` when empty).
- "What the skill says" quotes the loaded copy's exact instruction and heading.
- Duplicate search ran (stage 3), or the message states it did not and gives
  the search URL. Additions to an existing issue target a comment on it.
- Message names target, plus command and GitHub account off the draft-only
  route (or prefilled link / paste text and no command/account on draft-only).
- No secret/token, private repo/org/customer/person name, internal hostname,
  absolute machine path, proprietary code/data, private title, private branch
  name, or `#<n>` prose reference for a private project.
- Not a security problem (private draft only if it is).
- Before filing: user approved this exact title and body after seeing it.

Run all three scans on `"$title"` and `"$body"` (and manually read for other
private names, hostnames, titles, branch names, and private `#<n>` prose refs).
For scan 2, pass one `-e` for each owner and each repository name from the
project's remotes (stage 4); for a private project, it must print nothing:

```bash
# 1. Machine paths and token-shaped strings (must print nothing)
grep -nE '/home/[^/ ]+/|/Users/[^/ ]+/|[A-Za-z]:\\Users\\|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_|AKIA[0-9A-Z]{16}|xox[abprs]-|BEGIN [A-Z ]*PRIVATE KEY' "$title" "$body"

# 2. Project remote owners and repos (pass one -e per remote owner and per repo name; must print nothing for a private project)
grep -n -i -F -e '<owner>' -e '<repo>' "$title" "$body"

# 3. Every GitHub repo reference (verify PUBLIC via stage 4, or remove on an unsolicited run)
grep -noE 'github\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+|[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+#[0-9]+' "$title" "$body"
```
