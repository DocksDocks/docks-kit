---
name: code-guardrails
description: "Use when setting up strict linter rules for TypeScript (oxlint, anti-slop), Rust (clippy), Swift (SwiftLint), Python (Ruff), or Bash (ShellCheck), or when code repeats raw numbers, strings, or test data instead of one named constant. Adds missing rules to the existing lint config, maps derived constants to one owner, and reports each change. Not for a lint error that tempts a suppression (use lint-no-suppressions), naming or comments (use code-clarity), or repo-wide sweeps (use refactor)."
metadata:
  updated: "2026-12-22"
---

# Code Guardrails

This skill does two jobs:

1. It adds strict linter rules to the project, so a tool rejects the problem on every run.
2. It applies the rules that no linter can check: one owner for each value,
   constants built from other constants, test data, and data read from its owner.

<constraint>
Each value has one owner. Before you write a literal that has a meaning, search
the project for an existing constant, config field, enum, or generated type with
the same meaning. If one exists, import it. Do not import a constant only because
its value is equal: two meanings that share a value get two names. If none exists,
define it once in the module that owns that domain, and build related values from
it (`MIB = BINARY_STEP * KIB`, not `1048576`). A second definition drifts: one
copy changes, the other copy does not, and the bug appears only at run time.
</constraint>

<constraint>
When the project has a lint config, change it only by adding rules. Do not loosen,
remove, or reorder an existing rule, and do not change the linter or formatter that
the project chose. Report every rule you add.

**Approval gate.** Ask the user with the omp `ask` tool before a network step, and
do not run the step until the user approves. A network step is any command that can
reach the network: an install, a download, a package runner, a dependency resolve, a
build or plugin that resolves packages, a remote config, or a remote lookup such as
`git ls-remote`. When you cannot tell that a command stays offline, treat it as a
network step. An error, cancel, timeout, empty, or default result of `ask` is not
approval, and silence is not consent: do not take the step, put the proposal and the
open questions in your final message, and end the turn. An ambiguous answer is not
approval: show the proposal again and ask again. When `ask` is not available (for
example, in a headless subagent or a print-mode run), do the same as after an error.
Do not ask in plain reply text when `ask` is available. Do not invent a tool call. An
approval covers only the action that the user approved. An install approval does not
create or change a config.

To create or change a config, follow the Detect rules of the matching reference.
Propose a first config only for the exact file that the Verify command loads: the
linter reads that file by its documented discovery, and the command passes no flag
that skips or replaces it. When the project has no lint command, use the standalone
Verify command of the reference. When you cannot establish that file, or the reference
gives no config for the linter, report what you found and ask. Show the config and ask
before you create it. For Python, the Detect rules of `references/python.md` replace
this paragraph.

**Verify rule.** Verify with the project's own lint command, unchanged: the same
executable, version, arguments, working directory, and environment that the project
or its CI uses. When that command is a network step, or when you cannot tell, take the
approval gate first. Never substitute another executable, version, config, or
directory. When the command cannot run here, report that verification did not run.
</constraint>

<constraint>
When the project has the raw-number lint rule, keep it on in test files. In tests,
import production constants for inputs and configuration. When a test checks a
constant or a value computed from constants, put the expected result in a named
literal constant. An assertion such as `expect(MIB).toBe(BINARY_STEP * KIB)` repeats
the code under test, so it passes even when the definition is wrong.
</constraint>

## When to use

- A project has no linter, or its linter runs with default rules only.
- Code repeats the same number, string, unit, limit, path, URL, key, or error code.
- A value is defined in two places, or a module copies a default that another module owns.
- A derived value is written as its computed result (`86400`, `1048576`).
- Tests repeat magic values, or assert a constant against itself.

Not for: lint suppressions (`lint-no-suppressions`), naming or comments (`code-clarity`), closed state unions or newtypes (`type-safety-discipline`), repo-wide dead-code sweeps (`refactor`), or diff bug/security review (`code-review`).

## Workflow

Do only the jobs that the request asks for:

- **Lint setup**: steps 1, 2, 3, and 6.
- **Value mapping**: steps 4, 5, and 6. Do not change a lint config. When the
  request names one value, map that value only, and list the other candidates in
  the report.
- **Both jobs**: all steps.

1. **Detect.** List project languages and lint configs, then load the matching
   reference below. Formatters (oxfmt, Prettier, rustfmt, swift-format,
   `ruff format`, shfmt) change layout only and do not catch raw values.
