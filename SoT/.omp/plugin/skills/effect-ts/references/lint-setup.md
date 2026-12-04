# Effect diagnostics as lint rules

The Effect language service reports Effect mistakes as diagnostics. This file connects them to the editor, the package scripts, and continuous integration (CI). Agents, hooks, and CI run one gate command, by default `effect-tsgo tsc --noEmit -p <tsconfig>` ([tsrs mode](#effect-tsgo-modes)). It reports plain type errors and Effect diagnostics in one pass.

## Contents

- [Pick the package](#pick-the-package)
- [Install](#install)
- [Support table check](#support-table-check)
- [tsconfig plugin block](#tsconfig-plugin-block)
- [Unstable and experimental APIs](#unstable-and-experimental-apis)
- [Scripts and CI](#scripts-and-ci)
- [Exit options](#exit-options)
- [Output formats](#output-formats)
- [effect-tsgo modes](#effect-tsgo-modes)
- [Suppression, Oxlint, and editors](#suppression-oxlint-and-editors)
- [Setup check](#setup-check)

## Pick the package

| TypeScript major | Package | Binary | `$schema` in `tsconfig.json` |
|---|---|---|---|
| 7 | `@effect/tsgo` | `effect-tsgo` | `./node_modules/@effect/tsgo/schema.json` |
| 5 or 6 | `@effect/language-service` | `effect-language-service` | `./node_modules/@effect/language-service/schema.json` |

Both packages use the plugin name `@effect/language-service` in `tsconfig.json`. On TypeScript 5 or 6, the plugin loads only in the editor. The gate needs no patch: run `tsc --noEmit` and `effect-language-service diagnostics --project tsconfig.json --strict`. `effect-language-service patch` rewrites files in `node_modules/typescript/lib`, so the shared-store risk under [Scripts and CI](#scripts-and-ci) applies. After a patch, delete the `.tsbuildinfo` files. The rest of this file is for TypeScript 7.

## Install

Each `@effect/tsgo` version supports the `typescript` versions in the "Supported Package Versions" table of its own README. The README on the GitHub default branch can name a tsgo version that is not on npm yet. Pin both packages exactly. `@effect/tsgo` has its own version numbers. Pin each Effect library package (`@effect/vitest`, `@effect/platform-*`, and others) to the exact `effect` version.

```sh
npm view @effect/tsgo version   # the tsgo version on the npm latest tag
# The support table of that version. npm view @effect/tsgo@<v> readme prints the README of the latest tag instead.
curl -fsSL "$(npm view @effect/tsgo@<tsgo-version> dist.tarball)" | tar -xzO package/README.md | grep -n -A8 'Supported Package Versions'
bun add -d -E @effect/tsgo@<tsgo-version> typescript@<typescript-version>    # Bun
pnpm add -D -E @effect/tsgo@<tsgo-version> typescript@<typescript-version>   # pnpm
# confirm the installed pair: run the Support table check below
```

Then run the [Support table check](#support-table-check) for each mode that you run.

## Support table check

Run it in the working directory of the project script, after each install, for each mode that you run. The check runs version probes with the executable, the working directory, the environment, and the wrapper selectors of the project script, and compares the printed versions with the support table. A probe that starts proves the reads that the wrapper makes before it runs a mode: its platform package `@effect/tsgo-<platform>-<arch>`, the platform and the architecture, and each installed version that the wrapper refuses. The check reads each installed target package with Node from that folder, as `require.resolve("<package>/package.json")` from a file in it, so parent folders and `exports` apply; effect-tsgo resolves them the same way. A package that does not resolve is absent. A `package.json` that resolves but does not parse, or has no `version` string, stops the check, as it stops effect-tsgo.

1. For `tsrs`, `oxlint`, and `--tsrs-lint`: when `vite-plus` resolves, stop: effect-tsgo then also reads packages through Vite+, which this check does not cover. Check those versions by hand. Skip this step for `tsc`: it reads `typescript` and `@typescript/native` only from the folder (`installedTypescriptVersion` in the wrapper).
2. Take the exact command line that the project script runs for the mode: the same executable path or runner invocation, in the same working directory, with the same environment. Keep each wrapper selector: the `@<version or tag>` part of the mode (`tsc@<version>`, `tsrs@<version>`), and a `--tsrs-lint` or `--tsrs-lint=<version or tag>` flag before the mode. Replace all the arguments after the mode with `--version`, a `--` end-of-options marker included: after `--`, Oxlint reads the flag as a path. Do not add a version flag to the project arguments: in build mode (`-b`), `tsc` and `tsrs` read `-v` as `--verbose` and run the build, which can write outputs. Then run the same executable with `--version` in place of the mode and its arguments. The wrapper does not use the arguments after the mode to select the build; it passes them to that build (`parseProxyInvocation`, `resolveTsc`, `resolveTsrs`, and `resolveOxlint` in `dist/effect-tsgo.cjs` of `@effect/tsgo` 0.74.1). For example, the script command `effect-tsgo tsrs -b tsconfig.json` gives the probes `effect-tsgo tsrs --version` and `effect-tsgo --version`, the script command `effect-tsgo tsc@7.0.2 --noEmit -p tsconfig.json` gives `effect-tsgo tsc@7.0.2 --version`, and the script command `effect-tsgo oxlint --type-aware --format=unix -- src` gives `effect-tsgo oxlint --version`. Run each probe as the script runs it.
   - `tsc`: the probe prints `Version <typescript>+effect-tsgo.<wrapper>`, for example `Version 7.0.2+effect-tsgo.0.74.1`.
   - `tsrs`: the probe prints `Version <typescript>+effect-tsgo.<wrapper> (tsrs <build>, microsoft/TypeScript@<commit>)`.
   - `oxlint` and `--tsrs-lint`: the probe prints `Version: <oxlint>`. A `--tsrs-lint` command selects its tsrs build as `effect-tsgo tsrs` does, so also probe the same executable with `tsrs --version`. When the script selects a build with `--tsrs-lint=<version or tag>`, give the companion probe the same value as `effect-tsgo tsrs@<version or tag> --version`: both selectors reach the same tsrs selection (`parseTsrsLintFlag`, `parseProxyInvocation`, `packagedTsrsLint`, and `packagedTsrs`). A script command with `tsc@<version>` or `tsrs@<version>` keeps its selector in its own probe.
   - `--version` in place of the mode prints `tsgo v<wrapper>`. A `+effect-tsgo.<wrapper>` part must show the same version.

   Each probe that fails stops the check: the runner cannot launch it, the wrapper stops, or the launched tool exits nonzero. Only the resolution errors of the wrapper itself print `effect-tsgo <mode>: <reason>` and exit 1 (`runProxy`), for example for a missing platform package (`Unable to resolve @effect/tsgo-<platform>-<arch>`), an unsupported architecture, Linux musl, or an unlisted installed `oxlint`. A tool that the wrapper launched exits with its own status (`execProxyCommand`).
3. Find the `@effect/tsgo` package of that executable: follow its real path (a link, or a launcher script that names the package), or resolve `@effect/tsgo` from that folder. Read its version. Stop when it does not resolve or has no readable version. Use the package only when its version equals the printed wrapper version. When you find no such package, stop and do not adopt the mode.
4. In the `README.md` beside that `package.json`, take the table between `<!-- supported-components:start -->` and `<!-- supported-components:end -->`. Stop unless each marker appears once, the start marker comes first, and each component (TypeScript, tsrs, Oxlint, oxlint-tsgolint) has exactly one row with at least one version in backticks. Each step below looks up that one row.
5. Compare the printed builds with the rows and with the installed packages. A wrapper error stops effect-tsgo itself. Without a selector, a fallback is the latest bundled build, which effect-tsgo runs without an error when the installed version is missing or not listed; the project does not pin it, and this skill does not adopt a mode on a fallback. A fallback build can be in its row, so without a selector a printed build is a fallback when it is not in its row or when it differs from the installed package version. With a selector, effect-tsgo does not select the build from the installed version and does not fall back: it runs the selected build when that build is listed, and stops when it is not (`selectVersion`). A selector does not skip the metadata reads of the Oxlint invocations: `--tsrs-lint=<version or tag>` still reads the installed `tsrs` manifest before it picks a backend (`oxlintCommand`), and stops when that manifest has no readable version, but the companion probe `effect-tsgo tsrs@<version or tag> --version` does not read it (`packagedTsrs`). A selected build that differs from the installed package version, or a selector with no installed package, fails the installed-version check of this skill, and this skill does not adopt that mode either.
   - `tsc`: the printed TypeScript version must be in the TypeScript row and equal the version of the first of `typescript` and `@typescript/native` at major 7 or later. Without a selector, none, or another version, is a fallback; with a `tsc@<version>` selector, it fails the installed-version check.
   - `tsrs`: the printed tsrs build must be in the tsrs row and equal the version of the installed `tsrs`. Without a selector, a missing or unlisted `tsrs` is a fallback; with a `tsrs@<version>` selector, a missing `tsrs` or another version fails the installed-version check.
   - `oxlint` and `--tsrs-lint`: both invocations read `oxlint`, then `oxlint-tsgolint` from the same folder, then tsrs, before they pick a backend. Each of them that resolves must have a readable version, or effect-tsgo stops. The printed Oxlint version must be in the Oxlint row; the wrapper refuses an unlisted installed `oxlint` at the start.
   - Plain Oxlint runs `oxlint-tsgolint` when it resolves, and its start fails when that version is not listed. Without it, plain Oxlint runs `tsrs`, and its start fails when `tsrs` is not listed. Its probe does not print the backend: read the installed backend version and find it in its row. With neither package, effect-tsgo picks no backend and Oxlint looks for one itself, for example through `OXLINT_TSGOLINT_PATH`: this check covers only listed backends that resolve as packages, so it refuses that case and a set `OXLINT_TSGOLINT_PATH`.
   - `--tsrs-lint` runs the tsrs build that its companion probe prints; check it as for `tsrs`. Without a selector, a missing or unlisted `tsrs` is a fallback. A build that `--tsrs-lint=<version or tag>` selects and that differs from the installed `tsrs` fails the installed-version check and also refuses the mode, because the tsrs conditions read the installed package. The mode needs both probes: the companion probe can pass where the Oxlint probe stops on the installed `tsrs` manifest, and the installed-version check applies to the build of both.
6. A wrapper error, a fallback, or a failed installed-version check means that this install does not support the mode: install a listed version, or keep the current mode.

The check proves only the versions. It is necessary, not sufficient: a version probe does not start the backend, so it cannot see a backend setting that only a type-aware run or a compiler run reads, for example `OXLINT_TSGOLINT_TRACE`. Adopt a mode only after the exact project command starts its selected backend in a real run: `tsrs` and `--tsrs-lint` in the [parity run](#effect-tsgo-modes) on the whole project; plain type-aware Oxlint on a clean file with an enabled Effect rule and on the probes of the parity run; `tsc` in the [Setup check](#setup-check). Only this real run uses the full project command, with all its arguments; the version probes replace them with `--version`. A failed start there means that the mode is not adopted.

## tsconfig plugin block

```jsonc
{
  "$schema": "./node_modules/@effect/tsgo/schema.json",
  "compilerOptions": {
    "plugins": [
      {
        "name": "@effect/language-service",
        // Defaults: Effect errors and warnings fail effect-tsgo tsc; suggestions and messages do not
        "ignoreEffectErrorsInTscExitCode": false,
        "ignoreEffectWarningsInTscExitCode": false,
        "ignoreEffectSuggestionsInTscExitCode": true,
        // Default true: suggestions print in the tsc output and steer agents
        "includeSuggestionsInTsc": true,
        // Levels: off, suggestion, message, warning, error
        "diagnosticSeverity": {
          "outdatedApi": "error", "runEffectInsideEffect": "error", "globalErrorInEffectFailure": "error",
          "anyUnknownInErrorContext": "warning", "strictEffectProvide": "warning",
          "tryCatchInEffectGen": "warning", "leakingRequirements": "warning",
          "globalDateInEffect": "warning", "globalConsoleInEffect": "warning", "globalFetchInEffect": "warning",
          "globalRandomInEffect": "warning", "globalTimersInEffect": "warning", "globalJsonInEffect": "warning"
        },
        "allowedUnstableApis": ["@effect/platform-bun/BunRuntime", "@effect/vitest", "effect/http"]
      }
    ]
  }
}
```

The defaults already fail on errors and warnings, for example `floatingEffect`, `missingReturnYieldStar`, and `duplicatePackage`. The block raises rules that catch common agent mistakes. Read each default in `node_modules/@effect/tsgo/schema.json`. Put the block in the tsconfig that `-p` names, or in a config that it `extends`. Per-file `overrides` entries replace the base value of an option, for example `allowedUnstableApis`, for the files that they include.

| Rule | Catches |
|---|---|
| `outdatedApi` | a name that does not exist in Effect 4 |
| `runEffectInsideEffect` | `Effect.run*` inside an Effect |
| `globalErrorInEffectFailure`, `anyUnknownInErrorContext` | the global `Error`, `any`, or `unknown` in the error channel |
| `strictEffectProvide` | `Effect.provide` with a layer outside an entry point. Tests provide doubles with `layer(...)` |
| `tryCatchInEffectGen` | `try`/`catch` inside an Effect generator |
| `leakingRequirements` | a service method that leaks a dependency to its callers |
| `global*InEffect` | `Date`, `console`, `fetch`, `Math.random`, timers, or `JSON` inside Effect code |

## Unstable and experimental APIs

`unstableApiUsage` warns on each application programming interface (API) with the `@stability unstable` tag, for example `BunRuntime`, `@effect/vitest`, and `effect/http`. `experimentalApiUsage` warns on each API with the `@stability experimental` tag. Confirm a tag with `grep -n '@stability' node_modules/@effect/platform-bun/src/BunRuntime.ts`. Run the type check and read each `effect(unstableApiUsage)` and `effect(experimentalApiUsage)` line. Add each module that the project uses on purpose to `allowedUnstableApis` or `allowedExperimentalApis`. An entry such as `effect/http` allows the module and its children. An entry such as `effect/http/HttpClient#get` allows one export.

## Scripts and CI

```json
{
  "scripts": {
    "typecheck": "effect-tsgo tsc --noEmit -p tsconfig.json",
    "lint:effect": "effect-tsgo diagnostics --project tsconfig.json --format text --strict"
  }
}
```

- `typecheck` is the gate. It reports plain type errors and Effect diagnostics in one pass. Do not add `tsc`, `bun check`, or `lint:effect` to the same gate: each one type checks again.
- `lint:effect` is for investigation. It prints one line per Effect finding, with the rule name. A plain type error does not make it fail.
- Bun runs a package script in place of a built-in command with the same name: `bun check` runs a `check` script, and `bun fmt` runs a `fmt` script. For the built-in command, write `bun check --no-script` or `bun fmt --no-script`. `bun run <name>` always runs the script.
- Use the `effect-tsgo` commands, not `effect-tsgo patch`, in scripts, hooks, and CI. `patch` rewrites the compiler in `node_modules`. With a shared store (pnpm global virtual store, Yarn PnP, Nix), the change reaches other projects. The gate does not need a patch.

GitHub Actions steps for a job with `timeout-minutes` and a checkout with `persist-credentials: false`. The gate runs once. The optional last step adds Effect annotations to the pull request only after the gate failed, so a green run type checks once.

```yaml
- run: bun install --frozen-lockfile
- id: typecheck
  run: bun run typecheck
- if: ${{ failure() && steps.typecheck.outcome == 'failure' }}
  run: bun x --no-install effect-tsgo diagnostics --project tsconfig.json --format github-actions --strict
# pnpm: pnpm install --frozen-lockfile, pnpm run typecheck, pnpm exec effect-tsgo diagnostics ...
```

## Exit options

These plugin options control the exit code of `effect-tsgo tsc`. They do not change `effect-tsgo diagnostics`.

| Option | Default | Result |
|---|---|---|
| `ignoreEffectErrorsInTscExitCode` | `false` | Effect errors fail the gate |
| `ignoreEffectWarningsInTscExitCode` | `false` | Effect warnings fail the gate |
| `ignoreEffectSuggestionsInTscExitCode` | `true` | Suggestions and messages do not fail the gate |
| `includeSuggestionsInTsc` | `true` | Suggestions and messages print in the output. `false` hides them |

Keep the defaults. Plain type errors always fail the gate. To make a finding fail the gate, raise its rule to `warning` or `error` in `diagnosticSeverity`.

## Output formats

| Command | Output | Exit status on a failure |
|---|---|---|
| `effect-tsgo tsc --noEmit -p tsconfig.json` | `src/main.ts(4,3): error TS377001: <message> effect(floatingEffect)`. Warnings, suggestions, and messages use the words `warning`, `suggestion`, and `message` | 1: plain type errors, Effect errors, Effect warnings |
| `effect-tsgo tsrs --noEmit -p tsconfig.json` | as for `effect-tsgo tsc` | 2: the same findings as `effect-tsgo tsc` |
| `effect-tsgo diagnostics --format text` | `<path>(4,3): error effect(floatingEffect): <message>`, then a summary. Suggestions print as `message` | 1: Effect errors; with `--strict`, Effect warnings too. Never on messages |
| `diagnostics --format github-actions` or `json` | `::error file=<path>,line=4,...,title=floatingEffect::<message>`, or `{ "diagnostics": [...], "summary": {...} }` | as for `text` |
| `effect-tsgo oxlint --type-aware --format=unix` | `src/main.ts:4:3: <message> [Error/effecttsgo(floating-effect)]` | 1: errors; warnings too with `--deny-warnings` |

## effect-tsgo modes

`effect-tsgo` runs four tools without a patch. The compiler gate is `effect-tsgo tsc`, with Effect diagnostics on; only `tsrs` can replace it.

| Mode | Command | Role | Adopt it only when |
|---|---|---|---|
| tsc | `effect-tsgo tsc --noEmit -p tsconfig.json` | the default gate | the support table check passes for `tsc` |
| tsrs | `effect-tsgo tsrs --noEmit -p tsconfig.json` | replaces the `tsc` gate | the support table check passes for `tsrs`; the tsrs package reports in its tsrs.typescriptVersion field the pinned TypeScript version (read it with `npm view tsrs@<version> tsrs.typescriptVersion` before you install it; every tsrs build that `@effect/tsgo` 0.74.1 to 0.74.4 lists reports `7.1.0-beta`, so a project on 7.0.2 does not adopt it); the parity run passes with the tsc command as old and the tsrs command as new, both with `--pretty false`; and the Setup check passes with the typecheck script set to the tsrs command |
| Oxlint | `effect-tsgo oxlint --type-aware --format=unix` | an extra lint pass that never replaces the gate; under Oxlint step 4 it replaces the `lint:effect` investigation pass | the support table check passes for `oxlint`; the exact project command passes on the current tree with a clean file and an enabled Effect rule, and fails with the expected rule on each probe of the parity run; to replace `lint:effect`, every condition of Oxlint step 4 holds and the command runs with --deny-warnings; otherwise run both |
| `--tsrs-lint` (experimental) | `effect-tsgo --tsrs-lint oxlint --type-aware --format=unix` | runs the Oxlint pass on tsrs instead of `oxlint-tsgolint` | the support table check passes for `--tsrs-lint`; a listed `oxlint-tsgolint` resolves, so that the old command runs on it; and the parity run passes with the plain Oxlint command as old and the same command with `--tsrs-lint` as new. Keep `oxlint-tsgolint` for each command that uses it: the old command of this parity run, and each other command that still runs on it. Remove it only when no remaining command uses it. Without `oxlint-tsgolint`, the plain Oxlint command also runs on a listed `tsrs`; with both packages, it runs on `oxlint-tsgolint` |

**Parity run.** Run the old and the new command with the same configuration, the same paths, and fixed output options, on the whole project:

1. On the current tree, both commands pass.
2. Plant one probe file at a time in a folder that both commands check: for the compilers, a plain type error, in a probe of its own; for both kinds, a probe for each enabled Effect severity that can fail the command, with an Effect rule that the configuration enables at that severity (an error such as `floatingEffect`; a warning such as `globalDateInEffect` when warnings fail), and at least one failing Effect probe in all. A severity at which the configuration enables no Effect rule needs no probe: for example, a native warning that fails under `--deny-warnings` does not need an Effect warning probe. A probe for a rule that is not an Effect rule, for example the native Oxlint rule `no-debugger`, does not count, because it does not exercise the Effect rules of the new command. For each probe, both commands exit nonzero, each prints the expected diagnostic for the probe file (its code or its Effect rule), and the two outputs are equal line for line, in the order printed. Do not sort the lines: a sorted comparison can move a message line to another diagnostic.
3. Remove the probe; both commands pass again.

Exit codes can differ (`tsc` exits 1, `tsrs` 2). Any other difference refuses the new command.

- Run each Oxlint invocation with `--format=unix`: without it, Oxlint picks its output format from the environment.
- With neither `oxlint-tsgolint` nor `tsrs` installed and no other backend path, `effect-tsgo oxlint --type-aware` fails with `Failed to find type-aware linter executable`.
- The packaged tsrs and Oxlint builds do not support Linux musl.

## Suppression, Oxlint, and editors

**Suppression.** Fix the code first: see the `lint-no-suppressions` skill. When the user approves an exception, write `// @effect-diagnostics-next-line floatingEffect:off` with the bare rule name. The `effect/floatingEffect:off` form does not work in `@effect/tsgo`.

**Oxlint (optional, experimental).** It adds Effect findings to a project that already runs type-aware Oxlint. The compiler command stays the gate, with Effect diagnostics on.

1. Install `oxlint` and one backend at versions from the tsgo support table: `oxlint-tsgolint`, or `tsrs` without `oxlint-tsgolint`. When both resolve, the wrapper runs `oxlint-tsgolint`. Keep `oxlint-tsgolint` for each command that uses it, for example the old command of a `--tsrs-lint` parity run. Run the [Support table check](#support-table-check) for `oxlint`.
2. In `.oxlintrc.json`, set `"$schema": "./node_modules/@effect/tsgo/oxlint-schema.json"` and `"extends": ["./node_modules/@effect/tsgo/oxlint-presets/recommended.json"]`. Other presets: `strict`, `correctness`, `antipattern`, `effect-native`, `style`, `maintainers`.
3. Run `effect-tsgo oxlint --type-aware`. Stock `oxlint` fails with `Unknown plugin: 'effecttsgo'`.
4. Oxlint never replaces the gate and never turns off compiler diagnostics: never set the plugin option diagnostics to false, which turns off the Effect diagnostics of the gate and of the editor. Oxlint can replace only the optional `lint:effect` investigation pass (`effect-tsgo diagnostics --strict`), and only when both passes fail on the same effective rules at the same severities, in both directions: each rule that fails `lint:effect` fails Oxlint at the same severity, and no rule fails only in Oxlint. The `recommended` preset differs both ways: it lacks `globalDateInEffect`, a warning in the tsconfig block, and it sets `effect-fn-opportunity` to `warn`, a suggestion in the compiler config that `lint:effect` does not fail on. Oxlint must also check the same files as the tsconfig and run with --deny-warnings, because warnings fail under `--strict`. Both passes must also build equivalent TypeScript programs for the files that Oxlint checks: type-aware Oxlint finds a tsconfig for each file and ignores `--tsconfig`, while `lint:effect` uses the tsconfig that `--project` names. Each file must get the same tsconfig in both passes, with the same ambient declarations and project references. When you cannot show that, keep both passes. When all of these hold, Oxlint replaces `lint:effect`. Otherwise run both.

**Editors.** Use `effect-tsgo` instead of `tsgo`, not next to it, because two servers give duplicate diagnostics. A Language Server Protocol (LSP) client starts `effect-tsgo tsc --lsp --stdio` and needs no patch. For VS Code, run `pnpm exec effect-tsgo setup --project tsconfig.json --non-interactive --accept-defaults --typescript --vscode` (Bun: `bun x --no-install effect-tsgo setup` with the same flags). Without `--apply`, it prints the changes and writes nothing. With `--apply`, it writes `.vscode/settings.json` (`"js/ts.experimental.useTsgo": true`) and a `prepare` script that runs `effect-tsgo patch`, because these settings need the patched `typescript`. Keep that script only for the editor and only when the store is not shared. The gate stays an `effect-tsgo` compiler command: an install with `--ignore-scripts` skips `prepare`, and stock `tsc` then exits 0 without Effect diagnostics. `effect-tsgo unpatch` restores the files.

## Setup check

Confirm that the gate passes on the current tree, fails on each of a plain type error, an Effect error, and an Effect warning, and passes again after the probe is gone. Each probe must make the gate exit nonzero and print the expected category and rule for the probe file, so an unrelated failure, for example an unresolved `effect` import or a compiler crash, does not count. The warning probe uses `globalDateInEffect`, which the block above sets to `warning`. With another config, use a rule that the config sets to `warning`. The probe gets a unique name in a folder of the tsconfig `include`. No-clobber mode (`set -C`) never writes over a file, and the trap removes only the probe and the log.

```sh
( # the subshell keeps the trap and exit out of your shell
  gate() { bun run typecheck --pretty false; }   # forward this compiler option through the project's typecheck script
  gate >/dev/null 2>&1 || { echo "fix the current tree first" >&2; exit 2; }
  probe="src/effect-setup-probe-$$.ts"   # a folder in tsconfig "include"
  log="$(mktemp)" || exit 2
  trap 'rm -f -- "$log"' EXIT
  (set -C; : > "$probe") || exit 2
  trap 'rm -f -- "$probe" "$log"' EXIT
  expect() { # $1: probe code; $2: pattern that the gate must print for the probe file
    printf 'import { Effect } from "effect"\n%s\n' "$1" >| "$probe" || exit 2
    if gate >"$log" 2>&1; then echo "gate passed: $1" >&2; exit 1; fi
    grep -F -- "$probe(" "$log" | grep -Eq -- "$2" || { echo "missing '$2' for: $1" >&2; cat -- "$log" >&2; exit 1; }
  }
  expect 'export const plain: Effect.Effect<number> = Effect.succeed("x")' ': error TS2322: '
  expect 'export const floating = Effect.gen(function*() { Effect.log("never runs") })' ': error TS[0-9]+: .*effect\(floatingEffect\)$'
  expect 'export const clock = Effect.sync(() => Date.now())' ': warning TS[0-9]+: .*effect\(globalDateInEffect\)$'
  rm -f -- "$probe" || exit 2
  gate >/dev/null 2>&1 || { echo "gate fails after the probe is removed" >&2; exit 1; }
  echo "setup check passed"
)
```

## Sources

- https://github.com/Effect-TS/tsgo: support table, `tsc`, `patch`, `diagnostics`, `setup`, plugin options (exit options, `allowedUnstableApis`, `allowedExperimentalApis`, `overrides`), LSP command, and "LSP-based linter" (one type check in `tsc` mode, a second in `diagnostics` mode). Oxlint setup and presets: https://github.com/Effect-TS/tsgo/blob/main/docs/README.md; modes: https://github.com/Effect-TS/tsgo#run-the-patched-tools-without-patching; tsrs: https://github.com/oxc-project/tsrs; Oxlint rule settings: https://github.com/Effect-TS/tsgo/blob/main/docs/rules/global-date-in-effect.md#oxlint-configuration; resolution: https://nodejs.org/api/modules.html#all-together; https://oxc.rs/docs/guide/usage/linter/cli
- https://github.com/Effect-TS/language-service: TypeScript 5 and 6 plugin, `diagnostics`, and `patch`
- https://bun.com/docs/runtime/check, https://bun.com/docs/pm/bunx, https://pnpm.io/global-virtual-store, https://oxc.rs/docs/guide/usage/linter/config, https://oxc.rs/docs/guide/usage/linter/cli (`--deny-warnings`)
