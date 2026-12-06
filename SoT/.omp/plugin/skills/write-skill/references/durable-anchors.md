# Durable docs — the kit standard for long-lived text

## Contents

- [A. Durable doc or point-in-time artifact](#a-durable-doc-or-point-in-time-artifact)
- [B. One fact, one home](#b-one-fact-one-home)
- [C. Durable facts only](#c-durable-facts-only)
- [The durable-anchor grammar](#the-durable-anchor-grammar)
- [Behavior claims — cue must EXERCISE, not check existence](#behavior-claims--cue-must-exercise-not-check-existence)
- [Stale-tolerance line](#stale-tolerance-line)
- [Self-check (inline, no tooling required)](#self-check-inline-no-tooling-required)

This file is the one home of the durable-docs rules (A, B, C). Other skills restate the
rule they need inline; they do not copy this file.

## A. Durable doc or point-in-time artifact

A durable doc is read as the current state of the repo. Nobody in particular maintains it,
and it outlives the commit it cites. A point-in-time artifact carries a date and is read
against the commit it was written at.

| Artifact | Class | Anchor form |
|---|---|---|
| Every AGENTS.md node, every SKILL.md and `references/` file, knowledge-bundle concepts, README-style docs a skill writes into a user repo | **durable** | rules B and C; bare `path:NN` forbidden unless the path is fictional (teaching example), relative, and has no `.` or `..` part |
| Plan issues (every section, including `## Research`), review/security/refactor findings, pipeline working notes, incident notes, release evidence, dated audit records | **point-in-time** (EXEMPT) | `file:line` REQUIRED (precision at creation is the job) |

The test: *will anyone read this after the cited code has changed?* Yes → durable.
A fenced code block that teaches a BAD example is exempt inside a durable doc.
The exemption does not cover line anchors: a `path:NN` that is no URL host and whose path
has a `.` or `..` part, is absolute, or names a file, is a live line anchor inside or
outside a fence. The anchor scan of the
Self-check block reads fenced text too, and the repository gate does the same for the files
it covers.

## B. One fact, one home

1. Every fact has exactly one owning file. Other files name that file as a path in backticks
   (`scripts/AGENTS.md`) and do not restate the fact. A path to another folder is
   repo-root-relative, so an agent can open it from anywhere. A path inside the doc's own
   folder may be folder-relative (in `scripts/AGENTS.md`, `tests/idempotency.mjs`).
2. Use a plain backticked path by default. Use an `@path` import only when the target must
   always be in context: omp expands `@` imports at load time, so each import costs
   context in every session.
3. Copy a fact into a second file only when you delete it from the first.
4. A node stays actionable alone. It states the rules an agent needs to edit files in ITS
   folder; the node owns those rules. Facts owned elsewhere (commands defined in another
   folder, repo-wide policy, generated data) are pointers, not copies.
5. A pointer must resolve: resolve it against the doc's own folder first, then the repo root.
   A dead pointer is worse than a stale copy. A path that names a location in another
   project (a consumer repo, an upstream repo) is not a pointer; say whose path it is or use a URL.

```markdown
BAD  — (in api/AGENTS.md) Run lint with `pnpm lint --max-warnings 0`; the release
       script tags as vX.Y.Z and pushes both manifests.
GOOD — (in api/AGENTS.md) Lint and release commands: `AGENTS.md` (root) owns them.
```

## C. Durable facts only

NEVER write in a durable doc:

- a line anchor that the Self-check below reports, a line range of a cited file, or a `lines` range in `metadata.source_files`, even if it is accurate today;
- a live version, count, size, score, or date that changes when code changes ("9 tabs",
  "floor 14" as a bare number without its source, "v2.3");
- "currently", "as of today", "now has", "recently";
- an enumeration of things that change (nodes, skills, tables), UNLESS the list is the one
  home of that fact AND a gate or check compares it with disk. A routing table that a guard
  checks is allowed; a hand copy is not.

Write instead:

- the durable identity (symbol, file name, constant, config key) + purpose +
  `(verify: <command>)` that re-derives the volatile part;
- the RULE that produces a value ("must equal the highest X.Y file under migrations/"),
  never the value;
- a stable policy threshold that is itself the rule ("a node is at most 500 lines"). It is
  durable when this doc is the home of that rule or points at the file that enforces it.

```markdown
BAD  — The selftest has 62 checks.
GOOD — The selftest prints its check count on PASS (verify: `node test/selftest.mjs | tail -1`).
BAD  — The per-file review floor is 14.
GOOD — `src/config/limits.json` — `review.per_file_floor` — the per-file review floor
       (verify: `jq .review.per_file_floor src/config/limits.json`).
BAD  — Nodes: api/, web/, infra/ (hand list, no check).
GOOD — Every folder with its own rules has an AGENTS.md
       (verify: `git ls-files '*AGENTS.md'`).
BAD  — The schema is currently at migration 0042.
GOOD — The schema version must equal the highest `NNNN_*.sql` file under `migrations/`.
```

If a fact has no re-derivation source, either it is not volatile (state it plainly) or it
must not be asserted (omit it, or mark it explicitly unverified).

## The durable-anchor grammar

```text
`<path>` — `<symbol or config key>` — <one-line purpose> (verify: `<command that re-derives it>`)
```

- **path** — file or directory; the coarsest pointer that still routes a reader.
- **symbol** — function, type, config key, CLI flag: greppable, moves far less than lines.
- **purpose** — what the code is FOR; survives renames and rewrites, guides re-search when
  the pointer dies.
- **verify** — the command that re-derives the fact from source right now.

A line anchor is one edit away from a lie: every edit above the cited line shifts it. The
grammar form still works after the file gains 50 lines, and if the key is renamed the
purpose + verify command lead to the truth.

## Behavior claims — cue must EXERCISE, not check existence

A claim about what a tool DOES ("X enforces Y", "CI validates Y", "Z is automated") is the
most dangerous volatile fact: the tool can exist, run, and pass while it does less than the
sentence says. Only an input the tool claims to handle can show that. So a behavior claim's
cue is a **should-fail probe**, and a behavior claim you cannot probe is not written:

```markdown
BAD  — Author-script references are blocked by the lint guard.
       (existence-shaped: the guard exists and passes — proves nothing about coverage)
GOOD — Author-script references are blocked by the lint guard
       (verify: add `node tools/lint.mjs` to a doc body → the guard run must FAIL naming it; revert).
BAD  — Dependency-pin updates are automated.
GOOD — Dependency pins are bumped manually when upgrading
       (verify: `ls .github/dependabot.yml renovate.json` → none exist — no automation to rely on).
```

## Stale-tolerance line

Every durable doc a skill generates (a built skill, an emitted AGENTS.md node) carries this
line once, so a missed update degrades safely instead of misleading the next agent:

```markdown
Pointers here name concepts, not coordinates — if a path or symbol moved, trust the stated purpose and re-locate it (grep the symbol) before acting.
```

## Self-check (inline, no tooling required)

Before shipping a durable doc, run the block below from the repository root with the doc path as its argument (`bash -c "$block" _ <doc.md>`). For a draft that is not yet at its path, pass the draft first and its intended path second; the block refuses a link in either path. It refuses a doc whose path has a symbolic link in any component and scans nothing then. A `path:NN` that is no URL host and whose path has a `.` or `..` part, is absolute, or names a file from the root or from the folder of the doc, is a live line anchor;
a fictional relative example path without a `.` or `..` part is fine. Time words flag point-in-time phrasing:

```bash
f="$1"; y="${2:-$1}"; case "$y" in */*) d="${y%/*}" ;; *) d=. ;; esac
for x in "$f" "$y"; do
  x="${x%/}"
  while :; do
    if [ -L "$x" ]; then echo "refused: $x is a symbolic link; skill folders hold regular files only"; exit 1; fi
    case "$x" in */*) x="${x%/*}" ;; *) break ;; esac
    if [ -z "$x" ]; then break; fi
  done
done
LC_ALL=C awk '{
  s = $0; o = 0; F = 0
  while (match(s, /:[0-9]+/)) {
    i = o + RSTART; j = i - 1
    while (j > F && substr($0, j, 1) ~ /[A-Za-z0-9_.\/-]/) j--
    if (j < i - 1) {
      p = substr($0, j + 1, i - 1 - j); w = substr($0, 1, j); k = "lookup"
      if (p ~ /^\//) k = "absolute"
      if (p ~ /^\/\/[^\/]+$/ && w ~ /(^|[^A-Za-z0-9])[A-Za-z][A-Za-z]+:$/ && w !~ /(^|[^A-Za-z0-9])[Ff][Ii][Ll][Ee]:$/) k = "url"
      print NR ":" k ":" p ":" substr($0, i + 1, RLENGTH - 1); F = i - 1 + RLENGTH
    }
    o = i - 1 + RLENGTH; s = substr($0, o + 1)
  }
}' < "$f" | while IFS=: read -r n k p l; do
  case "$k/$p/" in
    url/*) ;;
    absolute/* | */./* | */../*) echo "live line anchor (convert to durable grammar): $f:$n $p:$l" ;;
    *) if [ -f "./$p" ] || [ -f "$d/$p" ]; then echo "live line anchor (convert to durable grammar): $f:$n $p:$l"; fi ;;
  esac
done
grep -niE '\b(currently|as of|now has|recently)\b' < "$f"   # rewrite each hit (rule C)
```

To run the block, save it to a file such as `anchor-check.sh`, load it with
`block=$(cat anchor-check.sh)`, and pass the doc path as one quoted argument:
`bash -c "$block" _ 'docs/guide.md'`. The `<doc.md>` above names that argument; it is not shell syntax.

By kit policy, an absolute path is any path that starts with `/`, whatever
the number of leading slashes (POSIX leaves exactly two implementation-defined;
the kit counts them as absolute too). It is a machine path, so it counts
whatever it names. Only a URL host is no absolute path, and the scan skips it
before any other check: `//` and a host with
no `/` right before the line number, after a scheme of two or more letters
that starts a word and is not `file`, as in `https://127.0.0.1:4010`. So
`file://x`, `file:///x`, `https://h/x`, `1http://h`, and `C://x` are absolute. The scan reads an anchor path only from ASCII letters,
digits, `_`, `.`, `/`, and `-`. In an anchor whose path holds another
character, such as the space of `docs/release notes.md:4`, it reads only the
part after that character (`notes.md:4`), so it can miss that anchor. The rule
still forbids such an anchor: find it by reading the doc.

Then read each number, version, and list in the doc: it needs a `verify:` cue, a rule that
produces it, an owning file it points to, or a check that compares it with disk. Leave
fictional relative teaching paths without a `.` or `..` part (`src/api/users.ts:87`) alone — they do not resolve and cannot drift.
