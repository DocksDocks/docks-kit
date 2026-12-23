import { parse, type ParserPlugin } from "@babel/parser";
import type {
  BlockStatement,
  Node,
  Statement,
  VariableDeclaration,
  VariableDeclarator,
} from "@babel/types";

import {
  blockNames,
  isErasedModule,
  isFunctionNode,
  literalText,
  patternNames,
  positionOf,
  pushChildren,
  pushReverse,
  staticKeyName,
  varNames,
} from "./ast";
import { evaluateChain, evaluateRunnerBinding } from "./evaluate";
import {
  ASSERT_MODULES,
  NAMED_MODULES,
  namedImport,
  TEST_MODULES,
  UNSUPPORTED_MODULES,
} from "./runnerTable";
import type {
  Binding,
  FunctionNode,
  ParameterRole,
  RunnerState,
  TestGuardFinding,
  TestGuardForm,
  WorkItem,
} from "./types";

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

const isKnownRunner = (state: RunnerState): boolean =>
  state.kind === "api" || (state.kind === "method" && state.call.returns !== undefined);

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

  private readonly report = (node: Node, form: TestGuardForm): void => {
    this.findings.push({ ...positionOf(node), form });
  };

  private readonly setRole = (fn: Node, role: ParameterRole): void => {
    this.roles.set(fn, role);
  };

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
        const binding = evaluateRunnerBinding(declarator.init, this.bindings);
        if (binding !== undefined) this.rebind(declarator.id.name, binding);
      }
    }
  }

  private declarator(node: VariableDeclarator, offScope: boolean, stack: Array<WorkItem>): void {
    const binding = node.init ? evaluateRunnerBinding(node.init, this.bindings) : undefined;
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
        if (!chainLink) evaluateChain(node, this.bindings, this.report, this.setRole);
        pushReverse(node.quasi.expressions, stack);
        stack.push({ step: "chain", node: node.tag });
        return;
      case "MemberExpression":
      case "OptionalMemberExpression":
        if (!chainLink) evaluateChain(node, this.bindings, this.report, this.setRole);
        if (node.computed) stack.push(node.property);
        stack.push({ step: "chain", node: node.object });
        return;
      case "CallExpression":
      case "OptionalCallExpression":
        if (!chainLink) evaluateChain(node, this.bindings, this.report, this.setRole);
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
