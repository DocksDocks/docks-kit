import type { Node, ObjectExpression } from "@babel/types";

import { chainLinks, chainRoot, literalText, staticKeyName, unwrapType } from "./ast";
import {
  callEntry,
  GLOBAL_CHAIN_ROOTS,
  JASMINE_GLOBALS,
  MODIFIER_KEYS,
  NAMED_MODULES,
  nextChainState,
  RUNNER_NAMES,
  runnerNamed,
} from "./runnerTable";
import type {
  Binding,
  CallbackPlace,
  CallEntry,
  ChainCall,
  ChainState,
  Link,
  ParameterRole,
  RunnerBinding,
  TestGuardForm,
} from "./types";

interface RunnerChain extends RunnerBinding {
  readonly links: ReadonlyArray<Link>;
}

type ResolvedChain =
  | RunnerChain
  | { readonly kind: "expect" | "assert"; readonly links: ReadonlyArray<Link> };

type FunctionExpressionNode = Extract<
  Node,
  { type: "FunctionExpression" | "ArrowFunctionExpression" }
>;

function literalValue(
  node: Node,
  bindings: ReadonlyMap<string, Binding>,
): { readonly value: unknown } | undefined {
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
      if (bindings.has(node.name)) return undefined;
      if (node.name === "undefined") return { value: undefined };
      if (node.name === "NaN") return { value: Number.NaN };
      if (node.name === "Infinity") return { value: Number.POSITIVE_INFINITY };
      return undefined;
    }
    case "UnaryExpression": {
      const operand = literalValue(node.argument, bindings);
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
        const item = literalValue(element, bindings);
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
        if (key === undefined || literalValue(property.value, bindings) === undefined) {
          return undefined;
        }
      }
      return { value: {} };
    }
    case "TSAsExpression":
    case "TSSatisfiesExpression":
    case "TSNonNullExpression":
    case "TSTypeAssertion":
      return literalValue(node.expression, bindings);
    default:
      return undefined;
  }
}

function literalArguments(
  args: ChainCall["arguments"],
  bindings: ReadonlyMap<string, Binding>,
): boolean {
  return (
    args.length > 0 &&
    args.every((arg) => arg.type !== "SpreadElement" && literalValue(arg, bindings) !== undefined)
  );
}

function apiNamed(
  name: string,
  module: string,
  links: ReadonlyArray<Link>,
): ResolvedChain | undefined {
  const runner = runnerNamed(module, name);
  if (runner !== undefined) return { ...runner, links };
  if (name === "expect") return { kind: "expect", links };
  return name === "assert" && module === "vitest" ? { kind: "assert", links } : undefined;
}

function resolveChain(
  root: Node,
  links: ReadonlyArray<Link>,
  bindings: ReadonlyMap<string, Binding>,
): ResolvedChain | undefined {
  if (root.type !== "Identifier") return undefined;
  const first = links[0];
  const firstName = first?.kind === "member" ? first.name : undefined;
  const binding = bindings.get(root.name);
  if (binding === undefined) {
    const global = apiNamed(root.name, "vitest", links);
    if (global !== undefined) return global;
    return root.name === "globalThis" && firstName !== undefined
      ? apiNamed(firstName, "vitest", links.slice(1))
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
        : apiNamed(firstName, binding.module, links.slice(1));
    default:
      return undefined;
  }
}

function assertCall(links: ReadonlyArray<Link>, bindings: ReadonlyMap<string, Binding>): boolean {
  const start = links.findIndex((link) => link.kind !== "member" || link.name !== "strict");
  const first = start === -1 ? undefined : links[start];
  const second = start === -1 ? undefined : links[start + 1];
  if (first?.kind === "call") return literalArguments(first.args, bindings);
  return (
    first?.kind === "member" &&
    first.name !== undefined &&
    first.name !== "fail" &&
    second?.kind === "call" &&
    literalArguments(second.args, bindings)
  );
}

function expectForm(
  links: ReadonlyArray<Link>,
  bindings: ReadonlyMap<string, Binding>,
): TestGuardForm | undefined {
  const [first] = links;
  if (first === undefined) return undefined;
  if (first.kind === "member") {
    if (first.name === "assertions" || first.name === "hasAssertions") {
      return "assertion-count mark";
    }
    if (first.name === "assert") {
      return assertCall(links.slice(1), bindings) ? "literal-only assertion" : undefined;
    }
    if (first.name !== "soft") return undefined;
  }
  const rest = first.kind === "member" ? links.slice(1) : links;
  const [call] = rest;
  if (call?.kind !== "call" || call.args.length === 0) return undefined;
  const literalOnly = rest.every(
    (link) =>
      link.kind === "member" ||
      link.args.every(
        (arg) => arg.type !== "SpreadElement" && literalValue(arg, bindings) !== undefined,
      ),
  );
  return literalOnly ? "literal-only assertion" : undefined;
}

