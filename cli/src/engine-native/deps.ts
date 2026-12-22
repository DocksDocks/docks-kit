import { isAbsolute } from "node:path";
import { Effect } from "effect";

import { bunRoot } from "./bun";
import {
  capture,
  captureWithin,
  commandExists,
  HostProcess,
  p,
  which,
  windowsSearchDirectory,
  type CaptureOutcome,
  type ProcessStopFailed,
} from "./exec";
import { engineHome } from "./home";
import { hostOs, platformName, rawPlatform } from "./os";
import type { HostOs, Invocation } from "./os/types";
import { field } from "./toolchain";

export type ToolId = "git" | "jq" | "curl" | "npm" | "omp" | "bun";

export type ProbeResult =
  | { readonly state: "present"; readonly path?: string }
  | { readonly state: "missing" };

export interface ProbeExecutor {
  readonly commandExists: (name: string) => boolean;
  readonly capture: (
    cmd: string,
    args: ReadonlyArray<string>,
  ) => Effect.Effect<string, ProcessStopFailed>;

  readonly captureWithin?: (
    cmd: string,
    args: ReadonlyArray<string>,
    timeoutMs: number,
  ) => Effect.Effect<CaptureOutcome>;
  readonly which: (name: string) => string;
}

export const VERSION_PROBE_LIMIT_MS = 60_000;
const VERSION_ARGS: ReadonlyArray<string> = ["--version"];

type Resolver = (
  exec: ProbeExecutor,
  platform: NodeJS.Platform,
) => Effect.Effect<ProbeResult, ProcessStopFailed>;

type VersionReader = (
  exec: ProbeExecutor,
  platform: NodeJS.Platform,
  resolved?: ProbeResult,
) => Effect.Effect<string, ProcessStopFailed>;

export interface DependencySpec {
  readonly id: ToolId;
  readonly versionArgs: ReadonlyArray<string>;

  readonly installHint: (platform?: NodeJS.Platform) => string;
  readonly resolve?: Resolver;

  readonly version?: VersionReader;
}

interface SpecOptions {
  readonly resolve?: Resolver;
  readonly version?: VersionReader;
}

const spec = (
  id: ToolId,
  installHint: (platform?: NodeJS.Platform) => string,
  options: SpecOptions = {},
): DependencySpec => ({
  id,
  versionArgs: VERSION_ARGS,
  installHint,
  resolve: options.resolve,
  version: options.version,
});

function shellWord(word: string): string {
  return /^[\w./:=@+-]+$/.test(word) ? word : `"${word}"`;
}

function commandLine({ command, args }: Invocation): string {
  return [command, ...args].map(shellWord).join(" ");
}

function bunInstallHint(pf: NodeJS.Platform = rawPlatform()): string {
  const host = hostOs(platformName(pf));
  const pin = field("bun", "verified");
  if (host.id === "windows") {
    const { download, run } = host.bunInstaller(pin, "$env:TEMP");

    const downloadLine = commandLine({ ...download, command: `${download.command}.exe` });
    return `${downloadLine}; if ($LASTEXITCODE -eq 0) { ${commandLine(run)} }`;
  }
  const { download, run } = host.bunInstaller(pin, "$tmp");
  return `tmp=$(mktemp -d) && ${commandLine(download)} && ${commandLine(run)}`;
}

const MISSING: ProbeResult = { state: "missing" };
const resolvedCommand = new WeakMap<ProbeResult, string>();

const whichOf = (exec: ProbeExecutor, name: string) => Effect.sync(() => exec.which(name));

const pathProbe =
  (id: string) =>
  (exec: ProbeExecutor): Effect.Effect<ProbeResult> =>
    Effect.gen(function* () {
      if (exec.commandExists === commandExists && exec.which === which) {
        const path = yield* whichOf(exec, id);
        return path === "" ? MISSING : { state: "present", path };
      }
      if (!(yield* Effect.sync(() => exec.commandExists(id)))) return MISSING;
      const path = yield* whichOf(exec, id);
      const found: ProbeResult = path === "" ? { state: "present" } : { state: "present", path };
      return found;
    });

interface FoundBun {
  readonly command: string;
  readonly path: string;
}

