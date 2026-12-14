// Declarations of the `@oh-my-pi/pi-tui` exports that talk uses, for the type
// check of `cli/tsconfig.json`, which installs no omp. `bun run check:sdk`
// holds them to the pinned omp in `cli/sdk-check/witness.ts`.

/** A node of the reactive UI tree. talk builds nodes only with `jsx`. */
export declare class UiNode {
  private constructor();
  /** The node kind, such as `col`, `text`, `input`, `editor`, or `picker`. */
  readonly kind: string;
}

/** What a node factory, a component, or a child expression yields. */
export type JSXNode =
  | UiNode
  | readonly JSXNode[]
  | (() => JSXNode)
  | string
  | number
  | boolean
  | null
  | undefined;

/** A tracked read of a reactive value. */
export type Accessor<T> = () => T;

/** Writable reactive state: call to read (tracked), `set`/`update` to write, `peek` to read untracked. */
export interface Signal<T> extends Accessor<T> {
  set(value: T): void;
  update(fn: (value: T) => T): void;
  peek(): T;
}

/** Options of `signal`: `equals: false` notifies on every write. */
export interface ReactiveOptions<T> {
  equals?: ((previous: T, next: T) => boolean) | false;
}

/** One element: a lowercase `type` is a node kind; a function is a component. */
export declare function jsx(
  type: unknown,
  props: Readonly<Record<string, unknown>>,
  key?: string,
): JSXNode;

/** Reactive state. */
export declare function signal<T>(value: T, options?: ReactiveOptions<T>): Signal<T>;

/** Whether `value` is a `UiNode`. */
export declare function isUiNode(value: unknown): value is UiNode;
