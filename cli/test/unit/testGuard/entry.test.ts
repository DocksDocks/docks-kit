import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Effect, Layer } from "effect";
import { afterEach, expect, it } from "vitest";

import { runCli } from "../../lib/cliEntry";
import { TESTS_USAGE } from "../../lib/testGuard/entry";

const IMPORT = 'import { expect, it } from "vitest";';
const roots: Array<string> = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A fixture folder that holds `files`, each path relative to it with `/`, and the empty `folders`. */
function fixture(
  files: Readonly<Record<string, string>>,
  folders: ReadonlyArray<string> = [],
): string {
  const root = mkdtempSync(join(tmpdir(), "docks-tests-guard-"));
  roots.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  for (const folder of folders) mkdirSync(join(root, folder), { recursive: true });
  return root;
}

/** Run `docks-kit tests <words>` in `cwd`. */
const guardIn = (cwd: string, words: ReadonlyArray<string>) =>
  runCli(["tests", ...words], { cwd, env: process.env });

it("guard prints each finding with its path, line, column, and form, then the summary, and exits 1", () => {
  const cwd = fixture({
    "t/a.test.ts": [IMPORT, 'it.only("a", f);', "  expect(1).toBe(1);", ""].join("\n"),
    "t/b.spec.mjs": [IMPORT, 'it("a", () => expect(Math.max(1, 2)).toBe(2));', ""].join("\n"),
    "t/__tests__/c.js": [IMPORT, 'it.skip("a", f);', ""].join("\n"),
    "t/d_test.ts": [IMPORT, 'it.only("a", f);', ""].join("\n"),
    "t/node_modules/x.test.ts": [IMPORT, 'it.only("a", f);', ""].join("\n"),
    "t/notes.ts": [IMPORT, 'it.only("a", f);', ""].join("\n"),
  });
  expect(guardIn(cwd, ["guard", "t/"])).toEqual({
    status: 1,
    stdout: [
      "t/__tests__/c.js:2:1: unconditional skip",
      "t/a.test.ts:2:1: focus mark",
      "t/a.test.ts:3:3: literal-only assertion",
      "t/d_test.ts:2:1: focus mark",
      "tests guard: checked 4 test file(s), 4 finding(s)",
      "",
    ].join("\n"),
    stderr: "",
  });
});

it("guard of test files with no refused form prints the summary and exits 0", () => {
  const cwd = fixture({
    "t/b.spec.mjs": [IMPORT, 'it("a", () => expect(Math.max(1, 2)).toBe(2));', ""].join("\n"),
  });
  expect(guardIn(cwd, ["guard", "t/b.spec.mjs"])).toEqual({
    status: 0,
    stdout: "tests guard: checked 1 test file(s), 0 finding(s)\n",
    stderr: "",
  });
});

it("guard prints the usage line and exits 2 for each malformed command", () => {
  const cwd = fixture({ "t/a.test.ts": `${IMPORT}\n` });
  const malformed: ReadonlyArray<ReadonlyArray<string>> = [[], ["guard"], ["check", "t"]];
  expect(malformed.map((words) => guardIn(cwd, words))).toEqual(
    malformed.map(() => ({ status: 2, stdout: "", stderr: `${TESTS_USAGE}\n` })),
  );
});

it("guard refuses each unreadable, unparsable, unsupported, or empty input with exit 2", () => {
  const cwd = fixture({ "bad.test.ts": '"open\n', "notes.md": "# Notes\n" }, ["empty"]);
  // A real link, so the refusal rests on what the file system reports; Windows needs a privilege to create one.
  const linked = process.platform !== "win32";
  if (linked) symlinkSync("empty", join(cwd, "ln"));
  const table: ReadonlyArray<readonly [string, string]> = [
    ["empty", "found no test file in empty"],
    ["missing", "cannot read missing: ENOENT"],
    ["bad.test.ts", "cannot parse bad.test.ts at 1:1: Unterminated string constant."],
    ["notes.md", "notes.md is not a JavaScript or TypeScript file"],
    ...(linked ? ([["ln/", "ln is a symbolic link; name a path without links"]] as const) : []),
  ];
  expect(table.map(([operand]) => guardIn(cwd, ["guard", operand]))).toEqual(
    table.map(([, message]) => ({
      status: 2,
      stdout: "",
      stderr: `docks-kit tests guard: ${message}\n`,
    })),
  );
});

