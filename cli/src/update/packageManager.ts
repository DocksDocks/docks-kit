import { Effect } from "effect";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { rawPlatform, type HostOs } from "../runtime/os";

export const joinSlash = (...parts: ReadonlyArray<string>): string => parts.join("/");

type PackageBinEntry =
  | { readonly ok: true; readonly entry: string }
  | { readonly ok: false; readonly diagnostic: string };

const readPackageManifest = (manifestPath: string): unknown => {
  try {
    return JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch {
    return undefined;
  }
};

export const packageBinEntry = (home: string): PackageBinEntry => {
  const manifestPath = join(home, "package.json");
  const doc = readPackageManifest(manifestPath);
  const bin = doc !== null && typeof doc === "object" && "bin" in doc ? doc.bin : undefined;
  const named =
    typeof bin === "string"
      ? bin
      : bin !== null && typeof bin === "object" && "docks-kit" in bin
        ? bin["docks-kit"]
        : undefined;
  if (typeof named !== "string" || named === "") {
    return {
      ok: false,
      diagnostic: `global package update completed, but ${manifestPath} names no docks-kit bin`,
    };
  }
  const entry = join(home, named);
  return existsSync(entry)
    ? { ok: true, entry }
    : {
        ok: false,
        diagnostic: `global package update completed, but the docks-kit bin ${entry} named by ${manifestPath} does not exist`,
      };
};

export const readPackageVersion = (home: string): string => {
  const doc = readPackageManifest(joinSlash(home, "package.json"));
  if (doc === null || typeof doc !== "object" || !("version" in doc)) return "";
  return typeof doc.version === "string" ? doc.version : "";
};

export type PackageManager = "bun" | "npm";

export interface PackageRootCapture {
  readonly status: number | null;
  readonly stdout: string;
  readonly error?: Error;
}

type CapturePackageRoot<E, R> = (
  command: string,
  args: ReadonlyArray<string>,
) => Effect.Effect<PackageRootCapture, E, R>;

const isWindowsHost = (host?: HostOs): boolean =>
  host !== undefined ? host.id === "windows" : rawPlatform() === "win32";

const hostPathKey = (value: string, host?: HostOs): string =>
  isWindowsHost(host)
    ? value.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase()
    : value.replace(/\/+$/, "");

export const samePackageHome = (a: string, b: string, host?: HostOs): boolean =>
  hostPathKey(a, host) === hostPathKey(b, host);

export const packageManagerForHome = (
  home: string,
  environment: NodeJS.ProcessEnv = process.env,
  host?: HostOs,
): PackageManager => {
  const normalizedHome = hostPathKey(home, host);
  const underEnvironmentRoot = (name: "BUN_INSTALL_GLOBAL_DIR" | "BUN_INSTALL"): boolean => {
    const root = environment[name]?.trim();
    if (root === undefined || root === "") return false;
    const normalizedRoot = hostPathKey(root, host) || "/";
    const prefix = normalizedRoot.endsWith("/") ? normalizedRoot : `${normalizedRoot}/`;
    return normalizedHome === normalizedRoot || normalizedHome.startsWith(prefix);
  };
  return normalizedHome.includes("/.bun/") ||
    underEnvironmentRoot("BUN_INSTALL_GLOBAL_DIR") ||
    underEnvironmentRoot("BUN_INSTALL")
    ? "bun"
    : "npm";
};

export type GlobalPackageHome =
  | { readonly ok: true; readonly home: string }
  | { readonly ok: false; readonly diagnostic: string };

export const resolveGlobalPackageHome = Effect.fnUntraced(function* <E, R>(
  manager: PackageManager,
  capture: CapturePackageRoot<E, R>,
): Effect.fn.Return<GlobalPackageHome, E, R> {
  const commandArgs = manager === "bun" ? ["pm", "-g", "ls"] : ["root", "-g"];
  const result = yield* capture(manager, commandArgs);
  if (result.error !== undefined || result.status !== 0) {
    const detail =
      result.error !== undefined
        ? result.error.message
        : `exit ${result.status ?? "without status"}`;
    return {
      ok: false,
      diagnostic: `${manager} ${commandArgs.join(" ")} failed: ${detail}`,
    };
  }

  if (manager === "npm") {
    const root = result.stdout.trim();
    return root === ""
      ? { ok: false, diagnostic: "npm root -g failed: empty output" }
      : { ok: true, home: joinSlash(root, "docks-kit") };
  }

  const globalHeader = result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => / node_modules(?: \(.*\))?$/.test(line));
  const globalDir =
    globalHeader === undefined
      ? undefined
      : /^(.*) node_modules(?: \(.*\))?$/.exec(globalHeader)?.[1];
  return globalDir === undefined || globalDir === ""
    ? { ok: false, diagnostic: "bun pm -g ls did not report its global package root" }
    : { ok: true, home: joinSlash(globalDir, "node_modules", "docks-kit") };
});

export const packageUpdateResult = (
  before: string,
  after: string,
  samePackageRoot = true,
): { alreadyCurrent: boolean; message: string } => {
  if (before === "" || after === "") return { alreadyCurrent: false, message: "" };
  if (!samePackageRoot) {
    return {
      alreadyCurrent: false,
      message: `Installed ${after} in the selected global package root.`,
    };
  }
  if (before === after) {
    return { alreadyCurrent: true, message: `Already at the latest version (${after}).` };
  }
  return { alreadyCurrent: false, message: `Updated ${before} -> ${after}.` };
};
