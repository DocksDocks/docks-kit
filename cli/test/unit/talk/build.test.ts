import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  BundleError,
  GENERATED_HEADER,
  lexCode,
  licenseBanner,
  loaderCallProblems,
} from "../../../scripts/build-talk";
import { packageOfInput, readPackageLicense } from "../../../scripts/bundleLicenses";
import { BUN_RUNTIME } from "../../lib/cliEntry";
import { REPO_DIR } from "../../lib/goldenResources";
import { BUILD_TALK_SCRIPT, runTalkBuildFunction } from "../../lib/talkBuild";
import { removeTalkTempDir, talkTempDir } from "../../lib/talk/helpers";
import {
  type SharedTalkBuild,
  ensureSharedBuildMeta,
  sharedTalkBuild,
} from "../../lib/talk/sharedBuild";

const FIXTURE_ENTRY = join(REPO_DIR, "cli", "test", "fixtures", "talk", "host-import.fixture.js");
const PI_INTERCOM_LICENSE = readFileSync(
  join(REPO_DIR, "cli", "talk", "licenses", "pi-intercom.txt"),
  "utf8",
);
const EFFECT_LICENSE = readFileSync(join(REPO_DIR, "node_modules", "effect", "LICENSE"), "utf8");
const HOST_LITERAL = 'import("@oh-my-pi/pi-tui/text/width")';

const tempDirs: Array<string> = [];

function tempDir(label: string): string {
  const dir = talkTempDir(`talk-build-${label}-`);
  tempDirs.push(dir);
  return dir;
}

function runBuild(args: ReadonlyArray<string>): SpawnSyncReturns<string> {
  return spawnSync(BUN_RUNTIME, [BUILD_TALK_SCRIPT, ...args], { cwd: REPO_DIR, encoding: "utf8" });
}

const buildOf = (entry: string, outDir: string): SpawnSyncReturns<string> =>
  runTalkBuildFunction("buildTalk", [{ entry, outDir }]);

/** A temporary project: one entry file and packages under its node_modules. A
 * package key is its folder under node_modules, such as `outer/node_modules/inner`. */
function tempProject(
  label: string,
  entry: string,
  packages: Readonly<Record<string, { readonly code: string; readonly license?: string }>>,
): string {
  const dir = tempDir(label);
  for (const [folder, { code, license }] of Object.entries(packages)) {
    const packageDir = join(dir, "node_modules", folder);
    const name = folder.split("/node_modules/").at(-1);
    mkdirSync(packageDir, { recursive: true });
    writeFileSync(
      join(packageDir, "package.json"),
      JSON.stringify({ name, version: "1.0.0", type: "module", main: "index.js" }),
    );
    writeFileSync(join(packageDir, "index.js"), code);
    if (license !== undefined) writeFileSync(join(packageDir, "LICENSE"), license);
  }
  writeFileSync(join(dir, "entry.js"), entry);
  return join(dir, "entry.js");
}

afterAll(() => {
  removeTalkTempDir(...tempDirs.splice(0));
});

