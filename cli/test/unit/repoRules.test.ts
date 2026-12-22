/**
 * Repository rules that used to live as prose in AGENTS.md. Each failure
 * message states the rule and the fix, so the rule reaches an agent only when
 * a change breaks it.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { parse as parseSyntax } from "@babel/parser";
import { type Node as SyntaxNode, isNode } from "@babel/types";
import { Predicate, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import type { SectionTable } from "../../src/agentDocs/routingTable";
import { OMP_RETIRED_VALUES } from "../../src/engine-native/ompRemovals";
import { extractFrontmatter, parseFrontmatter } from "../../src/skills/frontmatter";
import { verifiedVersion } from "../lib/toolchainManifest";

const REPO = resolve(import.meta.dirname, "..", "..", "..");
const read = (path: string): string => readFileSync(join(REPO, path), "utf8");

const allFilesCache = new Map<string, ReadonlyArray<string>>();

function allFilesUnder(dir: string): ReadonlyArray<string> {
  const root = join(dir);
  const cached = allFilesCache.get(root);
  if (cached !== undefined) return cached;
  const found: Array<string> = [];
  for (const entry of readdirSync(join(REPO, root), { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) found.push(...allFilesUnder(path));
    else found.push(path);
  }
  found.sort();
  allFilesCache.set(root, found);
  return found;
}

/** Every file under `dir` (repository-relative) whose name `keep` accepts. */
function filesUnder(dir: string, keep: (name: string) => boolean): Array<string> {
  return allFilesUnder(dir).filter((file) => keep(basename(file)));
}

/** The lines of `text` that are not shell comments, with their 1-based numbers. */
function codeLines(text: string): Array<[number, string]> {
  return text
    .split("\n")
    .map((line, index): [number, string] => [index + 1, line])
    .filter(([, line]) => !line.trimStart().startsWith("#"));
}

function at(value: unknown, ...keys: ReadonlyArray<string>): unknown {
  for (const key of keys) {
    if (!Predicate.hasProperty(value, key)) return undefined;
    value = value[key];
  }
  return value;
}

function versionText(value: unknown): string {
  const text = String(value);
  return value === null || value === undefined ? "missing" : text;
}

const manifest: unknown = JSON.parse(read("package.json"));
Schema.asserts(
  Schema.Struct({
    dependencies: Schema.optionalKey(Schema.Unknown),
    devDependencies: Schema.Record(Schema.String, Schema.Unknown),
  }),
  manifest,
);

type ActionRef = { readonly kind: "job" | "step"; readonly ref: string };

function actionRefs(text: string): Array<ActionRef> {
  const file: unknown = parse(text);
  const named = (kind: ActionRef["kind"], step: unknown): Array<ActionRef> => {
    const ref = at(step, "uses");
    return typeof ref === "string" ? [{ kind, ref }] : [];
  };
  const steps = (action: unknown): Array<ActionRef> => {
    const list = at(action, "steps") ?? [];
    if (!Array.isArray(list)) throw new TypeError("action steps must be an array");
    return list.flatMap((step: unknown) => named("step", step));
  };
  const jobs: ReadonlyArray<unknown> = Object.values(at(file, "jobs") ?? {});
  return [
    ...jobs.flatMap((job) => [...named("job", job), ...steps(job)]),
    ...steps(at(file, "runs")),
  ];
}

const LOCAL_REF = {
  job: /^\.\/\.github\/workflows\/[\w.-]+\.ya?ml$/,
  step: /^\.\/\.github\/actions\/(?!\.{1,2}$)[\w.-]+$/,
} as const;

const floatingRefs = (refs: ReadonlyArray<ActionRef>): Array<string> =>
  refs
    .filter(({ kind, ref }) =>
      ref.startsWith("./") ? !LOCAL_REF[kind].test(ref) : !/@[0-9a-f]{40}$/.test(ref),
    )
    .map(({ ref }) => ref);

const isInside = (target: string, folder: string, separator: string = sep): boolean =>
  target === folder || target.startsWith(`${folder}${separator}`);

