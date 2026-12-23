import { parse, type ParserPlugin } from "@babel/parser";
import type {
  BlockStatement,
  CallExpression,
  MemberExpression,
  Node,
  ObjectExpression,
  OptionalCallExpression,
  OptionalMemberExpression,
  Statement,
  SwitchStatement,
  TSModuleDeclaration,
  VariableDeclaration,
  VariableDeclarator,
} from "@babel/types";

type TestGuardForm =
  | "literal-only assertion"
  | "assertion-count mark"
  | "unconditional skip"
  | "focus mark"
  | "unclear member"
  | "modifier option"
  | `unsupported test API: ${string}`;

interface TestGuardFinding {
  readonly line: number;
  readonly column: number;
  readonly form: TestGuardForm;
}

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

export const isTestFileName = (name: string): boolean => TEST_FILE_NAME.test(name);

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
const GLOBAL_CHAIN_ROOTS: ReadonlySet<string> = new Set([
  ...RUNNER_NAMES,
  ...JASMINE_GLOBALS,
  "expect",
  "assert",
  "require",
  "globalThis",
]);
const MODIFIER_KEYS: ReadonlySet<string> = new Set(["skip", "only", "todo"]);

const VALUE_MEMBERS: ReadonlySet<string> = new Set(["name", "length", "toString"]);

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

type ParameterRole =
  | { readonly kind: "context"; readonly index: number }
  | { readonly kind: "runner"; readonly index: number; readonly api: RunnerApi }
  | { readonly kind: "row data" | "none" };

type CallbackPlace = "name first" | "bun describe";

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

type MemberEntry = { readonly property: RunnerApi } | { readonly method: CallEntry };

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

function runnerNamed(module: string, name: string): RunnerBinding | undefined {
  const runners = MODULE_RUNNERS[module];
  const runner = runners !== undefined && Object.hasOwn(runners, name) ? runners[name] : undefined;
  if (runner !== undefined) {
    return { kind: "runner", at: { kind: "api", api: runner.api }, skips: runner.skips };
  }
  return RUNNER_NAMES.has(name) ? { kind: "runner", at: UNRESOLVED, skips: false } : undefined;
}

function namedImport(module: string, imported: string): Binding {
  const runner = runnerNamed(module, imported);
  if (runner !== undefined) return runner;
  if (imported === "expect") return { kind: "expect" };
  return imported === "assert" && module === "vitest" ? { kind: "assert" } : { kind: "local" };
}

function memberEntry(api: RunnerApi, name: string): MemberEntry | undefined {
  const { members } = RUNNER_TABLE[api];
  return Object.hasOwn(members, name) ? members[name] : undefined;
}

type ChainState =
  | { readonly kind: "api"; readonly api: RunnerApi }
  | { readonly kind: "method"; readonly call: CallEntry }
  | { readonly kind: "unresolved" }
  | { readonly kind: "value" };

const UNRESOLVED: Extract<ChainState, { readonly kind: "unresolved" }> = { kind: "unresolved" };
const VALUE: ChainState = { kind: "value" };

type RunnerState = Exclude<ChainState, { readonly kind: "value" }>;

const isKnownRunner = (state: RunnerState): boolean =>
  state.kind === "api" || (state.kind === "method" && state.call.returns !== undefined);

interface RunnerBinding {
  readonly kind: "runner";
  readonly at: RunnerState;
  readonly skips: boolean;
}

type Binding =
  | { readonly kind: "expect" | "assert" | "context" | "local" }
  | RunnerBinding
  | { readonly kind: "namespace"; readonly module: string };

interface RunnerChain extends RunnerBinding {
  readonly links: ReadonlyArray<Link>;
}

type ResolvedChain =
  | RunnerChain
  | { readonly kind: "expect" | "assert"; readonly links: ReadonlyArray<Link> };

type ChainMember = MemberExpression | OptionalMemberExpression;
type ChainCall = CallExpression | OptionalCallExpression;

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

