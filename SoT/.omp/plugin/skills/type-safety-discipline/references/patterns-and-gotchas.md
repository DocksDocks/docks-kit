# Type-safety patterns, cross-language equivalents, and gotchas

Detailed TypeScript examples, Rust/Kotlin/Python equivalents, and gotchas for
rules 1 through 8 of `SKILL.md`. Deep language guides live in
[`rust-newtype.md`](rust-newtype.md),
[`kotlin-value-class.md`](kotlin-value-class.md),
[`python-typing.md`](python-typing.md), and
[`typescript-class-vs-function.md`](typescript-class-vs-function.md).

## Contents

- [1. Opaque types over `any`](#1-opaque-types-over-any)
- [2. Object shapes vs unions](#2-object-shapes-vs-unions)
- [3. Closed sets of states](#3-closed-sets-of-states)
- [4. Discriminated unions over optional-flag bags](#4-discriminated-unions-over-optional-flag-bags)
- [5. Branded types for IDs](#5-branded-types-for-ids)
- [6. Narrow, parse, or use `satisfies`](#6-narrow-parse-or-use-satisfies)
- [7. Exhaustive matching](#7-exhaustive-matching)
- [8. Parse at I/O boundaries](#8-parse-at-io-boundaries)
- [Gotchas](#gotchas)
- [External references](#external-references)

## 1. Opaque types over `any`

`any` removes the type from a value and every consumer. `unknown` keeps the
value opaque until you narrow it.

```ts
// BAD: `data.user.id` is `any` and propagates through every consumer
function fromJson(raw: string) {
  const data: any = JSON.parse(raw)
  return data.user.id
}

// GOOD: `unknown` forces a parser or check at the boundary
import { z } from "zod"
const Payload = z.object({ user: z.object({ id: z.string() }) })

function fromJson(raw: string) {
  const data: unknown = JSON.parse(raw)
  return Payload.parse(data).user.id
}
```

When no parser is handy, narrow with `typeof`, `in`, `instanceof`, or type
predicates, never with `as`.

Indicators:
- `: any` (TS), unbounded `Any` (Python), unconstrained `Any?` (Kotlin) in production code
- `as any` (TS), `as Any` (Kotlin), `cast(Any, x)` (Python): silent widening
- Property chains like `obj.maybe?.deeply.nested` without a check

Equivalents:
- **Rust:** `serde_json::Value` is the typed-but-unstructured opaque; downcast to a concrete struct via `serde::Deserialize`. `Box<dyn Any>` requires explicit downcasting.
- **Kotlin:** `Any?` requires explicit cast or smart-cast via `is`. Never widen to `Any` to escape type errors.
- **Python:** prefer `object` over `Any`. `Any` disables `mypy`/`pyright`; `object` forces `isinstance()` narrowing.

## 2. Object shapes vs unions

```ts
// GOOD: interface for an object shape you may extend
interface User { id: string; email: string }
interface AdminUser extends User { permissions: Permission[] }

// GOOD: type for unions and function aliases
type Result<T> = { ok: true; value: T } | { ok: false; error: string }
type Handler = (req: Request) => Promise<Response>
```

Interfaces support declaration merging and give clearer error messages on
extension chains. For unions, intersections, and mapped types, `type` is the
only option.

Equivalents:
- **Rust:** `struct` for shapes, `enum` for sum types.
- **Kotlin:** `data class` for shapes (`equals`/`hashCode`/`copy` included), `sealed interface` for sum types.
- **Python:** `@dataclass` for shapes, `X | Y` (3.10+) for unions, tagged dataclasses plus `match` for sum types.

## 3. Closed sets of states

```ts
// BAD: raw strings let typos compile
function setStatus(s: string) { /* ... */ }
setStatus("activ")

// GOOD: compiler-enforced literal union
type SubscriptionStatus = "pending" | "active" | "cancelled"
function setStatus(s: SubscriptionStatus) { /* ... */ }

// GOOD: derive the union from a runtime list via `as const`
const STATUSES = ["pending", "active", "cancelled"] as const
type SubscriptionStatus = typeof STATUSES[number]
```

Equivalents:
- **Rust:** `enum SubscriptionStatus { Pending, Active, Cancelled }`.
- **Kotlin:** `enum class SubscriptionStatus { PENDING, ACTIVE, CANCELLED }`.
- **Python:** `from typing import Literal; SubscriptionStatus = Literal["pending", "active", "cancelled"]` or `class SubscriptionStatus(StrEnum): PENDING = "pending"; ...` (3.11+).

For repeated values and numeric constants, use `code-guardrails`.

## 4. Discriminated unions over optional-flag bags

```ts
// BAD: invalid states are representable
type Invite = {
  mode: "user" | "guest"
  userId?: string       // required when mode === "user"
  guestEmail?: string   // required when mode === "guest"
}

// GOOD: invalid states are unrepresentable
type Invite =
  | { mode: "user"; userId: string }
  | { mode: "guest"; guestEmail: string; guestName: string }

function send(invite: Invite) {
  if (invite.mode === "user") return inviteUser(invite.userId)
  return inviteGuest(invite.guestEmail, invite.guestName)
}
```

This is the type-level Liskov rule (`solid`): every variant satisfies the
contract on its own terms.

Equivalents:
- **Rust:** `enum Invite { User { id: UserId }, Guest { email: String, name: String } }`; `match` narrows and is exhaustive by default.
- **Kotlin:** `sealed interface Invite { class User(val id: UserId): Invite; class Guest(val email: String, val name: String): Invite }`. `when (invite) { is User -> ...; is Guest -> ... }` narrows and is exhaustiveness-checked in expression and statement form (see section 7).
- **Python:** tagged dataclasses plus `match`: `Invite = UserInvite | GuestInvite`; `match invite: case UserInvite(id): ...; case GuestInvite(email, name): ...`.

## 5. Branded types for IDs

```ts
// BAD: caller can pass an OrgId where UserId is expected
function loadUser(id: string) { /* ... */ }

// GOOD: branded types catch mix-ups at compile time
type Brand<T, B> = T & { readonly __brand: B }
type UserId = Brand<string, "UserId">
type OrgId  = Brand<string, "OrgId">

function loadUser(id: UserId) { /* ... */ }
const orgId = "..." as OrgId
loadUser(orgId) // compile error
```

Construct branded values once at the boundary (DB query, parser, login flow).

Equivalents:
- **Rust:** newtype `pub struct UserId(String);` (zero-cost, distinct type).
- **Kotlin:** `@JvmInline value class UserId(val value: String)` (inline in bytecode, distinct type).
- **Python:** `UserId = NewType("UserId", str)` (static checker enforces; runtime is `str`).

## 6. Narrow, parse, or use `satisfies`

`as const` is almost always safe: it narrows literal types and freezes
structures. `as Foo` tells the compiler to trust you where parsing or narrowing
should prove the claim.

```ts
// BAD: compiler trusts JSON.parse without proof
const config = JSON.parse(raw) as Config

// GOOD: schema parser proves the shape
const config = ConfigSchema.parse(JSON.parse(raw))

// GOOD: `satisfies` (TS 4.9+) checks conformance without widening literals
const palette = {
  primary: "#2b6cb0",
  danger:  "#c53030",
} satisfies Record<string, `#${string}`>
```

Equivalents:
- **Rust:** `unsafe` and `mem::transmute` are not type-assertion escape hatches. FFI and layout-compatible coercions need a `// SAFETY:` comment. Primitive numeric `as` is fine; for type widening, refactor or use `From`/`TryFrom`.
- **Kotlin:** `as` throws `ClassCastException` at runtime; `as?` returns null; prefer `is` smart-casts or sealed `when`.
- **Python:** `cast(T, x)` is a checker hint only; use `isinstance()` for narrowing and Pydantic for parsing.

## 7. Exhaustive matching

```ts
type Event =
  | { kind: "click"; x: number; y: number }
  | { kind: "key"; code: string }
  | { kind: "scroll"; delta: number }

function handle(e: Event) {
  switch (e.kind) {
    case "click":  return onClick(e.x, e.y)
    case "key":    return onKey(e.code)
    case "scroll": return onScroll(e.delta)
    default: {
      const _exhaustive: never = e
      throw new Error(`unhandled event: ${JSON.stringify(_exhaustive)}`)
    }
  }
}
```

The runtime `throw` guards against upstream casts or unparsed JSON.

Equivalents:
- **Rust:** `match` is exhaustive by default.
- **Kotlin:** Kotlin 1.7+ checks `when` exhaustiveness for sealed, enum, and Boolean subjects in both expression and statement form; open subjects such as `String` need expression form with `else`.
- **Python:** `match` plus `typing.assert_never(x)` in a wildcard arm (3.11+) forces `mypy --strict` errors on missing variants.

## 8. Parse at I/O boundaries

```ts
// BAD: env access casted away; crashes silently if unset
const apiKey = process.env.API_KEY as string

// GOOD: schema validates at startup
import { z } from "zod"
const Env = z.object({
  API_KEY: z.string().min(1),
  PORT: z.coerce.number().int().min(1).max(65535),
})
export const env = Env.parse(process.env)
```

Apply the same boundary parsing to API request bodies (Server Actions, route
handlers), `JSON.parse` results, untyped database row reads, and message
payloads.

Equivalents:
- **Rust:** `serde_json::from_str::<T>(raw)?` returns `Result<T, Error>`; use `envy` or `figment` for env vars.
- **Kotlin:** `kotlinx.serialization` (`Json.decodeFromString<Config>(raw)`) throws on shape mismatch; Jackson is the JVM-only alternative.
- **Python:** Pydantic v2 (`Model.model_validate(...)`, `Model.model_validate_json(raw)`, and `pydantic_settings.BaseSettings` from `pydantic-settings` for env vars).

## Gotchas

- **TS:** Do not type `useState<string>("")` when only a few values are valid; use `useState<Status>("pending")`.
- **TS:** Avoid TS `enum` (emits runtime objects and has narrowing quirks); prefer `as const` arrays plus `typeof X[number]` or string literal unions.
- **TS:** `Record<string, X>` widens to any string key; prefer `Record<KnownKey, X>` or `Map<string, X>`.
- **Universal:** Do not over-brand. Brand IDs and security-critical strings, not every `email`, `name`, or `title`.
- **TS:** `satisfies` does not replace explicit return types on exported functions; keep `export function fn(): ReturnType` for public APIs.
- **Rust:** Avoid `Box<dyn Any>` to escape type errors; use traits or `enum`.
- **Kotlin:** `lateinit var` throws at runtime if unset; prefer constructor injection or a narrowed nullable.
- **Python:** Do not suppress type errors with `# type: ignore` without a same-line reason (`lint-no-suppressions` applies).
- **TS:** Values crossing `postMessage`, `localStorage`, RSC props, or `IndexedDB` must not be class instances (see `skill://react-component-patterns/references/rsc-boundary.md`).
- **TS:** Replace class-per-strategy hierarchies with a `Record<Key, (input) => Output>` dispatch map (`solid` flags class-per-strategy).
- **TS:** Do not reach for a class solely for `#private` fields; a factory closure's captured variables are truly private at runtime, and `readonly` enforces immutability on `interface`/`type` shapes.

## External references

- TypeScript handbook (`unknown` vs `any`): https://www.typescriptlang.org/docs/handbook/2/everyday-types.html#unknown
- TypeScript handbook (discriminated unions and `never`): https://www.typescriptlang.org/docs/handbook/2/narrowing.html#discriminated-unions
- TypeScript 4.9 (`satisfies`): https://www.typescriptlang.org/docs/handbook/release-notes/typescript-4-9.html#the-satisfies-operator
- Rust Book (newtype pattern): https://doc.rust-lang.org/book/ch20-03-advanced-types.html
- Kotlin value classes: https://kotlinlang.org/docs/inline-classes.html
- Python `typing.NewType`: https://docs.python.org/3/library/typing.html#newtype
