import { resolve } from "node:path";
import { Effect } from "effect";

import { pathExists } from "./fileText";

const DEFAULT_CONFIG_DIR_NAME = ".omp";

const slashJoin = (...parts: Array<string>): string => parts.join("/");

const APP_NAME = "omp";

const PROFILE_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

const WINDOWS_RESERVED_BASENAME_RE = /^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:\..*)?$/i;

export interface OmpPaths {
  readonly profile: string | undefined;

  readonly configRoot: string;

  readonly agentDir: string;

  readonly dataRoot: string;
}

export const OMP_PATH_ENV_KEYS = [
  "PI_CODING_AGENT_DIR",
  "OMP_PROFILE",
  "PI_PROFILE",
  "PI_CONFIG_DIR",
  "XDG_DATA_HOME",
] as const;

type OmpPathEnv = Readonly<Record<string, string | undefined>>;

const ompPathVariable = (
  env: OmpPathEnv,
  key: (typeof OMP_PATH_ENV_KEYS)[number],
): string | undefined => env[key];

export interface OmpPathInputs {
  readonly home: string;
  readonly env: OmpPathEnv;
  readonly platform: NodeJS.Platform;
}

function normalizeProfile(value: string | undefined): string | undefined {
  const name = value?.trim();
  if (name === undefined || name === "" || name === "default") return undefined;
  if (name === "." || name === ".." || name.endsWith(".")) return undefined;
  if (!PROFILE_NAME_RE.test(name) || WINDOWS_RESERVED_BASENAME_RE.test(name)) return undefined;
  return name;
}

export const ompPaths = Effect.fn("ompPaths")(function* ({ home, env, platform }: OmpPathInputs) {
  const profile = normalizeProfile(
    ompPathVariable(env, "OMP_PROFILE") ?? ompPathVariable(env, "PI_PROFILE"),
  );

  const configDirName = ompPathVariable(env, "PI_CONFIG_DIR");
  const baseRoot = slashJoin(
    home,
    configDirName !== undefined && configDirName !== "" ? configDirName : DEFAULT_CONFIG_DIR_NAME,
  );
  const configRoot = profile === undefined ? baseRoot : slashJoin(baseRoot, "profiles", profile);

  const agentOverride = ompPathVariable(env, "PI_CODING_AGENT_DIR");
  const defaultAgentDir = slashJoin(configRoot, "agent");
  const legacyProfile = normalizeProfile(ompPathVariable(env, "PI_PROFILE"));
  const overrideIgnored =
    profile === undefined &&
    legacyProfile !== undefined &&
    agentOverride === slashJoin(baseRoot, "profiles", legacyProfile, "agent");
  const resolvedOverride =
    profile === undefined && !overrideIgnored && agentOverride !== undefined && agentOverride !== ""
      ? resolve(agentOverride)
      : undefined;

  const agentDir =
    resolvedOverride === undefined || resolvedOverride === resolve(defaultAgentDir)
      ? defaultAgentDir
      : resolvedOverride;
  const candidate = xdgDataCandidate(env, platform, profile, agentDir === defaultAgentDir);

  const paths: OmpPaths = {
    profile,
    configRoot,
    agentDir,

    dataRoot: candidate !== undefined && (yield* pathExists(candidate)) ? candidate : configRoot,
  };
  return paths;
});

function xdgDataCandidate(
  env: OmpPathEnv,
  platform: NodeJS.Platform,
  profile: string | undefined,
  agentDirIsDefault: boolean,
): string | undefined {
  if (!agentDirIsDefault) return undefined;
  if (platform !== "linux" && platform !== "darwin") return undefined;

  const dataHome = ompPathVariable(env, "XDG_DATA_HOME");
  if (dataHome === undefined || dataHome === "") return undefined;

  const appRoot = slashJoin(dataHome, APP_NAME);
  return profile === undefined ? appRoot : slashJoin(appRoot, "profiles", profile);
}
