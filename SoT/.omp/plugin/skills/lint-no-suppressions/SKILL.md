---
name: lint-no-suppressions
description: "Use when a linter or type-checker flags an error; when tempted to add eslint-disable / oxlint-disable / @ts-ignore / @ts-expect-error / @ts-nocheck / # noqa / # type: ignore / # pylint: disable / @SuppressWarnings; when setting up a new repo's pre-commit hook; when reviewing a PR that adds a suppression comment; or when a rule like react-hooks/set-state-in-effect or @typescript-eslint/no-explicit-any seems \"wrong\" for the current line."
metadata:
  updated: "2026-12-22"
---

# Never Suppress Lint / Type Errors

<constraint>
A suppression comment is not a fix: `eslint-disable`, `oxlint-disable`, `@ts-ignore`, `@ts-expect-error`, `@ts-nocheck`, `# noqa`, `# ruff: noqa`, `# type: ignore`, `# pylint: disable`, `@SuppressWarnings`. It hides the problem and removes the only signal that reports it. Fix the root cause.
</constraint>

## When to Use

- A linter or type-checker flagged a line, and the easy fix is a suppression comment.
- A diff that you review adds one of the suppression patterns.
- You set up tooling for a new project. Block suppressions from the start.
- A React 19 `react-hooks/*`, TypeScript `strict`-mode, or ESLint `no-explicit-any` rule fires and seems wrong.
- You port legacy code that holds many suppressions.

## Decision Tree — Before Adding a Suppression

1. **Does the rule flag a real anti-pattern?** Search for the rule name and "how to fix". Read the migration guide of the framework. Most rules have a documented replacement.
2. **Does the code do something that the rule author did not expect?** Almost never. The rule usually covers the edge case.
3. **Is there a structural fix?** Usually yes: extract a function, change a type, narrow a type guard, derive a value, or move logic to a different scope.
4. **Only when all three fail:** write the concrete reason in the comment and in the PR description, for example a hardware quirk, a bug in a third-party type declaration with a link to the filed issue, or a platform constraint. "Speed" and "later" are not reasons.

## Rationalizations — the excuse and the reality

Compare your excuse with this table before you write the comment.

| Excuse | Reality |
|---|---|
| "It is one line, and it is temporary" | Nothing reminds anyone to remove a suppression, so it stays. |
| "The rule is wrong for this line" | The rule almost always expects this case. Find or file an issue first, and link it. |
| "I will fix it properly later" | The suppression deletes the signal that would remind you. |
| "It is legacy code, not my code" | When you edit the line, fix it. Leave a suppression that you do not touch: the scanner blocks only new ones. |
| "CI is red and I have to ship" | A suppression turns a visible failure into hidden debt. Fix the cause, or revert the change that caused it. |
| "A cast through `any` or `unknown` is quicker" | The compiler stops checking that path. |

## BAD / GOOD: the suppression vs the fix

```ts
// BAD: silences the rule and hides the real shape of the data
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const items = (response as any).data.items;

// GOOD: validate `unknown` and every array element at the boundary (no `as` cast)
interface SearchItem {
  id: string;
  title: string;
}
interface SearchResponse {
  data: { items: SearchItem[] };
}
function isSearchItem(value: unknown): value is SearchItem {
  return (
    typeof value === "object" &&
    value !== null &&
    "id" in value &&
    typeof value.id === "string" &&
    "title" in value &&
    typeof value.title === "string"
  );
}
function isSearchResponse(value: unknown): value is SearchResponse {
  return (
    typeof value === "object" &&
    value !== null &&
    "data" in value &&
    typeof value.data === "object" &&
    value.data !== null &&
    "items" in value.data &&
    Array.isArray(value.data.items) &&
    value.data.items.every(isSearchItem)
  );
}
if (!isSearchResponse(response)) throw new TypeError("Invalid search response");
const items: SearchItem[] = response.data.items;
```

The compiler checks the GOOD form on every change, and the boundary guard verifies the shape at runtime instead of hiding it behind `any` or an unchecked `as` assertion.

