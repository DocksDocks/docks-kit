/**
 * The dispatcher of `docks-kit tests guard <path>...`: it collects the Vitest and Bun test files of each operand,
 * scans each one (`scan.ts`), and prints each finding and a summary. Each operand is used as written, and the walk
 * never follows a symbolic link. A refused input prints one `docks-kit tests guard: <message>` line to stderr, nothing
 * to stdout, and returns 2. Paths and error details are printed with control characters and line separators escaped.
 */
import { resolve, win32 } from "node:path";

import { Effect, Schema } from "effect";

import { TestFiles, type TestEntryType } from "./files";
import { isScriptPath, isTestFileName, scanTestSource } from "./scan";

const USAGE = "usage: docks-kit tests guard <path>...";
const MESSAGE_PREFIX = "docks-kit tests guard: ";
const UNSUPPORTED_FORM = "unsupported test API";
const SKIPPED_FOLDERS: ReadonlySet<string> = new Set(["node_modules", ".git"]);

/** An input that the guard refuses: an empty, linked, unreadable, or unparsable path, or no test file. */
export class TestGuardRefusal extends Schema.TaggedError<
  TestGuardRefusal,
  { readonly brand: unique symbol }
>()("TestGuardRefusal", { message: Schema.String }) {}

/** A path as the output shows it: on Windows with `/` for each `\`, elsewhere as written. */
export const displayPath = (path: string, platform: NodeJS.Platform): string =>
  platform === "win32" ? path.replaceAll("\\", "/") : path;

/** A code point that would move the cursor or start a new line: C0 and C1 controls, DEL, and line separators. */
const isControl = (code: number): boolean =>
  code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029;

/** Text for one output line: each control character or line separator as `\uXXXX`, other text as it is. */
export function escapeText(text: string): string {
  let escaped = "";
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0;
    escaped += isControl(code) ? `\\u${code.toString(16).padStart(4, "0")}` : character;
  }
  return escaped;
}

const show = (path: string): string => escapeText(displayPath(path, process.platform));

const isWindows = (): boolean => process.platform === "win32";

const isSeparator = (character: string | undefined): boolean =>
  character === "/" || (isWindows() && character === "\\");

/** A namespaced UNC share root, `\\?\UNC\server\share\`: `win32.parse` ends its root after `UNC\`. */
const NAMESPACED_UNC_ROOT = /^[\\/]{2}[?.][\\/]UNC[\\/][^\\/]+[\\/][^\\/]+(?:[\\/]|$)/i;

/**
 * The length of the leading root of a path: `/`, or on Windows a drive (`D:`, `D:\`), a UNC share root, or a
 * namespaced UNC share root.
 */
