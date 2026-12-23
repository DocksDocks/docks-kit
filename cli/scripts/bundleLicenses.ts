import { readdirSync, readFileSync } from "node:fs";
import { join, posix, win32 } from "node:path";

const LICENSE_FILES: ReadonlyArray<string> = [
  "LICENSE",
  "LICENSE.md",
  "LICENSE.txt",
  "LICENCE",
  "LICENCE.md",
  "LICENCE.txt",
  "COPYING",
  "COPYING.md",
  "COPYING.txt",
];
const LICENSE_RANK = new Map(LICENSE_FILES.map((file, index) => [file.toLowerCase(), index]));
const NODE_MODULES = "node_modules";
const SCOPE_PREFIX = "@";
const WINDOWS_DRIVE = /^[A-Za-z]:$/;

export class MissingLicenseError extends Error {
  override readonly name = "MissingLicenseError";
  constructor(
    readonly packageName: string,
    readonly packageDir: string,
    readonly output: string,
  ) {
    super(
      `package ${packageName} adds code to ${output} but has none of ${LICENSE_FILES.join(", ")} in ${packageDir}`,
    );
  }
}

export interface LicenseSection {
  readonly source: string;
  readonly text: string;
}

export interface ContributingPackage {
  readonly name: string;
  readonly dir: string;
}

export function packageOfInput(
  input: string,
  cwd: string,
  platform: NodeJS.Platform = process.platform,
): ContributingPackage | undefined {
  const all = input.replaceAll("\\", "/").split("/");
  let driveAt = platform === "win32" ? all.length - 1 : -1;
  while (driveAt >= 0 && !WINDOWS_DRIVE.test(all[driveAt] ?? "")) driveAt -= 1;
  const parts = driveAt < 0 ? all : all.slice(driveAt);
  for (let at = parts.length - 1; at >= 0; at -= 1) {
    if (parts[at] !== NODE_MODULES) continue;
    const first = parts[at + 1] ?? "";
    const rootEnd = at + (first.startsWith(SCOPE_PREFIX) ? 3 : 2);
    const nameParts = parts.slice(at + 1, rootEnd);
    if (rootEnd >= parts.length || nameParts.some((part) => part.length === 0)) continue;
    return {
      name: nameParts.join("/"),
      dir: (platform === "win32" ? win32 : posix).resolve(cwd, parts.slice(0, rootEnd).join("/")),
    };
  }
  return undefined;
}

function isErrno(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

export function duplicatePackageProblems(
  packages: ReadonlyArray<ContributingPackage>,
): ReadonlyArray<string> {
  const dirsByName = new Map<string, Array<string>>();
  for (const { name, dir } of packages) {
    dirsByName.set(name, [...(dirsByName.get(name) ?? []), dir]);
  }
  return [...dirsByName]
    .filter(([, dirs]) => dirs.length > 1)
    .map(
      ([name, dirs]) =>
        `the bundle holds ${dirs.length} copies of ${name} (${dirs.join(", ")}): pin one version of it in package.json, so that one copy is installed`,
    );
}

export function readPackageLicense({ name, dir }: ContributingPackage, output: string): string {
  let entries: ReadonlyArray<string>;
  try {
    entries = readdirSync(dir);
  } catch (error) {
    if (isErrno(error, "ENOENT")) throw new MissingLicenseError(name, dir, output);
    throw error;
  }
  const candidates = entries
    .filter((entry) => LICENSE_RANK.has(entry.toLowerCase()))
    .sort((a, b) => {
      const rankA = LICENSE_RANK.get(a.toLowerCase()) ?? Number.MAX_SAFE_INTEGER;
      const rankB = LICENSE_RANK.get(b.toLowerCase()) ?? Number.MAX_SAFE_INTEGER;
      if (rankA !== rankB) return rankA - rankB;
      const exactA = a === LICENSE_FILES[rankA] ? 0 : 1;
      const exactB = b === LICENSE_FILES[rankB] ? 0 : 1;
      return exactA - exactB || a.localeCompare(b, "en");
    });
  for (const file of candidates) {
    try {
      return readFileSync(join(dir, file), "utf8");
    } catch (error) {
      if (isErrno(error, "ENOENT") || isErrno(error, "EISDIR")) continue;
      throw error;
    }
  }
  throw new MissingLicenseError(name, dir, output);
}