## Common Traps — Fix Instead of Suppress

| Rule | Wrong fix | Right fix |
|---|---|---|
| `react-hooks/set-state-in-effect` | `// eslint-disable-next-line` | Move setState into an async callback, derive state instead, or use `useSyncExternalStore` |
| `react-hooks/exhaustive-deps` | Disable the rule for "stable" refs | Put the ref in the array, memoize the value, or hoist the computation |
| `@typescript-eslint/no-explicit-any` | `// @ts-ignore` or cast through `unknown` / `as` | Write the real type; if external, parse or narrow `unknown` at the boundary into a narrow interface |
| `@typescript-eslint/no-unused-vars` | Prefix with `_` then suppress | Remove the variable, or use it in the logic |
| TypeScript `TS2322` type mismatch | `@ts-expect-error` | Fix the type of the source or the consumer |
| Python `# noqa: E501` | Suppress the line-length rule | Split the line, or configure the project's line-length globally |
| `no-console` | Disable per-line | Use the project logger, or gate behind `process.env.NODE_ENV !== 'production'` |

## When to Load References

| Triggered by | Reference file |
|---|---|
| Setting up the pre-commit hook (or its CI mirror) that blocks new suppressions | `references/pre-commit-hook.md` |
| Looking up suppression syntax / scope rules for a specific tool (ESLint, Oxlint, TypeScript, mypy, ruff, clippy, golangci-lint, shellcheck, pylint, Java) | `references/per-tool-catalog.md` |

<constraint>
A rule that the project config turns off repo-wide (`eslint.config.js`, `tsconfig.json`, `pyproject.toml`) is a suppression with a wider scope. Limit it to the smallest file pattern that needs it, such as generated or vendored files, and write the reason in the config.
</constraint>

<constraint>
Run the suppression scanner in CI too: `--no-verify` skips a local hook. Use the step in `references/pre-commit-hook.md` § CI Mirror.
</constraint>

## Gotchas

- **`// TODO: fix this lint error`** is also a smell. Write the fix instead of the TODO.
- **Prefer `@ts-expect-error` to `@ts-ignore`** when a suppression is truly necessary. TypeScript reports TS2578 when the error goes away, so the stale suppression cannot stay.
- **A bare suppression silences every rule.** Bare `// eslint-disable-next-line` or `// oxlint-disable-next-line` disables all rules on that line. Bare `# noqa` silences every Python code. Bare `# type: ignore` silences every mypy code (use `# type: ignore[code]`). Bare `//nolint` silences every golangci linter. Always name the rule.
- **Rust: prefer `#[expect(lint)]` to `#[allow(lint)]`.** It warns when the lint stops firing, as `@ts-expect-error` does.

## References

- React rules-of-hooks: https://react.dev/reference/rules-of-hooks
- TypeScript `@ts-expect-error` (intended for test fixtures): https://www.typescriptlang.org/docs/handbook/release-notes/typescript-3-9.html#-ts-expect-error-comments
- ESLint rule reference (prefer config over inline disable): https://eslint.org/docs/latest/use/configure/rules
- mypy error codes (use the bracketed form): https://mypy.readthedocs.io/en/stable/error_code_list.html
- ruff rule reference: https://docs.astral.sh/ruff/rules/
- clippy lint list: https://rust-lang.github.io/rust-clippy/master/
- golangci-lint `nolintlint` (set `require-explanation: true` to require a reason on `//nolint:`): https://golangci-lint.run/docs/linters/configuration/#nolintlint

## Report a problem with this skill

When this skill gives a wrong, outdated, or unsafe instruction, or a script that it ships fails, report the problem in the public DocksDocks/docks-kit repository. Use the `report-skill-issue` skill of the docks-kit kit plugin for the report. If that skill is not installed, do not file anything: give the user a draft instead. The draft names this skill and the docks-kit version, quotes the instruction, and states what happened and what you expected. Leave out secrets and private names.