2. **Add missing rules.** Compare the existing config with the reference config,
   add missing rules, and keep every stricter existing rule.
3. **Run the linter.** Follow the verify rule above. Fix each finding in code;
   if a fix seems impossible, follow `lint-no-suppressions`.
4. **Find scattered values.** Run the scan under [Find scattered values](#find-scattered-values)
   (full flags, caveats, and triage table in
   [`references/value-mapping.md`](references/value-mapping.md#find-scattered-values)).
   Linters miss repeated strings and most repeated numbers.
5. **Map the values.** Move each repeated or copied value to its domain owner
   and replace every use with an import, following the constant-map, data-owner,
   and test-data rules in [`references/value-mapping.md`](references/value-mapping.md).
6. **Report.** End with one table row per change (`| Change | File | Reason |`,
   see the sample report in
   [`references/value-mapping.md`](references/value-mapping.md#report)), then
   list uninstalled tools and open questions.

## Find scattered values

Run from the repository root (outside the omp bash tool, replace
`skill://code-guardrails` with the skill folder path; see
[`references/value-mapping.md`](references/value-mapping.md#find-scattered-values)
for pathspec options, caveats, environment rules, and candidate triage).
Before you run the command, remove any shell function named `command`, and turn
on a `command` builtin that `enable -n command` turned off: each one changes
the start line:

```bash
\command /usr/bin/env -u POSIXLY_CORRECT -u BASH_COMPAT -u BASH_XTRACEFD -u TMOUT \
  -u FUNCNEST -u EXECIGNORE bash --noprofile --norc -p -s -- \
  < skill://code-guardrails/scripts/find-scattered-values.sh
```

A line starting with `scan failed` or a nonzero exit means the scan failed, not
"no repeated values".

## References

| Reference | Load when |
|---|---|
| [`references/value-mapping.md`](references/value-mapping.md) | On value-mapping jobs (steps 4-6) for the constant map, data owners, scattered-value scan options and triage, test data, gotchas, and sample report |
| [`references/typescript.md`](references/typescript.md) | At steps 1-3 when the project uses TypeScript or JavaScript (oxlint, upstream anti-slop ruleset) |
| [`references/rust.md`](references/rust.md) | At steps 1-3 when the project uses Rust (clippy `[lints.clippy]` or `[workspace.lints.clippy]`) |
| [`references/swift.md`](references/swift.md) | At steps 1-3 when the project uses Swift (SwiftLint) |
| [`references/python.md`](references/python.md) | At steps 1-3 when the project uses Python (Ruff) |
| [`references/bash.md`](references/bash.md) | At steps 1-3 when the project uses Bash or sh (ShellCheck) |

## BAD / GOOD

```ts
// BAD: raw results, no units, and a second copy of the limit in another file
if (file.size > 10485760) throw new Error("File too large");
setTimeout(retry, 30000);
// src/api/upload.ts repeats: const limit = 10485760;

// GOOD: one owner, derived values, units in the names, imports elsewhere
// src/limits.ts
export const BINARY_STEP = 1024;
export const KIB = BINARY_STEP;
export const MIB = BINARY_STEP * KIB;
const MAX_UPLOAD_MIB = 10;
export const MAX_UPLOAD_BYTES = MAX_UPLOAD_MIB * MIB;
const MS_PER_S = 1000;
const RETRY_DELAY_S = 30;
export const RETRY_DELAY_MS = RETRY_DELAY_S * MS_PER_S;

// src/api/upload.ts
import { MAX_UPLOAD_BYTES, RETRY_DELAY_MS } from "../limits";
if (file.size > MAX_UPLOAD_BYTES) throw new Error("File too large");
setTimeout(retry, RETRY_DELAY_MS);
```

## Verification

- After lint setup, the project's lint command passes with the new rules (see the verify rule).
- After value mapping, rerun the scattered-value scan; every remaining repeated
  value must have a reason in the report.
- Run the project tests. A moved constant must not change behavior.

## Report a problem with this skill

When this skill gives a wrong, outdated, or unsafe instruction, or a script that it ships fails, report the problem in the public DocksDocks/docks-kit repository. Use the `report-skill-issue` skill of the docks-kit kit plugin for the report. If that skill is not installed, do not file anything: give the user a draft instead. The draft names this skill and the docks-kit version, quotes the instruction, and states what happened and what you expected. Leave out secrets and private names.
