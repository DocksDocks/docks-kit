import type {
  Binding,
  CallbackPlace,
  CallEntry,
  ChainState,
  Link,
  ParameterRole,
  RunnerApi,
  RunnerBinding,
} from "./types";

export const RUNNER_NAMES: ReadonlySet<string> = new Set([
  "it",
  "test",
  "describe",
  "suite",
  "bench",
]);
export const TEST_MODULES: ReadonlySet<string> = new Set(["vitest", "bun:test"]);
export const ASSERT_MODULES: ReadonlySet<string> = new Set([
  "node:assert",
  "node:assert/strict",
  "assert",
  "assert/strict",
]);
export const UNSUPPORTED_MODULES: ReadonlySet<string> = new Set([
  "node:test",
  "@jest/globals",
  "jest",
  "mocha",
  "chai",
  "ava",
  "tap",
  "uvu",
  "@playwright/test",
  "jasmine",
]);

export const NAMED_MODULES: ReadonlySet<string> = new Set([
  ...TEST_MODULES,
  ...ASSERT_MODULES,
  ...UNSUPPORTED_MODULES,
]);
export const JASMINE_GLOBALS: ReadonlySet<string> = new Set([
  "xit",
  "xtest",
  "xdescribe",
  "fit",
  "fdescribe",
]);
export const GLOBAL_CHAIN_ROOTS: ReadonlySet<string> = new Set([
  ...RUNNER_NAMES,
  ...JASMINE_GLOBALS,
  "expect",
  "assert",
  "require",
  "globalThis",
]);
export const MODIFIER_KEYS: ReadonlySet<string> = new Set(["skip", "only", "todo"]);

const VALUE_MEMBERS: ReadonlySet<string> = new Set(["name", "length", "toString"]);

type Registration = Extract<CallEntry, { readonly kind: "registration" }>;

type MemberEntry = { readonly property: RunnerApi } | { readonly method: CallEntry };

interface ApiEntry {
  readonly call?: CallEntry;
  readonly members: Readonly<Record<string, MemberEntry>>;
}

const NO_ROLE: ParameterRole = { kind: "none" };
const ROW_DATA: ParameterRole = { kind: "row data" };

const UNRESOLVED: Extract<ChainState, { readonly kind: "unresolved" }> = { kind: "unresolved" };
const VALUE: ChainState = { kind: "value" };

const registration = (
  registers: "test" | "suite",
  callbacks: CallbackPlace,
  parameters: ParameterRole,
  returns?: RunnerApi,
): Registration => ({ kind: "registration", registers, callbacks, parameters, returns });

const properties = (api: RunnerApi, names: ReadonlyArray<string>): Record<string, MemberEntry> =>
  Object.fromEntries(names.map((name) => [name, { property: api }]));

const condition = (returns: RunnerApi, skipsWhen: "truthy" | "falsy" | undefined): MemberEntry => ({
  method: { kind: "condition", skipsWhen, returns },
});

const data = (returns: RunnerApi): MemberEntry => ({ method: { kind: "data", returns } });

const other = (parameters: ParameterRole, returns?: RunnerApi): MemberEntry => ({
  method: { kind: "other", parameters, returns },
});

const bunTest = (self: "bun test" | "bun test.each", parameters: ParameterRole): ApiEntry => ({
  call: registration("test", "name first", parameters),
  members: {
    ...properties(self, ["only", "skip", "todo", "failing", "concurrent", "serial"]),
    if: condition(self, "falsy"),
    skipIf: condition(self, "truthy"),
    todoIf: condition(self, "truthy"),
    failingIf: condition(self, undefined),
    concurrentIf: condition(self, undefined),
    serialIf: condition(self, undefined),
    each: data("bun test.each"),
  },
});

const bunDescribe = (
  self: "bun describe" | "bun describe.each",
  parameters: ParameterRole,
): ApiEntry => ({
  call: registration("suite", "bun describe", parameters),
  members: {
    ...properties(self, ["only", "skip", "todo", "concurrent", "serial"]),
    if: condition(self, "falsy"),
    skipIf: condition(self, "truthy"),
    todoIf: condition(self, "truthy"),
    each: data("bun describe.each"),
  },
});