describe("supply chain", () => {
  it("pins every third-party action to a commit SHA", () => {
    const files = [
      ...filesUnder(".github/workflows", (name) => /\.ya?ml$/.test(name)),
      ...filesUnder(".github/actions", (name) => /^action\.ya?ml$/i.test(name)),
    ];
    const misnamed = files.filter(
      (file) =>
        file.startsWith(join(".github", "actions")) && !/^action\.ya?ml$/.test(basename(file)),
    );
    const refs = files.map((file) => [file, actionRefs(read(file))] as const);
    const floating = refs.flatMap(([file, found]) =>
      floatingRefs(found).map((ref) => `${file} ${ref}`),
    );
    const scanned = new Set(files.map((file) => dirname(file)));
    const unread = refs.flatMap(([file, found]) =>
      found
        .filter(({ kind, ref }) => kind === "step" && ref.startsWith("./"))
        .filter(
          ({ ref }) =>
            !lstatSync(join(REPO, ref), { throwIfNoEntry: false })?.isDirectory() ||
            !scanned.has(join(ref)),
        )
        .map(({ ref }) => `${file} ${ref}`),
    );
    expect(
      [...floating, ...unread, ...misnamed],
      "pin each action to a full commit SHA and keep the tag in a comment (`uses: owner/action@<sha> # vN`); a mutable tag lets upstream change the code that CI runs. Keep each local action in its own folder of .github/actions, not a link, with a lowercase action.yml, and call a local workflow from .github/workflows, where this check reads their steps",
    ).toEqual([]);
  });

  it.each([
    ["a quoted key", 'jobs:\n  a:\n    steps:\n      - "uses": actions/checkout@v4\n'],
    ["a flow mapping", "jobs:\n  a:\n    steps: [{ uses: actions/checkout@v4 }]\n"],
    ["a reusable workflow", "jobs:\n  call:\n    uses: owner/repo/.github/workflows/ci.yml@main\n"],
    ["a composite action", "runs:\n  using: composite\n  steps:\n    - uses: actions/cache@v4\n"],
    [
      "a local action outside .github/actions",
      "jobs:\n  a:\n    steps:\n      - uses: ./tools/setup\n",
    ],
    ["a parent segment", "jobs:\n  a:\n    steps:\n      - uses: ./.github/actions/../../tools\n"],
    [
      "a local workflow as a step",
      "jobs:\n  a:\n    steps:\n      - uses: ./.github/workflows/ci.yml\n",
    ],
  ])("finds the floating reference of %s", (_name, text) => {
    expect(floatingRefs(actionRefs(text))).toHaveLength(1);
  });

  it("accepts local actions and workflows, a pinned reference, and a uses key outside a step", () => {
    const text = `env:\n  uses: staging\njobs:\n  call:\n    uses: ./.github/workflows/ci.yml\n  a:\n    env: { uses: staging }\n    steps:\n      - uses: ./.github/actions/setup\n      - uses: actions/checkout@${"a".repeat(40)} # v4\n`;
    expect(floatingRefs(actionRefs(text))).toEqual([]);
  });

  it("installs only the kit itself at @latest", () => {
    const files = [
      "install.sh",
      "install.ps1",
      "docks-kit",
      "docks-kit.ps1",
      ...filesUnder(".github", () => true),
      ...filesUnder("cli/scripts", (name) => name.endsWith(".ts") || name.endsWith(".sh")),
      ...filesUnder("cli/src", (name) => name.endsWith(".ts")).filter(
        (file) => !file.startsWith(join("cli", "src", "generated")),
      ),
    ];
    const floating: Array<string> = [];
    for (const file of files) {
      for (const match of read(file).matchAll(/([A-Za-z0-9@._/-]+)@latest\b/g)) {
        if (match[1] !== "docks-kit") floating.push(`${file}: ${match[0]}`);
      }
    }
    expect(
      floating,
      "pin third-party installs to the verified version in SoT/toolchain.json; only `docks-kit@latest` may float, so the global installer always gets the newest kit",
    ).toEqual([]);
  });

  it("moves the three Effect packages in one lockstep version", () => {
    const versions = ["effect", "@effect/platform-bun", "@effect/platform-node-shared"].map(
      (name) => `${name}=${versionText(manifest.devDependencies[name])}`,
    );
    const distinct = new Set(versions.map((entry) => entry.split("=")[1]));
    expect(
      distinct.size,
      `set effect, @effect/platform-bun, and @effect/platform-node-shared to one version in one commit, then run \`bun run smoke:package\` (${versions.join(", ")})`,
    ).toBe(1);
  });

  it("pins every development dependency exactly", () => {
    const ranged = Object.entries(manifest.devDependencies)
      .filter(([, version]) => !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(String(version)))
      .map(([name, version]) => `${name}@${String(version)}`);
    expect(
      ranged,
      "pin each devDependency to an exact version; build:bundle inlines what the CLI imports, so a range would change the published bundle without a commit",
    ).toEqual([]);
  });

  it("types Bun at the verified Bun pin in both manifests", () => {
    const pin = verifiedVersion("bun");
    const typed = ["package.json", "cli/sdk-check/package.json"].map((file) => {
      const version = at(JSON.parse(read(file)), "devDependencies", "@types/bun");
      return `${file}: @types/bun ${versionText(version)}`;
    });
    expect(
      typed,
      `set @types/bun to ${pin}, the verified Bun pin of SoT/toolchain.json, in both manifests, then run bun install in the root and in cli/sdk-check`,
    ).toEqual([`package.json: @types/bun ${pin}`, `cli/sdk-check/package.json: @types/bun ${pin}`]);
  });

  it("does not bring back the retired Effect 3 packages", () => {
    const names = [
      ...Object.keys(manifest.dependencies ?? {}),
      ...Object.keys(manifest.devDependencies),
    ];
    expect(
      names.filter((name) => name === "@effect/cli" || name === "@effect/platform"),
      "the CLI uses effect/cli and @effect/platform-bun of Effect 4; @effect/cli and @effect/platform are Effect 3 packages",
    ).toEqual([]);
  });

  it("resolves vitest and vite at or above their advisory floors", () => {
    const lock = read("bun.lock");
    const floors: ReadonlyArray<readonly [string, string, string]> = [
      ["vitest", "5.0.3", "GHSA-qxg6-89mg-rqv8, GHSA-xp26-3454-mjgp, GHSA-82fw-gwwq-j7x9"],
      ["vite", "7.3.7", "the launch-editor and server.fs.allow advisories up to 7.3.6"],
    ];
    const below: Array<string> = [];
    for (const [name, floor, advisories] of floors) {
      const resolved = new RegExp(`"${name}": \\["${name}@(\\d+\\.\\d+\\.\\d+)`).exec(lock)?.[1];
      if (resolved === undefined || compareVersions(resolved, floor) < 0) {
        below.push(`${name}@${resolved ?? "unresolved"} < ${floor} (${advisories})`);
      }
    }
    expect(below, "raise the pin in package.json and run bun install").toEqual([]);
  });
});

