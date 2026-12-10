import { type Result, Schema } from "effect";

export type PlatformName = "linux" | "darwin" | "windows" | "unknown";

export type HintedTool = "git" | "jq" | "curl";

export interface Invocation {
  readonly command: string;
  readonly args: ReadonlyArray<string>;

  readonly windowsVerbatimArguments?: boolean;
}

export class HostArgumentRefused extends Schema.TaggedError<
  HostArgumentRefused,
  { readonly brand: unique symbol }
>()("HostArgumentRefused", { message: Schema.String }) {}

interface BunInstaller {
  readonly scriptPath: string;
  readonly download: Invocation;
  readonly run: Invocation;
}

export interface HostOs {
  readonly id: PlatformName;

  readonly toolchainOs: string;

  readonly installHint: (tool: HintedTool) => string;

  readonly executableSuffixes: ReadonlyArray<string>;

  readonly invoke: (
    executablePath: string,
    args: ReadonlyArray<string>,
  ) => Result.Result<Invocation, HostArgumentRefused>;

  readonly bunExecutableName: string;

  readonly bunSearch: ReadonlyArray<BunSearchEntry>;

  readonly bunInstaller: (pin: string, directory: string) => BunInstaller;
}

export interface BunSearchEntry {
  readonly base: "bunRoot" | "home";
  readonly rest: ReadonlyArray<string>;
}