const rootLength = (path: string): number => {
  if (!isWindows()) return (/^\/*/.exec(path)?.[0] ?? "").length;
  return NAMESPACED_UNC_ROOT.exec(path)?.[0].length ?? win32.parse(path).root.length;
};

/** Each prefix of `path` that ends before a separator after the root: each one must be a folder. */
function folderPrefixes(path: string): ReadonlyArray<string> {
  const prefixes: Array<string> = [];
  for (let index = rootLength(path); index < path.length; index += 1) {
    if (isSeparator(path[index])) prefixes.push(path.slice(0, index));
  }
  return prefixes;
}

/** The folder operand without its trailing separators and `/.` parts, never shorter than its root. */
function folderBase(path: string): string {
  const root = rootLength(path);
  let base = path;
  for (;;) {
    if (base.length > root && isSeparator(base.at(-1))) base = base.slice(0, -1);
    else if (base.length > root + 1 && base.endsWith(".") && isSeparator(base.at(-2))) {
      base = base.slice(0, -1);
    } else return base;
  }
}

/**
 * A child path with the platform separator (`\` on Windows, which a verbatim `\\?\` path needs; the output turns it
 * into `/`). A root or a Windows drive-relative `D:` takes the name with no separator, as the system does.
 */
const joinPath = (folder: string, name: string): string =>
  isSeparator(folder.at(-1)) || (isWindows() && /^[A-Za-z]:$/.test(folder))
    ? `${folder}${name}`
    : `${folder}${isWindows() ? "\\" : "/"}${name}`;

/** Whether the folder that `base` resolves to is a `__tests__` folder or lies in one. */
const resolvesUnderTests = (base: string): boolean =>
  resolve(base)
    .split(isWindows() ? /[\\/]/ : "/")
    .includes("__tests__");

const refuse = (message: string) => Effect.fail(new TestGuardRefusal({ message }));

const cannotRead =
  (path: string) => (error: { readonly code?: string; readonly message: string }) =>
    refuse(`cannot read ${show(path)}: ${escapeText(error.code ?? error.message)}`);

/** The type of `path`, refused when it cannot be read. */
const entryType = (path: string): Effect.Effect<TestEntryType, TestGuardRefusal, TestFiles> =>
  TestFiles.use((files) => files.entryType(path)).pipe(
    Effect.catchTag("FileError", cannotRead(path)),
  );

/** Refuse an operand that names no file or folder through folders alone; give its type. */
const checkOperand = Effect.fnUntraced(function* (operand: string) {
  if (operand === "") return yield* refuse("an empty operand names no path");
  for (const prefix of folderPrefixes(operand)) {
    const type = yield* entryType(prefix);
    if (type === "link") {
      return yield* refuse(`${show(prefix)} is a symbolic link; name a path without links`);
    }
    if (type !== "folder") return yield* refuse(`${show(prefix)} is not a folder`);
  }
  const type = yield* entryType(operand);
  switch (type) {
    case "missing":
      return yield* refuse(`cannot read ${show(operand)}: ENOENT`);
    case "link":
      return yield* refuse(`${show(operand)} is a symbolic link; name a path without links`);
    case "other":
      return yield* refuse(`${show(operand)} is not a regular file or folder`);
    case "file":
      if (!isScriptPath(operand)) {
        return yield* refuse(`${show(operand)} is not a JavaScript or TypeScript file`);
      }
      return type;
    case "folder":
      return type;
  }
});

/**
 * Add the test files under `folder` to `found`, in code-unit order, without `node_modules`, `.git`, links, or other
 * entries.
 */
const walkFolder: (
  folder: string,
  underTests: boolean,
  found: Array<string>,
) => Effect.Effect<void, TestGuardRefusal, TestFiles> = Effect.fnUntraced(function* (
  folder: string,
  underTests: boolean,
  found: Array<string>,
) {
  const files = yield* TestFiles;
  const entries = yield* files
    .readFolder(folder)
    .pipe(Effect.catchTag("FileError", cannotRead(folder)));
  const sorted = [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of sorted) {
    if (SKIPPED_FOLDERS.has(entry.name)) continue;
    const path = joinPath(folder, entry.name);
    if (entry.type === "folder") {
      yield* walkFolder(path, underTests || entry.name === "__tests__", found);
    } else if (
      entry.type === "file" &&
      (isTestFileName(entry.name) || (underTests && isScriptPath(entry.name)))
    ) {
      found.push(path);
    }
  }
});

/**
 * The test files that the operands name, in operand and walk order. Every operand is checked before any folder is
 * read. A folder holds a test file by its name, or by its script extension under a `__tests__` folder, which the
 * resolved folder decides.
 */
export const collectTestFiles = Effect.fn("testGuard.collect")(function* (
  operands: ReadonlyArray<string>,
) {
  const types: Array<"file" | "folder"> = [];
  for (const operand of operands) types.push(yield* checkOperand(operand));
  const paths: Array<string> = [];
  for (const [index, operand] of operands.entries()) {
    if (types[index] === "file") {
      paths.push(operand);
      continue;
    }
    const base = folderBase(operand);
    yield* walkFolder(base, resolvesUnderTests(base), paths);
  }
  return paths;
});

/** `guard <path>...`: one line per finding, then the summary; the exit status of the findings. */
const guard = Effect.fnUntraced(function* (operands: ReadonlyArray<string>) {
  const paths = yield* collectTestFiles(operands);
  if (paths.length === 0) {
    return yield* refuse(`found no test file in ${operands.map(show).join(" ")}`);
  }
  const files = yield* TestFiles;
  const lines: Array<string> = [];
  let unsupported = false;
  for (const path of paths) {
    const text = yield* files.readFile(path).pipe(Effect.catchTag("FileError", cannotRead(path)));
    const result = scanTestSource(text, path);
    if ("unparsable" in result) {
      const { line, column, message } = result.unparsable;
      return yield* refuse(
        `cannot parse ${show(path)} at ${line}:${column}: ${escapeText(message)}`,
      );
    }
    for (const finding of result.findings) {
      lines.push(`${show(path)}:${finding.line}:${finding.column}: ${finding.form}`);
      if (finding.form.startsWith(UNSUPPORTED_FORM)) unsupported = true;
    }
  }
  const findings = lines.length;
  lines.push(`tests guard: checked ${paths.length} test file(s), ${findings} finding(s)`);
  yield* Effect.sync(() => {
    process.stdout.write(`${lines.join("\n")}\n`);
  });
  if (unsupported) return 2;
  return findings > 0 ? 1 : 0;
});

const writeStderr = (text: string): Effect.Effect<number> =>
  Effect.sync(() => {
    process.stderr.write(text);
  }).pipe(Effect.as(2));

/** Run `docks-kit tests <args>` and return its exit status. */
export const runTests = Effect.fn("testGuard.run")(function* (args: ReadonlyArray<string>) {
  const [command, ...operands] = args;
  if (command !== "guard" || operands.length === 0) return yield* writeStderr(`${USAGE}\n`);
  return yield* guard(operands).pipe(
    Effect.catchTag("TestGuardRefusal", (error) =>
      writeStderr(`${MESSAGE_PREFIX}${error.message}\n`),
    ),
  );
});