const LEAF_TYPES: ReadonlySet<string> = new Set([
  "Identifier",
  "StringLiteral",
  "NumericLiteral",
  "BooleanLiteral",
  "NullLiteral",
  "BigIntLiteral",
  "RegExpLiteral",
  "TemplateElement",
  "ThisExpression",
  "Super",
  "PrivateName",
  "JSXText",
  "JSXEmptyExpression",
  "DebuggerStatement",
  "EmptyStatement",
  "Import",
]);

const SKIPPED_KEYS: ReadonlySet<string> = new Set([
  "type",
  "start",
  "end",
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

type WalkStep =
  | { readonly step: "chain"; readonly node: Node }
  | { readonly step: "leave"; readonly outer: Map<string, Binding | undefined> | undefined }
  | { readonly step: "enterFunction"; readonly fn: FunctionNode }
  | { readonly step: "enterFunctionBlock"; readonly body: BlockStatement }
  | { readonly step: "enterSwitch"; readonly node: SwitchStatement }
  | { readonly step: "declarator"; readonly node: VariableDeclarator; readonly offScope: boolean };

type WorkItem = Node | WalkStep;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

function pushChildren(node: Node, stack: Array<WorkItem>): void {
  if (LEAF_TYPES.has(node.type)) return;
  const raw: unknown = node;
  if (!isRecord(raw)) return;
  const start = stack.length;
  for (const key in raw) {
    if (SKIPPED_KEYS.has(key)) continue;
    const value = raw[key];
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) {
        const item: unknown = value[i];
        if (isNode(item)) stack.push(item);
      }
    } else if (isNode(value)) {
      stack.push(value);
    }
  }
  for (let lo = start, hi = stack.length - 1; lo < hi; lo += 1, hi -= 1) {
    const left = stack[lo];
    const right = stack[hi];
    if (left !== undefined && right !== undefined) {
      stack[lo] = right;
      stack[hi] = left;
    }
  }
}

function pushReverse(nodes: ReadonlyArray<Node>, stack: Array<WorkItem>): void {
  for (let i = nodes.length - 1; i >= 0; i -= 1) {
    const item = nodes[i];
    if (item !== undefined) stack.push(item);
  }
}

const isFunctionNode = (node: Node): node is FunctionNode =>
  node.type === "FunctionDeclaration" ||
  node.type === "FunctionExpression" ||
  node.type === "ArrowFunctionExpression" ||
  node.type === "ObjectMethod" ||
  node.type === "ClassMethod" ||
  node.type === "ClassPrivateMethod";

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

function memberName(member: ChainMember): string | undefined {
  if (!member.computed)
    return member.property.type === "Identifier" ? member.property.name : undefined;
  return member.property.type === "StringLiteral" ? member.property.value : undefined;
}

function literalText(node: Node | undefined): string | undefined {
  if (node === undefined) return undefined;
  if (node.type === "StringLiteral") return node.value;
  if (node.type === "TemplateLiteral" && node.expressions.length === 0) {
    return node.quasis[0]?.value.cooked ?? undefined;
  }
  return undefined;
}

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

function declarationOf(statement: Statement): Node {
  return (statement.type === "ExportNamedDeclaration" ||
    statement.type === "ExportDefaultDeclaration") &&
    statement.declaration !== null &&
    statement.declaration !== undefined
    ? statement.declaration
    : statement;
}

const ERASED_MODULES = new WeakMap<TSModuleDeclaration, boolean>();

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

