# Value mapping, scattered-value scan, and test data

Detailed rules for constant ownership, reading data from its owner, running the
scattered-value scan, handling test data, and avoiding common guardrails traps.

## Contents

- [The constant map](#the-constant-map)
- [Read data from its owner](#read-data-from-its-owner)
- [Find scattered values](#find-scattered-values)
- [Test data](#test-data)
- [Gotchas](#gotchas)
- [Report](#report)

## The constant map

A constant map is the set of modules that own the project's named values. Each
domain has one module, and every other file imports from it.

| Value kind | Examples | Owner |
|---|---|---|
| Sizes and units | `KIB`, `MIB`, `MAX_UPLOAD_BYTES` | A units or limits module |
| Durations | `REQUEST_TIMEOUT_MS`, `CACHE_TTL` | The module that uses the timer, or a shared limits module |
| Closed sets of states | `"pending"`, `"active"`, `"cancelled"` | A union or enum (`type-safety-discipline`) |
| External names | env var names, header names, API paths, queue names | The boundary module that reads or sends them |
| Runtime settings | ports, URLs, feature flags | One config module that parses the environment once |
| Messages and codes | error codes, user-facing text keys | The error module or the text catalog |
| Generated contracts | API schemas, database types | The generated file; never copy its values by hand |

Rules for the map:

- Put the unit in the name: `TIMEOUT_MS`, `MAX_BODY_BYTES`, `RETRY_DELAY_S`. A
  bare `TIMEOUT = 30` makes the reader guess seconds or milliseconds.
- Build derived values from base values. A reader can check `BINARY_STEP * KIB`
  in one look.
- Use a name that states the meaning, not the value. `MAX_RETRIES = 3` is
  useful; `THREE = 3` is not.
- Group by domain. A single `constants` file for the whole project becomes a
  second place that every change must touch. Use it only in a small project.
- Do not name values that have no meaning beyond themselves: `0`, `1`, `-1` as
  loop bounds or indexes, and `2` in `x / 2` for a midpoint.

## Read data from its owner

Copied data is the same defect as a copied constant. Check these cases:

- **Configuration.** Parse the environment once in the config module. Other
  code imports the parsed value. It does not call `process.env`,
  `std::env::var`, `os.environ`, or `ProcessInfo` again with its own default.
- **Defaults.** A default lives next to the setting it belongs to. Do not
  repeat it in the caller, the command-line parser, and the documentation.
- **API and database data.** Use the generated or declared type. Do not write a
  second hand-made copy of a schema, a column list, or a status list.
- **Values that the system computes.** Read them from the source, such as a
  version from the package manifest, not from a copied string.

## Find scattered values

Run this command from the repository root. The scan reads the files that git
tracks and the new files that `.gitignore` does not exclude. It lists each
value that appears in 2 or more files, with the file count, the value, and each
`file:line` location.

```bash
\command /usr/bin/env -u POSIXLY_CORRECT -u BASH_COMPAT -u BASH_XTRACEFD -u TMOUT \
  -u FUNCNEST -u EXECIGNORE bash --noprofile --norc -p -s -- \
  < skill://code-guardrails/scripts/find-scattered-values.sh
```

- Scope: `*.ts *.rs *.swift *.py *.sh` by default. Add git pathspecs at the end
  of the command: a positive pathspec such as `'*.go'` replaces the default
  list, and an exclusion such as `':!vendor/'` narrows it. A file name that
  holds a newline gives wrong results; leave such a file out with an exclusion.
- Outside the omp bash tool, replace `skill://code-guardrails` with the path of
  this skill folder.

Matching rules and caveats:

- The checks match candidates on one line only. They count `'cache.key'` and
  `"cache.key"` as one string, and `1_024` and the Rust literal `1024u64` as
  `1024`.
- A value that repeats in one file only is not listed. A lone quote can pair
  with a later quote and hide a string, for example a Rust lifetime (`&'static`)
  or an apostrophe in a comment.
- A failed scan prints a line that starts with `scan failed` and returns a
  nonzero status. Do not read the empty output of a failed scan as "no repeated
  values".
- Before running the command, remove any shell function named `command`, and
  turn on a `command` builtin that `enable -n command` turned off: each one
  changes the start line.
- The scan commands receive only `PATH`, `HOME`, `TMPDIR`, `XDG_CONFIG_HOME`,
  `LANG`, `LC_*`, and `GIT_*`. When a Git setting of the project lives in
  another environment variable, run a copy of the script with that name added
  to its `case` list. The command needs `/usr/bin/env` with `-u`, and an `env`
  on `PATH` with `-0` and `-u` (GNU coreutils and macOS have both).

The output is a list of candidates, not a list of defects. The checks include
test files, so they also find a production value copied into a test constant.
Short values such as `10`, `30`, or `60` produce many candidates; check each
one that could be a limit, timeout, or size. Read each location and decide:

| Finding | Action |
|---|---|
| Same meaning in 2 or more places | Define one constant in the owning module and import it |
| A computed result such as `86400` or `1048576` | Replace it with a derived constant |
| Different meanings that share a value | Keep them apart, with two names |
| Log text, test names, or one-time messages | Leave them |

## Test data

- Import production constants for inputs, limits, and configuration. If the
  limit changes, the test follows it.
- Put each expected result in a named constant when the test checks a constant
  or a calculation, such as `EXPECTED_MAX_UPLOAD_BYTES = 10_485_760`. This is
  the only place a copied raw value is the correct choice, and the name says
  why it is there.
- Linters skip a literal that initializes a named constant, so the raw-number
  rule still rejects inline values such as `10485761`. SwiftLint always skips
  test code; for Swift tests, rely on the scan above.
- Put shared fixtures and builders in one test-support module. Do not copy the
  same sample object into every test file.
- Name a test value by its role: `validEmail`, `expiredToken`, not `data1`.

```ts
// BAD: tautology; the expected value repeats the definition
expect(MAX_UPLOAD_BYTES).toBe(10 * MIB);
// BAD: a copy of the production limit that drifts when the limit changes
expect(() => upload(fileOfSize(10485761))).toThrow();

// GOOD: named literal for the definition check, import for the behavior check
const EXPECTED_MAX_UPLOAD_BYTES = 10_485_760;
expect(MAX_UPLOAD_BYTES).toBe(EXPECTED_MAX_UPLOAD_BYTES);
expect(() => upload(fileOfSize(MAX_UPLOAD_BYTES + 1))).toThrow();
```

## Gotchas

| Mistake | Correction |
|---|---|
| Add a new `constants` file while one already exists | Search first; extend the existing owner |
| Turn off a lint rule for the whole project to fix one file | Fix the code, or follow `lint-no-suppressions` |
| Replace ESLint or Prettier with oxlint or oxfmt without a request | Add the rule to the tool the project uses; ask before a migration |
| Name every literal, including `0` and `1` in loops | Name values that carry a meaning only |
| Assume Rust and Bash linters catch raw values | They have no such rule; run "Find scattered values" |

## Report

End with this report, one row per change:

```markdown
| Change | File | Reason |
|---|---|---|
| Added `eslint/no-magic-numbers` | `.oxlintrc.json` | No rule caught raw numbers |
| Moved `MAX_UPLOAD_BYTES` to `src/limits.ts` | `src/api/upload.ts`, `src/ui/drop.ts` | Two copies of one limit |
```

Then list the tools you did not install and the questions for the user.