function compareVersions(left: string, right: string): number {
  const a = left.split(".").map(Number);
  const b = right.split(".").map(Number);
  for (let index = 0; index < 3; index += 1) {
    const diff = (a[index] ?? 0) - (b[index] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

describe("POSIX launcher and installer", () => {
  for (const file of ["docks-kit", "install.sh"]) {
    it(`${file} runs in strict mode, uses [[ ]] tests, and pipes nothing into a shell`, () => {
      const text = read(file);
      const firstCommand = codeLines(text).find(([, line]) => line.trim() !== "")?.[1];
      expect(firstCommand, `${file}: start with \`set -euo pipefail\``).toBe("set -euo pipefail");
      const faults: Array<string> = [];
      for (const [line, code] of codeLines(text)) {
        if (/(?:^|[;&|(!]|\b(?:if|while|until|then|do|else))\s*\[\s/.test(code)) {
          faults.push(`${file}:${line} uses [ ]; write [[ ]]`);
        }
        if (/\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b/.test(code)) {
          faults.push(`${file}:${line} pipes into a shell; download to a file, then run it`);
        }
      }
      expect(faults).toEqual([]);
    });
  }
});

function syntaxNodes(text: string, name: string): Array<SyntaxNode> {
  const nodes: Array<SyntaxNode> = [];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (node === null || typeof node !== "object") return;
    if (isNode(node)) nodes.push(node);
    for (const value of Object.values(node)) walk(value);
  };
  walk(
    parseSyntax(text, {
      sourceType: "module",
      plugins: name.endsWith(".tsx") ? ["typescript", "jsx"] : ["typescript"],
    }).program,
  );
  return nodes;
}

function literalText(node: SyntaxNode | undefined): string | undefined {
  if (node?.type === "StringLiteral") return node.value;
  if (node?.type === "TemplateLiteral" && node.expressions.length === 0) {
    return node.quasis[0]?.value.cooked ?? undefined;
  }
  return undefined;
}

const propertyName = (node: SyntaxNode): string | undefined =>
  node.type === "Identifier" ? node.name : literalText(node);

/** The import specifiers of a TypeScript file, static and dynamic. */
function importSpecifiers(text: string, name: string): Array<string | undefined> {
  return syntaxNodes(text, name).flatMap((node): Array<string | undefined> => {
    if (
      node.type === "ImportDeclaration" ||
      node.type === "ExportAllDeclaration" ||
      node.type === "ExportNamedDeclaration"
    ) {
      return node.source === undefined || node.source === null ? [] : [literalText(node.source)];
    }
    if (node.type === "ImportExpression" || node.type === "TSImportType") {
      return [literalText(node.source)];
    }
    if (node.type === "CallExpression" || node.type === "OptionalCallExpression") {
      // A TypeScript wrapper such as `(require as R)(…)` or `require!(…)` leaves the load in the emitted code.
      const callee = valueOf(node.callee);
      if (
        (callee?.type === "Identifier" && callee.name === "require") ||
        (node.type === "CallExpression" && node.callee.type === "Import")
      ) {
        return [literalText(node.arguments[0])];
      }
    }
    if (node.type === "TSImportEqualsDeclaration") {
      return node.moduleReference.type === "TSExternalModuleReference"
        ? [literalText(node.moduleReference.expression)]
        : [];
    }
    return [];
  });
}

const SIGNAL_CALLS = new Set(["kill", "processExited", "hasExited"]);
const PROCESS_MODULES = new Set(["process", "node:process"]);

function valueOf(node: SyntaxNode | undefined): SyntaxNode | undefined {
  while (
    node?.type === "ParenthesizedExpression" ||
    node?.type === "TSAsExpression" ||
    node?.type === "TSInstantiationExpression" ||
    node?.type === "TSNonNullExpression" ||
    node?.type === "TSSatisfiesExpression" ||
    node?.type === "TSTypeAssertion"
  ) {
    node = node.expression;
  }
  return node;
}

function isNumber(node: SyntaxNode | undefined): boolean {
  const value = valueOf(node);
  return (
    value?.type === "NumericLiteral" ||
    (value?.type === "UnaryExpression" && isNumber(value.argument))
  );
}

const isProcess = (node: SyntaxNode | undefined, names: ReadonlySet<string>): boolean =>
  node?.type === "Identifier" && names.has(node.name);
function isProcessKill(node: SyntaxNode | undefined, names: ReadonlySet<string>): boolean {
  const value = valueOf(node);
  return (
    (value?.type === "MemberExpression" || value?.type === "OptionalMemberExpression") &&
    isProcess(valueOf(value.object), names) &&
    (value.computed ? literalText(valueOf(value.property)) : propertyName(value.property)) ===
      "kill"
  );
}

function bindsProcessKill(
  value: SyntaxNode | undefined,
  target: SyntaxNode | undefined,
  names: ReadonlySet<string>,
): boolean {
  return (
    isProcessKill(value, names) ||
    (isProcess(valueOf(value), names) &&
      target?.type === "ObjectPattern" &&
      target.properties.some(
        (property) =>
          property.type === "RestElement" ||
          (property.computed ? literalText(valueOf(property.key)) : propertyName(property.key)) ===
            "kill",
      ))
  );
}

function literalPidCalls(text: string, name: string): number {
  const nodes = syntaxNodes(text, name);
  const names = new Set(["process"]);
  let renamedKills = 0;
  for (const node of nodes) {
    if (node.type === "TSImportEqualsDeclaration") {
      const module = node.moduleReference;
      if (
        module.type === "TSExternalModuleReference" &&
        PROCESS_MODULES.has(module.expression.value)
      ) {
        names.add(node.id.name);
      }
    }
    if (node.type !== "ImportDeclaration" || !PROCESS_MODULES.has(node.source.value)) continue;
    for (const specifier of node.specifiers) {
      const alias = specifier.local.name;
      if (specifier.type !== "ImportSpecifier") {
        names.add(alias);
        continue;
      }
      const imported = propertyName(specifier.imported);
      if (imported === "default") names.add(alias);
      if (imported === "kill" && alias !== "kill") renamedKills += 1;
    }
  }
  const killAliases = nodes.filter(
    (node) =>
      (node.type === "VariableDeclarator" &&
        bindsProcessKill(node.init ?? undefined, node.id, names)) ||
      ((node.type === "AssignmentExpression" || node.type === "AssignmentPattern") &&
        bindsProcessKill(node.right, node.left, names)),
  ).length;
  const calls = nodes.filter((node) => {
    if (node.type !== "CallExpression" && node.type !== "OptionalCallExpression") return false;
    if (!isNumber(node.arguments[0])) return false;
    const callee = valueOf(node.callee);
    if (callee?.type === "Identifier") return SIGNAL_CALLS.has(callee.name);
    return isProcessKill(callee, names);
  }).length;
  return renamedKills + killAliases + calls;
}

const STRING_LIST = Schema.Array(Schema.String);
const TS_PATHS = at(JSON.parse(read("cli/tsconfig.json")), "compilerOptions", "paths");
Schema.asserts(Schema.Record(Schema.String, STRING_LIST), TS_PATHS);

const aliasTarget = (specifier: string): string | undefined => {
  const target = TS_PATHS[specifier]?.[0];
  return target === undefined ? undefined : relative(REPO, resolve(REPO, "cli", target));
};

describe("source boundaries", () => {
  it("keeps cli/talk and cli/src apart", () => {
    const crossings: Array<string> = [];
    const check = (from: string, forbidden: string): void => {
      for (const file of filesUnder(from, (name) => /\.tsx?$/.test(name))) {
        for (const specifier of importSpecifiers(read(file), file)) {
          if (specifier === undefined) {
            crossings.push(`${file} imports a computed specifier that this check cannot read`);
            continue;
          }
          const target = specifier.startsWith(".")
            ? relative(REPO, resolve(REPO, dirname(file), specifier))
            : aliasTarget(specifier);
          if (target !== undefined && isInside(target, forbidden)) {
            crossings.push(`${file} imports ${specifier}`);
          }
        }
      }
    };
    check(join("cli", "talk"), join("cli", "src"));
    check(join("cli", "src"), join("cli", "talk"));
    expect(
      crossings,
      "cli/talk runs inside omp as the talk.js bundle and cli/src runs as the CLI; neither may import the other, so each tree keeps its own copy of a small helper that both need, such as the process liveness check",
    ).toEqual([]);
  });

  it("reads import specifiers from the syntax, not from comments", () => {
    const text = [
      '// import x from "../src/a";',
      'import y from /* note */ "../src/b";',
      'export * from "../src/c";',
      'export { z } from "../src/d";',
      'const w = import("../src/e");',
      "const v = import(`../src/f`);",
      'import u = require("../src/g");',
      'type T = typeof import("../src/h");',
      'const r = require("../src/i");',
      'const q = require?.("../src/j");',
      'const k = (require as NodeJS.Require)("../src/k");',
      'const l = require!("../src/l");',
      'const m = (<NodeJS.Require>require)("../src/m");',
      'const n = (require satisfies unknown)("../src/n");',
      "const o = (require as NodeJS.Require)(name);",
      "const s = import(name);",
      "",
    ].join("\n");
    expect(importSpecifiers(text, "a.ts")).toEqual([
      "../src/b",
      "../src/c",
      "../src/d",
      "../src/e",
      "../src/f",
      "../src/g",
      "../src/h",
      "../src/i",
      "../src/j",
      "../src/k",
      "../src/l",
      "../src/m",
      "../src/n",
      undefined,
      undefined,
    ]);
  });

  it.each([
    ["cli\\src\\a.ts", true],
    ["cli\\src", true],
    ["cli\\srcx\\a.ts", false],
  ])("reads the Windows path %s as inside cli\\src: %s", (target, inside) => {
    expect(isInside(target, "cli\\src", "\\")).toBe(inside);
  });

  it("reads a configured path alias as the folder it maps to", () => {
    expect(isInside(aliasTarget("@oh-my-pi/pi-tui") ?? "", join("cli", "talk"))).toBe(true);
    expect(aliasTarget("@oh-my-pi/pi-tui/text/width")).toBe(
      join("cli", "talk", "types", "pi-tui", "text", "width.d.ts"),
    );
    expect(aliasTarget("effect")).toBeUndefined();
  });

  it("maps each configured path alias to one target without a wildcard", () => {
    expect(
      Object.entries(TS_PATHS).filter(
        ([key, targets]) =>
          key.includes("*") ||
          targets.length !== 1 ||
          targets.some((target) => target.includes("*")),
      ),
      "give each paths entry of cli/tsconfig.json one target and no *, so the boundary check resolves it as the compiler does",
    ).toEqual([]);
  });
});

const SECTION_TABLE = Schema.NullOr(
  Schema.Struct({ header: STRING_LIST, rows: Schema.Array(STRING_LIST) }),
);
const SECTION_TABLE_LIST = Schema.Array(SECTION_TABLE);
const SECTION_TABLE_SCRIPT = join(import.meta.dirname, "../lib/sectionTableStdin.ts");
const AA_SECTION = "AA rows for each role model";
const sectionTableCache = new Map<string, SectionTable | null>();
const queuedSectionTables: Array<{ readonly text: string; readonly title: string }> = [];
let sectionTablesWarmed = false;

const sectionTableKey = (text: string, title: string): string => `${title}\0${text}`;

function queueSectionTable(text: string, title: string): void {
  queuedSectionTables.push({ text, title });
}

function batchSectionTables(
  requests: ReadonlyArray<{ readonly text: string; readonly title: string }>,
): void {
  const missing: Array<{
    readonly key: string;
    readonly text: string;
    readonly title: string;
  }> = [];
  const seen = new Set<string>();
  for (const { text, title } of requests) {
    const key = sectionTableKey(text, title);
    if (sectionTableCache.has(key) || seen.has(key)) continue;
    seen.add(key);
    missing.push({ key, text, title });
  }
  if (missing.length === 0) return;
  const tables: unknown = JSON.parse(
    execFileSync("bun", [SECTION_TABLE_SCRIPT, "--batch"], {
      input: JSON.stringify(missing.map(({ text, title }) => ({ text, title }))),
      cwd: REPO,
      encoding: "utf8",
    }),
  );
  Schema.asserts(SECTION_TABLE_LIST, tables);
  if (tables.length !== missing.length) {
    throw new Error(`sectionTable batch returned ${tables.length} results for ${missing.length}`);
  }
  for (let index = 0; index < missing.length; index += 1) {
    sectionTableCache.set(missing[index].key, tables[index]);
  }
}

/**
 * The first table of the level-2 section `title` of `text`, read by the parser of the CLI under Bun, since this
 * suite does not run under Bun.
 */
function sectionTable(text: string, title: string): SectionTable | null {
  if (!sectionTablesWarmed) {
    sectionTablesWarmed = true;
    batchSectionTables([
      { text: read("AGENTS.md"), title: "Context tree" },
      { text: read("cli/docs/omp-models.md"), title: AA_SECTION },
      ...queuedSectionTables,
      { text, title },
    ]);
  } else if (!sectionTableCache.has(sectionTableKey(text, title))) {
    batchSectionTables([{ text, title }]);
  }
  return sectionTableCache.get(sectionTableKey(text, title)) ?? null;
}

function routingTable(text: string): Array<string> {
  const table = sectionTable(text, "Context tree");
  if (table?.header[0] !== "Node" || table.header[1] !== "Governs") return [];
  return table.rows.map(([cell = ""]) => {
    const path = /^\0([^\0]+\/AGENTS\.md)\0$/.exec(cell)?.[1];
    if (path === undefined) throw new Error(`Use a backticked nested AGENTS.md path: ${cell}`);
    return path;
  });
}

describe("context tree", () => {
  it("routes every nested AGENTS.md from the root table, and only those", () => {
    const nodes = execFileSync(
      "git",
      ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "*AGENTS.md"],
      { cwd: REPO, encoding: "utf8" },
    )
      .split("\0")
      .filter((path) => path.endsWith("AGENTS.md") && path !== "AGENTS.md")
      // The SoT copy deploys to the omp agent folder; it is no node of this tree.
      .filter((path) => path !== "SoT/.omp/AGENTS.md" && existsSync(join(REPO, path)))
      .sort();
    const routed = routingTable(read("AGENTS.md")).sort();
    expect(
      routed,
      "list each nested AGENTS.md once in the root `## Context tree` table, and remove the row of a deleted node",
    ).toEqual(nodes);
  });

  const table = "| Node | Governs |\n|---|---|\n| `a/AGENTS.md` | a |\n";
  const section = "## Context tree\n\n";
  const routingCases: ReadonlyArray<readonly [string, string, Array<string>]> = [
    [
      "a real table before a tab-separated heading",
      `${section}${table}\n###\tNotes\n\n${table}`,
      ["a/AGENTS.md"],
    ],
    ["a table after an HTML comment", `${section}<!-- routing -->\n\n${table}`, ["a/AGENTS.md"]],
    [
      "a section after a standalone HTML comment",
      `<!-- routing -->\n${section}${table}`,
      ["a/AGENTS.md"],
    ],
    ["a commented section", `<!--\n${section}-->\n${table}`, []],
    ["a table after a Setext heading", `${section}Notes\n=====\n\n${table}`, []],
    ["a table in a fence", `${section}\`\`\`\n${table}\`\`\`\n`, []],
    ["a section in a fence", `\`\`\`\n${section}${table}\`\`\`\n`, []],
    ["a shorter fence marker", `\`\`\`\`\n\`\`\`\n${section}${table}\`\`\`\`\n`, []],
    [
      "a fence marker with a nonbreaking space",
      `${section}\`\`\`\n\`\`\`\u00a0\n${table}\`\`\`\n`,
      [],
    ],
    ["a commented table", `${section}<!--\n${table}-->\n`, []],
    [
      "a quoted section",
      `> ${section.trimEnd()}\n>\n${table.trimEnd().replace(/^/gm, "> ")}\n`,
      [],
    ],
    ["rows without a delimiter", `${section}${table.replace("|---|---|\n", "")}`, []],
  ];
  for (const [, text] of routingCases) queueSectionTable(text, "Context tree");
  it.each(routingCases)("reads only the root routing table: %s", (_name, text, expected) => {
    expect(routingTable(text)).toEqual(expected);
  });

  const obsoleteRouteCases: ReadonlyArray<readonly [string, string]> = [
    ["plain text", "old/AGENTS.md"],
    ["a link", "[`old/AGENTS.md`](missing/AGENTS.md)"],
    ["bold text", "**`old/AGENTS.md`**"],
    ["inline HTML", "<a href=missing.md>`old/AGENTS.md`</a>"],
  ];
  for (const [, cell] of obsoleteRouteCases) {
    queueSectionTable(`${section}${table}| ${cell} | obsolete |\n`, "Context tree");
  }
  it.each(obsoleteRouteCases)(
    "rejects an obsolete route with %s alongside a valid route",
    (_form, cell) => {
      expect(() => routingTable(`${section}${table}| ${cell} | obsolete |\n`)).toThrow(
        "Use a backticked nested AGENTS.md path",
      );
    },
  );
});

// A style rule for the shipped text that omp can give to a model. The check sorts files by kind only. It does not
// measure which text a session loads at startup, loads on a trigger, or never loads.
describe("shipped prompt text style", () => {
  const promptFiles = [
    "SoT/.omp/AGENTS.md",
    ...filesUnder("SoT/.omp/plugin/rules", (name) => name.endsWith(".md")),
    ...filesUnder("SoT/.omp/plugin/agents", (name) => name.endsWith(".md")),
    ...filesUnder("SoT/.omp/plugin/commands", (name) => name.endsWith(".md")),
  ];

  /** The decoded `description` of a SKILL.md, read with the YAML parser of the skill validator. */
  function skillDescription(
    text: string,
  ): { ok: true; value: string } | { ok: false; error: string } {
    const extracted = extractFrontmatter(text);
    if (!extracted.ok) return extracted;
    const parsed = parseFrontmatter(extracted.text);
    if (!parsed.ok) return parsed;
    const description = parsed.value["description"];
    return typeof description === "string"
      ? { ok: true, value: description }
      : { ok: false, error: "the frontmatter has no string description" };
  }

  const BANNED: ReadonlyArray<readonly [RegExp, string]> = [
    [/\b20\d\d-\d\d-\d\d\b/, "a date"],
    [/\b\d\d:\d\d:\d\d\b/, "a time"],
    [/^\s*Sources?:/im, "a source citation"],
    [/Distilled from|captured (?:on|at)\b/i, "a provenance note"],
    [/https?:\/\//, "a URL"],
  ];

  /** The kinds of banned text in `text`. */
  const bannedKinds = (text: string): Array<string> =>
    BANNED.flatMap(([pattern, kind]) => (pattern.test(text) ? [kind] : []));

  it("holds rules only: no dates, times, citations, provenance, or URLs", () => {
    const faults: Array<string> = [];
    for (const file of promptFiles) {
      // A rule's frontmatter holds its trigger condition, which is code.
      const body = read(file).replace(/^---\n[\s\S]*?\n---\n/, "");
      faults.push(...bannedKinds(body).map((kind) => `${file}: ${kind}`));
    }
    for (const file of filesUnder("SoT/.omp/plugin/skills", (name) => name === "SKILL.md")) {
      const description = skillDescription(read(file));
      faults.push(
        ...(description.ok
          ? bannedKinds(description.value).map((kind) => `${file} description: ${kind}`)
          : [`${file}: ${description.error}`]),
      );
    }
    expect(
      faults,
      "shipped prompt text holds rules only: put provenance in CHANGELOG.md or a commit message, and keep mutable values such as dates out of it",
    ).toEqual([]);
  });

  it.each([
    [
      "folded",
      "description: >-\n  Use when a build fails.\n  See https://example.test/build.\n",
      "a URL",
    ],
    ["literal", "description: |\n  Use when a build fails\n  after 2026-01-02.\n", "a date"],
    ["quoted", 'description: "Use when a build fails at 10\\u003a20:30."\n', "a time"],
  ])("scans the decoded text of a %s description", (_form, field, kind) => {
    const description = skillDescription(`---\nname: build\n${field}---\nNo banned text.\n`);

    expect(description.ok && bannedKinds(description.value)).toEqual([kind]);
  });
});

describe("omp SoT", () => {
  const config: unknown = parse(read("SoT/.omp/config.yml"));

  /** Every leaf path of a YAML mapping; a sequence or a scalar is one leaf. */
  function leafPaths(node: unknown, prefix = ""): Array<string> {
    if (typeof node !== "object" || node === null || Array.isArray(node)) return [prefix];
    return Object.entries(node).flatMap(([key, value]) =>
      leafPaths(value, prefix === "" ? key : `${prefix}.${key}`),
    );
  }

  function hasPath(root: unknown, segments: ReadonlyArray<string>): boolean {
    let node: unknown = root;
    for (const segment of segments) {
      if (typeof node !== "object" || node === null || !Object.hasOwn(node, segment)) return false;
      node = Reflect.get(node, segment);
    }
    return true;
  }

  it("retires every config key that the SoT stops shipping", () => {
    const ledgerFile = "cli/test/fixtures/omp-config-shipped-keys.json";
    const keys: unknown = JSON.parse(read(ledgerFile));
    Schema.asserts(STRING_LIST, keys);
    const ledger = new Set(keys);
    const shipped = leafPaths(config);
    const retired = new Set(OMP_RETIRED_VALUES.map(({ path }) => path));

    expect(
      shipped.filter((path) => !ledger.has(path)),
      `add each new SoT/.omp/config.yml key to ${ledgerFile}, the list of every key the kit has shipped`,
    ).toEqual([]);
    expect(
      [...retired].filter((path) => hasPath(config, path.split("."))),
      "SoT/.omp/config.yml must not ship a key that OMP_RETIRED_VALUES still prunes on sync",
    ).toEqual([]);
    const current = new Set(shipped);
    expect(
      [...ledger].filter((path) => !current.has(path) && !retired.has(path)),
      `SoT/.omp/config.yml no longer ships these keys, and the merge is additive, so deployed copies keep them: add { path, last shipped value, retiredIn: the next release } to OMP_RETIRED_VALUES in cli/src/engine-native/ompRemovals.ts. A key leaves ${ledgerFile} when the end rule of RETIREMENT_MINORS deletes its last entry`,
    ).toEqual([]);
  });

  /** The status of a configured level that the AA rows lack, in place of an index value. */
  const NOT_CAPTURED = "not captured";
  const AA_COLUMNS = ["Model", "Level", "Index version", "Capture date", "Index"];

  /**
   * The faults of the AA table of the omp-models topic for `selectors`: the first table of its `## AA rows for each
   * role model` section, as a reader sees it rendered. Each model needs a row at `high` and `xhigh` with an index
   * value, and a row at each configured level with an index value or the `not captured` status. Each row names its
   * index version and its capture date.
   */
  function aaRowFaults(topic: string, selectors: ReadonlyArray<string>): Array<string> {
    const table = sectionTable(topic, AA_SECTION);
    if (table === null || AA_COLUMNS.some((column, index) => table.header[index] !== column)) {
      return [`no table with the columns ${AA_COLUMNS.join(", ")} in the ${AA_SECTION} section`];
    }
    const rows = new Map(
      table.rows.flatMap((cells): Array<[string, ReadonlyArray<string>]> => {
        const model = /^\0([^\0]+)\0$/.exec(cells[0] ?? "")?.[1];
        return model === undefined ? [] : [[`${model}:${cells[1]}`, cells.slice(2)]];
      }),
    );
    // Each key maps to true when the row needs a measured index value.
    const required = new Map<string, boolean>();
    for (const selector of selectors) {
      const [, model, level] = /^(?!web\/)[^/]+\/([^:]+)(?::(.+))?$/.exec(selector) ?? [];
      if (model === undefined) continue;
      required.set(`${model}:high`, true).set(`${model}:xhigh`, true);
      if (level !== undefined && !required.has(`${model}:${level}`)) {
        required.set(`${model}:${level}`, false);
      }
    }
    return [...required].flatMap(([key, measured]) => {
      const row = rows.get(key);
      if (row === undefined) return [`${key}: no row`];
      const [version = "", date = "", index = ""] = row;
      return [
        ...(/^v\d+(?:\.\d+)+$/.test(version) ? [] : [`${key}: no index version`]),
        ...(/^20\d\d-\d\d-\d\d\b/.test(date) ? [] : [`${key}: no capture date`]),
        ...(/^\d+$/.test(index) || (!measured && index === NOT_CAPTURED)
          ? []
          : [
              measured
                ? `${key}: no index value`
                : `${key}: no index value or "${NOT_CAPTURED}" status`,
            ]),
      ];
    });
  }

  it("keeps the AA rows of each model and level that a role or a retry chain uses", () => {
    const roles: ReadonlyArray<unknown> = Object.values(at(config, "modelRoles") ?? {});
    const chains: ReadonlyArray<unknown> = Object.values(
      at(config, "retry", "fallbackChains") ?? {},
    );
    const selectors: Array<string> = [];
    for (const role of roles) selectors.push(String(role));
    for (const model of chains.flat()) selectors.push(String(model));
    expect(
      aaRowFaults(read("cli/docs/omp-models.md"), selectors),
      `a role or chain change updates the AA table of cli/docs/omp-models.md in the same commit: add the rows of each model at high, xhigh, and each configured level, with the index version and the capture date; mark a configured level without AA figures "${NOT_CAPTURED}"`,
    ).toEqual([]);
  });

  const perModelTopic = [
    `## ${AA_SECTION}`,
    "",
    "| Model | Level | Index version | Capture date | Index |",
    "|---|---|---|---|---:|",
    "| `m` | xhigh | v5.0.1 | 2026-11-18 | 56 |",
    "| `m` | medium | v5.0.1 | 2026-11-18 | n/a |",
    "| `n` | xhigh | | 2026-11-18 | 50 |",
    "| `n` | high | v5.0.1 | | not captured |",
    "| `n` | low | v5.0.1 | 2026-11-18 | not captured |",
    "",
    "## Next",
    "",
    "| `p` | high | v5.0.1 | 2026-11-18 | 51 |",
    "| `p` | xhigh | v5.0.1 | 2026-11-18 | 52 |",
  ].join("\n");
  queueSectionTable(perModelTopic, AA_SECTION);

  it("reads the AA rows per model and level, not the model name anywhere in the topic", () => {
    expect(aaRowFaults(perModelTopic, ["x/m:medium", "y/n:low", "web/z", "x/p"])).toEqual([
      "m:high: no row",
      'm:medium: no index value or "not captured" status',
      "n:high: no capture date",
      "n:high: no index value",
      "n:xhigh: no index version",
      "p:high: no row",
      "p:xhigh: no row",
    ]);
  });

  const aaHead = `| ${AA_COLUMNS.join(" | ")} |\n|---|---|---|---|---:|\n`;
  const aaSection = `## ${AA_SECTION}\n\nThe rows.\n\n${aaHead}`;
  const high = "| `m` | high | v5.0.1 | 2026-11-18 | 51 |\n";
  const xhigh = "| `m` | xhigh | v5.0.1 | 2026-11-18 | 52 |\n";
  const aaTableCases: ReadonlyArray<readonly [string, string, Array<string>]> = [
    ["both rows in the table", `${aaSection}${high}${xhigh}`, []],
    [
      "a section after a standalone HTML comment",
      `<!-- figures -->\n${aaSection}${high}${xhigh}`,
      [],
    ],
    ["a row in an HTML comment", `${aaSection}${high}\n<!--\n${xhigh}-->\n`, ["m:xhigh: no row"]],
    ["a row in a fence", `${aaSection}${high}\n\`\`\`\n${xhigh}\`\`\`\n`, ["m:xhigh: no row"]],
    [
      "a row in a later table",
      `${aaSection}${high}\nOlder rows.\n\n${aaHead}${xhigh}`,
      ["m:xhigh: no row"],
    ],
    [
      "a row under a subheading",
      `${aaSection}${high}\n### Older\n\n${aaHead}${xhigh}`,
      ["m:xhigh: no row"],
    ],
    [
      "a table in a fence",
      `## ${AA_SECTION}\n\n\`\`\`\n${aaHead}${high}${xhigh}\`\`\`\n`,
      [`no table with the columns ${AA_COLUMNS.join(", ")} in the ${AA_SECTION} section`],
    ],
  ];
  for (const [, topic] of aaTableCases) queueSectionTable(topic, AA_SECTION);
  it.each(aaTableCases)("credits only the rendered AA table: %s", (_name, topic, faults) => {
    expect(aaRowFaults(topic, ["x/m"])).toEqual(faults);
  });
});

describe("tests", () => {
  // A literal PID names a process that the test does not own: PID 1 is init on Linux, launchd on macOS, no
  // process on Windows, and the test runner itself in some containers.
  it("signals no real process by a literal id", () => {
    const files = [
      ...filesUnder("cli/test", (name) => /\.test\.tsx?$/.test(name)),
      ...filesUnder(".agents/skills", (name) => /\.test\.m?[jt]s$/.test(name)),
    ];
    const faults = files.filter((file) => literalPidCalls(read(file), file) > 0);
    expect(
      faults,
      'signal a child process that the test starts, or pass a named fake id to a call whose process.kill the same test stubs (vi.spyOn(process, "kill")); a literal PID is no portable foreign process',
    ).toEqual([]);
  });

  it.each([
    ["a literal id", "process.kill(4242, 0);", 1],
    ["a separator and a hex id", 'process.kill(1_000); process["kill"](0x10, "SIGTERM");', 2],
    ["a negative id", "process.kill(-1);", 1],
    ["a helper with a literal id", "hasExited(4242); processExited(7);", 2],
    ["an optional call", "process.kill?.(4242);", 1],
    ["an imported kill and a child signal number", "kill(4242); child.kill(9);", 1],
    ["a renamed kill import", 'import { kill as stop } from "node:process";', 1],
    ["a default import", 'import proc from "node:process"; proc.kill(42, 0);', 1],
    ["a namespace import", 'import * as proc from "process"; proc.kill(42, 0);', 1],
    ["a named default import", 'import { default as proc } from "process"; proc.kill(42, 0);', 1],
    ["an import assignment", 'import proc = require("node:process"); proc.kill(42, 0);', 1],
    ["an imported process and a child PID", 'import proc from "process"; proc.kill(child.pid);', 0],
    ["a local kill alias", "const stop = process.kill; stop(42, 0);", 1],
    ["a reassigned kill alias", 'let stop; stop = process["kill"]; stop(42, 0);', 1],
    ["a destructured kill alias", "const { kill: stop } = process; stop(42, 0);", 1],
    ["a default parameter alias", "function probe(stop = process.kill) { stop(42, 0); }", 1],
    ["an alias with a type assertion", "const stop = process.kill as typeof process.kill;", 1],
    ["a literal id with a type assertion", "process.kill(42 as number, 0);", 1],
    ["a computed key with a type assertion", 'process["kill" as const](42, 0);', 1],
    ["an alias with an asserted key", 'const stop = process["kill" as const];', 1],
    [
      "a destructured alias with an asserted key",
      'const { ["kill" as const]: stop } = process;',
      1,
    ],
    ["a named id and a child pid", "process.kill(child.pid); hasExited(STUBBED_PID);", 0],
  ])("counts the literal PID calls of %s", (_name, text, calls) => {
    expect(literalPidCalls(text, "a.test.ts")).toBe(calls);
  });
});

describe("vendored text", () => {
  const UNSLOP = join(".agents", "skills", "unslop");
  const REFRESH =
    "never edit .agents/skills/unslop: a maintainer refreshes it with `npx skills@1.7.0 add cursor/plugins -s unslop -y -a universal`";

  it("keeps the vendored unslop skill as skills-lock.json records it", () => {
    const lock: unknown = JSON.parse(read("skills-lock.json"));
    const folderHash = createHash("sha256");
    for (const file of filesUnder(UNSLOP, (name) => name !== "LICENSE")) {
      folderHash.update(relative(UNSLOP, file).split(sep).join("/"));
      folderHash.update(readFileSync(join(REPO, file)));
    }
    expect(folderHash.digest("hex"), `${REFRESH}, which also updates skills-lock.json`).toBe(
      at(lock, "skills", "unslop", "computedHash"),
    );
  });

  it("keeps the license of the vendored unslop skill byte for byte", () => {
    expect(
      createHash("sha256")
        .update(readFileSync(join(REPO, UNSLOP, "LICENSE")))
        .digest("hex"),
      `${REFRESH}, then copy the upstream LICENSE and update this hash in the same commit`,
    ).toBe("bc957ca6bee02792566a1a028d105e02e247c6e77cf057061674273da77b200e");
  });
});

describe("type check coverage", () => {
  const TSGO = join(REPO, "node_modules", "@effect", "tsgo", "dist", "effect-tsgo.cjs");
  const TYPE_CHECK_PROJECTS = [
    { project: "cli", script: "typecheck" },
    { project: "cli/sdk-check", script: "check:sdk" },
  ];
  const TYPE_CHECK_EXCLUSIONS = [
    {
      prefix: ".agents/skills/review-benchmark/",
      reason: "an open benchmark measures these files byte for byte",
    },
  ];

  const projectFiles = ({ project }: { readonly project: string }): Array<string> =>
    execFileSync(process.execPath, [TSGO, "tsc", "-p", join(REPO, project), "--listFilesOnly"], {
      cwd: REPO,
      encoding: "utf8",
    })
      .split(/\r?\n/)
      .filter((file) => file !== "")
      .map((file) => relative(REPO, file).split(sep).join("/"));

  it("type checks each TypeScript file of the repository in a project, or names why not", () => {
    const files = execFileSync(
      "git",
      [
        "ls-files",
        "-z",
        "--cached",
        "--",
        "*.ts",
        "*.mts",
        "*.cts",
        ...TYPE_CHECK_EXCLUSIONS.map(({ prefix }) => `:(exclude)${prefix}`),
      ],
      { cwd: REPO, encoding: "utf8" },
    )
      .split("\0")
      .filter((path) => path !== "" && existsSync(join(REPO, path)));
    const covered = new Set(TYPE_CHECK_PROJECTS.flatMap(projectFiles));
    expect(
      files.filter((file) => !covered.has(file)),
      `add each file to the include of a type-check project (${TYPE_CHECK_PROJECTS.map(({ project, script }) => `${project}/tsconfig.json, run by ${script}`).join("; ")}), or add its path prefix with a reason to TYPE_CHECK_EXCLUSIONS in cli/test/unit/repoRules.test.ts`,
    ).toEqual([]);
  });
});