function varNames(node: Node): ReadonlyArray<string> {
  const names: Array<string> = [];
  const stack: Array<Node> = [node];
  for (let current = stack.pop(); current !== undefined; current = stack.pop()) {
    if (
      current.type === "VariableDeclaration" &&
      current.kind === "var" &&
      current.declare !== true
    ) {
      for (const declarator of current.declarations) names.push(...patternNames(declarator.id));
    }
    if (LEAF_TYPES.has(current.type)) continue;
    const raw: unknown = current;
    if (!isRecord(raw)) continue;
    for (const key in raw) {
      if (SKIPPED_KEYS.has(key)) continue;
      const value = raw[key];
      if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i += 1) {
          const item: unknown = value[i];
          if (
            isNode(item) &&
            !isFunctionNode(item) &&
            item.type !== "StaticBlock" &&
            item.type !== "TSModuleBlock"
          ) {
            stack.push(item);
          }
        }
      } else if (
        isNode(value) &&
        !isFunctionNode(value) &&
        value.type !== "StaticBlock" &&
        value.type !== "TSModuleBlock"
      ) {
        stack.push(value);
      }
    }
  }
  return names;
}

function positionOf(node: Node): { readonly line: number; readonly column: number } {
  const start = node.loc?.start;
  return { line: start?.line ?? 0, column: (start?.column ?? 0) + 1 };
}

function staticKeyName(key: Node, computed: boolean): string | undefined {
  if (key.type === "StringLiteral") return key.value;
  if (computed) return undefined;
  if (key.type === "Identifier") return key.name;
  if (key.type === "NumericLiteral" || key.type === "BigIntLiteral") return String(key.value);
  return undefined;
}

class TestScan {
  private readonly bindings = new Map<string, Binding>();
  private shadowed: Map<string, Binding | undefined> | undefined;
  private readonly findings: Array<TestGuardFinding> = [];

  private readonly roles = new Map<Node, ParameterRole>();

  private readonly scopeVars = new Set<VariableDeclaration>();
  private readonly hasVar: boolean;

  constructor(hasVar: boolean) {
    this.hasVar = hasVar;
  }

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

  private declare(names: ReadonlyArray<string>, binding: Binding = { kind: "local" }): void {
    for (const name of names) {
      this.shadowed ??= new Map();
      if (!this.shadowed.has(name)) this.shadowed.set(name, this.bindings.get(name));
      this.bindings.set(name, binding);
    }
  }

  private rebind(name: string, binding: Binding): void {
    if (this.bindings.has(name)) this.bindings.set(name, binding);
  }

  private enterScope(names: ReadonlyArray<string>, stack: Array<WorkItem>): void {
    stack.push({ step: "leave", outer: this.shadowed });
    this.shadowed = undefined;
    this.declare(names);
  }

