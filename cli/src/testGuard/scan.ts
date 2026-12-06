/**
 * The scan of `docks-kit tests guard`: it parses one JavaScript or TypeScript test file with `@babel/parser` and
 * names the forms of the test-purpose rule that guard no defect (the `tests` skill, `references/test-purpose.md`).
 * It resolves the Vitest and Bun test API from the imports and the globals of the file and reads the code as written:
 * it does not follow a runner through another module, a wrapper function, or a runtime value, and it does not model
 * what a runner does with a registration. A test API that it cannot read is named, so the file goes to review.
 */
import { parse, type ParserPlugin } from "@babel/parser";
import type {
  CallExpression,
  MemberExpression,
  Node,
  ObjectExpression,
  OptionalCallExpression,
  OptionalMemberExpression,
  Statement,
  TSModuleDeclaration,
  VariableDeclaration,
  VariableDeclarator,
} from "@babel/types";

/** A form that the guard reports; an `unsupported test API` form names the module or the global after the colon. */
export type TestGuardForm =
  | "literal-only assertion"
  | "assertion-count mark"
  | "unconditional skip"
  | "focus mark"
  | "unclear member"
  | "modifier option"
  | `unsupported test API: ${string}`;

/** One finding; the column counts from 1, as an editor shows it. */
export interface TestGuardFinding {
  readonly line: number;
  readonly column: number;
  readonly form: TestGuardForm;
}

/** The findings of a file in position order, or the parser error of a file that does not parse. */
export type TestScanResult =
  | { readonly findings: ReadonlyArray<TestGuardFinding> }
  | {
      readonly unparsable: {
        readonly message: string;
        readonly line: number;
        readonly column: number;
      };
    };

const SCRIPT_PATH = /\.(?:js|jsx|ts|tsx|mjs|cjs|mts|cts)$/;
const TEST_FILE_NAME = /^.+[._](?:test|spec)\.(?:js|jsx|ts|tsx|mjs|cjs|mts|cts)$/s;

/** A test file name that the walk takes: `*.test.*`, `*.spec.*`, `*_test.*`, or `*_spec.*` with a script extension. */
export const isTestFileName = (name: string): boolean => TEST_FILE_NAME.test(name);

/** A path with a JavaScript or TypeScript extension. */
export const isScriptPath = (path: string): boolean => SCRIPT_PATH.test(path);

