/**
 * DependencyManager — one home for external-tool identity, presence probing,
 * and platform-correct install hints (Output Policy in DESIGN.md).
 *
 * Ownership split: SoT/toolchain.json + toolchain.ts keep version floors, pin
 * policy, and the doctor report, while bun.ts bunBootstrap owns the one managed
 * install; this registry owns WHICH external tools exist and the one-line
 * command that installs a missing one.
 */
import { isAbsolute } from "node:path";

import { capture, captureWithin, commandExists, p, which, type CaptureOutcome } from "./exec";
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
  readonly capture: (cmd: string, args: ReadonlyArray<string>) => Promise<string>;
  /** `capture` with a time limit. Without it, a version probe has no limit. */
  readonly captureWithin?: (
    cmd: string,
    args: ReadonlyArray<string>,
    timeoutMs: number,
  ) => Promise<CaptureOutcome>;
  readonly which: (name: string) => string;
}

/** The version text ("" when the tool is absent or prints none), or no answer in time. */
export type VersionReading =
  | { readonly kind: "version"; readonly value: string }
  | { readonly kind: "timed-out" };

/**
 * The longest wait for a `<tool> --version` answer. A cold rust-analyzer start
 * once took 20 s on a macOS runner (#114), so the limit leaves room for slow
 * first starts.
 */
export const VERSION_PROBE_LIMIT_MS = 60_000;

export interface DependencySpec {
  readonly id: ToolId;
  readonly versionArgs: ReadonlyArray<string>;
  /** Platform-correct one-line install command (param injectable for tests). */
  readonly installHint: (platform?: NodeJS.Platform) => string;
  readonly resolve?: (exec: ProbeExecutor, platform: NodeJS.Platform) => ProbeResult;
  /**
   * Reads the version in a different way than `<id> <versionArgs>`, for the host of `platform`.
   * This reader has no time limit.
   */
  readonly version?: (exec: ProbeExecutor, platform: NodeJS.Platform) => Promise<string>;
}

interface SpecOptions {
  readonly resolve?: (exec: ProbeExecutor, platform: NodeJS.Platform) => ProbeResult;
  readonly version?: (exec: ProbeExecutor, platform: NodeJS.Platform) => Promise<string>;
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

// Presence is the injected executor's verdict; `which` only resolves WHERE the
// tool is, which on Windows is the `.cmd`/`.exe` candidate rather than the name.
const pathProbe =
  (id: string): ((exec: ProbeExecutor) => ProbeResult) =>
  (exec) => {
    if (!exec.commandExists(id)) return { state: "missing" };
    const path = exec.which(id);
    return path === "" ? { state: "present" } : { state: "present", path };
  };

/**
 * Bun on PATH, else the first folder of the host's Bun search (`HostOs.bunSearch`), the list that
 * the launchers and installers search. Callers run the resolved path outside the sync working
 * directory, so a relative `which` hit (relative PATH entry, relative BUN_INSTALL) would break
 * there.
 */
const findBun = (
  exec: ProbeExecutor,
  host: HostOs,
): { command: string; path: string } | undefined => {
  const onPath = exec.which("bun");
  if (onPath !== "" && isAbsolute(onPath)) {
    return { command: "bun", path: onPath };
  }
  const home = engineHome();
  const bunInstall = process.env["BUN_INSTALL"];
  const bunRoot = bunInstall !== undefined && bunInstall !== "" ? bunInstall : p(home, ".bun");
  for (const entry of host.bunSearch) {
    const found = exec.which(p(entry.base === "bunRoot" ? bunRoot : home, ...entry.rest));
    if (found !== "" && isAbsolute(found)) return { command: found, path: found };
  }
  return undefined;
};

const resolveBun = (exec: ProbeExecutor, platform: NodeJS.Platform): ProbeResult => {
  const bun = findBun(exec, hostOs(platformName(platform)));
  return bun === undefined ? { state: "missing" } : { state: "present", path: bun.path };
};

export const defaultProbeExecutor: ProbeExecutor = { commandExists, capture, captureWithin, which };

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
      version: async (exec) =>
        (await exec.capture("omp", ["--version"])).trim().replace(/^omp[/v]/, ""),
    },
  ),
  bun: spec("bun", bunInstallHint, {
    resolve: resolveBun,
    version: async (exec, platform) => {
      const bun = findBun(exec, hostOs(platformName(platform)));
      if (bun === undefined) return "";
      return await exec.capture(bun.command, ["--version"]);
    },
  }),
};

export function resolveDependency(
  specification: DependencySpec,
  exec: ProbeExecutor,
  platform: NodeJS.Platform = rawPlatform(),
): ProbeResult {
  return (specification.resolve ?? pathProbe(specification.id))(exec, platform);
}

/**
 * Reads the version with `<id> <versionArgs>` under `VERSION_PROBE_LIMIT_MS`,
 * or with the spec's own `version` reader. An executor without
 * `captureWithin` reads without a limit and never reports `timed-out`.
 */
export async function resolveVersionReading(
  specification: DependencySpec,
  exec: ProbeExecutor,
  platform: NodeJS.Platform = rawPlatform(),
): Promise<VersionReading> {
  if (resolveDependency(specification, exec, platform).state !== "present") {
    return { kind: "version", value: "" };
  }
  if (specification.version !== undefined) {
    return { kind: "version", value: await specification.version(exec, platform) };
  }
  if (exec.captureWithin === undefined) {
    return {
      kind: "version",
      value: await exec.capture(specification.id, specification.versionArgs),
    };
  }
  const outcome = await exec.captureWithin(
    specification.id,
    specification.versionArgs,
    VERSION_PROBE_LIMIT_MS,
  );
  if (outcome.kind === "timed-out") return outcome;
  return { kind: "version", value: outcome.kind === "output" ? outcome.stdout : "" };
}

/** `resolveVersionReading` as text: a probe that timed out reads as no version. */
export async function resolveVersion(
  specification: DependencySpec,
  exec: ProbeExecutor,
  platform: NodeJS.Platform = rawPlatform(),
): Promise<string> {
  const reading = await resolveVersionReading(specification, exec, platform);
  return reading.kind === "version" ? reading.value : "";
}

export async function resolvePath(
  specification: DependencySpec,
  exec: ProbeExecutor,
  platform: NodeJS.Platform = rawPlatform(),
): Promise<string> {
  const result = resolveDependency(specification, exec, platform);
  return result.state === "present" ? (result.path ?? exec.which(specification.id)) : "";
}
