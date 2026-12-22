---
name: type-safety-discipline
description: "Use when designing identifier types that could be mixed up across entities (UserId vs OrderId), validating external input (form/API/env), switching over tagged unions for exhaustiveness, choosing between `any`/`unknown`/generics or `interface`/`type` alias, or deciding whether a TypeScript `class` is justified (Error subtype, stateful object, framework-mandated shape), also in Rust, Kotlin, or Python. Not for readability-only naming (use code-clarity) or structural SOLID patterns (use solid)."
metadata:
  updated: "2026-12-22"
---

# Type-Safety Discipline

<constraint>
Type systems exist to make invalid states unrepresentable. Escape hatches,
including `any` (TS), `Box<dyn Any>` or `unsafe` casts (Rust), `Any` or
unchecked `as` (Kotlin), and `Any` or `cast()` (Python), undo that work. Reach
for them only when an irreducible reason exists, and document it on the same
line.
</constraint>

<constraint>
`as Foo` (TS), unchecked `as` (Kotlin), `unsafe` cast (Rust), and `cast(T, x)`
(Python) are forbidden except: (1) literal narrowing via `as const` or
equivalent, (2) double-assertion through `unknown`/`Any` when interfacing with
a known-broken third-party type, only with a same-line comment naming the
library and issue link. Everything else has a parser, a type guard, or a
`satisfies` clause that does the job without lying.
</constraint>

<constraint>
Boundaries get parsers, not casts. Inside the typed core, never use `as` (or
equivalents) to widen or silence the compiler; narrow with type guards or
refactor the type.
</constraint>

## When to use

- Defining function signatures, structs/classes, or exported APIs.
- Choosing object-shape vs sum-type representations (`interface`/`type`, `struct`/`enum`, `data class`/`sealed interface`, `@dataclass`/tagged union).
- About to write `class Foo` in TypeScript (verify against section 9 below and [`references/typescript-class-vs-function.md`](references/typescript-class-vs-function.md)).
- Tempted to widen with `any`/`Any`/`object`, leave a parameter untyped, or use an unchecked cast.
- Modeling closed state sets, multi-shape API responses, cross-entity IDs (`UserId`, `OrgId`, `InvoiceId`), external I/O parsing, or exhaustive `switch`/`match`/`when`.

## Quick reference

| Smell | Replace with | Why |
|---|---|---|
| `any` (TS), `Any?` (Kotlin), `Any` (Python) | Typed-but-opaque (`unknown` / sealed type / `object`) + narrowing | Opacity preserves type-checker work; widening kills it |
| Raw string from a closed set of states, modes, or kinds | TS `"a" \| "b"` (`as const`); Rust `enum`; Kotlin `enum class`; Python `Literal` / `StrEnum` | Compiler catches typos and invalid states |
| Plain object shape via `type` (TS) | `interface` (TS); `struct` (Rust); `data class` (Kotlin); `@dataclass` (Python) | Idiomatic shape declaration per language |
| Optional-flag bag | Discriminated union (TS) / `enum` (Rust) / `sealed interface` (Kotlin) / tagged dataclasses + `match` (Python) | Makes invalid states unrepresentable |
| `string` for both `userId` and `orgId` | Branded type (TS); newtype (Rust); `@JvmInline value class` (Kotlin); `NewType` (Python) | Compiler catches cross-entity mix-ups |
| `JSON.parse(raw) as Foo` and equivalents | zod (TS) / serde (Rust) / kotlinx.serialization (Kotlin) / Pydantic (Python) | Casts lie; parsers prove |
| `switch` / `match` / `when` without exhaustive arm | `never` arm (TS); native `match` (Rust); `sealed when` (Kotlin); `assert_never` (Python) | Compiler flags every new variant |
| `class FooService { constructor(deps) {} }` in TS | Top-level function or factory closure | Class instances fail RSC/JSON/`structuredClone` serialization, tree-shake poorly, and tempt inheritance |

## Core rules