const RUNNER_TABLE: Readonly<Record<RunnerApi, ApiEntry>> = {
  "vitest test": {
    call: registration("test", "name first", { kind: "context", index: 0 }),
    members: {
      ...properties("vitest test", ["concurrent", "skip", "only", "todo", "fails"]),
      skipIf: condition("vitest test", "truthy"),
      runIf: condition("vitest test", "falsy"),
      each: data("vitest test.each"),
      for: data("vitest test.for"),
      extend: data("vitest test"),
      scoped: data("vitest test"),
      override: other({ kind: "context", index: 0 }, "vitest test"),
      ...properties("vitest suite", ["describe", "suite"]),
      beforeEach: other({ kind: "context", index: 0 }),
      afterEach: other({ kind: "context", index: 0 }),
      aroundEach: other({ kind: "context", index: 1 }),
      beforeAll: other(NO_ROLE),
      afterAll: other(NO_ROLE),
      aroundAll: other(NO_ROLE),
    },
  },
  "vitest test.each": { call: registration("test", "name first", ROW_DATA), members: {} },
  "vitest test.for": {
    call: registration("test", "name first", { kind: "context", index: 1 }),
    members: {},
  },
  "vitest suite": {
    call: registration(
      "suite",
      "name first",
      { kind: "runner", index: 0, api: "vitest test" },
      "vitest suite collector",
    ),
    members: {
      ...properties("vitest suite", ["concurrent", "shuffle", "skip", "only", "todo"]),
      skipIf: condition("vitest suite", "truthy"),
      runIf: condition("vitest suite", "falsy"),
      each: data("vitest suite table"),
      for: data("vitest suite table"),
    },
  },
  "vitest suite table": { call: registration("suite", "name first", ROW_DATA), members: {} },
  "vitest suite collector": { members: { test: { property: "vitest test" } } },
  "vitest bench": {
    call: registration("test", "name first", NO_ROLE),
    members: { from: other(NO_ROLE), compare: other(NO_ROLE) },
  },
  "bun test": bunTest("bun test", NO_ROLE),
  "bun test.each": bunTest("bun test.each", ROW_DATA),
  "bun describe": bunDescribe("bun describe", NO_ROLE),
  "bun describe.each": bunDescribe("bun describe.each", ROW_DATA),
};

interface ModuleRunner {
  readonly api: RunnerApi;
  readonly skips: boolean;
}

const runs = (api: RunnerApi): ModuleRunner => ({ api, skips: false });
const skips = (api: RunnerApi): ModuleRunner => ({ api, skips: true });

const MODULE_RUNNERS: Readonly<Record<string, Readonly<Record<string, ModuleRunner>>>> = {
  vitest: {
    it: runs("vitest test"),
    test: runs("vitest test"),
    describe: runs("vitest suite"),
    suite: runs("vitest suite"),
    bench: runs("vitest bench"),
  },
  "bun:test": {
    it: runs("bun test"),
    test: runs("bun test"),
    describe: runs("bun describe"),
    xit: skips("bun test"),
    xtest: skips("bun test"),
    xdescribe: skips("bun describe"),
  },
};

export function runnerNamed(module: string, name: string): RunnerBinding | undefined {
  const runners = MODULE_RUNNERS[module];
  const runner = runners !== undefined && Object.hasOwn(runners, name) ? runners[name] : undefined;
  if (runner !== undefined) {
    return { kind: "runner", at: { kind: "api", api: runner.api }, skips: runner.skips };
  }
  return RUNNER_NAMES.has(name) ? { kind: "runner", at: UNRESOLVED, skips: false } : undefined;
}

export function namedImport(module: string, imported: string): Binding {
  const runner = runnerNamed(module, imported);
  if (runner !== undefined) return runner;
  if (imported === "expect") return { kind: "expect" };
  return imported === "assert" && module === "vitest" ? { kind: "assert" } : { kind: "local" };
}

function memberEntry(api: RunnerApi, name: string): MemberEntry | undefined {
  const { members } = RUNNER_TABLE[api];
  return Object.hasOwn(members, name) ? members[name] : undefined;
}

export function callEntry(state: ChainState): CallEntry | undefined {
  if (state.kind === "api") return RUNNER_TABLE[state.api].call;
  return state.kind === "method" ? state.call : undefined;
}

export function nextChainState(state: ChainState, link: Link): ChainState {
  if (state.kind === "unresolved" || state.kind === "value") return state;
  if (link.kind === "call") {
    const entry = callEntry(state);
    if (entry === undefined) return UNRESOLVED;
    return entry.returns === undefined ? VALUE : { kind: "api", api: entry.returns };
  }
  if (state.kind === "method" || link.name === undefined) return UNRESOLVED;
  const entry = memberEntry(state.api, link.name);
  if (entry === undefined) return VALUE_MEMBERS.has(link.name) ? VALUE : UNRESOLVED;
  return "property" in entry
    ? { kind: "api", api: entry.property }
    : { kind: "method", call: entry.method };
}
