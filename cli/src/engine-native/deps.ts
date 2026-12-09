/**
 * DependencyManager — one home for external-tool identity, presence probing,
 * and platform-correct install hints (the output policy is in logger.ts).
 *
 * Ownership split: SoT/toolchain.json + toolchain.ts keep version floors, pin
 * policy, and the doctor report, while bun.ts bunBootstrap owns the one managed
 * install; this registry owns WHICH external tools exist and the one-line
 * command that installs a missing one.
 *
 * The probes are Effects. Their version reads run through the process
 * service (`exec.ts HostProcess`), so an interrupt stops a probe that waits,
 * and a probe fails with `ProcessStopFailed` when that stop fails.
 */
import { isAbsolute } from "node:path";
import { Effect } from "effect";

import {
  capture,
  captureWithin,
  commandExists,
  HostProcess,
  p,
  which,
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

/** The calls of a probe into the process layer, with the shapes of the `exec.ts` functions. */
export interface ProbeExecutor {
  readonly commandExists: (name: string) => boolean;
  readonly capture: (
    cmd: string,
    args: ReadonlyArray<string>,
  ) => Effect.Effect<string, ProcessStopFailed>;
  /** `capture` with a time limit. Without it, a version probe has no limit. */
  readonly captureWithin?: (
    cmd: string,
    args: ReadonlyArray<string>,
    timeoutMs: number,
  ) => Effect.Effect<CaptureOutcome>;
  readonly which: (name: string) => string;
}

/**
 * The longest wait for a `<tool> --version` answer. A cold rust-analyzer start
 * once took 20 s on a macOS runner (#114), so the limit leaves room for slow
 * first starts.
 */
export const VERSION_PROBE_LIMIT_MS = 60_000;

/** How a spec finds its tool, for the host of `platform`. */
type Resolver = (
  exec: ProbeExecutor,
  platform: NodeJS.Platform,
) => Effect.Effect<ProbeResult, ProcessStopFailed>;

/** How a spec reads its version, for the host of `platform`. */
type VersionReader = (
  exec: ProbeExecutor,
  platform: NodeJS.Platform,
) => Effect.Effect<string, ProcessStopFailed>;

export interface DependencySpec {
  readonly id: ToolId;
  readonly versionArgs: ReadonlyArray<string>;
  /** Platform-correct one-line install command (param injectable for tests). */
  readonly installHint: (platform?: NodeJS.Platform) => string;
  readonly resolve?: Resolver;
  /**
   * Reads the version in a different way than `<id> <versionArgs>`, for the host of `platform`.
   * This reader has no time limit.
   */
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
  versionArgs: ["--version"],
  installHint,
  resolve: options.resolve,
  version: options.version,
});

/** One shell word. Double quotes keep a `$tmp` or `$env:TEMP` reference live in sh and PowerShell. */
function shellWord(word: string): string {
  return /^[\w./:=@+-]+$/.test(word) ? word : `"${word}"`;
}

function commandLine({ command, args }: Invocation): string {
  return [command, ...args].map(shellWord).join(" ");
}

/**
 * The pinned installer that `bun.ts runBunBootstrap` runs, as one
 * download-then-run command line. The script is saved before it runs, so a
 * truncated download never runs as a partial script.
 */
function bunInstallHint(pf: NodeJS.Platform = rawPlatform()): string {
  const host = hostOs(platformName(pf));
  const pin = field("bun", "verified");
  if (host.id === "windows") {
    const { download, run } = host.bunInstaller(pin, "$env:TEMP");
    // Windows PowerShell 5.1 resolves a bare `curl` to its Invoke-WebRequest alias.
    const downloadLine = commandLine({ ...download, command: `${download.command}.exe` });
    return `${downloadLine}; if ($LASTEXITCODE -eq 0) { ${commandLine(run)} }`;
  }
  const { download, run } = host.bunInstaller(pin, "$tmp");
  return `tmp=$(mktemp -d) && ${commandLine(download)} && ${commandLine(run)}`;
}

const MISSING: ProbeResult = { state: "missing" };

const whichOf = (exec: ProbeExecutor, name: string) => Effect.sync(() => exec.which(name));