const RUNNER_NAMES: ReadonlySet<string> = new Set(["it", "test", "describe", "suite", "bench"]);
const TEST_MODULES: ReadonlySet<string> = new Set(["vitest", "bun:test"]);
const ASSERT_MODULES: ReadonlySet<string> = new Set([
  "node:assert",
  "node:assert/strict",
  "assert",
  "assert/strict",
]);
const UNSUPPORTED_MODULES: ReadonlySet<string> = new Set([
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
/** The modules whose `require` or dynamic `import()` the guard names: it reads only static ESM imports. */
const NAMED_MODULES: ReadonlySet<string> = new Set([
  ...TEST_MODULES,
  ...ASSERT_MODULES,
  ...UNSUPPORTED_MODULES,
]);
const JASMINE_GLOBALS: ReadonlySet<string> = new Set([
  "xit",
  "xtest",
  "xdescribe",
  "fit",
  "fdescribe",
]);
const MODIFIER_KEYS: ReadonlySet<string> = new Set(["skip", "only", "todo"]);

/**
 * Members of a runner function that give no runner: its `name` and `length`, and `toString`, whose call gives text.
 * A chain through one gives a value, so a variable that it initializes binds no runner.
 */
const VALUE_MEMBERS: ReadonlySet<string> = new Set(["name", "length", "toString"]);

/**
 * A runner API that the guard reads. The APIs and their calls come from the type definitions of Vitest 5.1.2
 * (`vitest/dist/chunks/config.d.*.d.ts`: `TestAPI`, `ChainableTestContextMap`, `ExtendedAPI`, `Hooks` and the hook
 * listeners, `TestCollectorCallable`, `TestEachFunction`, `EachFunctionReturn`, `TestForFunction`, `SuiteAPI`,
 * `ChainableSuiteContextMap`, `SuiteCollectorCallable`, `SuiteForFunction`, `SuiteFactory`, `Bench`) and of Bun 1.4.5
 * (`bun-types/test.d.ts`: `Test`, `Describe`). Vitest's `createChainable` copies each method of the API onto a
 * modifier and onto the result of `skipIf` and `runIf`, so these keep the whole API, as in `test.skip.skipIf`.
 * Vitest 5.1.2 gives `bench` as a fixture of the test context; the guard reads the name as a runner too.
 */
type RunnerApi =
  | "vitest test"
  | "vitest test.each"
  | "vitest test.for"
  | "vitest suite"
  | "vitest suite table"
  | "vitest suite collector"
  | "vitest bench"
  | "bun test"
  | "bun test.each"
  | "bun describe"
  | "bun describe.each";

/**
 * The role of the parameters of a callback: the test context (its `expect` is an expect binding) or a test runner
 * at a position, row data of a table, or none.
 */
type ParameterRole =
  | { readonly kind: "context"; readonly index: number }
  | { readonly kind: "runner"; readonly index: number; readonly api: RunnerApi }
  | { readonly kind: "row data" | "none" };

/**
 * Where a registration takes its callback, by the overloads of its runner. An inline function expression at
 * argument 2, else at argument 3, is the callback whatever the options argument is (Bun `describe(fn)`: the only
 * argument), and a registration with one shows a callback. Otherwise, with no spread argument, one position decides:
 * - `name first`: Vitest `(name, fn?, timeout?)` or `(name, options, fn?)`, and Bun `(label, fn, options?)` or
 *   `(label, options, fn)`: argument 2, or argument 3 when a third argument follows an argument 2 that shows no
 *   callback, as Vitest 5.1.2 `parseArguments` takes argument 3 when argument 2 is no function.
 * - `bun describe`: `(fn)` or `(label, fn)`: the only argument, else argument 2.
 */
type CallbackPlace = "name first" | "bun describe";

/**
 * A call of a runner API: a registration of a test or a suite; a condition, whose literal value can skip; data
 * (fixtures or table rows), which no callback role or options check reads; or another call (a hook, a fixture
 * override, or a saved benchmark), each function argument of which gets the parameter role. `returns` names the
 * runner API that the call gives, if any: a Vitest suite gives its collector, a test registration gives none.
 */
type CallEntry =
  | {
      readonly kind: "registration";
      readonly registers: "test" | "suite";
      readonly callbacks: CallbackPlace;
      readonly parameters: ParameterRole;
      readonly returns: RunnerApi | undefined;
    }
  | {
      readonly kind: "condition";
      readonly skipsWhen: "truthy" | "falsy" | undefined;
      readonly returns: RunnerApi;
    }
  | { readonly kind: "data"; readonly returns: RunnerApi }
  | {
      readonly kind: "other";
      readonly parameters: ParameterRole;
      readonly returns: RunnerApi | undefined;
    };

type Registration = Extract<CallEntry, { readonly kind: "registration" }>;

/** A member of a runner API: a property that is a runner API (a modifier or a nested API), or a method. */
type MemberEntry = { readonly property: RunnerApi } | { readonly method: CallEntry };

/** A runner API: its own call, if it can be called, and its members. */
interface ApiEntry {
  readonly call?: CallEntry;
  readonly members: Readonly<Record<string, MemberEntry>>;
}

const NO_ROLE: ParameterRole = { kind: "none" };
const ROW_DATA: ParameterRole = { kind: "row data" };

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

/** Bun `Test<T>`: each member gives the same API; `each` gives row data to the callback. */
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

/** Bun `Describe<T>`: a suite callback takes no runner; `each` gives row data to the callback. */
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

/** Each runner API by its member paths. A member that an API does not list leaves the chain unresolved. */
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
  // `SuiteCollector`, which a Vitest suite registration returns: its `test` member is a `TestAPI`.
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

/** A runner name of a test module: its runner API, and whether the runner skips each registration through it. */
interface ModuleRunner {
  readonly api: RunnerApi;
  readonly skips: boolean;
}

const runs = (api: RunnerApi): ModuleRunner => ({ api, skips: false });
const skips = (api: RunnerApi): ModuleRunner => ({ api, skips: true });

/**
 * The runner of each runner name of a test module; the globals are Vitest's. Bun 1.4.5 gives `xit` and `xtest` as
 * `test.skip` and `xdescribe` as `describe.skip` (`bun-types/test.d.ts`).
 */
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

/**
 * The runner binding of `name` in `module`: a runner that the module lists, or a runner name that the module does
 * not give, with no API; none for another name.
 */
function runnerNamed(module: string, name: string): RunnerBinding | undefined {
  const runners = MODULE_RUNNERS[module];
  const runner = runners !== undefined && Object.hasOwn(runners, name) ? runners[name] : undefined;
  if (runner !== undefined) {
    return { kind: "runner", api: runner.api, skips: runner.skips, known: true };
  }
  return RUNNER_NAMES.has(name)
    ? { kind: "runner", api: undefined, skips: false, known: false }
    : undefined;
}

/** The binding of a named import of a test module: a runner, `expect`, the Vitest `assert`, or a plain local. */
function namedImport(module: string, imported: string): Binding {
  const runner = runnerNamed(module, imported);
  if (runner !== undefined) return runner;
  if (imported === "expect") return { kind: "expect" };
  return imported === "assert" && module === "vitest" ? { kind: "assert" } : { kind: "local" };
}

/** The entry of member `name` of `api`, when the table lists it. */
function memberEntry(api: RunnerApi, name: string): MemberEntry | undefined {
  const { members } = RUNNER_TABLE[api];
  return Object.hasOwn(members, name) ? members[name] : undefined;
}

/**
 * Where a runner chain stands after a link: at a runner API, at a method that waits for its call, at a member path
 * that the table does not name, or at a value that is no runner, such as the result of a registration.
 */
type ChainState =
  | { readonly kind: "api"; readonly api: RunnerApi }
  | { readonly kind: "method"; readonly call: CallEntry }
  | { readonly kind: "unresolved" }
  | { readonly kind: "value" };

const UNRESOLVED: ChainState = { kind: "unresolved" };
const VALUE: ChainState = { kind: "value" };

/**
 * A test runner binding: its API, none when the table does not name it, whether the runner skips each registration
 * through it (a Bun skip alias), and whether the table knows it (`known`): a runner API, or a method whose call gives
 * one, such as `describe.skipIf`. An unknown binding comes from a member path that the table does not name.
 */
interface RunnerBinding {
  readonly kind: "runner";
  readonly api: RunnerApi | undefined;
  readonly skips: boolean;
  readonly known: boolean;
}

/** What a name stands for: a test API binding, or a local that shadows a global. */
type Binding =
  | { readonly kind: "expect" | "assert" | "context" | "local" }
  | RunnerBinding
  | { readonly kind: "namespace"; readonly module: string };

/** A runner chain: its runner and the links after the runner name. */
interface RunnerChain extends RunnerBinding {
  readonly links: ReadonlyArray<Link>;
}

/**
 * A resolved chain: its test API, the links after the API name, and for a runner its entry in `RUNNER_TABLE`, none
 * when the table does not name it.
 */
type ResolvedChain =
  | RunnerChain
  | { readonly kind: "expect" | "assert"; readonly links: ReadonlyArray<Link> };

type ChainMember = MemberExpression | OptionalMemberExpression;
type ChainCall = CallExpression | OptionalCallExpression;

/**
 * One step of a member and call chain; `name` is undefined for a computed key that is not one string literal. A
 * tagged template, such as a `test.each` table, is a call with its data in the template.
 */
type Link =
  | { readonly kind: "member"; readonly name: string | undefined }
  | { readonly kind: "call"; readonly args: ChainCall["arguments"] };

type FunctionNode = Extract<
  Node,
  {
    type:
      | "FunctionDeclaration"
      | "FunctionExpression"
      | "ArrowFunctionExpression"
      | "ObjectMethod"
      | "ClassMethod"
      | "ClassPrivateMethod";
  }
>;

type FunctionExpressionNode = Extract<
  Node,
  { type: "FunctionExpression" | "ArrowFunctionExpression" }
>;

const isNode = (value: unknown): value is Node =>
  typeof value === "object" && value !== null && "type" in value && typeof value.type === "string";

/** The keys of a node that hold no child to walk: positions, comments, and TypeScript types, which run no code. */
const SKIPPED_KEYS: ReadonlySet<string> = new Set([
  "loc",
  "extra",
  "leadingComments",
  "innerComments",
  "trailingComments",
  "range",
  "typeAnnotation",
  "returnType",
  "typeParameters",
  "typeArguments",
  "superTypeArguments",
  "implements",
]);

/** The child nodes of `node`, in source order of its keys. */
function childNodes(node: Node): ReadonlyArray<Node> {
  const children: Array<Node> = [];
  for (const [key, value] of Object.entries(node)) {
    if (SKIPPED_KEYS.has(key)) continue;
    if (Array.isArray(value)) {
      for (const item of value) if (isNode(item)) children.push(item);
    } else if (isNode(value)) children.push(value);
  }
  return children;
}

const isFunctionNode = (node: Node): node is FunctionNode =>
  node.type === "FunctionDeclaration" ||
  node.type === "FunctionExpression" ||
  node.type === "ArrowFunctionExpression" ||
  node.type === "ObjectMethod" ||
  node.type === "ClassMethod" ||
  node.type === "ClassPrivateMethod";

/** The expression inside type-only syntax: `as`, `satisfies`, a non-null `!`, `<T>x`, and `x<T>`. */
function unwrapType(node: Node): Node {
  let inner = node;
  while (
    inner.type === "TSAsExpression" ||
    inner.type === "TSSatisfiesExpression" ||
    inner.type === "TSNonNullExpression" ||
    inner.type === "TSTypeAssertion" ||
    inner.type === "TSInstantiationExpression"
  ) {
    inner = inner.expression;
  }
  return inner;
}

/** The static name of a member: an identifier, or a computed key that is one string literal. */
function memberName(member: ChainMember): string | undefined {
  if (!member.computed)
    return member.property.type === "Identifier" ? member.property.name : undefined;
  return member.property.type === "StringLiteral" ? member.property.value : undefined;
}

/** The text of a module name: a string literal or a template without expressions. */
function literalText(node: Node | undefined): string | undefined {
  if (node === undefined) return undefined;
  if (node.type === "StringLiteral") return node.value;
  if (node.type === "TemplateLiteral" && node.expressions.length === 0) {
    return node.quasis[0]?.value.cooked ?? undefined;
  }
  return undefined;
}

/** The names that a binding pattern declares. */
function patternNames(pattern: Node | null | undefined): ReadonlyArray<string> {
  if (pattern === null || pattern === undefined) return [];
  switch (pattern.type) {
    case "Identifier":
      return [pattern.name];
    case "ObjectPattern":
      return pattern.properties.flatMap((property) =>
        property.type === "RestElement"
          ? patternNames(property.argument)
          : patternNames(property.value),
      );
    case "ArrayPattern":
      return pattern.elements.flatMap((element) => patternNames(element));
    case "AssignmentPattern":
      return patternNames(pattern.left);
    case "RestElement":
      return patternNames(pattern.argument);
    case "TSParameterProperty":
      return patternNames(pattern.parameter);
    default:
      return [];
  }
}

/** The declaration of a statement, also after `export`. */
function declarationOf(statement: Statement): Node {
  return (statement.type === "ExportNamedDeclaration" ||
    statement.type === "ExportDefaultDeclaration") &&
    statement.declaration !== null &&
    statement.declaration !== undefined
    ? statement.declaration
    : statement;
}

/** The erasure of each namespace that a scan has read: an outer namespace reads each nested one. */
const ERASED_MODULES = new WeakMap<TSModuleDeclaration, boolean>();

/**
 * A namespace or module that TypeScript erases: an ambient one (`declare`, or a module with a string name, which
 * Babel gives no body in `module "pkg";`), or a namespace that holds only type aliases, interfaces, and namespaces of
 * the same kind.
 */
function isErasedModule(module: TSModuleDeclaration): boolean {
  if (module.declare === true || module.id.type === "StringLiteral") return true;
  const known = ERASED_MODULES.get(module);
  if (known !== undefined) return known;
  const erased = module.body.body.every((statement) => {
    const declaration = declarationOf(statement);
    return (
      declaration.type === "TSTypeAliasDeclaration" ||
      declaration.type === "TSInterfaceDeclaration" ||
      (declaration.type === "TSModuleDeclaration" && isErasedModule(declaration))
    );
  });
  ERASED_MODULES.set(module, erased);
  return erased;
}

/**
 * A declaration that TypeScript erases, so that it hides no global: an ambient (`declare`) variable, class, enum, or
 * namespace, a function without a body, an `import type` alias, or an erased namespace (`isErasedModule`). A
 * namespace with any other statement, an `import` alias of a type included, is not read as erased.
 */
function isErased(declaration: Node): boolean {
  switch (declaration.type) {
    case "VariableDeclaration":
    case "ClassDeclaration":
    case "TSEnumDeclaration":
      return declaration.declare === true;
    case "TSDeclareFunction":
      return true;
    case "TSImportEqualsDeclaration":
      return declaration.importKind === "type";
    case "TSModuleDeclaration":
      return isErasedModule(declaration);
    default:
      return false;
  }
}

/**
 * The names that a statement list declares in its block: `let`, `const`, `using`, functions, classes, enums,
 * namespaces, and import aliases, without the declarations that TypeScript erases.
 */
function blockNames(statements: ReadonlyArray<Statement>): ReadonlyArray<string> {
  const names: Array<string> = [];
  for (const statement of statements) {
    const declaration = declarationOf(statement);
    if (isErased(declaration)) continue;
    switch (declaration.type) {
      case "VariableDeclaration":
        if (declaration.kind !== "var") {
          for (const declarator of declaration.declarations)
            names.push(...patternNames(declarator.id));
        }
        break;
      case "FunctionDeclaration":
      case "ClassDeclaration":
      case "TSEnumDeclaration":
      case "TSImportEqualsDeclaration":
        if (declaration.id !== null && declaration.id !== undefined)
          names.push(declaration.id.name);
        break;
      case "TSModuleDeclaration": {
        // `namespace a.b {}` declares `a`.
        let id = declaration.id;
        while (id.type === "TSQualifiedName") id = id.left;
        if (id.type === "Identifier") names.push(id.name);
        break;
      }
      default:
        break;
    }
  }
  return names;
}

/** The `var` names of a function body or the program, without the bodies of nested functions or ambient `var`s. */
function varNames(node: Node): ReadonlyArray<string> {
  const names: Array<string> = [];
  const collect = (current: Node): void => {
    if (
      current.type === "VariableDeclaration" &&
      current.kind === "var" &&
      current.declare !== true
    ) {
      for (const declarator of current.declarations) names.push(...patternNames(declarator.id));
    }
    for (const child of childNodes(current)) {
      if (
        !isFunctionNode(child) &&
        child.type !== "StaticBlock" &&
        child.type !== "TSModuleBlock"
      ) {
        collect(child);
      }
    }
  };
  collect(node);
  return names;
}

/** The position of a node as a finding: Babel's line, and its column plus 1. */
function positionOf(node: Node): { readonly line: number; readonly column: number } {
  const start = node.loc?.start;
  return { line: start?.line ?? 0, column: (start?.column ?? 0) + 1 };
}

/** The name of an object key: a string, or when not computed an identifier, a number, or a bigint. */
function staticKeyName(key: Node, computed: boolean): string | undefined {
  if (key.type === "StringLiteral") return key.value;
  if (computed) return undefined;
  if (key.type === "Identifier") return key.name;
  if (key.type === "NumericLiteral" || key.type === "BigIntLiteral") return String(key.value);
  return undefined;
}

/** The scan of one parsed file: one walk with a scope stack. */
class TestScan {
  private readonly scopes: Array<Map<string, Binding>> = [];
  private readonly findings: Array<TestGuardFinding> = [];
  /** The parameter role of each function that a runner chain call passes as a callback. */
  private readonly roles = new Map<Node, ParameterRole>();
  /**
   * The `var` declarations that are direct statements of their `var` scope: the program, a function body, a static
   * block, or a namespace body.
   */
  private readonly scopeVars = new Set<VariableDeclaration>();

  result(): ReadonlyArray<TestGuardFinding> {
    return this.findings
      .map((finding, order) => ({ finding, order }))
      .sort(
        (a, b) =>
          a.finding.line - b.finding.line ||
          a.finding.column - b.finding.column ||
          a.order - b.order,
      )
      .map(({ finding }) => finding);
  }

  private report(node: Node, form: TestGuardForm): void {
    this.findings.push({ ...positionOf(node), form });
  }

  private lookup(name: string): Binding | undefined {
    for (let index = this.scopes.length - 1; index >= 0; index -= 1) {
      const binding = this.scopes[index]?.get(name);
      if (binding !== undefined) return binding;
    }
    return undefined;
  }

  private declare(names: ReadonlyArray<string>, binding: Binding = { kind: "local" }): void {
    const scope = this.scopes.at(-1);
    if (scope === undefined) return;
    for (const name of names) scope.set(name, binding);
  }

  /** Rebind `name` in the scope that declares it. */
  private rebind(name: string, binding: Binding): void {
    for (let index = this.scopes.length - 1; index >= 0; index -= 1) {
      const scope = this.scopes[index];
      if (scope?.has(name)) {
        scope.set(name, binding);
        return;
      }
    }
  }

  private inScope(names: ReadonlyArray<string>, body: () => void): void {
    this.scopes.push(new Map());
    this.declare(names);
    body();
    this.scopes.pop();
  }

  /** A literal: its value, or undefined when the expression is not a literal. */
  private literal(node: Node): { readonly value: unknown } | undefined {
    switch (node.type) {
      case "NumericLiteral":
      case "StringLiteral":
      case "BooleanLiteral":
      case "BigIntLiteral":
        return { value: node.value };
      case "NullLiteral":
        return { value: null };
      case "RegExpLiteral":
        return { value: {} };
      case "TemplateLiteral":
        return node.expressions.length === 0
          ? { value: node.quasis[0]?.value.cooked ?? "" }
          : undefined;
      case "Identifier": {
        if (this.lookup(node.name) !== undefined) return undefined;
        if (node.name === "undefined") return { value: undefined };
        if (node.name === "NaN") return { value: Number.NaN };
        if (node.name === "Infinity") return { value: Number.POSITIVE_INFINITY };
        return undefined;
      }
      case "UnaryExpression": {
        const operand = this.literal(node.argument);
        if (operand === undefined) return undefined;
        const value: unknown = operand.value;
        try {
          if (node.operator === "!") return { value: !value };
          if (node.operator === "-") return { value: -(value as number) };
          if (node.operator === "+") return { value: +(value as number) };
        } catch {
          // `+1n` throws at run time, so it is no literal value.
          return undefined;
        }
        return undefined;
      }
      case "ArrayExpression": {
        const items: Array<unknown> = [];
        for (const element of node.elements) {
          if (element === null || element.type === "SpreadElement") return undefined;
          const item = this.literal(element);
          if (item === undefined) return undefined;
          items.push(item.value);
        }
        return { value: items };
      }
      case "ObjectExpression": {
        const object: Record<string, unknown> = {};
        for (const property of node.properties) {
          if (property.type !== "ObjectProperty" || property.computed || property.shorthand) {
            return undefined;
          }
          const key = staticKeyName(property.key, false);
          const item = this.literal(property.value);
          if (key === undefined || item === undefined) return undefined;
          object[key] = item.value;
        }
        return { value: object };
      }
      case "TSAsExpression":
      case "TSSatisfiesExpression":
      case "TSNonNullExpression":
        return this.literal(node.expression);
      default:
        return undefined;
    }
  }

  /** One or more arguments, each a literal. */
  private literalArguments(args: ChainCall["arguments"]): boolean {
    return (
      args.length > 0 &&
      args.every((arg) => arg.type !== "SpreadElement" && this.literal(arg) !== undefined)
    );
  }

  /**
   * The root and the member and call links of the chain that ends at `node`, root first. Type-only syntax, which
   * TypeScript erases, is no step of the chain.
   */
  private static chainOf(node: Node): { readonly root: Node; readonly links: ReadonlyArray<Link> } {
    const links: Array<Link> = [];
    let current: Node = node;
    for (;;) {
      if (current.type === "MemberExpression" || current.type === "OptionalMemberExpression") {
        links.unshift({ kind: "member", name: memberName(current) });
        current = current.object;
      } else if (current.type === "CallExpression" || current.type === "OptionalCallExpression") {
        links.unshift({ kind: "call", args: current.arguments });
        current = current.callee;
      } else if (current.type === "TaggedTemplateExpression") {
        links.unshift({ kind: "call", args: [] });
        current = current.tag;
      } else if (unwrapType(current) !== current) {
        current = unwrapType(current);
      } else {
        return { root: current, links };
      }
    }
  }

  /** The test API that a chain starts at, the links after it, and for a runner its API. */
  private resolve(root: Node, links: ReadonlyArray<Link>): ResolvedChain | undefined {
    if (root.type !== "Identifier") return undefined;
    const first = links[0];
    const firstName = first?.kind === "member" ? first.name : undefined;
    const binding = this.lookup(root.name);
    if (binding === undefined) {
      const global = TestScan.apiNamed(root.name, "vitest", links);
      if (global !== undefined) return global;
      return root.name === "globalThis" && firstName !== undefined
        ? TestScan.apiNamed(firstName, "vitest", links.slice(1))
        : undefined;
    }
    switch (binding.kind) {
      case "runner":
        return { ...binding, links };
      case "expect":
      case "assert":
        return { kind: binding.kind, links };
      case "context":
        return firstName === "expect" ? { kind: "expect", links: links.slice(1) } : undefined;
      case "namespace":
        return firstName === undefined
          ? undefined
          : TestScan.apiNamed(firstName, binding.module, links.slice(1));
      default:
        return undefined;
    }
  }

  /** The test API that `name` names in `module`; an unbound name is a Vitest global. */
  private static apiNamed(
    name: string,
    module: string,
    links: ReadonlyArray<Link>,
  ): ResolvedChain | undefined {
    const runner = runnerNamed(module, name);
    if (runner !== undefined) return { ...runner, links };
    if (name === "expect") return { kind: "expect", links };
    return name === "assert" && module === "vitest" ? { kind: "assert", links } : undefined;
  }

  /**
   * A literal-only assertion: an assert call, direct or through one member other than `fail`. A leading `strict`
   * member is the assert itself (`assert.strict` of `node:assert`).
   */
  private assertCall(links: ReadonlyArray<Link>): boolean {
    const start = links.findIndex((link) => link.kind !== "member" || link.name !== "strict");
    const first = start === -1 ? undefined : links[start];
    const second = start === -1 ? undefined : links[start + 1];
    if (first?.kind === "call") return this.literalArguments(first.args);
    return (
      first?.kind === "member" &&
      first.name !== undefined &&
      first.name !== "fail" &&
      second?.kind === "call" &&
      this.literalArguments(second.args)
    );
  }

  /** The form of a chain that starts at an `expect` binding. */
  private expectForm(links: ReadonlyArray<Link>): TestGuardForm | undefined {
    const [first] = links;
    if (first === undefined) return undefined;
    if (first.kind === "member") {
      if (first.name === "assertions" || first.name === "hasAssertions") {
        return "assertion-count mark";
      }
      if (first.name === "assert") {
        return this.assertCall(links.slice(1)) ? "literal-only assertion" : undefined;
      }
      if (first.name !== "soft") return undefined;
    }
    const rest = first.kind === "member" ? links.slice(1) : links;
    const [call] = rest;
    if (call?.kind !== "call" || call.args.length === 0) return undefined;
    const literalOnly = rest.every(
      (link) =>
        link.kind === "member" ||
        link.args.every((arg) => arg.type !== "SpreadElement" && this.literal(arg) !== undefined),
    );
    return literalOnly ? "literal-only assertion" : undefined;
  }

  /** The entry that a call reads at `state`: the call of a runner API or a method; none when the table names none. */
  private static callEntry(state: ChainState): CallEntry | undefined {
    if (state.kind === "api") return RUNNER_TABLE[state.api].call;
    return state.kind === "method" ? state.call : undefined;
  }

  /** The state of a runner chain after `link`, by the entries of `RUNNER_TABLE`. */
  private static next(state: ChainState, link: Link): ChainState {
    if (state.kind === "unresolved" || state.kind === "value") return state;
    if (link.kind === "call") {
      const entry = TestScan.callEntry(state);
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

  /**
   * The forms of a runner chain at its root, and the modifier options at their objects. Each call reads the entry
   * of its member path in `RUNNER_TABLE`. A static member that the table does not name ends the reading of the chain
   * without a finding; the options objects of each later call are still checked. A registration through a runner
   * that skips (a Bun skip alias) is an unconditional skip.
   */
  private runnerForms(root: Node, chain: RunnerChain): void {
    const forms = new Set<TestGuardForm>();
    const options: Array<ObjectExpression> = [];
    let state: ChainState = chain.api === undefined ? UNRESOLVED : { kind: "api", api: chain.api };
    for (const link of chain.links) {
      if (link.kind === "member") {
        if (link.name === undefined) forms.add("unclear member");
        else if (link.name === "skip" || link.name === "todo") forms.add("unconditional skip");
        else if (link.name === "only") forms.add("focus mark");
      } else {
        const entry = TestScan.callEntry(state);
        if (chain.skips && entry?.kind === "registration") forms.add("unconditional skip");
        // The arguments of `extend`, `scoped`, `each`, and `for` are fixtures and table rows.
        if (entry?.kind !== "data") {
          const args = link.args.map((arg) => unwrapType(arg));
          for (const arg of args) {
            if (arg.type === "ObjectExpression" && TestScan.holdsModifier(arg)) options.push(arg);
          }
          if (entry !== undefined) this.runnerCall(entry, args, forms);
        }
      }
      state = TestScan.next(state, link);
    }
    for (const form of forms) this.report(root, form);
    for (const option of options) this.report(option, "modifier option");
  }

  /**
   * Read one call of a runner API on its arguments, unwrapped from type-only syntax: give its callbacks their
   * parameter role, and add the skip of a literal condition and of a registration that shows no callback, which
   * Vitest marks todo also when a later call on its result registers a child.
   */
  private runnerCall(entry: CallEntry, args: ReadonlyArray<Node>, forms: Set<TestGuardForm>): void {
    switch (entry.kind) {
      case "condition": {
        const [first] = args;
        const value =
          first === undefined || first.type === "SpreadElement" ? undefined : this.literal(first);
        if (
          value !== undefined &&
          ((entry.skipsWhen === "truthy" && Boolean(value.value)) ||
            (entry.skipsWhen === "falsy" && !value.value))
        ) {
          forms.add("unconditional skip");
        }
        return;
      }
      case "data":
        return;
      case "other":
        for (const arg of args) {
          if (arg.type === "ArrowFunctionExpression" || arg.type === "FunctionExpression") {
            this.roles.set(arg, entry.parameters);
          }
        }
        return;
      case "registration": {
        const spread = args.findIndex((arg) => arg.type === "SpreadElement");
        const callback = TestScan.inlineCallback(entry.callbacks, args, spread);
        if (callback !== undefined) {
          this.roles.set(callback, entry.parameters);
          return;
        }
        // A spread argument hides the callback position, so the registration is left to review.
        if (
          spread === -1 &&
          this.showsNoCallback(args[this.callbackIndex(entry.callbacks, args)])
        ) {
          forms.add("unconditional skip");
        }
        return;
      }
    }
  }

  /**
   * The inline callback of a registration: a function expression at argument 2, else at argument 3 (Bun
   * `describe(fn)`: the only argument), before any spread argument and whatever the options argument is.
   */
  private static inlineCallback(
    place: CallbackPlace,
    args: ReadonlyArray<Node>,
    spread: number,
  ): FunctionExpressionNode | undefined {
    const first = place === "bun describe" && args.length === 1 ? 0 : 1;
    const last = place === "bun describe" ? first : 2;
    for (let index = first; index <= last; index += 1) {
      if (spread !== -1 && spread <= index) return undefined;
      const arg = args[index];
      if (arg?.type === "ArrowFunctionExpression" || arg?.type === "FunctionExpression") return arg;
    }
    return undefined;
  }

  /** An options object that holds a `skip`, `only`, or `todo` key, a spread, or a computed key. */
  private static holdsModifier(object: ObjectExpression): boolean {
    return object.properties.some((property) => {
      if (property.type === "SpreadElement" || property.computed) return true;
      const name = staticKeyName(property.key, false);
      return name !== undefined && MODIFIER_KEYS.has(name);
    });
  }

  /** No callback: absent, a literal (a timeout included), an object literal, or the unbound `undefined`. */
  private showsNoCallback(node: Node | undefined): boolean {
    return (
      node === undefined || node.type === "ObjectExpression" || this.literal(node) !== undefined
    );
  }

  /**
   * The callback position of a registration with no spread argument and no inline callback, for the bodyless check,
   * by the overloads of its runner (`CallbackPlace`).
   */
  private callbackIndex(place: CallbackPlace, args: ReadonlyArray<Node>): number {
    if (place === "bun describe") return args.length === 1 ? 0 : 1;
    return args.length >= 3 && this.showsNoCallback(args[1]) ? 2 : 1;
  }

  /** The findings of the chain that ends at `node`. */
  private chain(node: Node): void {
    const { root, links } = TestScan.chainOf(node);
    const [first] = links;
    if (root.type === "Identifier" && root.name === "require" && first?.kind === "call") {
      const module = literalText(first.args[0]);
      if (module !== undefined && NAMED_MODULES.has(module)) {
        this.report(root, `unsupported test API: require ${module}`);
      }
    }
    const jasmine = this.jasmineGlobalCalled(root, links);
    if (jasmine !== undefined) this.report(root, `unsupported test API: global ${jasmine}`);
    const api = this.resolve(root, links);
    if (api === undefined) return;
    if (api.kind === "runner") {
      this.runnerForms(root, api);
      return;
    }
    const form =
      api.kind === "expect"
        ? this.expectForm(api.links)
        : this.assertCall(api.links)
          ? "literal-only assertion"
          : undefined;
    if (form !== undefined) this.report(root, form);
  }

  /**
   * The Jasmine global that a chain calls: bare, or as a static member of an unshadowed `globalThis` with an
   * identifier or a string key. A template key is left to review.
   */
  private jasmineGlobalCalled(root: Node, links: ReadonlyArray<Link>): string | undefined {
    if (root.type !== "Identifier") return undefined;
    const [first, second] = links;
    const name =
      first?.kind === "call"
        ? root.name
        : root.name === "globalThis" && first?.kind === "member" && second?.kind === "call"
          ? first.name
          : undefined;
    return name !== undefined && JASMINE_GLOBALS.has(name) && this.lookup(root.name) === undefined
      ? name
      : undefined;
  }

  /**
   * The runner binding of a variable whose initializer is a runner chain: the API that the chain gives, none when
   * the table does not name it, the skip of its runner, and whether the table knows what the chain gives. A chain
   * that gives a value, such as a test registration, binds no runner.
   */
  private runnerBinding(init: Node): RunnerBinding | undefined {
    const { root, links } = TestScan.chainOf(init);
    const chain = this.resolve(root, links);
    if (chain?.kind !== "runner") return undefined;
    let state: ChainState = chain.api === undefined ? UNRESOLVED : { kind: "api", api: chain.api };
    for (const link of chain.links) state = TestScan.next(state, link);
    if (state.kind === "value") return undefined;
    return {
      kind: "runner",
      api: state.kind === "api" ? state.api : undefined,
      skips: chain.skips,
      // An alias keeps what its binding knows; a member path is known when the table names its result.
      known:
        chain.links.length === 0
          ? chain.known
          : state.kind === "api" || (state.kind === "method" && state.call.returns !== undefined),
    };
  }

  /**
   * Bind each `const`, `let`, or `using` of a statement list whose initializer is a runner chain before any body of
   * the scope is walked: a runner calls a suite factory after the module has loaded. Each lexical scope runs it on
   * its own statements: the program, a block, the cases of a switch, a function body, a namespace, a static block.
   * A `var` scope (`varScope`) also binds and records its direct `var`s; any other `var` binds no runner (`declarator`).
   */
  private bindRunnerConstants(statements: ReadonlyArray<Statement>, varScope: boolean): void {
    for (const statement of statements) {
      const declaration =
        statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
      if (declaration?.type !== "VariableDeclaration") continue;
      if (declaration.kind === "var") {
        if (!varScope) continue;
        this.scopeVars.add(declaration);
      }
      for (const declarator of declaration.declarations) {
        if (declarator.id.type !== "Identifier" || !declarator.init) continue;
        const binding = this.runnerBinding(declarator.init);
        if (binding !== undefined) this.rebind(declarator.id.name, binding);
      }
    }
  }

  /**
   * Bind a variable whose initializer is a runner chain. A `var` that is no direct statement of its `var` scope
   * (`offScope`) binds no runner; when the table knows its initializer as a runner or a method that gives one, or as
   * an alias of one, it is named instead, a destructuring pattern included: which calls its binding reaches depends
   * on the order in which the code runs, which the guard does not model.
   */
  private declarator(node: VariableDeclarator, offScope: boolean): void {
    const binding = node.init ? this.runnerBinding(node.init) : undefined;
    if (offScope) {
      if (binding?.known === true) {
        this.report(
          node,
          `unsupported test API: var ${patternNames(node.id).join(", ")} outside the direct body of its var scope`,
        );
      }
    } else if (binding !== undefined && node.id.type === "Identifier") {
      this.rebind(node.id.name, binding);
    }
    this.walkChildren(node);
  }

  /** The bindings of the imports of the program; a type-only import or specifier binds no value. */
  private imports(statements: ReadonlyArray<Statement>): void {
    for (const statement of statements) {
      if (statement.type !== "ImportDeclaration" || statement.importKind === "type") continue;
      const module = statement.source.value;
      const specifiers = statement.specifiers.filter(
        (specifier) => specifier.type !== "ImportSpecifier" || specifier.importKind !== "type",
      );
      if (
        UNSUPPORTED_MODULES.has(module) &&
        (statement.specifiers.length === 0 || specifiers.length > 0)
      ) {
        this.report(statement, `unsupported test API: ${module}`);
      }
      for (const specifier of specifiers) {
        const name = specifier.local.name;
        const imported =
          specifier.type !== "ImportSpecifier"
            ? undefined
            : specifier.imported.type === "Identifier"
              ? specifier.imported.name
              : specifier.imported.value;
        if (ASSERT_MODULES.has(module)) {
          // `fail` throws whatever its arguments are, so a call of it is no literal-only assertion.
          this.declare([name], imported === "fail" ? { kind: "local" } : { kind: "assert" });
        } else if (!TEST_MODULES.has(module)) {
          this.declare([name]);
        } else if (specifier.type === "ImportDefaultSpecifier" || imported === "default") {
          this.report(statement, `unsupported test API: ${module} default import`);
          this.declare([name]);
        } else if (imported === undefined) {
          this.declare([name], { kind: "namespace", module });
        } else {
          this.declare([name], namedImport(module, imported));
        }
      }
    }
  }

  /** The bindings of the parameters of a function, with the role that a runner chain call gives it. */
  private parameters(fn: FunctionNode): void {
    const role = this.roles.get(fn);
    const bound = role?.kind === "context" || role?.kind === "runner" ? role : undefined;
    fn.params.forEach((param, index) => {
      if (bound === undefined || index !== bound.index) {
        this.declare(patternNames(param));
        return;
      }
      const pattern = param.type === "AssignmentPattern" ? param.left : param;
      if (pattern.type === "Identifier") {
        this.declare(
          [pattern.name],
          bound.kind === "runner"
            ? { kind: "runner", api: bound.api, skips: false, known: true }
            : { kind: "context" },
        );
        return;
      }
      this.declare(patternNames(pattern));
      if (pattern.type !== "ObjectPattern" || bound.kind !== "context") return;
      for (const property of pattern.properties) {
        if (property.type === "RestElement") continue;
        if (staticKeyName(property.key, property.computed) !== "expect") continue;
        const value =
          property.value.type === "AssignmentPattern" ? property.value.left : property.value;
        if (value.type === "Identifier") this.declare([value.name], { kind: "expect" });
      }
    });
  }

  private walkFunction(fn: FunctionNode): void {
    if ((fn.type === "ObjectMethod" || fn.type === "ClassMethod") && fn.computed) {
      this.walk(fn.key);
    }
    const ownName = fn.type === "FunctionExpression" && fn.id ? [fn.id.name] : [];
    this.inScope(ownName, () => {
      this.parameters(fn);
      for (const param of fn.params) this.walk(param);
      const body = fn.body;
      if (body.type === "BlockStatement") {
        this.declare([...varNames(body), ...blockNames(body.body)]);
        this.bindRunnerConstants(body.body, true);
        for (const statement of body.body) this.walk(statement);
      } else {
        this.walk(body);
      }
    });
  }

  walk(node: Node, chainLink = false): void {
    if (isFunctionNode(node)) {
      this.walkFunction(node);
      return;
    }
    switch (node.type) {
      case "Program":
        this.inScope([], () => {
          this.imports(node.body);
          this.declare([...blockNames(node.body), ...varNames(node)]);
          this.bindRunnerConstants(node.body, true);
          for (const statement of node.body) this.walk(statement);
        });
        return;
      case "BlockStatement":
      case "StaticBlock":
      case "TSModuleBlock": {
        const names = blockNames(node.body);
        // A static block and a TypeScript namespace body hold their own `var` names.
        const own = node.type === "BlockStatement" ? names : [...names, ...varNames(node)];
        this.inScope(own, () => {
          this.bindRunnerConstants(node.body, node.type !== "BlockStatement");
          for (const statement of node.body) this.walk(statement);
        });
        return;
      }
      case "ForStatement":
      case "ForInStatement":
      case "ForOfStatement": {
        const head = node.type === "ForStatement" ? node.init : node.left;
        const names =
          head?.type === "VariableDeclaration" && head.kind !== "var"
            ? head.declarations.flatMap((declarator) => patternNames(declarator.id))
            : [];
        this.inScope(names, () => this.walkChildren(node));
        return;
      }
      case "CatchClause":
        this.inScope(patternNames(node.param), () => this.walkChildren(node));
        return;
      case "SwitchStatement": {
        this.walk(node.discriminant);
        const statements = node.cases.flatMap((switchCase) => switchCase.consequent);
        this.inScope(blockNames(statements), () => {
          this.bindRunnerConstants(statements, false);
          for (const switchCase of node.cases) this.walk(switchCase);
        });
        return;
      }
      case "ClassExpression":
        this.inScope(node.id ? [node.id.name] : [], () => this.walkChildren(node));
        return;
      case "VariableDeclaration": {
        const offScope = node.kind === "var" && !this.scopeVars.has(node);
        for (const declarator of node.declarations) this.declarator(declarator, offScope);
        return;
      }
      case "TSModuleDeclaration":
        // An erased namespace or module holds no code that runs.
        if (!isErasedModule(node)) this.walkChildren(node);
        return;
      case "TSImportEqualsDeclaration": {
        const reference = node.moduleReference;
        if (node.importKind !== "type" && reference.type === "TSExternalModuleReference") {
          const module = reference.expression.value;
          if (NAMED_MODULES.has(module)) {
            this.report(node, `unsupported test API: require ${module}`);
          }
        }
        return;
      }
      case "ImportExpression": {
        const module = literalText(node.source);
        if (module !== undefined && NAMED_MODULES.has(module)) {
          this.report(node, `unsupported test API: import ${module}`);
        }
        this.walkChildren(node);
        return;
      }
      case "TSNonNullExpression":
      case "TSAsExpression":
      case "TSSatisfiesExpression":
      case "TSTypeAssertion":
      case "TSInstantiationExpression":
        // TypeScript erases the wrapper, so the expression inside keeps its place in a chain.
        this.walk(node.expression, chainLink);
        return;
      case "TaggedTemplateExpression":
        if (!chainLink) this.chain(node);
        this.walk(node.tag, true);
        for (const expression of node.quasi.expressions) this.walk(expression);
        return;
      case "MemberExpression":
      case "OptionalMemberExpression":
        if (!chainLink) this.chain(node);
        this.walk(node.object, true);
        if (node.computed) this.walk(node.property);
        return;
      case "CallExpression":
      case "OptionalCallExpression":
        if (!chainLink) this.chain(node);
        this.walk(node.callee, true);
        for (const arg of node.arguments) this.walk(arg);
        return;
      default:
        this.walkChildren(node);
    }
  }

  private walkChildren(node: Node): void {
    for (const child of childNodes(node)) this.walk(child);
  }
}

/** The message of a Babel parse error without its ` (<line>:<column>)` suffix. */
const PARSER_POSITION_SUFFIX = / \(\d+:\d+\)$/;

const parserPlugins = (fileName: string): Array<ParserPlugin> => {
  if (/\.[mc]?ts$/.test(fileName)) return ["typescript"];
  if (fileName.endsWith(".tsx")) return ["typescript", "jsx"];
  return ["jsx"];
};

/** Scan the text of one test file; `fileName` selects the parser plugins and the source type by its extension. */
export function scanTestSource(text: string, fileName: string): TestScanResult {
  let program: Node;
  try {
    program = parse(text, {
      sourceType: fileName.endsWith(".cjs") ? "commonjs" : "module",
      plugins: parserPlugins(fileName),
      errorRecovery: false,
    }).program;
  } catch (error) {
    const position = parserPosition(error);
    if (!(error instanceof SyntaxError) || position === undefined) throw error;
    return {
      unparsable: {
        message: error.message.replace(PARSER_POSITION_SUFFIX, ""),
        line: position.line,
        column: position.column + 1,
      },
    };
  }
  const scan = new TestScan();
  scan.walk(program);
  return { findings: scan.result() };
}

/** The `loc` of a Babel parse error: its line, and its column from 0. */
function parserPosition(
  error: unknown,
): { readonly line: number; readonly column: number } | undefined {
  if (typeof error !== "object" || error === null || !("loc" in error)) return undefined;
  const loc = error.loc;
  if (typeof loc !== "object" || loc === null || !("line" in loc) || !("column" in loc))
    return undefined;
  const { line, column } = loc;
  return typeof line === "number" && typeof column === "number" ? { line, column } : undefined;
}