1. **Opaque types over `any`.** Use `unknown` (TS), `serde_json::Value` (Rust), `Any?` narrowed with `is` (Kotlin), or `object` (Python), then parse or narrow.
2. **Shapes vs unions.** Use `interface` for extensible TS object shapes and `type` for unions, intersections, mapped types, and function aliases.
3. **Closed sets of states.** Name closed sets with literal unions, `as const` arrays, `enum` (Rust/Kotlin), or `Literal`/`StrEnum` (Python). Route numeric and repeated non-state constants to `code-guardrails`.
4. **Discriminated unions.** Replace optional-flag bags with tagged variants so every variant satisfies its own contract (type-level Liskov, `solid`).
5. **Branded IDs.** Brand IDs and security-critical strings once at the boundary; do not brand ordinary fields like `name` or `title`.
6. **Parse, narrow, or `satisfies`.** Validate all external I/O (env, API bodies, JSON, untyped DB rows, messages) with schema parsers at startup or boundary; use `satisfies` for conformance without widening; keep explicit return types on exported APIs.
7. **Exhaustive matching.** Terminate TS `switch` with `const _exhaustive: never = e; throw ...`, use Kotlin sealed/enum `when`, or Python `assert_never`.

## 9. Classes — narrow sweet spot in TypeScript

TypeScript `class` is justified in exactly three cases: (a) `Error` subtypes
(`class NotFoundError extends Error`, preserving stack and `instanceof`),
(b) long-lived stateful objects with invariants and a lifecycle (connection
pool, parser, FSM, evicting cache, `Subject`-like event bus), and
(c) framework-mandated shapes (NestJS `@Injectable`, TypeORM/Mikro-ORM
entities, `class-validator` DTOs, Angular components, RxJS `Subject`
subclasses). Default to top-level functions or factory closures for everything
else, and never pass class instances across `postMessage`, `localStorage`, RSC
props, or `IndexedDB`. Full BAD/GOOD and anti-pattern table in
[`references/typescript-class-vs-function.md`](references/typescript-class-vs-function.md).

## BAD / GOOD

```ts
// BAD: `any` and unchecked casts propagate unvalidated data, mix up IDs, and allow invalid states
const config = JSON.parse(raw) as Config;
function loadUser(id: string) { /* accepts OrgId without error */ }
type Invite = { mode: "user" | "guest"; userId?: string; guestEmail?: string };

// GOOD: parse at the boundary, brand IDs, discriminate variants, and match exhaustively
type Brand<T, B> = T & { readonly __brand: B };
type UserId = Brand<string, "UserId">;
const config = ConfigSchema.parse(JSON.parse(raw));
function loadUser(id: UserId) { /* OrgId fails at compile time */ }

type Invite =
  | { mode: "user"; userId: UserId }
  | { mode: "guest"; guestEmail: string; guestName: string };

function send(invite: Invite) {
  switch (invite.mode) {
    case "user": return inviteUser(invite.userId);
    case "guest": return inviteGuest(invite.guestEmail, invite.guestName);
    default: {
      const _exhaustive: never = invite;
      throw new Error(`unhandled invite: ${JSON.stringify(_exhaustive)}`);
    }
  }
}
```

Key gotchas (all 11 in [`references/patterns-and-gotchas.md`](references/patterns-and-gotchas.md#gotchas)):
avoid TS `enum` (prefer literal unions or `as const`), avoid `Record<string, X>`
when keys are known, keep explicit return types on exported functions alongside
`satisfies`, do not over-brand ordinary fields, and avoid `#private` classes
when a factory closure or `readonly` interface suffices.

## References

| Reference | Load when |
|---|---|
| [`references/patterns-and-gotchas.md`](references/patterns-and-gotchas.md) | When you need full TS examples, Rust/Kotlin/Python equivalents for rules 1 to 8, all 11 gotchas, or external handbook links |
| [`references/typescript-class-vs-function.md`](references/typescript-class-vs-function.md) | Before writing a TypeScript `class` to check BAD/GOOD alternatives and the anti-pattern table |
| [`references/rust-newtype.md`](references/rust-newtype.md) | When writing Rust newtypes, `From`/`TryFrom`, or `serde` boundary patterns |
| [`references/kotlin-value-class.md`](references/kotlin-value-class.md) | When writing Kotlin `@JvmInline value class` or sealed `when` patterns |
| [`references/python-typing.md`](references/python-typing.md) | When writing Python `NewType`, `Literal`, `assert_never`, or Pydantic v2 parsers |

## Report a problem with this skill

When this skill gives a wrong, outdated, or unsafe instruction, or a script that it ships fails, report the problem in the public DocksDocks/docks-kit repository. Use the `report-skill-issue` skill of the docks-kit kit plugin for the report. If that skill is not installed, do not file anything: give the user a draft instead. The draft names this skill and the docks-kit version, quotes the instruction, and states what happened and what you expected. Leave out secrets and private names.
