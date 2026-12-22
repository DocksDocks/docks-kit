# Effect 4 worked example, rename map, check scripts, and gotchas

Detailed reference for `SKILL.md`: the full worked HTTP/Schema example, names
that do not exist in Effect 4, full check scripts, gotchas, and official
sources.

## Contents

- [Worked BAD / GOOD example](#worked-bad--good-example)
- [Names that do not exist in Effect 4](#names-that-do-not-exist-in-effect-4)
- [Checks and entry-file script](#checks-and-entry-file-script)
- [Gotchas](#gotchas)
- [Official sources](#official-sources)

## Worked BAD / GOOD example

The BAD code is a common agent output. `Effect.promise` turns the rejected
`fetch` and the `throw` into defects, so the error type is `never`. The
exported `async` function runs the Effect inside library code.

```ts
// BAD
import { Effect } from "effect"

export const loadOrder = (id: string) =>
  Effect.promise(async () => {
    const res = await fetch(`${baseUrl}/orders/${id}`)
    if (!res.ok) throw new Error(`order ${id} not found`)
    return (await res.json()) as Order
  })

export async function orderTotal(id: string) {
  const order = await Effect.runPromise(loadOrder(id))
  return order.total
}
```

```ts
// GOOD: src/orders.ts
import { Effect, Schema } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"

const baseUrl = "https://orders.example.com"

export const Order = Schema.Struct({ id: Schema.String, total: Schema.Finite })

// Typed errors stay in the error channel, so callers can recover with catchTag
export class OrderNotFound extends Schema.TaggedError<OrderNotFound>()("OrderNotFound", {
  id: Schema.String
}) {}

export class OrderLookupError extends Schema.TaggedError<OrderLookupError>()("OrderLookupError", {
  id: Schema.String,
  cause: Schema.Defect()
}) {}

export const loadOrder = Effect.fn("loadOrder")(function*(id: string) {
  const client = yield* HttpClient.HttpClient
  const toLookupError = (cause: unknown) => new OrderLookupError({ id, cause })
  const res = yield* client.get(`${baseUrl}/orders/${encodeURIComponent(id)}`).pipe(
    Effect.mapError(toLookupError)
  )
  if (res.status === 404) return yield* new OrderNotFound({ id })
  // Decode the body: a cast lets bad payloads into the domain
  return yield* HttpClientResponse.filterStatusOk(res).pipe(
    Effect.flatMap(HttpClientResponse.schemaBodyJson(Order)),
    Effect.mapError(toLookupError)
  )
})

// Return an Effect, so callers keep typed errors, interruption, and tracing
export const orderTotal = Effect.fn("orderTotal")(function*(id: string) {
  const order = yield* loadOrder(id)
  return order.total
})
```

```ts
// GOOD: src/main.ts is the only file that runs the program
import { BunRuntime } from "@effect/platform-bun"
import { Effect } from "effect"
import { FetchHttpClient } from "effect/http"
import { orderTotal } from "./orders" // use the project's import-extension style

orderTotal("o-1").pipe(
  Effect.tap((total) => Effect.log("total", total)),
  Effect.provide(FetchHttpClient.layer),
  BunRuntime.runMain
)
```

- Tests replace `HttpClient` with a layer. No test calls the real network.
- For a promise API that is not HTTP, use `Effect.tryPromise({ try, catch })`
  and return a tagged error from `catch`.
- `effect/http` and `BunRuntime` are unstable APIs. Allow them in
  `allowedUnstableApis`: see [`lint-setup.md`](lint-setup.md).

## Names that do not exist in Effect 4

Agents write these names from memory. Each one fails in an Effect 4 project.

| Name an agent writes | Effect 4 name |
|---|---|
| `Context.Tag`, `Context.GenericTag`, `Effect.Service` | `Context.Service`, with a static `layer` that you write |
| `ServiceMap.Service` | `Context.Service` |
| `Effect.catchAll`, `Effect.catchAllCause` | `Effect.catch`, `Effect.catchCause` |
| `Either`, `Effect.either` | `Result`, `Effect.result` |
| `Effect.fork`, `Effect.forkDaemon` | `Effect.forkChild`, `Effect.forkDetach` |
| `Layer.scoped` | `Layer.effect` |
| `it.scoped`, `it.scopedLive` | `it.effect`, `it.live` |
| `effect/unstable/<area>` | `effect/<area>`, for example `effect/http` |
| `Schema.TaggedErrorClass` | `Schema.TaggedError` |
| `@effect/platform` | modules inside `effect`, for example `effect/FileSystem` and `effect/http`. Runtime packages stay `@effect/platform-bun` and `@effect/platform-node` |
| `TestClock` from `effect/TestClock` | `TestClock` from `effect/testing` |

When the installed source does not have a name, search the rename map at the
installed tag. Never read that file whole:

```bash
curl -fsSL "https://raw.githubusercontent.com/Effect-TS/effect/effect%40<version>/migration/v3-to-v4.md" | grep -n -A3 '<name>'
```

## Checks and entry-file script

Run each tool through the package manager: a package script (`bun run typecheck`),
`pnpm exec <binary>`, or `bun x --no-install <binary>`. Do not use plain
`bun x <binary>` or `npx <binary>`. When the tool is not installed, they can
fetch the npm package whose name equals the binary name (for example, the npm
package named `tsc` is not TypeScript).

```bash
# Gate: plain type errors and Effect diagnostics in one pass. Agents, hooks, and CI run it.
effect-tsgo tsc --noEmit -p tsconfig.json

# Investigation only: Effect findings with rule names (text, json, github-actions).
# It type checks again and does not report plain type errors. Keep it out of the gate.
effect-tsgo diagnostics --project tsconfig.json --format text --strict

# Tests. On Bun: bun --bun vitest run
vitest run
```

With the default plugin options, the gate fails on a plain type error, an
Effect error, or an Effect warning. The failure code can differ by compiler
version: test the gate for a nonzero status, not for one value. Suggestions and
messages print, but do not change the exit status. The
`ignoreEffect*InTscExitCode` options in [`lint-setup.md`](lint-setup.md#exit-options)
change this.

The Effect-patched tsrs (`effect-tsgo tsrs --noEmit`) can replace the gate
under its conditions. Oxlint with the Effect rules (`effect-tsgo oxlint --type-aware`,
or `effect-tsgo --tsrs-lint oxlint --type-aware`) is an extra lint pass that
never replaces the gate; it can replace the `effect-tsgo diagnostics`
investigation pass only under its conditions. See
[`lint-setup.md`](lint-setup.md#effect-tsgo-modes).

The entry-file check finds `Effect.run*` calls outside the entry files. The
type check misses them: `runEffectInsideEffect` fires only inside an Effect, so
an `async` wrapper passes. The check fails closed: a scan or filter error exits
2.

```bash
( # the subshell keeps exit out of your shell
  # <source-dirs>: the folders in tsconfig "include". <entry-files>: a regular expression, for example src/main\.ts
  # Write <entry-files> as grep prints the paths. Separate two files with |, for example src/main\.ts|src/worker\.ts
  hits=$(grep -rnE 'Effect\.run(Promise|Sync|Fork|Callback)' <source-dirs> --include='*.ts' --include='*.tsx' --include='*.mts' --include='*.cts') || [ $? -eq 1 ] || { echo "entry-file check: scan failed" >&2; exit 2; }
  bad=$(printf '%s\n' "$hits" | grep -vE '^((<entry-files>):|$)') || [ $? -eq 1 ] || { echo "entry-file check: filter failed" >&2; exit 2; }
  if [ -n "$bad" ]; then printf '%s\n' "$bad"; echo "Effect.run* outside the entry files" >&2; exit 1; fi
)
```

Each command must exit 0. A failed check means you fix the code, never add a
suppression. Before a command becomes the gate, run it once on the current tree
and fix what it reports (for example, a missing `@types/*` package that
`compilerOptions.types` names).

## Gotchas

| Gotcha | What to do |
|---|---|
| Bun 1.5 checks TypeScript types in Effect code. Its [benchmark](https://bun.com/blog/bun-v1.5#bun-check) measures the Effect source tree, not the Effect plugin. Its other limits are in `skill://ci-speed/references/js-toolchain.md` | Use `bun check --no-script` only for fast plain type feedback, outside the gate. Keep the Effect gate (`effect-tsgo tsc` by default) |
| `effect-tsgo patch` rewrites files in `node_modules`. With a shared pnpm store, it changes the compiler for every project that links it | Use the `effect-tsgo` commands in scripts and CI |
| Each tsgo version supports only the TypeScript versions in its README table. Without a version selector, `effect-tsgo tsc` silently falls back to its latest supported build when the installed TypeScript is not listed | Pin both packages exactly to one supported pair, and confirm the pair with the [support table check](lint-setup.md#support-table-check). Do not use `tsc@latest`, `tsc@beta`, or `tsc@next` in a gate |
| Effect unstable modules (`http`, `sql`, `cli`, `ai`, and others) can break in minor releases | Pin exact versions of every Effect library package |
| `unstableApiUsage` warns on every unstable API, for example `BunRuntime`, `effect/http`, and `@effect/vitest`. `experimentalApiUsage` warns on experimental APIs. Warnings fail `effect-tsgo tsc` | Add each module that the project uses on purpose to `allowedUnstableApis` or `allowedExperimentalApis` |
| An Effect library package (`@effect/platform-*`, `@effect/vitest`, and others) has a version other than the `effect` version | Use the exact `effect` version for each Effect library package. `@effect/tsgo` and `@effect/language-service` keep their own versions. `duplicatePackage` warns about a second copy |
| `it.effect` sends logs to `TestConsole` | Use `it.live` to see logs in the test output |
| Typed recovery (`Effect.catch`, `catchTag`, `retry`, and others) skips a cause that contains a defect | Fix the source of the defect. Use `Effect.catchCause` for full-cause handling |
| The suppression comment takes the bare rule name: `// @effect-diagnostics-next-line floatingEffect:off` | Suppress only with user approval. The `effect/floatingEffect:off` form has no effect in `@effect/tsgo` |

## Official sources

- Installed `node_modules/effect/AGENTS.md` (matches https://github.com/Effect-TS/effect/blob/main/LLMS.md for the installed version)
- Effect 4 API reference: https://effect.website/docs/v4/api
- Effect source: https://github.com/Effect-TS/effect
- Effect language service for TypeScript 7: https://github.com/Effect-TS/tsgo
- Official agent skills (MIT license): https://github.com/Effect-TS/skills
