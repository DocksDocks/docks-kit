import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { delimiter, dirname, extname, isAbsolute, join } from "node:path";

import { hostOs } from "./os";

export function windowsSearchDirectory(directory: string): string {
  return /^[A-Za-z]:$/.test(directory) ? `${directory}.` : directory;
}

function windowsPathEntries(path: string): Array<string> {
  const entries: Array<string> = [];
  let entry = "";
  let quoted = false;
  for (const char of path) {
    if (char === '"') quoted = !quoted;
    if (char === ";" && !quoted) {
      entries.push(entry);
      entry = "";
    } else {
      entry += char;
    }
  }
  entries.push(entry);
  return entries.map((value) =>
    windowsSearchDirectory(/^".*"$/.test(value) ? value.slice(1, -1) : value),
  );
}

export function resolveForSpawn(command: string): string {
  const host = hostOs();
  if (host.id !== "windows") return which(command, host.executableSuffixes);
  return windowsSearch(command, host.executableSuffixes);
}

export function hostExecutable(command: string, suffixes: ReadonlyArray<string>): string {
  if (command.includes("/") || command.includes("\\")) {
    return findExecutable(command, suffixes, () => true);
  }
  return windowsSearch(command, suffixes);
}

function windowsSearch(command: string, suffixes: ReadonlyArray<string>): string {
  const current = canonicalFolder(".");
  if (current === undefined) return "";
  const outsideCurrent = (candidate: string): boolean => {
    const folder = canonicalFolder(dirname(candidate));
    return folder !== undefined && folder !== current;
  };
  if (isAbsolute(command)) {
    return isExecutable(command, suffixes) && outsideCurrent(command) ? command : "";
  }
  return findExecutable(command, suffixes, outsideCurrent);
}

function canonicalFolder(folder: string): string | undefined {
  try {
    return realpathSync.native(folder).toLowerCase();
  } catch {
    return undefined;
  }
}

export function which(
  name: string,
  suffixes: ReadonlyArray<string> = hostOs().executableSuffixes,
): string {
  return findExecutable(name, suffixes, () => true);
}

function findExecutable(
  name: string,
  suffixes: ReadonlyArray<string>,
  accepts: (candidate: string) => boolean,
): string {
  const lowerName = name.toLowerCase();
  const hasKnownSuffix = suffixes.some(
    (suffix) => suffix !== "" && lowerName.endsWith(suffix.toLowerCase()),
  );
  const orderedSuffixes = hasKnownSuffix
    ? ["", ...suffixes.filter((suffix) => suffix !== "")]
    : suffixes;
  const runnableCandidate = (base: string): string => {
    for (const suffix of orderedSuffixes) {
      const candidate = `${base}${suffix}`;
      if (isExecutable(candidate, suffixes) && accepts(candidate)) return candidate;
    }
    return "";
  };

  const windowsRules = suffixes.some((suffix) => suffix !== "");
  if (isAbsolute(name) || name.includes("/") || (windowsRules && name.includes("\\"))) {
    return runnableCandidate(name);
  }
  const path = process.env["PATH"] ?? "";

  for (const dir of windowsRules ? windowsPathEntries(path) : path.split(delimiter)) {
    if (dir === "") continue;
    const candidate = runnableCandidate(join(dir, name));
    if (candidate !== "") return candidate;
  }
  return "";
}

export function commandExists(name: string): boolean {
  return which(name) !== "";
}

function isExecutable(
  path: string,
  suffixes: ReadonlyArray<string> = hostOs().executableSuffixes,
): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    if (suffixes.some((suffix) => suffix !== "")) {
      const lowerPath = path.toLowerCase();
      return suffixes.some((suffix) =>
        suffix === "" ? extname(path) === "" : lowerPath.endsWith(suffix.toLowerCase()),
      );
    }
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
