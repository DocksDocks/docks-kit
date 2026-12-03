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
const TEST_FILE_NAME = /^.+[._](?:test|spec)\.(?:js|jsx|ts|tsx|mjs|cjs|mts|cts)$/;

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
/** The chain members whose call arguments are data: fixtures, table rows, or a fixture scope. */
const DATA_MEMBERS: ReadonlySet<string> = new Set(["extend", "scoped", "each", "for"]);
/** The chain members whose call argument is a condition; their call returns a runner. */
const CONDITION_MEMBERS: ReadonlySet<string> = new Set(["skipIf", "runIf", "if", "todoIf"]);
/** The chain members whose call is still a registration of a test or a suite. */
const REGISTRATION_MEMBERS: ReadonlySet<string> = new Set([
  "skip",
  "only",
  "todo",
  "concurrent",
  "sequential",
  "shuffle",
  "fails",
  "failing",
  "serial",
]);
const SUITE_NAMES: ReadonlySet<string> = new Set(["describe", "suite"]);
const MODIFIER_KEYS: ReadonlySet<string> = new Set(["skip", "only", "todo"]);

/** A table runner: `each` passes row data to the callback, `for` passes the row and then the test context. */
type Table = "each" | "for" | undefined;

/** What a name stands for: a test API binding, or a local that shadows a global. */
type Binding =
  | { readonly kind: "expect" | "assert" | "context" | "local" }
  | { readonly kind: "runner"; readonly suite: boolean; readonly table: Table }
  | { readonly kind: "namespace"; readonly module: string };

/** The test API that a chain starts at. */
type ApiKind = "runner" | "expect" | "assert";

/** A resolved chain: its API, the links after the API name, and for a runner its suite and table roles. */
interface ResolvedChain {
  readonly kind: ApiKind;
  readonly links: ReadonlyArray<Link>;
  readonly suite: boolean;
  readonly table: Table;
}

/** The role of a function passed to a chain call: which parameter is the test context or a runner. */
type CallbackRole = { readonly index: number; readonly binds: "context" | "runner" } | null;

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

