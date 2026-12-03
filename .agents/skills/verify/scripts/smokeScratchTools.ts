/**
 * The scripted turns of the `hygiene-tools` sessions of the `hooks` mode of `omp-smoke.ts`: the model calls
 * `scratch_new`, then `tidy_report`, then `scratch_remove` with the folder that the first call printed. The
 * module has no side effect at import, so unit tests can load it (`cli/test/unit/verifySmokeScratchTools.test.ts`).
 */
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, sep } from "node:path";
import { type JsonObject, toolResultText } from "./smokeTalkTurns.ts";

/**
 * The result of the folder check: the operand that goes to `scratch_remove` and the canonical target that the
 * tool results name, or the reason that the result is not a new fixture folder.
 */
export type ScratchFolder =
  | { readonly operand: string; readonly target: string }
  | { readonly problem: string };

/** One tool call of the fake model. */
export interface ScratchToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: JsonObject;
}

/** A turn of the fake model: fixed calls, or calls that depend on the request. */
export type ScratchTurn =
  | readonly ScratchToolCall[]
  | ((request: JsonObject) => readonly ScratchToolCall[]);

export const SCRATCH_NEW_CALL = "tool-scratch-new";
export const TIDY_REPORT_CALL = "tool-tidy-report";
export const SCRATCH_REMOVE_CALL = "tool-scratch-remove";

/** The session script; `turns()` gives the turns that a `hooks` mode session runs. */
export class ScratchToolScript {
  readonly #scratchRoot: string;
  readonly #before: ReadonlySet<string>;
  #folder: { readonly operand: string; readonly target: string } | undefined;
  #problem = "the session made no request after the scratch_new call";

  /** `scratchRoot` is the canonical fixture scratch root, and `before` holds its entries before the session. */
  constructor(scratchRoot: string, before: ReadonlySet<string>) {
    this.#scratchRoot = scratchRoot;
    this.#before = before;
  }

  /** The result of the folder check. */
  get created(): ScratchFolder {
    return this.#folder ?? { problem: this.#problem };
  }

  /** The three turns: `scratch_new`, then the folder check and `tidy_report`, then `scratch_remove`. */
  turns(): readonly ScratchTurn[] {
    return [
      [{ id: SCRATCH_NEW_CALL, name: "scratch_new", arguments: { label: "smoke" } }],
      (request) => {
        const found = this.#check(toolResultText(request, SCRATCH_NEW_CALL)?.trim());
        if ("operand" in found) this.#folder = found;
        this.#problem = "problem" in found ? found.problem : "";
        return [{ id: TIDY_REPORT_CALL, name: "tidy_report", arguments: {} }];
      },
      () =>
        this.#folder === undefined
          ? []
          : [
              {
                id: SCRATCH_REMOVE_CALL,
                name: "scratch_remove",
                arguments: { paths: [this.#folder.operand] },
              },
            ],
    ];
  }

  /** The folder that `printed` names when it is a new directory strictly inside the scratch root. */
  #check(printed: string | undefined): ScratchFolder {
    if (printed === undefined || !isAbsolute(printed))
      return { problem: "the result is not an absolute path" };
    let canonical: string;
    try {
      canonical = realpathSync(printed);
      if (!statSync(canonical).isDirectory()) return { problem: `${printed} is not a directory` };
    } catch {
      return { problem: `${printed} does not exist after the call` };
    }
    if (!canonical.startsWith(`${this.#scratchRoot}${sep}`))
      return { problem: `${canonical} is not strictly inside ${this.#scratchRoot}` };
    const entry = canonical.slice(this.#scratchRoot.length + 1).split(sep)[0] ?? "";
    if (this.#before.has(entry))
      return { problem: `${canonical} was in the scratch root before the call` };
    return { operand: canonical, target: canonical };
  }
}
