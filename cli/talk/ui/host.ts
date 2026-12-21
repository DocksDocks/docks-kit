/**
 * The omp host modules of the talk UI (plan #251 G7, #248 D3b).
 *
 * omp supplies `@oh-my-pi/pi-tui` at run time. The bundle keeps each host
 * import external, and `cli/scripts/build-talk.ts` allows it only as a
 * dynamic `import` of one string literal. omp 19.1.1 has a `@oh-my-pi/pi-tui`
 * with an older API (F11), so the probe checks each export that talk uses by
 * type, not only the module.
 */
import { Predicate } from "effect";

import type * as Tui from "@oh-my-pi/pi-tui";
import type * as Width from "@oh-my-pi/pi-tui/text/width";

/** The host exports that the capability probe checks (#251 G7); the views, cards, and handover call some of them. */
export interface HostUi {
  readonly jsx: typeof Tui.jsx;
  readonly signal: typeof Tui.signal;
  readonly isUiNode: typeof Tui.isUiNode;
  readonly visibleWidth: typeof Width.visibleWidth;
  readonly truncate: typeof Width.truncate;
  readonly wrap: typeof Width.wrap;
}

/** Loads each host module. A test injects modules here, so it needs no omp. */
export interface HostModuleLoader {
  readonly tui: () => Promise<unknown>;
  readonly width: () => Promise<unknown>;
}

/** The loader of omp's own host modules. Each specifier must stay one string literal. */
export const hostModuleLoader: HostModuleLoader = {
  tui: () => import("@oh-my-pi/pi-tui"),
  width: () => import("@oh-my-pi/pi-tui/text/width"),
};

const TUI_MODULE = "@oh-my-pi/pi-tui";
const WIDTH_MODULE = "@oh-my-pi/pi-tui/text/width";

export type HostProbe =
  | { readonly _tag: "Ready"; readonly ui: HostUi }
  | { readonly _tag: "Missing"; readonly missing: ReadonlyArray<string> };

type Loaded = { readonly ok: true; readonly module: unknown } | { readonly ok: false };

const load = (importModule: () => Promise<unknown>): Promise<Loaded> =>
  importModule().then(
    (module): Loaded => ({ ok: true, module }),
    (): Loaded => ({ ok: false }),
  );

const exported = (loaded: Loaded, name: keyof HostUi): unknown =>
  loaded.ok && Predicate.hasProperty(loaded.module, name) ? loaded.module[name] : undefined;

// The run-time check can only see a function; `cli/talk/types/` declares its signature.
const isHostUi = (ui: Record<keyof HostUi, unknown>): ui is HostUi =>
  Predicate.isFunction(ui.jsx) &&
  Predicate.isFunction(ui.signal) &&
  Predicate.isFunction(ui.isUiNode) &&
  Predicate.isFunction(ui.visibleWidth) &&
  Predicate.isFunction(ui.truncate) &&
  Predicate.isFunction(ui.wrap);

/**
 * Loads both host modules and checks each export that talk uses (G7). The
 * result names a module whose import rejects, or each export of a loaded
 * module that is no function.
 */
export const probeHost = async (loader: HostModuleLoader): Promise<HostProbe> => {
  const [tui, width] = await Promise.all([load(loader.tui), load(loader.width)]);
  const ui = {
    jsx: exported(tui, "jsx"),
    signal: exported(tui, "signal"),
    isUiNode: exported(tui, "isUiNode"),
    visibleWidth: exported(width, "visibleWidth"),
    truncate: exported(width, "truncate"),
    wrap: exported(width, "wrap"),
  };
  if (isHostUi(ui)) return { _tag: "Ready", ui };
  const missing: Array<string> = [];
  const check = (loaded: Loaded, module: string, names: ReadonlyArray<keyof HostUi>): void => {
    if (!loaded.ok) {
      missing.push(module);
      return;
    }
    for (const name of names) {
      if (!Predicate.isFunction(ui[name])) missing.push(`${name} of ${module}`);
    }
  };
  check(tui, TUI_MODULE, ["jsx", "signal", "isUiNode"]);
  check(width, WIDTH_MODULE, ["visibleWidth", "truncate", "wrap"]);
  return { _tag: "Missing", missing };
};