/** The expression inside type-only syntax: `as`, `satisfies`, a non-null `!`, and `<T>x`. */
function unwrapType(node: Node): Node {
  let inner = node;
  while (
    inner.type === "TSAsExpression" ||
    inner.type === "TSSatisfiesExpression" ||
    inner.type === "TSNonNullExpression" ||
    inner.type === "TSTypeAssertion"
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

/** The names that a statement list declares in its block: `let`, `const`, `using`, functions, classes, enums. */
function blockNames(statements: ReadonlyArray<Statement>): ReadonlyArray<string> {
  const names: Array<string> = [];
  for (const statement of statements) {
    const declaration =
      (statement.type === "ExportNamedDeclaration" ||
        statement.type === "ExportDefaultDeclaration") &&
      statement.declaration !== null &&
      statement.declaration !== undefined
        ? statement.declaration
        : statement;
    switch (declaration.type) {
      case "VariableDeclaration":
        if (declaration.kind !== "var") {
          for (const declarator of declaration.declarations)
            names.push(...patternNames(declarator.id));
        }
        break;
      case "FunctionDeclaration":
      case "TSDeclareFunction":
      case "ClassDeclaration":
      case "TSEnumDeclaration":
      case "TSImportEqualsDeclaration":
        if (declaration.id !== null && declaration.id !== undefined)
          names.push(declaration.id.name);
        break;
      case "TSModuleDeclaration":
        if (declaration.id.type === "Identifier") names.push(declaration.id.name);
        break;
      default:
        break;
    }
  }
  return names;
}

/** The `var` names of a function body or the program, without the bodies of nested functions. */
function varNames(node: Node): ReadonlyArray<string> {
  const names: Array<string> = [];
  const collect = (current: Node): void => {
    if (current.type === "VariableDeclaration" && current.kind === "var") {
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
  /** The callback role of each function passed to a runner chain call; null for row data. */
  private readonly roles = new Map<Node, CallbackRole>();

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

  /** The test API that a chain starts at, the links after it, and the roles of a runner. */
  private resolve(root: Node, links: ReadonlyArray<Link>): ResolvedChain | undefined {
    if (root.type !== "Identifier") return undefined;
    const first = links[0];
    const firstName = first?.kind === "member" ? first.name : undefined;
    const named = (
      name: string,
      kind: ApiKind | undefined,
      rest: ReadonlyArray<Link>,
    ): ResolvedChain | undefined =>
      kind === undefined
        ? undefined
        : { kind, links: rest, suite: SUITE_NAMES.has(name), table: undefined };
    const binding = this.lookup(root.name);
    if (binding === undefined) {
      const global = TestScan.globalKind(root.name);
      if (global !== undefined) return named(root.name, global, links);
      return root.name === "globalThis" && firstName !== undefined
        ? named(firstName, TestScan.globalKind(firstName), links.slice(1))
        : undefined;
    }
    switch (binding.kind) {
      case "runner":
        return { kind: "runner", links, suite: binding.suite, table: binding.table };
      case "expect":
      case "assert":
        return { kind: binding.kind, links, suite: false, table: undefined };
      case "context":
        return firstName === "expect" ? named(firstName, "expect", links.slice(1)) : undefined;
      case "namespace":
        if (firstName === undefined) return undefined;
        if (RUNNER_NAMES.has(firstName)) return named(firstName, "runner", links.slice(1));
        if (firstName === "expect") return named(firstName, "expect", links.slice(1));
        return firstName === "assert" && binding.module === "vitest"
          ? named(firstName, "assert", links.slice(1))
          : undefined;
      default:
        return undefined;
    }
  }

  /** The Vitest global that `name` names when no binding shadows it. */
  private static globalKind(name: string): ApiKind | undefined {
    if (RUNNER_NAMES.has(name)) return "runner";
    if (name === "expect") return "expect";
    return name === "assert" ? "assert" : undefined;
  }

  /** A literal-only assertion: an assert call, direct or through one member other than `fail`. */
  private assertCall(links: ReadonlyArray<Link>): boolean {
    const [first, second] = links;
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

  /** The member name before link `index`, when that link is a member. */
  private static calleeName(links: ReadonlyArray<Link>, index: number): string | undefined {
    const previous = links[index - 1];
    return previous?.kind === "member" ? previous.name : undefined;
  }

  /**
   * A call that registers a test or a suite: a call of the runner itself, of a registration member such as `only`,
   * or of the runner that a data or condition call returns. A hook, a fixture override, or another member is not.
   */
  private static isRegistration(links: ReadonlyArray<Link>, index: number): boolean {
    const previous = links[index - 1];
    if (previous === undefined) return true;
    if (previous.kind === "member") {
      return previous.name !== undefined && REGISTRATION_MEMBERS.has(previous.name);
    }
    const producer = TestScan.calleeName(links, index - 1);
    return producer === undefined || DATA_MEMBERS.has(producer) || CONDITION_MEMBERS.has(producer);
  }

  /** The forms of a runner chain at its root, and the modifier options at their objects. */
  private runnerForms(root: Node, chain: ResolvedChain): void {
    const { links } = chain;
    const forms = new Set<TestGuardForm>();
    const memberNames = links.flatMap((link) =>
      link.kind === "member" && link.name !== undefined ? [link.name] : [],
    );
    const table: Table = memberNames.includes("for")
      ? "for"
      : memberNames.includes("each")
        ? "each"
        : chain.table;
    const registrationRole: CallbackRole =
      table === "each"
        ? null
        : { index: table === "for" ? 1 : 0, binds: chain.suite ? "runner" : "context" };
    const options: Array<ObjectExpression> = [];
    let lastRegistration: ChainCall["arguments"] | undefined;
    links.forEach((link, index) => {
      if (link.kind === "member") {
        if (link.name === undefined) forms.add("unclear member");
        else if (link.name === "skip" || link.name === "todo") forms.add("unconditional skip");
        else if (link.name === "only") forms.add("focus mark");
        return;
      }
      const callee = TestScan.calleeName(links, index);
      const condition = link.args[0];
      const value =
        condition === undefined || condition.type === "SpreadElement"
          ? undefined
          : this.literal(condition);
      if (value !== undefined) {
        if ((callee === "skipIf" || callee === "todoIf") && Boolean(value.value)) {
          forms.add("unconditional skip");
        }
        if ((callee === "runIf" || callee === "if") && !value.value) {
          forms.add("unconditional skip");
        }
      }
      const registration = TestScan.isRegistration(links, index);
      lastRegistration = registration ? link.args : undefined;
      if (callee !== undefined && DATA_MEMBERS.has(callee)) return;
      for (const arg of link.args) {
        const inner = arg.type === "SpreadElement" ? arg : unwrapType(arg);
        if (inner.type === "ArrowFunctionExpression" || inner.type === "FunctionExpression") {
          this.roles.set(inner, registration ? registrationRole : { index: 0, binds: "context" });
        }
        if (registration && inner.type === "ObjectExpression" && TestScan.holdsModifier(inner)) {
          options.push(inner);
        }
      }
    });
    if (lastRegistration !== undefined && this.bodyless(lastRegistration)) {
      forms.add("unconditional skip");
    }
    for (const form of forms) this.report(root, form);
    for (const option of options) this.report(option, "modifier option");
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
   * A registration whose syntax shows no callback, which Vitest marks todo. The callback is argument 2, or argument
   * 3 when argument 2 is an options object or the unbound `undefined` in its place.
   */
  private bodyless(rawArgs: ChainCall["arguments"]): boolean {
    if (rawArgs.some((arg) => arg.type === "SpreadElement")) return false;
    const args = rawArgs.map((arg) => unwrapType(arg));
    const second = args[1];
    const optionsFirst =
      second !== undefined &&
      args.length > 2 &&
      (second.type === "ObjectExpression" ||
        (second.type === "Identifier" &&
          second.name === "undefined" &&
          this.lookup("undefined") === undefined));
    return this.showsNoCallback(args[optionsFirst ? 2 : 1]);
  }

  /** The findings of the chain that ends at `node`. */
  private chain(node: Node): void {
    const { root, links } = TestScan.chainOf(node);
    const [first] = links;
    if (root.type === "Identifier" && first?.kind === "call") {
      const module = literalText(first.args[0]);
      if (root.name === "require" && module !== undefined && NAMED_MODULES.has(module)) {
        this.report(root, `unsupported test API: require ${module}`);
      }
      if (JASMINE_GLOBALS.has(root.name) && this.lookup(root.name) === undefined) {
        this.report(root, `unsupported test API: global ${root.name}`);
      }
    }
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

  /** The runner binding of a variable whose initializer is a runner chain, with the table role of that chain. */
  private runnerBinding(init: Node): Binding | undefined {
    const { root, links } = TestScan.chainOf(init);
    const api = this.resolve(root, links);
    if (api?.kind !== "runner") return undefined;
    const names = api.links.flatMap((link) => (link.kind === "member" ? [link.name] : []));
    const table: Table = names.includes("for")
      ? "for"
      : names.includes("each")
        ? "each"
        : api.table;
    return { kind: "runner", suite: api.suite, table };
  }

  /**
   * Bind each `const` of a statement list whose initializer is a runner chain before any body is walked: a runner
   * calls a suite factory after the module has loaded.
   */
  private bindRunnerConstants(statements: ReadonlyArray<Statement>): void {
    for (const statement of statements) {
      const declaration =
        statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
      if (declaration?.type !== "VariableDeclaration" || declaration.kind !== "const") continue;
      for (const declarator of declaration.declarations) {
        if (declarator.id.type !== "Identifier" || !declarator.init) continue;
        const binding = this.runnerBinding(declarator.init);
        if (binding !== undefined) this.rebind(declarator.id.name, binding);
      }
    }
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
          this.declare([name], { kind: "assert" });
        } else if (!TEST_MODULES.has(module)) {
          this.declare([name]);
        } else if (specifier.type === "ImportDefaultSpecifier" || imported === "default") {
          this.report(statement, `unsupported test API: ${module} default import`);
          this.declare([name]);
        } else if (imported === undefined) {
          this.declare([name], { kind: "namespace", module });
        } else if (RUNNER_NAMES.has(imported)) {
          this.declare([name], {
            kind: "runner",
            suite: SUITE_NAMES.has(imported),
            table: undefined,
          });
        } else if (imported === "expect") {
          this.declare([name], { kind: "expect" });
        } else if (imported === "assert" && module === "vitest") {
          this.declare([name], { kind: "assert" });
        } else {
          this.declare([name]);
        }
      }
    }
  }

  /** The bindings of the parameters of a function, with the role that a runner chain call gives it. */
  private parameters(fn: FunctionNode): void {
    const role = this.roles.get(fn);
    fn.params.forEach((param, index) => {
      if (role === undefined || role === null || index !== role.index) {
        this.declare(patternNames(param));
        return;
      }
      const pattern = param.type === "AssignmentPattern" ? param.left : param;
      if (pattern.type === "Identifier") {
        this.declare(
          [pattern.name],
          role.binds === "runner"
            ? { kind: "runner", suite: false, table: undefined }
            : { kind: "context" },
        );
        return;
      }
      this.declare(patternNames(pattern));
      if (pattern.type !== "ObjectPattern" || role.binds !== "context") return;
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
        this.bindRunnerConstants(body.body);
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
          this.bindRunnerConstants(node.body);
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
          this.bindRunnerConstants(node.body);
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
      case "SwitchStatement":
        this.walk(node.discriminant);
        this.inScope(blockNames(node.cases.flatMap((switchCase) => switchCase.consequent)), () => {
          for (const switchCase of node.cases) this.walk(switchCase);
        });
        return;
      case "ClassExpression":
        this.inScope(node.id ? [node.id.name] : [], () => this.walkChildren(node));
        return;
      case "VariableDeclarator": {
        if (node.id.type === "Identifier" && node.init) {
          const binding = this.runnerBinding(node.init);
          if (binding !== undefined) this.rebind(node.id.name, binding);
        }
        this.walkChildren(node);
        return;
      }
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