function inlineCallback(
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

function holdsModifier(object: ObjectExpression): boolean {
  return object.properties.some((property) => {
    if (property.type === "SpreadElement" || property.computed) return true;
    const name = staticKeyName(property.key, false);
    return name !== undefined && MODIFIER_KEYS.has(name);
  });
}

function showsNoCallback(node: Node | undefined, bindings: ReadonlyMap<string, Binding>): boolean {
  return (
    node === undefined ||
    node.type === "ObjectExpression" ||
    literalValue(node, bindings) !== undefined
  );
}

function callbackIndex(
  place: CallbackPlace,
  args: ReadonlyArray<Node>,
  bindings: ReadonlyMap<string, Binding>,
): number {
  if (place === "bun describe") return args.length === 1 ? 0 : 1;
  return args.length >= 3 && showsNoCallback(args[1], bindings) ? 2 : 1;
}

function runnerCall(
  entry: CallEntry,
  args: ReadonlyArray<Node>,
  forms: Set<TestGuardForm>,
  bindings: ReadonlyMap<string, Binding>,
  setRole: (fn: Node, role: ParameterRole) => void,
): void {
  switch (entry.kind) {
    case "condition": {
      const [first] = args;
      const value =
        first === undefined || first.type === "SpreadElement"
          ? undefined
          : literalValue(first, bindings);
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
          setRole(arg, entry.parameters);
        }
      }
      return;
    case "registration": {
      const spread = args.findIndex((arg) => arg.type === "SpreadElement");
      const callback = inlineCallback(entry.callbacks, args, spread);
      if (callback !== undefined) {
        setRole(callback, entry.parameters);
        return;
      }
      if (
        spread === -1 &&
        showsNoCallback(args[callbackIndex(entry.callbacks, args, bindings)], bindings)
      ) {
        forms.add("unconditional skip");
      }
      return;
    }
  }
}

function runnerForms(
  root: Node,
  chain: RunnerChain,
  bindings: ReadonlyMap<string, Binding>,
  report: (node: Node, form: TestGuardForm) => void,
  setRole: (fn: Node, role: ParameterRole) => void,
): void {
  const forms = new Set<TestGuardForm>();
  const options: Array<ObjectExpression> = [];
  let state: ChainState = chain.at;
  for (const link of chain.links) {
    if (link.kind === "member") {
      if (link.name === undefined) forms.add("unclear member");
      else if (link.name === "skip" || link.name === "todo") forms.add("unconditional skip");
      else if (link.name === "only") forms.add("focus mark");
    } else {
      const entry = callEntry(state);
      if (chain.skips && entry?.kind === "registration") forms.add("unconditional skip");

      if (entry?.kind !== "data") {
        const args = link.args.map((arg) => unwrapType(arg));
        if (entry === undefined || entry.kind === "registration") {
          for (const arg of args) {
            if (arg.type === "ObjectExpression" && holdsModifier(arg)) options.push(arg);
          }
        }
        if (entry !== undefined) runnerCall(entry, args, forms, bindings, setRole);
      }
    }
    state = nextChainState(state, link);
  }
  for (const form of forms) report(root, form);
  for (const option of options) report(option, "modifier option");
}

function jasmineGlobalCalled(
  root: Node,
  links: ReadonlyArray<Link>,
  bindings: ReadonlyMap<string, Binding>,
): string | undefined {
  if (root.type !== "Identifier" || bindings.has(root.name)) return undefined;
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

export function evaluateChain(
  node: Node,
  bindings: ReadonlyMap<string, Binding>,
  report: (node: Node, form: TestGuardForm) => void,
  setRole: (fn: Node, role: ParameterRole) => void,
): void {
  const root = chainRoot(node);
  if (root.type !== "Identifier") return;
  const binding = bindings.get(root.name);
  if (binding === undefined) {
    if (!GLOBAL_CHAIN_ROOTS.has(root.name)) return;
  } else if (binding.kind === "local" && root.name !== "require") {
    return;
  }
  const links = chainLinks(node);
  const [first] = links;
  if (root.name === "require" && first?.kind === "call") {
    const module = literalText(first.args[0]);
    if (module !== undefined && NAMED_MODULES.has(module)) {
      report(root, `unsupported test API: require ${module}`);
    }
  }
  const jasmine = jasmineGlobalCalled(root, links, bindings);
  if (jasmine !== undefined) report(root, `unsupported test API: global ${jasmine}`);
  const api = resolveChain(root, links, bindings);
  if (api === undefined) return;
  if (api.kind === "runner") {
    runnerForms(root, api, bindings, report, setRole);
    return;
  }
  const form =
    api.kind === "expect"
      ? expectForm(api.links, bindings)
      : assertCall(api.links, bindings)
        ? "literal-only assertion"
        : undefined;
  if (form !== undefined) report(root, form);
}

export function evaluateRunnerBinding(
  init: Node,
  bindings: ReadonlyMap<string, Binding>,
): RunnerBinding | undefined {
  const root = chainRoot(init);
  if (root.type !== "Identifier") return undefined;
  const binding = bindings.get(root.name);
  if (
    binding === undefined
      ? !RUNNER_NAMES.has(root.name) && root.name !== "globalThis"
      : binding.kind !== "runner" && binding.kind !== "namespace"
  ) {
    return undefined;
  }
  const links = chainLinks(init);
  const chain = resolveChain(root, links, bindings);
  if (chain?.kind !== "runner") return undefined;
  let state: ChainState = chain.at;
  for (const link of chain.links) state = nextChainState(state, link);
  if (state.kind === "value") return undefined;
  return { kind: "runner", at: state, skips: chain.skips };
}