it("the walk keeps each operand as written and refuses an empty, linked, or file-before-slash path", async () => {
  // Loaded inside the test, so that a module that fails to load fails this test alone; the CLI tests of this file
  // spawn the CLI and still report each of their results.
  const { TestFiles } = await import("../../../src/testGuard/files");
  const { collectTestFiles, displayPath } = await import("../../../src/testGuard/commands");
  type EntryType = "file" | "folder" | "link" | "other" | "missing";
  const entries: Readonly<Record<string, EntryType>> = {
    l: "link",
    "a.test.ts": "file",
    t: "folder",
    "t/": "folder",
    "t/.": "folder",
    "t/./a.test.ts": "file",
  };
  const texts: Readonly<Record<string, string>> = {
    "t/./a.test.ts": `${IMPORT}\n`,
    "t/a.test.ts": `${IMPORT}\n`,
    "t/c.spec.mjs": `${IMPORT}\n`,
  };
  const reads: Array<string> = [];
  const layer = Layer.succeed(
    TestFiles,
    TestFiles.of({
      entryType: (path) => Effect.succeed(entries[path] ?? "missing"),
      readFolder: (folder) =>
        Effect.sync(() => {
          reads.push(folder);
          return folder === "t"
            ? [
                { name: "c.spec.mjs", type: "file" as const },
                { name: "a.test.ts", type: "file" as const },
                { name: "b.test.ts", type: "link" as const },
                { name: "sub", type: "link" as const },
              ]
            : [];
        }),
      readFile: (path) =>
        Effect.sync(() => {
          reads.push(path);
          return texts[path] ?? "";
        }),
    }),
  );
  const refusal = (operand: string) =>
    Effect.runPromise(
      collectTestFiles([operand]).pipe(
        Effect.flip,
        Effect.map((error) => error.message),
        Effect.provide(layer),
      ),
    );
  const paths = (operands: ReadonlyArray<string>) =>
    Effect.runPromise(collectTestFiles(operands).pipe(Effect.provide(layer)));

  const link = "l is a symbolic link; name a path without links";
  const notFolder = "a.test.ts is not a folder";
  const refused: ReadonlyArray<readonly [string, string]> = [
    ["l/", link],
    ["l/.", link],
    ["l/sub/a.test.ts", link],
    ["a.test.ts/", notFolder],
    ["a.test.ts/.", notFolder],
    ["", "an empty operand names no path"],
    ["bad\nname", "cannot read bad\\u000aname: ENOENT"],
    ["bad\u202ename", "cannot read bad\\u202ename: ENOENT"],
  ];
  expect(await Promise.all(refused.map(([operand]) => refusal(operand)))).toEqual(
    refused.map(([, message]) => message),
  );
  expect(reads).toEqual([]);

  expect(await paths(["t/./a.test.ts"])).toEqual(["t/./a.test.ts"]);
  // A walked child path takes the platform separator; the output shows `/` on each platform.
  const separator = process.platform === "win32" ? "\\" : "/";
  expect(await paths(["t/"])).toEqual([`t${separator}a.test.ts`, `t${separator}c.spec.mjs`]);
  expect(reads).toEqual(["t"]);

  const platforms: ReadonlyArray<readonly [NodeJS.Platform, string]> = [
    ["linux", "t\\a.test.ts"],
    ["darwin", "t\\a.test.ts"],
    ["win32", "t/a.test.ts"],
  ];
  expect(platforms.map(([platform]) => displayPath("t\\a.test.ts", platform))).toEqual(
    platforms.map(([, shown]) => shown),
  );
});

it("guard prints an unsupported test API finding and exits 2", () => {
  const cwd = fixture({ "u.test.ts": 'import test from "node:test";\n' });
  expect(guardIn(cwd, ["guard", "u.test.ts"])).toEqual({
    status: 2,
    stdout: [
      "u.test.ts:1:1: unsupported test API: node:test",
      "tests guard: checked 1 test file(s), 1 finding(s)",
      "",
    ].join("\n"),
    stderr: "",
  });
});

it("guard walks a test file whose name holds a line separator", () => {
  const cwd = fixture({ "t/a\u2028b.test.ts": [IMPORT, 'it.only("a", f);', ""].join("\n") });
  expect(guardIn(cwd, ["guard", "t/"])).toEqual({
    status: 1,
    stdout: [
      "t/a\\u2028b.test.ts:2:1: focus mark",
      "tests guard: checked 1 test file(s), 1 finding(s)",
      "",
    ].join("\n"),
    stderr: "",
  });
});

it("guard reports the findings of each operand in operand order", () => {
  const cwd = fixture({
    "t/a.test.ts": [IMPORT, 'it.only("a", f);', ""].join("\n"),
    "u/b.test.ts": [IMPORT, 'it.skip("a", f);', ""].join("\n"),
  });
  const run = (operands: ReadonlyArray<string>) => guardIn(cwd, ["guard", ...operands]);
  const result = (findings: ReadonlyArray<string>) => ({
    status: 1,
    stdout: [...findings, "tests guard: checked 2 test file(s), 2 finding(s)", ""].join("\n"),
    stderr: "",
  });
  const focus = "t/a.test.ts:2:1: focus mark";
  const skip = "u/b.test.ts:2:1: unconditional skip";
  expect([run(["t", "u"]), run(["u", "t"])]).toEqual([
    result([focus, skip]),
    result([skip, focus]),
  ]);
});

it("a folder operand of a root with a final /. walks the root", async () => {
  // Loaded inside the test, as in the walk test above, so that a module that fails to load fails this test alone.
  const { TestFiles } = await import("../../../src/testGuard/files");
  const { collectTestFiles } = await import("../../../src/testGuard/commands");
  const windows = process.platform === "win32";
  // Each operand and its root list the same entries, as on disk; the walked path must name the root.
  const cases: ReadonlyArray<readonly [string, string, string]> = [
    ["/.", "/", "/a.test.ts"],
    ...(windows ? ([["C:\\.", "C:\\", "C:\\a.test.ts"]] as const) : []),
  ];
  const folders = new Set(cases.flatMap(([operand, root]) => [operand, root]));
  const layer = Layer.succeed(
    TestFiles,
    TestFiles.of({
      entryType: (path) => Effect.succeed(folders.has(path) ? "folder" : "missing"),
      readFolder: (folder) =>
        Effect.succeed(folders.has(folder) ? [{ name: "a.test.ts", type: "file" as const }] : []),
      readFile: () => Effect.succeed(`${IMPORT}\n`),
    }),
  );
  const walked = cases.map(([operand]) =>
    Effect.runPromise(collectTestFiles([operand]).pipe(Effect.provide(layer))),
  );
  expect(await Promise.all(walked)).toEqual(cases.map(([, , path]) => [path]));
});