describe("talk build of cli/talk/index.ts", () => {
  let built: SharedTalkBuild;
  let bundle = "";

  beforeAll(() => {
    built = sharedTalkBuild();
    if (existsSync(built.bundlePath)) bundle = readFileSync(built.bundlePath, "utf8");
  });

  it("exits 0 and gives the output path and its size", () => {
    expect(built.result.stderr).toBe("");
    expect(built.result.status).toBe(0);
    expect(JSON.parse(built.result.stdout)).toEqual({
      path: built.bundlePath,
      bytes: Buffer.byteLength(bundle),
    });
  });

  it("starts with the one-line generated-file header", () => {
    expect(GENERATED_HEADER).not.toContain("\n");
    expect(bundle.startsWith(`${GENERATED_HEADER}\n`)).toBe(true);
  });

  it("holds the complete pi-intercom license, then the complete Effect license", () => {
    const piIntercomAt = bundle.indexOf(PI_INTERCOM_LICENSE);
    const effectAt = bundle.indexOf(EFFECT_LICENSE);
    expect(piIntercomAt).toBeGreaterThan(GENERATED_HEADER.length);
    expect(effectAt).toBeGreaterThan(piIntercomAt + PI_INTERCOM_LICENSE.length - 1);
  });

  it("leaves no import of effect in the code", () => {
    expect(bundle).not.toMatch(/from\s*["']effect/);
  });

  it("declares the build id, and the talk module reads it", () => {
    const [declared, ...read] = bundle.match(/__TALK_BUILD_ID__(="[0-9a-f]{16}";\n)?/g) ?? [];
    expect(declared).toMatch(/^__TALK_BUILD_ID__="[0-9a-f]{16}";\n$/);
    expect(read).toContain("__TALK_BUILD_ID__");
  });
});

describe("talk build identity", () => {
  const buildIdOf = (label: string, body: string): string | undefined => {
    const entry = tempProject(label, `export const id = __TALK_BUILD_ID__;\n${body}\n`, {});
    const outDir = tempDir(`${label}-out`);
    const result = buildOf(entry, outDir);
    expect(result.stderr).toBe("");
    return /^var __TALK_BUILD_ID__="([0-9a-f]{16})";$/m.exec(
      readFileSync(join(outDir, "talk.js"), "utf8"),
    )?.[1];
  };

  it("gives the same code the same build id, and other code another one", () => {
    const first = buildIdOf("id-first", "export const value = 1;");
    expect(first).toBeDefined();
    expect(buildIdOf("id-again", "export const value = 1;")).toBe(first);
    expect(buildIdOf("id-other", "export const value = 2;")).not.toBe(first);
  });
});

describe("talk build license banner", () => {
  it("puts pi-intercom first, then Effect, then the other packages sorted by name", () => {
    const zetaLicense = "Zeta license text.\nCopyright zeta.\n";
    const alphaLicense = "Alpha license text.\nCopyright alpha.\n";
    const entry = tempProject(
      "order",
      [
        'import { zeta } from "zeta-pkg";',
        'import { alpha } from "alpha-pkg";',
        'import { Effect } from "effect";',
        "export const all = Effect.succeed([zeta(), alpha()]);",
        "",
      ].join("\n"),
      {
        "zeta-pkg": {
          code: 'export const zeta = () => "zeta-" + Math.random();\n',
          license: zetaLicense,
        },
        "alpha-pkg": {
          code: 'export const alpha = () => "alpha-" + Math.random();\n',
          license: alphaLicense,
        },
      },
    );
    // On Windows, "junction" makes a directory junction, which needs no
    // symbolic-link privilege. Other systems ignore the type.
    symlinkSync(
      join(REPO_DIR, "node_modules", "effect"),
      join(entry, "..", "node_modules", "effect"),
      "junction",
    );
    const outDir = tempDir("order-out");
    const result = buildOf(entry, outDir);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    const bundle = readFileSync(join(outDir, "talk.js"), "utf8");
    const order = [PI_INTERCOM_LICENSE, EFFECT_LICENSE, alphaLicense, zetaLicense].map((text) =>
      bundle.indexOf(text),
    );
    expect(order.every((at) => at > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it("fails and names a contributing package without a license file", () => {
    const entry = tempProject(
      "nolicense",
      'import { value } from "no-license-pkg";\nexport const out = value();\n',
      { "no-license-pkg": { code: 'export const value = () => "x-" + Math.random();\n' } },
    );
    const outDir = tempDir("nolicense-out");
    const result = buildOf(entry, outDir);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("MissingLicenseError");
    expect(result.stderr).toContain("no-license-pkg");
    expect(existsSync(join(outDir, "talk.js"))).toBe(false);
  });

  const nestedEntry = 'import { outer } from "outer";\nexport const out = outer();\n';
  const outerCode =
    'import { inner } from "inner";\nexport const outer = () => "outer-" + inner() + Math.random();\n';
  const innerCode = 'export const inner = () => "inner-" + Math.random();\n';
  const outerLicense = "Outer license text.\nCopyright outer.\n";

  it("holds the license of a nested package that adds code", () => {
    const innerLicense = "Inner license text.\nCopyright inner.\n";
    const entry = tempProject("nested", nestedEntry, {
      outer: { code: outerCode, license: outerLicense },
      "outer/node_modules/inner": { code: innerCode, license: innerLicense },
    });
    const outDir = tempDir("nested-out");
    const result = buildOf(entry, outDir);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    const bundle = readFileSync(join(outDir, "talk.js"), "utf8");
    expect(bundle).toContain(`== inner ==\n\n${innerLicense}`);
    expect(bundle).toContain(`== outer ==\n\n${outerLicense}`);
  });

  it("fails and names a nested package without a license file", () => {
    const entry = tempProject("nested-nolicense", nestedEntry, {
      outer: { code: outerCode, license: outerLicense },
      "outer/node_modules/inner": { code: innerCode },
    });
    const outDir = tempDir("nested-nolicense-out");
    const result = buildOf(entry, outDir);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("MissingLicenseError: package inner ");
    expect(existsSync(join(outDir, "talk.js"))).toBe(false);
  });

  it("normalizes CRLF license text and rejects duplicate section names in licenseBanner", () => {
    const banner = licenseBanner([{ source: "pkg", text: "Line 1\r\nLine 2\r\n" }]);
    expect(banner).not.toContain("\r");
    expect(banner).toContain("== pkg ==\n\nLine 1\nLine 2\n\n*/\n");
    expect(() =>
      licenseBanner([
        { source: "pkg", text: "MIT\n" },
        { source: "pkg", text: "MIT\n" },
      ]),
    ).toThrow(BundleError);
  });

  it("rejects duplicate contributing package names in buildTalk", () => {
    const entry = tempProject(
      "dup-pkg",
      [
        'import { dup } from "dup";',
        'import { outer } from "outer";',
        "export const out = [dup(), outer()];",
        "",
      ].join("\n"),
      {
        dup: { code: 'export const dup = () => "top-" + Math.random();\n', license: "MIT top\n" },
        outer: {
          code: 'import { dup } from "dup";\nexport const outer = () => "o-" + dup();\n',
          license: "MIT outer\n",
        },
        "outer/node_modules/dup": {
          code: 'export const dup = () => "nested-" + Math.random();\n',
          license: "MIT nested\n",
        },
      },
    );
    const outDir = tempDir("dup-pkg-out");
    const result = buildOf(entry, outDir);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("2 copies of dup");
    expect(existsSync(join(outDir, "talk.js"))).toBe(false);
  });

  it.each(["license", "Licence.md", "COPYING.txt", "copying"])(
    "reads case-insensitive license filename variant %s",
    (fileName) => {
      const dir = tempDir(`lic-${fileName.replaceAll(".", "-")}`);
      writeFileSync(join(dir, fileName), "Custom license text\n");
      expect(readPackageLicense({ name: "variant-pkg", dir }, "talk.js")).toBe(
        "Custom license text\n",
      );
    },
  );
});

describe("talk build package of a metafile input", () => {
  const cwd = resolve("/project");

  it.each([
    ["node_modules/outer/index.js", "outer", "node_modules/outer"],
    [
      "node_modules/outer/node_modules/inner/index.js",
      "inner",
      "node_modules/outer/node_modules/inner",
    ],
    [
      "node_modules/outer/node_modules/@s/inner/x.js",
      "@s/inner",
      "node_modules/outer/node_modules/@s/inner",
    ],
    [
      "node_modules/@s/outer/node_modules/inner/lib/x.js",
      "inner",
      "node_modules/@s/outer/node_modules/inner",
    ],
    [
      "node_modules\\outer\\node_modules\\inner\\index.js",
      "inner",
      "node_modules/outer/node_modules/inner",
    ],
    ["node_modules/outer/lib/node_modules", "outer", "node_modules/outer"],
  ])("finds the package of %s", (input, name, dir) => {
    expect(packageOfInput(input, cwd)).toEqual({ name, dir: resolve(cwd, dir) });
  });

  // An input on another Windows drive keeps that drive inside the path. The
  // working folder is on D:, so each case changes the drive.
  it.each([
    [
      "../../../C:/Users/u/Temp/p/node_modules/alpha-pkg/index.js",
      "alpha-pkg",
      "C:\\Users\\u\\Temp\\p\\node_modules\\alpha-pkg",
    ],
    [
      "..\\..\\C:\\Users\\u\\node_modules\\outer\\node_modules\\inner\\x.js",
      "inner",
      "C:\\Users\\u\\node_modules\\outer\\node_modules\\inner",
    ],
    ["/C:/p/node_modules/outer/index.js", "outer", "C:\\p\\node_modules\\outer"],
  ])("on Windows, starts %s again at its drive", (input, name, dir) => {
    expect(packageOfInput(input, "D:\\a\\repo", "win32")).toEqual({ name, dir });
  });

  it("on POSIX, keeps a folder named C: in the path", () => {
    expect(packageOfInput("/C:/p/node_modules/outer/index.js", "/project", "linux")).toEqual({
      name: "outer",
      dir: "/C:/p/node_modules/outer",
    });
  });

  it.each(["cli/talk/index.ts", "node_modules/outer", "node_modules/@s/inner"])(
    "finds no package for %s",
    (input) => {
      expect(packageOfInput(input, cwd)).toBeUndefined();
    },
  );
});

describe("talk build output file", () => {
  // A symbolic link to a file needs a privilege on Windows.
  it.skipIf(process.platform === "win32")(
    "replaces a talk.js link and leaves the file it points to unchanged",
    () => {
      const outDir = tempDir("link-out");
      const other = join(outDir, "other.txt");
      writeFileSync(other, "other\n");
      symlinkSync(other, join(outDir, "talk.js"));
      const result = buildOf(FIXTURE_ENTRY, outDir);
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      expect(readFileSync(other, "utf8")).toBe("other\n");
      expect(lstatSync(join(outDir, "talk.js")).isFile()).toBe(true);
      expect(readFileSync(join(outDir, "talk.js"), "utf8")).toContain(HOST_LITERAL);
      expect(readdirSync(outDir).sort()).toEqual(["other.txt", "talk.js"]);
    },
  );

  it("removes its temporary file when it cannot replace talk.js", () => {
    const outDir = tempDir("blocked-out");
    mkdirSync(join(outDir, "talk.js", "inside"), { recursive: true });
    const result = buildOf(FIXTURE_ENTRY, outDir);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("talk.js");
    expect(readdirSync(outDir)).toEqual(["talk.js"]);
  });
});

describe("talk build --check", () => {
  let builtBundle = "";

  beforeAll(() => {
    const built = sharedTalkBuild();
    expect(built.result.stderr).toBe("");
    expect(built.result.status).toBe(0);
    builtBundle = built.bundlePath;
  });

  /** A copy of the built folder, so that one case cannot change the file of another. */
  function copiedBuild(label: string): string {
    const dir = tempDir(label);
    copyFileSync(builtBundle, join(dir, "talk.js"));
    return dir;
  }

  /** Runs `--check` for `outDir` with a private temporary folder, and returns the run and that folder. */
  function runCheck(outDir: string): { readonly run: unknown; readonly tmp: string } {
    const tmp = tempDir("check-tmp");
    const result = runTalkBuildFunction("runBuildTalk", [["--check"], outDir], {
      ...process.env,
      TMPDIR: tmp,
      TEMP: tmp,
      TMP: tmp,
    });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    return { run: JSON.parse(result.stdout), tmp };
  }

  const stale = (outDir: string, reason: string) => ({
    code: 1,
    stdout: [],
    stderr: [`[build-talk] stale: ${join(outDir, "talk.js")} ${reason}; run bun run regen`],
  });

  it("exits 0 when the file has the bytes of a fresh build, and removes its build folder", () => {
    const outDir = copiedBuild("check-equal");
    const before = readFileSync(join(outDir, "talk.js"));
    const { run, tmp } = runCheck(outDir);
    expect(run).toEqual({
      code: 0,
      stdout: [`[build-talk] ${join(outDir, "talk.js")} is current`],
      stderr: [],
    });
    expect(readFileSync(join(outDir, "talk.js")).equals(before)).toBe(true);
    expect(readdirSync(tmp)).toEqual([]);
  });

  it("exits 1, names the stale file and bun run regen, and keeps the file, after one changed byte", () => {
    const outDir = copiedBuild("check-changed");
    const file = join(outDir, "talk.js");
    const changed = readFileSync(file);
    const at = changed.length - 2;
    changed[at] = (changed[at] ?? 0) ^ 1;
    writeFileSync(file, changed);
    const { run, tmp } = runCheck(outDir);
    expect(run).toEqual(stale(outDir, "differs from a fresh build"));
    expect(readFileSync(file).equals(changed)).toBe(true);
    expect(readdirSync(tmp)).toEqual([]);
  });

  it("exits 1 and names the missing file and bun run regen", () => {
    const outDir = tempDir("check-missing");
    const { run, tmp } = runCheck(outDir);
    expect(run).toEqual(stale(outDir, "is missing"));
    expect(readdirSync(outDir)).toEqual([]);
    expect(readdirSync(tmp)).toEqual([]);
  });
});

describe("talk build host imports", () => {
  it("keeps a literal dynamic host import external and literal", () => {
    const outDir = tempDir("fixture-out");
    const result = buildOf(FIXTURE_ENTRY, outDir);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(readFileSync(join(outDir, "talk.js"), "utf8")).toContain(HOST_LITERAL);
  });

  it("accepts import-like text, methods, private members, and Bun-escaped Unicode members", () => {
    const legalComment =
      '/*! legal import(name) import x from "@oh-my-pi/a" require("@oh-my-pi/a") */';
    const pattern = String.raw`/import(name)|require\("@oh-my-pi\/a"\)|"/`;
    const entry = tempProject(
      "accepted-forms",
      [
        "export const texts = [",
        '  "import(name)",',
        "  'import x from \"@oh-my-pi/a\"',",
        "  'require(\"@oh-my-pi/a\")',",
        '  `import(name) ${`${String(Math.random())}`} import x from "@oh-my-pi/a" require("@oh-my-pi/a")`,',
        "];",
        legalComment,
        `export const pattern = ${pattern};`,
        "export class Loader {",
        "  import(name) {",
        '    return "load " + name + Math.random();',
        "  }",
        "  #import(name) {",
        '    return "load " + name + Math.random();',
        "  }",
        "  #require(x) {",
        '    return "need " + x + Math.random();',
        "  }",
        "  #αimport(name) {",
        '    return "load " + name + Math.random();',
        "  }",
        "  #αrequire(x) {",
        '    return "need " + x + Math.random();',
        "  }",
        "  run(n) {",
        '    return [this.#import(n), this.#require("@oh-my-pi/a"), this.#αimport(n), this.#αrequire("@oh-my-pi/a")];',
        "  }",
        "}",
        "export const tools = {",
        "  require(x) {",
        '    return "tool " + x + Math.random();',
        "  },",
        "};",
        'const labels = { require: (name) => "label " + name + Math.random() };',
        'export const label = labels.require("@oh-my-pi/a");',
        'export const optional = labels?.require("@oh-my-pi/b");',
        'const obj = { αimport: (n) => "obj " + n + Math.random() };',
        "export const viaObject = (n) => obj.αimport(n);",
        "",
      ].join("\n"),
      {},
    );
    const outDir = tempDir("accepted-forms-out");
    const result = buildOf(entry, outDir);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    const bundle = readFileSync(join(outDir, "talk.js"), "utf8");
    // The text reaches the emitted code, so the check saw it.
    expect(bundle).toContain('"import(name)"');
    expect(bundle).toContain(`'import x from "@oh-my-pi/a"'`);
    expect(bundle).toContain(`'require("@oh-my-pi/a")'`);
    expect(bundle).toContain("`import(name) ${");
    expect(bundle).toContain(legalComment);
    expect(bundle).toContain(pattern);
    // The methods and calls reach the emitted code, so the check saw them.
    expect(bundle).toContain("import(name){");
    expect(bundle).toContain("require(x){");
    expect(bundle).toContain('labels.require("@oh-my-pi/a")');
    expect(bundle).toContain('labels?.require("@oh-my-pi/b")');
    // The calls reach the emitted code, so the check saw them.
    expect(bundle).toContain("this.#import(n)");
    expect(bundle).toContain('this.#require("@oh-my-pi/a")');
    // Bun writes α as the escape \u{3b1}; the calls reach the emitted code.
    expect(bundle).toContain(String.raw`this.#\u{3b1}import(n)`);
    expect(bundle).toContain(String.raw`this.#\u{3b1}require("@oh-my-pi/a")`);
    expect(bundle).toContain(String.raw`obj.\u{3b1}import(n)`);
  });

  const rejected: ReadonlyArray<readonly [string, string, ReadonlyArray<string | RegExp>]> = [
    [
      "static import and re-export forms",
      [
        'import * as tui from "@oh-my-pi/pi-tui";',
        'export { width } from "@oh-my-pi/pi-tui/text/width";',
        'export * from "@oh-my-pi/pi-tui/star";',
        "export const t = tui;",
        "",
      ].join("\n"),
      [
        'import-statement of "@oh-my-pi/pi-tui"',
        'import-statement of "@oh-my-pi/pi-tui/text/width"',
        'import-statement of "@oh-my-pi/pi-tui/star"',
      ],
    ],
    [
      "require, import.meta.require, and non-literal dynamic import calls",
      [
        'export const load = (name) => [require("@oh-my-pi/pi-tui"), import.meta.require("@oh-my-pi/pi-tui/text/width"), import(name)];',
        "",
      ].join("\n"),
      [
        /require at offset \d+: "__require\(\\"@oh-my-pi\/pi-tui\\"\)/,
        /require at offset \d+: "import\.meta\.require\(\\"@oh-my-pi\/pi-tui\/text\/width\\"\)/,
        /dynamic import without one string literal at offset \d+: "import\(name\)/,
      ],
    ],
  ];

  it.each(rejected)("fails on %s with HostImportError", (label, source, problems) => {
    const entry = tempProject(label.replaceAll(/[^a-z0-9]+/gi, "-"), source, {});
    const outDir = tempDir("rejected-out");
    const result = buildOf(entry, outDir);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("HostImportError");
    for (const problem of problems) {
      if (typeof problem === "string") expect(result.stderr).toContain(problem);
      else expect(result.stderr).toMatch(problem);
    }
    expect(existsSync(join(outDir, "talk.js"))).toBe(false);
  });
});

/** Spaces in place of `text`. */
function blank(text: string): string {
  return " ".repeat(text.length);
}

// JavaScript white space and line terminators end a name.
const separators: ReadonlyArray<readonly [string, string]> = [
  ["U+00A0", "\u00a0"],
  ["U+FEFF", "\ufeff"],
  ["U+3000", "\u3000"],
  ["U+2028", "\u2028"],
];

describe("talk build lexer", () => {
  it.each([
    ["string literals", `a("x'y", 'p"q', "e\\"s")`, `a("   ", '   ', "    ")`],
    ["a line comment", 'a // b("x")\nc', `a ${blank('// b("x")')}\nc`],
    ["a block comment", "a/* import(n) */b", `a${blank("/* import(n) */")}b`],
    [
      "a comment between a word and a regular expression",
      "return /*c*/ /'/",
      `return ${blank("/*c*/")} / /`,
    ],
    ["template text", "`t}{x`", "`    `"],
    ["nested templates", '`t${`u${v}w`}x` + "r"', '` ${` ${v} `} ` + " "'],
    ["braces in a template expression", "`a${ {b:1}.b }c`", "` ${ {b:1}.b } `"],
    ["a division", 'a / b / "q"', 'a / b / " "'],
    [
      "a regular expression at the start",
      String.raw`/"[/]import(n)\//g, "q"`,
      `/${blank(String.raw`"[/]import(n)\/`)}/g, " "`,
    ],
    [
      "a regular expression after a word such as return",
      "return /'/.test(s)",
      "return / /.test(s)",
    ],
    ["a regular expression after the ) of if", "if (s) /'/.test(s)", "if (s) / /.test(s)"],
    ["a regular expression after }", "{}/'/.test(s)", "{}/ /.test(s)"],
    ["a division after the ) of a call", 'f(s) / 2 / "q"', 'f(s) / 2 / " "'],
    ["a division after ]", 'a[0] / 2 / "q"', 'a[0] / 2 / " "'],
    ["a division after ++", 'a++ / 2 / "q"', 'a++ / 2 / " "'],
    ["a division after a property named return", 'obj.return / b / "q"', 'obj.return / b / " "'],
    ["a division after a property named typeof", 'x?.typeof / b / "q"', 'x?.typeof / b / " "'],
    ["a division after the ) of a property named if", 'x.if(a) / b / "q"', 'x.if(a) / b / " "'],
    ["a regular expression after a spread of a keyword", "[...typeof /'/]", "[...typeof / /]"],
    [
      "a division after a private member named #return",
      'this.#return / b / "q"',
      'this.#return / b / " "',
    ],
  ])("blanks the text of %s", (_label, code, expected) => {
    expect(lexCode(code).text).toBe(expected);
  });

  it("keeps the close of each ( after an import word, nested or not closed", () => {
    expect([...lexCode("import(import(n))").importCalls]).toEqual([
      [0, 16],
      [7, 15],
    ]);
    expect([...lexCode("import(a").importCalls]).toEqual([[0, -1]]);
  });

  it("closes an import ( inside the ( of if and keeps the regular expression after both", () => {
    const lexed = lexCode("if (import((n))) /'/.test(s)");
    expect([...lexed.importCalls]).toEqual([[4, 14]]);
    expect(lexed.text).toBe("if (import((n))) / /.test(s)");
  });

  it("keeps no ( after a member, private, longer, or escaped name", () => {
    const code = String.raw`f(x.import(a), this.#import(b), αimport(c), \u{3b1}import(c), (e), import /* c */ (d))`;
    expect([...lexCode(code).importCalls]).toEqual([
      [code.indexOf("import /*"), code.indexOf("(d)") + 2],
    ]);
  });

  it.each(separators)("ends a name at %s", (_label, separator) => {
    expect([...lexCode(`import${separator}(name)`).importCalls]).toEqual([[0, 12]]);
  });

  it("finds require, __require, and import.meta.require calls but no other calls", () => {
    const code =
      'require("a");__require("b");import.meta.require("c");' +
      'x.require("d");x?.require("e");this.#require("f");#require(g){}' +
      'require.resolve("h");import.meta.resolve("i");require;("j")';
    const at = (text: string): number => code.indexOf(text);
    expect([...lexCode(code).requireCalls]).toEqual([
      [0, 7],
      [at("__require"), at('("b")')],
      [at("import.meta"), at('("c")')],
    ]);
  });

  it("keeps the offset of import in an import.meta.require call with comments between its parts", () => {
    const code = 'x;import /*a*/ . /*b*/ meta./*c*/require /*d*/ ("e");import.meta("f")';
    expect([...lexCode(code).requireCalls]).toEqual([[2, code.indexOf('("e")')]]);
  });
});

describe("talk build loader calls", () => {
  it("reports every nested dynamic import without one string literal", () => {
    const problems = loaderCallProblems("import(import(import(n)))");
    expect(problems).toHaveLength(3);
    expect(problems.map((problem) => /offset (\d+)/.exec(problem)?.[1])).toEqual(["0", "7", "14"]);
    for (const problem of problems) {
      expect(problem).toMatch(/^dynamic import without one string literal at offset /);
    }
  });

  it("reports an import whose ( is not closed", () => {
    expect(loaderCallProblems("import(a")).toHaveLength(1);
  });

  it.each(separators)("reports an import with %s before its (", (_label, separator) => {
    expect(loaderCallProblems(`import${separator}(name)`)).toEqual([
      `dynamic import without one string literal at offset 0: ${JSON.stringify(`import${separator}(name)`)}`,
    ]);
  });

  it("reports require calls of a host module", () => {
    const problems = loaderCallProblems(
      '__require("@oh-my-pi/a");import.meta.require("@oh-my-pi/b");require("other")',
    );
    expect(problems.map((problem) => /^require at offset (\d+)/.exec(problem)?.[1])).toEqual([
      "0",
      "25",
    ]);
  });

  it.each([
    [
      "a require call of a host module",
      'export const load = () => require("@oh-my-pi/pi-tui");',
      "require at offset",
    ],
    [
      "an import.meta.require call of a host module",
      'export const load = () => import.meta.require("@oh-my-pi/pi-tui");',
      "require at offset",
    ],
    [
      "a dynamic import of a variable",
      "export const load = (name) => import(name);",
      "dynamic import without one string literal",
    ],
    [
      "a dynamic import of a concatenation",
      'export const load = (name) => import("@oh-my-pi/" + name);',
      "dynamic import without one string literal",
    ],
    [
      "a dynamic import between divisions after a property named return",
      "export const f = (obj, name, divisor) => obj.return / import(name) / divisor;",
      "dynamic import without one string literal",
    ],
    [
      "a dynamic import between divisions after a private member named #return",
      "class Ratio { #return = 2; of(name, divisor) { return this.#return / import(name) / divisor; } }",
      "dynamic import without one string literal",
    ],
  ])("reports %s", (_label, code, problem) => {
    const problems = loaderCallProblems(code);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(problem);
  });

  it.each([
    ["a literal dynamic import", 'import("@oh-my-pi/a")'],
    [
      "import-like text in strings, templates, comments, and regular expressions",
      [
        '"import(name)"',
        `'require("@oh-my-pi/a")'`,
        '`import(name) ${x} require("@oh-my-pi/a")`',
        '/*! legal import(name) require("@oh-my-pi/a") */',
        String.raw`/import(name)|require\("@oh-my-pi\/a"\)|"/`,
      ].join(";"),
    ],
    ["a method named import", "class A{import(n){return n}}"],
    ["private member calls", 'this.#import(n);this.#require("@oh-my-pi/a")'],
    ["property calls", 'x.import(n);x?.require("@oh-my-pi/a")'],
    [
      "Unicode member names",
      'this.#αimport(n);this.#αrequire("@oh-my-pi/a");obj.αimport(n);obj.αrequire("@oh-my-pi/a")',
    ],
    [
      "escaped member names",
      String.raw`this.#\u{3b1}import(n);this.#\u{3b1}require("@oh-my-pi/a");obj.\u{3b1}import(n)`,
    ],
    ["a longer name that ends in import", String.raw`αimport(n);\u{3b1}import(n);ximport(n)`],
  ])("reports nothing for %s", (_label, code) => {
    expect(loaderCallProblems(code)).toEqual([]);
  });
});

describe("talk build command line", () => {
  it("fails with the usage on an unknown option, before any build", () => {
    const outDir = tempDir("unknown-option");
    const result = runBuild(["--outdir", outDir]);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("--outdir");
    expect(result.stderr).toContain("usage: bun cli/scripts/build-talk.ts [--check]");
    expect(readdirSync(outDir)).toEqual([]);
  });
});

describe("shared talk build lock", () => {
  const errno = (code: string): NodeJS.ErrnoException => Object.assign(new Error(code), { code });

  it.each(["EEXIST", "EPERM", "EACCES"] as const)(
    "retries %s on lock-dir creation until metadata appears or lock is acquired",
    (code) => {
      let clock = 0;
      let attempts = 0;
      let metaReady = false;
      let built = 0;
      let removed = 0;
      const waits: Array<number> = [];
      ensureSharedBuildMeta("/tmp/talk-build", {
        hasMeta: () => metaReady,
        mkdirLock: () => {
          attempts += 1;
          if (attempts < 3) throw errno(code);
        },
        removeLock: () => {
          removed += 1;
        },
        build: () => {
          built += 1;
          metaReady = true;
        },
        now: () => clock,
        waitMs: (ms) => {
          waits.push(ms);
          clock += ms;
        },
        timeoutMs: 100,
        stepMs: 20,
      });
      expect(attempts).toBe(3);
      expect(built).toBe(1);
      expect(removed).toBe(1);
      expect(waits).toEqual([20, 20]);
    },
  );

  it("throws after deadline on persistent retryable lock errors and rethrows non-retryable errors immediately", () => {
    let clock = 0;
    const waits: Array<number> = [];
    expect(() =>
      ensureSharedBuildMeta("/tmp/talk-build", {
        hasMeta: () => false,
        mkdirLock: () => {
          throw errno("EPERM");
        },
        removeLock: () => {},
        build: () => {},
        now: () => clock,
        waitMs: (ms) => {
          waits.push(ms);
          clock += ms;
        },
        timeoutMs: 40,
        stepMs: 20,
      }),
    ).toThrow(/timed out waiting for shared talk build/);
    expect(waits).toEqual([20, 20]);

    const otherWaits: Array<number> = [];
    expect(() =>
      ensureSharedBuildMeta("/tmp/talk-build", {
        hasMeta: () => false,
        mkdirLock: () => {
          throw errno("ENOSPC");
        },
        removeLock: () => {},
        build: () => {},
        now: () => 0,
        waitMs: (ms) => {
          otherWaits.push(ms);
        },
        timeoutMs: 100,
        stepMs: 20,
      }),
    ).toThrow("ENOSPC");
    expect(otherWaits).toEqual([]);
  });
});
