import type {
  BlockStatement,
  CallExpression,
  Node,
  OptionalCallExpression,
  SwitchStatement,
  VariableDeclarator,
} from "@babel/types";

export type TestGuardForm =
  | "literal-only assertion"
  | "assertion-count mark"
  | "unconditional skip"
  | "focus mark"
  | "unclear member"
  | "modifier option"
  | `unsupported test API: ${string}`;

export interface TestGuardFinding {
  readonly line: number;
  readonly column: number;
  readonly form: TestGuardForm;
}

export type RunnerApi =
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

export type ParameterRole =
  | { readonly kind: "context"; readonly index: number }
  | { readonly kind: "runner"; readonly index: number; readonly api: RunnerApi }
  | { readonly kind: "row data" | "none" };

export type CallbackPlace = "name first" | "bun describe";

export type CallEntry =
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

export type ChainState =
  | { readonly kind: "api"; readonly api: RunnerApi }
  | { readonly kind: "method"; readonly call: CallEntry }
  | { readonly kind: "unresolved" }
  | { readonly kind: "value" };

export type RunnerState = Exclude<ChainState, { readonly kind: "value" }>;

export interface RunnerBinding {
  readonly kind: "runner";
  readonly at: RunnerState;
  readonly skips: boolean;
}

export type Binding =
  | { readonly kind: "expect" | "assert" | "context" | "local" }
  | RunnerBinding
  | { readonly kind: "namespace"; readonly module: string };

export type ChainCall = CallExpression | OptionalCallExpression;

export type Link =
  | { readonly kind: "member"; readonly name: string | undefined }
  | { readonly kind: "call"; readonly args: ChainCall["arguments"] };

export type FunctionNode = Extract<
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

type WalkStep =
  | { readonly step: "chain"; readonly node: Node }
  | { readonly step: "leave"; readonly outer: Map<string, Binding | undefined> | undefined }
  | { readonly step: "enterFunction"; readonly fn: FunctionNode }
  | { readonly step: "enterFunctionBlock"; readonly body: BlockStatement }
  | { readonly step: "enterSwitch"; readonly node: SwitchStatement }
  | { readonly step: "declarator"; readonly node: VariableDeclarator; readonly offScope: boolean };

export type WorkItem = Node | WalkStep;