// Presence is the injected executor's verdict; `which` only resolves WHERE the
// tool is, which on Windows is the `.cmd`/`.exe` candidate rather than the name.
const pathProbe =
  (id: string) =>
  (exec: ProbeExecutor): Effect.Effect<ProbeResult> =>
    Effect.gen(function* () {
      if (!(yield* Effect.sync(() => exec.commandExists(id)))) return MISSING;
      const path = yield* whichOf(exec, id);
      const found: ProbeResult = path === "" ? { state: "present" } : { state: "present", path };
      return found;
    });

interface FoundBun {
  readonly command: string;
  readonly path: string;
}

/**
 * Bun on PATH, else the first folder of the host's Bun search (`HostOs.bunSearch`), the list that
 * the launchers and installers search. Callers run the resolved path outside the sync working
 * directory, so a relative `which` hit (relative PATH entry, relative BUN_INSTALL) would break
 * there.
 */
const findBun = (exec: ProbeExecutor, host: HostOs): Effect.Effect<FoundBun | undefined> =>
  Effect.gen(function* () {
    const onPath = yield* whichOf(exec, "bun");
    if (onPath !== "" && isAbsolute(onPath)) {
      return { command: "bun", path: onPath };
    }
    const home = yield* Effect.sync(() => engineHome());
    const bunInstall = process.env["BUN_INSTALL"];
    const bunRoot = bunInstall !== undefined && bunInstall !== "" ? bunInstall : p(home, ".bun");
    for (const entry of host.bunSearch) {
      const found = yield* whichOf(
        exec,
        p(entry.base === "bunRoot" ? bunRoot : home, ...entry.rest),
      );
      if (found !== "" && isAbsolute(found)) return { command: found, path: found };
    }
    return undefined;
  });

const resolveBun: Resolver = (exec, platform) =>
  findBun(exec, hostOs(platformName(platform))).pipe(
    Effect.map((bun): ProbeResult =>
      bun === undefined ? MISSING : { state: "present", path: bun.path },
    ),
  );

/** The executor whose version reads run through `hostProcess`. */
export const hostProbeExecutor = (hostProcess: HostProcess["Service"]): ProbeExecutor => ({
  commandExists,
  capture: (cmd, args) => capture(cmd, args).pipe(Effect.provideService(HostProcess, hostProcess)),
  captureWithin: (cmd, args, timeoutMs) =>
    captureWithin(cmd, args, timeoutMs).pipe(Effect.provideService(HostProcess, hostProcess)),
  which,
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
      version: (exec) =>
        exec
          .capture("omp", ["--version"])
          .pipe(Effect.map((out) => out.trim().replace(/^omp[/v]/, ""))),
    },
  ),
  bun: spec("bun", bunInstallHint, {
    resolve: resolveBun,
    version: (exec, platform) =>
      findBun(exec, hostOs(platformName(platform))).pipe(
        Effect.flatMap((bun) =>
          bun === undefined ? Effect.succeed("") : exec.capture(bun.command, ["--version"]),
        ),
      ),
  }),
};

export const resolveDependency = Effect.fn("resolveDependency")(function* (
  specification: DependencySpec,
  exec: ProbeExecutor,
  platform: NodeJS.Platform = rawPlatform(),
) {
  return yield* (specification.resolve ?? pathProbe(specification.id))(exec, platform);
});

/**
 * Reads the version with `<id> <versionArgs>` under `VERSION_PROBE_LIMIT_MS`,
 * or with the spec's own `version` reader. An absent tool, a failed probe,
 * and a probe that does not answer in time read as no version (""). An
 * executor without `captureWithin` reads without a limit.
 */
export const resolveVersion = Effect.fn("resolveVersion")(function* (
  specification: DependencySpec,
  exec: ProbeExecutor,
  platform: NodeJS.Platform = rawPlatform(),
) {
  if ((yield* resolveDependency(specification, exec, platform)).state !== "present") return "";
  if (specification.version !== undefined) return yield* specification.version(exec, platform);
  if (exec.captureWithin === undefined) {
    return yield* exec.capture(specification.id, specification.versionArgs);
  }
  const outcome = yield* exec.captureWithin(
    specification.id,
    specification.versionArgs,
    VERSION_PROBE_LIMIT_MS,
  );
  return outcome.kind === "output" ? outcome.stdout : "";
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
