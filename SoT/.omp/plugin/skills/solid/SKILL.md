---
name: solid
description: Use when designing a module / service / class with multiple concerns, refactoring a file > 300 LOC with mixed change axes, replacing a growing switch/if-else with a strategy map, converting runtime instanceof checks into discriminated unions, splitting a fat interface, or breaking a hard-coded dependency on a concrete SDK. SOLID in TS / Rust / Python / Go. Not for React-component composition (use react-component-patterns) or type-level union/`class` design (use type-safety-discipline).
metadata:
  updated: "2026-12-22"
---

# SOLID — Single Responsibility, Open/Closed, Liskov, Interface Segregation, Dependency Inversion

Five design pressures that keep modules cohesive, extensible, and substitutable. Each one applies to function-based code too (TypeScript modules, Python packages, Go interfaces, Rust traits); only the implementations change.

<constraint>
SOLID describes design pressure, not a checklist. Don't apply a principle until the smell it addresses appears: file > 300 LOC with mixed change axes, switch with 5+ arms, runtime type checks gating behavior, fat interface, hard-coded SDK. Premature application is over-engineering. Wait for the second use-site or a second independent change axis before splitting.
</constraint>

<constraint>
Don't add classes / inheritance just to "make SOLID fit." If a codebase is function-first — pure functions, ESM modules, structural types — the principles still apply via discriminated unions, strategy maps, and module splits. Adding an `abstract class FormatterBase` to an otherwise-functional codebase is the opposite of SRP. Share code by composition (extract a function and call it from both places), not by `extends`.
</constraint>

<constraint>
The Strategy Map (the Open/Closed pattern in this skill) is code, not config. Never move map entries to JSON / YAML — you trade type safety and exhaustiveness checks for a "data-driven" win that becomes parallel duplication the moment a variant needs custom logic.
</constraint>

<constraint>
Before proposing any structural split, run the three tests from [`references/depth-and-seams.md`](references/depth-and-seams.md): (a) **Deletion test** — would deleting the module concentrate complexity or just scatter it? (b) **The interface IS the test surface** — if tests reach past the interface, the module is the wrong shape. (c) **One adapter = hypothetical seam, two adapters = real seam** — don't introduce an abstraction unless a second adapter (test fake counts when it exists) genuinely varies across it. Use the locked vocabulary (Module / Interface / Depth / Seam / Adapter / Leverage / Locality) and do not drift into "component," "service," "API," "wrapper," "boundary."
</constraint>

## When to Use

- A module or file is `> 300 LOC` and two change axes share the file.
- A switch / if-else chain has 5+ arms and is about to grow another.
- An interface or class has 10+ methods, with subsets only relevant in specific modes.
- Business logic instantiates a concrete SDK (`new StripeClient(...)`) directly.
- Runtime type checks (`instanceof`, `typeof`, duck-typed `if (x.method)`) gate behavior at multiple call sites.

## When to Load Per-Language Examples

The principles below are universal. For idiomatic BAD/GOOD code per language, load the matching reference:

| Language | Reference file |
|---|---|
| TypeScript / JavaScript | `references/typescript-solid.md` |
| Rust | `references/rust-solid.md` |
| Python | `references/python-solid.md` |
| Go | `references/go-solid.md` |

## S — Single Responsibility

"A module has one reason to change."

| Smell | Fix |
|---|---|
| `userService.ts` covers CRUD + permissions + invitations + view-as | **Split by change axis**: `user-crud.ts`, `permissions.ts`, `invitations.ts`, `view-as.ts`. Different stakeholders, different change cadences. |
| One module both fetches and formats data for display | **Layer split**: data layer returns clean records; presentation layer formats. Changes to the API call differ from those to the format. |
| `OrderProcessor.process()` validates, charges, emails, audits | **Extract step functions**: `validateOrder`, `chargeCard`, `sendConfirmation`, `recordAudit`. The orchestrator becomes a 4-line composition. |

The word "and" in a function or module name is an SRP red flag.

**Indicators:** file `> 300 LOC` with two unrelated change axes (LOC count alone is not a violation; split only when the deletion test in `references/depth-and-seams.md` concentrates complexity); two pull requests touching the same file for unrelated reasons; tests for one concern fail when the other is changed.

## O — Open/Closed (Strategy Map)

"Open for extension, closed for modification." Reach for a lookup table when a switch grows past four arms. The pattern is the same across languages:

