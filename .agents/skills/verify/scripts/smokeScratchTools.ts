/**
 * The scripted turns of the `hygiene-tools` sessions of the `hooks` mode of `omp-smoke.ts`: the model calls
 * `scratch_new`, then `tidy_report`, then `scratch_remove` with the folder that the first call printed. It also
 * holds the stand-in launcher and the call reader of the sessions. The module has no side effect at import, so
 * unit tests can load it (`cli/test/unit/verifySmokeScratchTools.test.ts`).
 */
import { mkdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, sep } from "node:path";
import { errorMessage } from "../../../../cli/src/engine-native/errorText.ts";
import { LAUNCHER_NAME, shellQuote } from "./smokeLauncher.ts";
import { isObject, type JsonObject, objects, toolResultText } from "./smokeTalkTurns.ts";

/**
 * The result of the folder check: the operand that goes to `scratch_remove` and the canonical target that the
 * tool results name, or the reason that the result is not a new fixture folder.
 */
export type ScratchFolder =
  | { readonly operand: string; readonly target: string }
  | { readonly problem: string };

/** One tool call of the fake model. */
interface ScratchToolCall {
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
  #created: ScratchFolder = { problem: "the session made no request after the scratch_new call" };

  /** `scratchRoot` is the canonical fixture scratch root, and `before` holds its entries before the session. */
  constructor(scratchRoot: string, before: ReadonlySet<string>) {
    this.#scratchRoot = scratchRoot;
    this.#before = before;
  }

  /** The result of the latest folder check. */
  get created(): ScratchFolder {
    return this.#created;
  }

  /**
   * The three turns: `scratch_new`, then the folder check and `tidy_report`, then `scratch_remove`. Each check
   * replaces the result of the one before, so a request that fails the check leaves no folder to remove. The
   * removal gets the path as `scratch_new` printed it, the operand that a model passes on.
   */
  turns(): readonly ScratchTurn[] {
    return [
      [{ id: SCRATCH_NEW_CALL, name: "scratch_new", arguments: { label: "smoke" } }],
      (request) => {
        this.#created = this.#check(toolResultText(request, SCRATCH_NEW_CALL)?.trim());
        return [{ id: TIDY_REPORT_CALL, name: "tidy_report", arguments: {} }];
      },
      () => {
        const created = this.#created;
        return "operand" in created
          ? [
              {
                id: SCRATCH_REMOVE_CALL,
                name: "scratch_remove",
                arguments: { paths: [created.operand] },
              },
            ]
          : [];
      },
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
    return { operand: printed, target: canonical };
  }
}

/**
 * The `paths` of each `scratch_remove` call that the fake model sent, read from the assistant messages that later
 * requests carry, once per call id.
 */
export function removalOperands(requests: readonly JsonObject[]): ReadonlyArray<readonly string[]> {
  const calls = new Map<string, readonly string[]>();
  for (const request of requests)
    for (const message of objects(request["messages"]))
      for (const call of objects(message["tool_calls"])) {
        const fn = call["function"];
        if (!isObject(fn) || fn["name"] !== "scratch_remove" || typeof fn["arguments"] !== "string")
          continue;
        const parsed: unknown = JSON.parse(fn["arguments"]);
        const paths = isObject(parsed) ? parsed["paths"] : undefined;
        const id = call["id"];
        calls.set(
          typeof id === "string" ? id : errorMessage(id),
          Array.isArray(paths) ? paths.filter((path) => typeof path === "string") : [],
        );
      }
  return [...calls.values()];
}

/**
 * Writes `<bin>/docks-kit`: a stand-in that runs `launcher` and prints the folder of `docks-kit scratch new` as
 * `<root>/./<name>`, a path that names the new folder but is not its real path. Every other command runs as is.
 */
export function writePrintedPathLauncher(bin: string, launcher: string): void {
  const run = shellQuote(launcher);
  mkdirSync(bin, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(bin, LAUNCHER_NAME),
    [
      "#!/bin/sh",
      'if [ "$1" = scratch ] && [ "$2" = new ]; then',
      `  dir=$(${run} "$@") || exit`,
      '  dir=$(printf "%s\\n" "$dir" | tail -n 1)',
      '  printf "%s/./%s\\n" "${dir%/*}" "${dir##*/}"',
      "else",
      `  exec ${run} "$@"`,
      "fi",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
}
