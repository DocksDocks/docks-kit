/**
 * Host modules own only facts that cannot be probed. Anything that can fail at
 * runtime stays try-then-fallback at the call site; a host module contributes
 * only the order of that fallback chain.
 */
import { type Result, Schema } from "effect";

export type PlatformName = "linux" | "darwin" | "windows" | "unknown";
/** Tools whose install command differs per host OS. */
export type HintedTool = "git" | "jq" | "curl";

/** A command plus argv, already shaped for how this host must invoke it. */
export interface Invocation {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  /** Preserve a fully quoted Windows command line instead of applying libuv quoting. */
  readonly windowsVerbatimArguments?: boolean;
}

/**
 * A value that this host cannot put on a command line, such as a percent sign
 * in an argument of a Windows command shim. `message` is the text of the
 * encoder. The process service spawns nothing for it.
 */
export class HostArgumentRefused extends Schema.TaggedError<
  HostArgumentRefused,
  { readonly brand: unique symbol }
>()("HostArgumentRefused", { message: Schema.String }) {}

/** The two steps that fetch and run a pinned Bun installer. */
export interface BunInstaller {
  readonly scriptPath: string;
  readonly download: Invocation;
  readonly run: Invocation;
}

export interface HostOs {
  readonly id: PlatformName;
  /** `SoT/toolchain.json` `os` field this host matches; "" matches every row. */
  readonly toolchainOs: string;
  /** One-line install command for a tool whose package differs per OS. */
  readonly installHint: (tool: HintedTool) => string;
  /** Filename suffixes tried in order when resolving a bare tool name on PATH. */
  readonly executableSuffixes: ReadonlyArray<string>;
  /**
   * Shape the argv that actually runs a resolved executable on this host, or
   * refuse a value that the host cannot encode.
   */
  readonly invoke: (
    executablePath: string,
    args: ReadonlyArray<string>,
  ) => Result.Result<Invocation, HostArgumentRefused>;
  /** Bun executable filename inside `<bunRoot>/bin`. */
  readonly bunExecutableName: string;
  /**
   * The folders where the launchers and installers of this host look for Bun after PATH, in their
   * order. The Bun probe searches the same list; `cli/test/unit/bunSearch.test.ts` holds the
   * scripts to it.
   */
  readonly bunSearch: ReadonlyArray<BunSearchEntry>;
  /** Download-then-run installer for a pinned Bun version placed in `directory`. */
  readonly bunInstaller: (pin: string, directory: string) => BunInstaller;
}

/**
 * One place to look for Bun: `rest` under the Bun root (`BUN_INSTALL` when set, else
 * `<home>/.bun`) or under the home folder.
 */
export interface BunSearchEntry {
  readonly base: "bunRoot" | "home";
  readonly rest: ReadonlyArray<string>;
}
