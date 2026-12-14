# Phase 3 — SOLID Analysis

Deep per-principle analysis of surviving code (skip files the dead-code scan marked SAFE — they're about to be deleted). Read the Phase 1 abstractions map and Phase 2 findings first.

<constraint>
TypeScript class gate. Before you suggest a pattern that adds a NEW class in `.ts`/`.tsx` (Extract Class, Strategy or Factory as classes, Builder, Repository hierarchy, abstract base and subclasses), apply the class gate of the `type-safety-discipline` skill, section 9 of [its SKILL.md](../../type-safety-discipline/SKILL.md). A class that fails the gate becomes the function form. The gate does not apply to `.rs`/`.kt`/`.py`: classes and structs are idiomatic there.
</constraint>

## Step 1 — Component inventory

Catalog classes/modules, interfaces/abstracts/protocols, top-level + factory functions, import + DI relationships — each with `file:line`. Exclude SAFE-for-deletion files.

## Step 2 — Priority ordering

Highest first: classes >200 lines, >10 methods, most inbound imports (hot paths), abstract bases with many descendants. Lowest: small utilities, leaf components, pure data types.

## Step 3 — Per-principle evaluation

Evaluate each principle by the smells and **Indicators** of the `solid` skill ([its SKILL.md](../../solid/SKILL.md)).

Monorepo (if detected): cross-package coupling — backend importing frontend types, shared package depending on app code, cross-app imports. Report as principle `X`.

## Step 4 — Pattern suggestion

Strategy, Factory, Adapter, Extract Class/Module, Split Interface, Dependency Injection, Composition-over-Inheritance. Prefer composition for L and I. Research-gate framework-specific suggestions. Apply the TS class gate; function-form equivalents: Strategy → `Record<Key, fn>` map; Factory → factory function; Repository → generic function set; Extract Class (no shared state) → Extract Module.

## Output (write under `### Phase 3: SOLID Analysis Results` in `## Research`)

`Component Inventory` · `Analysis Priority` · `SOLID Violations` (Critical/High/Medium/Low; each: `file:line`, principle, evidence, impact, suggested pattern, risk tier) · `Summary` (counts by principle, files affected).

## Gotcha

| Gotcha | Fix |
|---|---|
| Flagging a 2-case switch as an OCP violation | Reserve OCP for chains that genuinely grow per variant; small switches are fine |