const findBun = (exec: ProbeExecutor, host: HostOs): Effect.Effect<FoundBun | undefined> =>
  Effect.gen(function* () {
    const onPath = yield* whichOf(exec, "bun");
    if (onPath !== "" && isAbsolute(onPath)) {
      return { command: "bun", path: onPath };
    }
    const userHome = yield* Effect.sync(() => engineHome());
    const home = host.id === "windows" ? windowsSearchDirectory(userHome) : userHome;
    const root = bunRoot(home, process.env);
    for (const entry of host.bunSearch) {
      const directory = entry.base === "bunRoot" ? root : home;
      if (!isAbsolute(directory)) continue;
      const found = yield* whichOf(exec, p(directory, ...entry.rest));
      if (found !== "" && isAbsolute(found)) return { command: found, path: found };
    }
    return undefined;
  });

const resolveBun: Resolver = (exec, platform) =>
  findBun(exec, hostOs(platformName(platform))).pipe(
    Effect.map((bun): ProbeResult => {
      if (bun === undefined) return MISSING;
      const found: ProbeResult = { state: "present", path: bun.path };
      resolvedCommand.set(found, bun.command);
      return found;
    }),
  );

export const hostProbeExecutor = (hostProcess: HostProcess["Service"]): ProbeExecutor => ({
  commandExists,
  capture: (cmd, args) => capture(cmd, args).pipe(Effect.provideService(HostProcess, hostProcess)),
  captureWithin: (cmd, args, timeoutMs) =>
    captureWithin(cmd, args, timeoutMs).pipe(Effect.provideService(HostProcess, hostProcess)),
  which,
});

const captureVersion = Effect.fnUntraced(function* (
  exec: ProbeExecutor,
  command: string,
  args = VERSION_ARGS,
) {
  if (exec.captureWithin === undefined) return yield* exec.capture(command, args);
  const outcome = yield* exec.captureWithin(command, args, VERSION_PROBE_LIMIT_MS);
  return outcome.kind === "output" ? outcome.stdout : "";
});

export const DEPENDENCIES: Record<ToolId, DependencySpec> = {
  git: spec("git", (pf = rawPlatform()) => hostOs(platformName(pf)).installHint("git")),
  jq: spec("jq", (pf = rawPlatform()) => hostOs(platformName(pf)).installHint("jq")),
  curl: spec("curl", (pf = rawPlatform()) => hostOs(platformName(pf)).installHint("curl")),
  npm: spec(
    "npm",
    () => "ships with Node.js — install via https://nodejs.org (or your package manager)",
  ),
  omp: spec(
    "omp",
    () =>
      "install omp from https://github.com/can1357/oh-my-pi (an existing install updates with `omp update`, or through the tool that manages it, such as Tern)",
    {
      version: (exec, _platform, resolved) =>
        captureVersion(exec, resolved?.state === "present" ? (resolved.path ?? "omp") : "omp").pipe(
          Effect.map((out) => out.trim().replace(/^omp[/v]/, "")),
        ),
    },
  ),
  bun: spec("bun", bunInstallHint, {
    resolve: resolveBun,
    version: (exec, platform, resolved) => {
      if (resolved !== undefined) {
        if (resolved.state !== "present") return Effect.succeed("");
        const command = resolvedCommand.get(resolved) ?? resolved.path;
        if (command !== undefined) return captureVersion(exec, command);
      }
      return findBun(exec, hostOs(platformName(platform))).pipe(
        Effect.flatMap((bun) =>
          bun === undefined ? Effect.succeed("") : captureVersion(exec, bun.command),
        ),
      );
    },
  }),
};

export const resolveDependency = Effect.fn("resolveDependency")(function* (
  specification: DependencySpec,
  exec: ProbeExecutor,
  platform: NodeJS.Platform = rawPlatform(),
) {
  return yield* (specification.resolve ?? pathProbe(specification.id))(exec, platform);
});

export const resolveVersion = Effect.fn("resolveVersion")(function* (
  specification: DependencySpec,
  exec: ProbeExecutor,
  platform: NodeJS.Platform = rawPlatform(),
  resolved?: ProbeResult,
) {
  const { id, resolve, version, versionArgs } = specification;
  const probe =
    resolved ??
    (resolve === undefined
      ? exec.commandExists(id)
        ? ({ state: "present" } as const)
        : MISSING
      : yield* resolve(exec, platform));
  if (probe.state !== "present") return "";
  return yield* version === undefined
    ? captureVersion(exec, probe.path ?? id, versionArgs)
    : version(exec, platform, probe);
});

export const resolvePath = Effect.fn("resolvePath")(function* (
  specification: DependencySpec,
  exec: ProbeExecutor,
  platform: NodeJS.Platform = rawPlatform(),
) {
  const result = yield* resolveDependency(specification, exec, platform);
  if (result.state !== "present") return "";
  return result.path ?? (yield* whichOf(exec, specification.id));
});
