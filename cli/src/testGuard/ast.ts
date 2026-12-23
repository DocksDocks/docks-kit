import type {
  MemberExpression,
  Node,
  OptionalMemberExpression,
  Statement,
  TSModuleDeclaration,
} from "@babel/types";

import type { FunctionNode, Link, WorkItem } from "./types";

type ChainMember = MemberExpression | OptionalMemberExpression;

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

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

export function pushChildren(node: Node, stack: Array<WorkItem>): void {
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

export function pushReverse(nodes: ReadonlyArray<Node>, stack: Array<WorkItem>): void {
  for (let i = nodes.length - 1; i >= 0; i -= 1) {
    const item = nodes[i];
    if (item !== undefined) stack.push(item);
  }
}

export const isFunctionNode = (node: Node): node is FunctionNode =>
  node.type === "FunctionDeclaration" ||
  node.type === "FunctionExpression" ||
  node.type === "ArrowFunctionExpression" ||
  node.type === "ObjectMethod" ||
  node.type === "ClassMethod" ||
  node.type === "ClassPrivateMethod";

export function unwrapType(node: Node): Node {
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

export function chainRoot(node: Node): Node {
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

export function chainLinks(node: Node): ReadonlyArray<Link> {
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

export function literalText(node: Node | undefined): string | undefined {
  if (node === undefined) return undefined;
  if (node.type === "StringLiteral") return node.value;
  if (node.type === "TemplateLiteral" && node.expressions.length === 0) {
    return node.quasis[0]?.value.cooked ?? undefined;
  }
  return undefined;
}

export function patternNames(pattern: Node | null | undefined): ReadonlyArray<string> {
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

export function isErasedModule(module: TSModuleDeclaration): boolean {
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

export function blockNames(statements: ReadonlyArray<Statement>): ReadonlyArray<string> {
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

export function varNames(node: Node): ReadonlyArray<string> {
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

export function positionOf(node: Node): { readonly line: number; readonly column: number } {
  const start = node.loc?.start;
  return { line: start?.line ?? 0, column: (start?.column ?? 0) + 1 };
}

export function staticKeyName(key: Node, computed: boolean): string | undefined {
  if (key.type === "StringLiteral") return key.value;
  if (computed) return undefined;
  if (key.type === "Identifier") return key.name;
  if (key.type === "NumericLiteral" || key.type === "BigIntLiteral") return String(key.value);
  return undefined;
}