```ts
// BAD — every new event type means editing formatEvent()
function formatEvent(type: string, e: Event): string {
  switch (type) {
    case "user_invited":       return `${e.actor} invited ${e.target}`;
    case "role_changed":       return `${e.actor} changed role`;
    case "permission_granted": return `${e.actor} granted ${e.resource}`;
    // 13 more cases
  }
}
```

```ts
// GOOD — Strategy Map; new variants drop in without editing the dispatcher
type EventKind = "user_invited" | "role_changed" | "permission_granted";
type Formatter = (e: Event) => string;

const FORMATTERS: Record<EventKind, Formatter> = {
  user_invited:       (e) => `${e.actor} invited ${e.target}`,
  role_changed:       (e) => `${e.actor} changed role`,
  permission_granted: (e) => `${e.actor} granted ${e.resource}`,
};

function formatEvent(type: EventKind, e: Event): string {
  return FORMATTERS[type](e);
}
```

Split the map by domain when it grows further: `DASHBOARD_FORMATTERS` + `WORKFLOW_FORMATTERS`, merged via spread. Language-specific equivalents (Rust `HashMap<Kind, fn>`, Python dict-of-functions, Go map-of-funcs) live in the per-language references.

**Indicators:** switch with 5+ arms, adds outpacing removes; a `default:` arm that swallows unknown variants instead of failing closed; review comments of the form "every time we add X we have to edit Y."

## L — Liskov Substitution

"Subtypes must be substitutable for the base contract." In function-first code this maps to **discriminated unions** over runtime type checks: a shared `kind` tag carries which variant of a sum type a value is, and the compiler enforces exhaustiveness in every consumer.

**Indicators:** the same field carries different semantics depending on another field's value; optional fields that are "required in some configurations" (documented in comments, not types); `?.` chains or `instanceof` checks gating behavior at runtime instead of types narrowing it at compile time; a subclass that throws on an inherited method or breaks the parent contract (`Square extends Rectangle` overrides `setWidth` to also set the height).

Per-language idioms: TS discriminated unions, Rust `enum` + pattern matching, Python dataclass tagged unions / `match` statement, Go interface-as-sum-type + type switch. Deep examples in the per-language references.

## I — Interface Segregation

"No client should depend on methods it does not use." Don't merge two callers' contracts into one fat interface.

Split the interface along the **caller boundary**: read-only callers get a read interface; admin operations live behind an admin interface. A request handler that only reads doesn't need to mock 8 admin methods to be tested.

**Indicators:** interface has 10+ methods; some methods are "only relevant in mode X" (documented in comments, not types); an implementation throws "not supported" (`UserRepo` throws on `archive`, `restore`, and `purge` of a 14-method `IRepo`); a component has more than 10 optional props for mixed modes; tests need stub placeholders for methods the unit under test never calls.

## D — Dependency Inversion

"Depend on abstractions, not concretions." Pass dependencies as parameters; let the composition root pick the implementation.

In codebases without a DI container, **function arguments are the abstraction**. A `checkout(amount, charge)` function takes the charge fn — tests pass a stub, prod passes the SDK adapter.

**Indicators:** a business-logic file imports a concrete implementation, an SDK, or a singleton directly, not an abstraction (`new StripeClient`, `new PrismaClient`, `redis.createClient`); "we can't run this in tests without a real database / API"; "we can't swap providers without rewriting half the codebase."

## Before a new abstraction

- About to add an abstraction, interface, or wrapper? Run the deletion test and the 2-adapter rule of [`references/depth-and-seams.md`](references/depth-and-seams.md) first.
- A refactor that moves code without a change in depth earns nothing: moved depth is not earned depth.

## References

- Companion skill: `react-component-patterns` for React component composition patterns (compound, polymorphic, headless, slots), which are distinct from SOLID's structural concerns
- Companion skill: `type-safety-discipline` for discriminated-union ergonomics referenced in the L section
- `references/depth-and-seams.md` adapts Matt Pocock's `codebase-design` skill (MIT); see `THIRD_PARTY_NOTICES`.

## Report a problem with this skill

When this skill gives a wrong, outdated, or unsafe instruction, or a script that it ships fails, report the problem in the public DocksDocks/docks-kit repository. Use the `report-skill-issue` skill of the docks-kit kit plugin for the report. If that skill is not installed, do not file anything: give the user a draft instead. The draft names this skill and the docks-kit version, quotes the instruction, and states what happened and what you expected. Leave out secrets and private names.