  private restoreBindings(): void {
    if (this.shadowed === undefined) return;
    for (const [name, previous] of this.shadowed) {
      if (previous === undefined) this.bindings.delete(name);
      else this.bindings.set(name, previous);
    }
  }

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
        if (this.bindings.has(node.name)) return undefined;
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
          if (node.operator === "-") {
            return { value: typeof value === "bigint" ? -value : -Number(value) };
          }
          if (node.operator === "+" && typeof value !== "bigint") return { value: Number(value) };
        } catch {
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
        for (const property of node.properties) {
          if (property.type !== "ObjectProperty" || property.computed || property.shorthand) {
            return undefined;
          }
          const key = staticKeyName(property.key, false);
          if (key === undefined || this.literal(property.value) === undefined) return undefined;
        }
        return { value: {} };
      }
      case "TSAsExpression":
      case "TSSatisfiesExpression":
      case "TSNonNullExpression":
      case "TSTypeAssertion":
        return this.literal(node.expression);
      default:
        return undefined;
    }
  }

  private literalArguments(args: ChainCall["arguments"]): boolean {
    return (
      args.length > 0 &&
      args.every((arg) => arg.type !== "SpreadElement" && this.literal(arg) !== undefined)
    );
  }

  private static chainRoot(node: Node): Node {
    let current: Node = node;
    for (;;) {
      if (current.type === "MemberExpression" || current.type === "OptionalMemberExpression") {
        current = current.object;
      } else if (current.type === "CallExpression" || current.type === "OptionalCallExpression") {
        current = current.callee;
      } else if (current.type === "TaggedTemplateExpression") {
        current = current.tag;
      } else {
        const unwrapped = unwrapType(current);
        if (unwrapped === current) return current;
        current = unwrapped;
      }
    }
  }

  private static chainLinks(node: Node): ReadonlyArray<Link> {
    const links: Array<Link> = [];
    let current: Node = node;
    for (;;) {
      if (current.type === "MemberExpression" || current.type === "OptionalMemberExpression") {
        links.push({ kind: "member", name: memberName(current) });
        current = current.object;
      } else if (current.type === "CallExpression" || current.type === "OptionalCallExpression") {
        links.push({ kind: "call", args: current.arguments });
        current = current.callee;
      } else if (current.type === "TaggedTemplateExpression") {
        links.push({ kind: "call", args: [] });
        current = current.tag;
      } else {
        const unwrapped = unwrapType(current);
        if (unwrapped === current) {
          links.reverse();
          return links;
        }
        current = unwrapped;
      }
    }
  }

  private resolve(root: Node, links: ReadonlyArray<Link>): ResolvedChain | undefined {
    if (root.type !== "Identifier") return undefined;
    const first = links[0];
    const firstName = first?.kind === "member" ? first.name : undefined;
    const binding = this.bindings.get(root.name);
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

  private static callEntry(state: ChainState): CallEntry | undefined {
    if (state.kind === "api") return RUNNER_TABLE[state.api].call;
    return state.kind === "method" ? state.call : undefined;
  }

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

  private runnerForms(root: Node, chain: RunnerChain): void {
    const forms = new Set<TestGuardForm>();
    const options: Array<ObjectExpression> = [];
    let state: ChainState = chain.at;
    for (const link of chain.links) {
      if (link.kind === "member") {
        if (link.name === undefined) forms.add("unclear member");
        else if (link.name === "skip" || link.name === "todo") forms.add("unconditional skip");
        else if (link.name === "only") forms.add("focus mark");
      } else {
        const entry = TestScan.callEntry(state);
        if (chain.skips && entry?.kind === "registration") forms.add("unconditional skip");

        if (entry?.kind !== "data") {
          const args = link.args.map((arg) => unwrapType(arg));
          if (entry === undefined || entry.kind === "registration") {
            for (const arg of args) {
              if (arg.type === "ObjectExpression" && TestScan.holdsModifier(arg)) options.push(arg);
            }
          }
          if (entry !== undefined) this.runnerCall(entry, args, forms);
        }
      }
      state = TestScan.next(state, link);
    }
    for (const form of forms) this.report(root, form);
    for (const option of options) this.report(option, "modifier option");
  }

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

  private static holdsModifier(object: ObjectExpression): boolean {
    return object.properties.some((property) => {
      if (property.type === "SpreadElement" || property.computed) return true;
      const name = staticKeyName(property.key, false);
      return name !== undefined && MODIFIER_KEYS.has(name);
    });
  }

  private showsNoCallback(node: Node | undefined): boolean {
    return (
      node === undefined || node.type === "ObjectExpression" || this.literal(node) !== undefined
    );
  }

  private callbackIndex(place: CallbackPlace, args: ReadonlyArray<Node>): number {
    if (place === "bun describe") return args.length === 1 ? 0 : 1;
    return args.length >= 3 && this.showsNoCallback(args[1]) ? 2 : 1;
  }

  private chain(node: Node): void {
    const root = TestScan.chainRoot(node);
    if (root.type !== "Identifier") return;
    const binding = this.bindings.get(root.name);
    if (binding === undefined) {
      if (!GLOBAL_CHAIN_ROOTS.has(root.name)) return;
    } else if (binding.kind === "local" && root.name !== "require") {
      return;
    }
    const links = TestScan.chainLinks(node);
    const [first] = links;
    if (root.name === "require" && first?.kind === "call") {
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

  private jasmineGlobalCalled(root: Node, links: ReadonlyArray<Link>): string | undefined {
    if (root.type !== "Identifier" || this.bindings.has(root.name)) return undefined;
    const [first] = links;
    if (JASMINE_GLOBALS.has(root.name)) {
      return links.some((link) => link.kind === "call") ? root.name : undefined;
    }
    if (root.name === "globalThis" && first?.kind === "member" && first.name !== undefined) {
      return JASMINE_GLOBALS.has(first.name) && links.some((link) => link.kind === "call")
        ? first.name
        : undefined;
    }
    return undefined;
  }

  private runnerBinding(init: Node): RunnerBinding | undefined {
    const root = TestScan.chainRoot(init);
    if (root.type !== "Identifier") return undefined;
    const binding = this.bindings.get(root.name);
    if (
      binding === undefined
        ? !RUNNER_NAMES.has(root.name) && root.name !== "globalThis"
        : binding.kind !== "runner" && binding.kind !== "namespace"
    ) {
      return undefined;
    }
    const links = TestScan.chainLinks(init);
    const chain = this.resolve(root, links);
    if (chain?.kind !== "runner") return undefined;
    let state: ChainState = chain.at;
    for (const link of chain.links) state = TestScan.next(state, link);
    if (state.kind === "value") return undefined;
    return { kind: "runner", at: state, skips: chain.skips };
  }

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

  private declarator(node: VariableDeclarator, offScope: boolean, stack: Array<WorkItem>): void {
    const binding = node.init ? this.runnerBinding(node.init) : undefined;
    if (offScope) {
      if (binding !== undefined && isKnownRunner(binding.at)) {
        this.report(
          node,
          `unsupported test API: var ${patternNames(node.id).join(", ")} outside the direct body of its var scope`,
        );
      }
    } else if (binding !== undefined && node.id.type === "Identifier") {
      this.rebind(node.id.name, binding);
    }
    pushChildren(node, stack);
  }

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
            ? { kind: "runner", at: { kind: "api", api: bound.api }, skips: false }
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

  private enterFunctionBlock(body: BlockStatement, stack: Array<WorkItem>): void {
    if (this.hasVar) this.declare(varNames(body));
    this.declare(blockNames(body.body));
    this.bindRunnerConstants(body.body, true);
    pushReverse(body.body, stack);
  }

  private enterFunctionBody(fn: FunctionNode, stack: Array<WorkItem>): void {
    const ownName = fn.type === "FunctionExpression" && fn.id ? [fn.id.name] : [];
    this.enterScope(ownName, stack);
    this.parameters(fn);
    const body = fn.body;
    if (body.type === "BlockStatement") {
      if (fn.params.length > 0) {
        stack.push({ step: "enterFunctionBlock", body });
        pushReverse(fn.params, stack);
      } else {
        this.enterFunctionBlock(body, stack);
      }
    } else {
      stack.push(body);
      pushReverse(fn.params, stack);
    }
  }

  private visitNode(node: Node, chainLink: boolean, stack: Array<WorkItem>): void {
    if (isFunctionNode(node)) {
      if ((node.type === "ObjectMethod" || node.type === "ClassMethod") && node.computed) {
        stack.push({ step: "enterFunction", fn: node });
        stack.push(node.key);
      } else {
        this.enterFunctionBody(node, stack);
      }
      return;
    }
    switch (node.type) {
      case "Program":
        this.enterScope([], stack);
        this.imports(node.body);
        this.declare(blockNames(node.body));
        if (this.hasVar) this.declare(varNames(node));
        this.bindRunnerConstants(node.body, true);
        pushReverse(node.body, stack);
        return;
      case "BlockStatement":
      case "StaticBlock":
      case "TSModuleBlock": {
        const names = blockNames(node.body);

        const own =
          node.type === "BlockStatement" || !this.hasVar ? names : [...names, ...varNames(node)];
        this.enterScope(own, stack);
        this.bindRunnerConstants(node.body, node.type !== "BlockStatement");
        pushReverse(node.body, stack);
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
        this.enterScope(names, stack);
        pushChildren(node, stack);
        return;
      }
      case "CatchClause":
        this.enterScope(patternNames(node.param), stack);
        pushChildren(node, stack);
        return;
      case "SwitchStatement":
        stack.push({ step: "enterSwitch", node });
        stack.push(node.discriminant);
        return;
      case "ClassExpression":
        this.enterScope(node.id ? [node.id.name] : [], stack);
        pushChildren(node, stack);
        return;
      case "VariableDeclaration": {
        const offScope = node.kind === "var" && !this.scopeVars.has(node);
        if (node.declarations.length === 1) {
          const first = node.declarations[0];
          if (first !== undefined) this.declarator(first, offScope, stack);
        } else {
          for (let i = node.declarations.length - 1; i >= 0; i -= 1) {
            const decl = node.declarations[i];
            if (decl !== undefined) stack.push({ step: "declarator", node: decl, offScope });
          }
        }
        return;
      }
      case "TSModuleDeclaration":
        if (!isErasedModule(node)) pushChildren(node, stack);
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
        pushChildren(node, stack);
        return;
      }
      case "TSNonNullExpression":
      case "TSAsExpression":
      case "TSSatisfiesExpression":
      case "TSTypeAssertion":
      case "TSInstantiationExpression":
        stack.push(chainLink ? { step: "chain", node: node.expression } : node.expression);
        return;
      case "TaggedTemplateExpression":
        if (!chainLink) this.chain(node);
        pushReverse(node.quasi.expressions, stack);
        stack.push({ step: "chain", node: node.tag });
        return;
      case "MemberExpression":
      case "OptionalMemberExpression":
        if (!chainLink) this.chain(node);
        if (node.computed) stack.push(node.property);
        stack.push({ step: "chain", node: node.object });
        return;
      case "CallExpression":
      case "OptionalCallExpression":
        if (!chainLink) this.chain(node);
        pushReverse(node.arguments, stack);
        stack.push({ step: "chain", node: node.callee });
        return;
      default:
        pushChildren(node, stack);
    }
  }

  walk(root: Node): void {
    const stack: Array<WorkItem> = [root];
    for (let item = stack.pop(); item !== undefined; item = stack.pop()) {
      if ("type" in item) {
        this.visitNode(item, false, stack);
        continue;
      }
      switch (item.step) {
        case "chain":
          this.visitNode(item.node, true, stack);
          break;
        case "leave":
          this.restoreBindings();
          this.shadowed = item.outer;
          break;
        case "enterFunction":
          this.enterFunctionBody(item.fn, stack);
          break;
        case "enterFunctionBlock":
          this.enterFunctionBlock(item.body, stack);
          break;
        case "enterSwitch": {
          const statements = item.node.cases.flatMap((switchCase) => switchCase.consequent);
          this.enterScope(blockNames(statements), stack);
          this.bindRunnerConstants(statements, false);
          pushReverse(item.node.cases, stack);
          break;
        }
        case "declarator":
          this.declarator(item.node, item.offScope, stack);
          break;
      }
    }
  }
}

const PARSER_POSITION_SUFFIX = / \(\d+:\d+\)$/;
const HAS_VAR_KEYWORD = /\bvar\b/;

const parserPlugins = (fileName: string): Array<ParserPlugin> => {
  if (/\.[mc]?ts$/.test(fileName)) return ["typescript"];
  if (fileName.endsWith(".tsx")) return ["typescript", "jsx"];
  return ["jsx"];
};

export function scanTestSource(text: string, fileName: string): TestScanResult {
  let program: Node;
  try {
    program = parse(text, {
      sourceType: fileName.endsWith(".cjs") ? "commonjs" : "module",
      plugins: parserPlugins(fileName),
      errorRecovery: false,
      attachComment: false,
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
  const scan = new TestScan(HAS_VAR_KEYWORD.test(text));
  scan.walk(program);
  return { findings: scan.result() };
}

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
