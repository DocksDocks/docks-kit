import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, sep } from "node:path";
import { parse } from "@babel/parser";

import { BUN_RUNTIME } from "./cliEntry";

export interface ModuleImports {
  readonly specifiers: ReadonlyArray<string>;
  readonly computed: number;
}

interface SyntaxNode {
  readonly type: string;
  readonly [field: string]: unknown;
}

const isSyntaxNode = (value: unknown): value is SyntaxNode =>
  typeof value === "object" && value !== null && typeof Reflect.get(value, "type") === "string";

function literalText(node: unknown): string | undefined {
  if (!isSyntaxNode(node)) return undefined;
  if (node.type === "StringLiteral" && typeof node["value"] === "string") return node["value"];
  const quasis = node["quasis"];
  const expressions = node["expressions"];
  if (node.type !== "TemplateLiteral" || !Array.isArray(quasis) || !Array.isArray(expressions)) {
    return undefined;
  }
  const [only] = quasis;
  const cooked = isSyntaxNode(only) ? Reflect.get(Object(only["value"]), "cooked") : undefined;
  return expressions.length === 0 && typeof cooked === "string" ? cooked : undefined;
}

const TYPE_ONLY_KIND = "type";
const STATIC_SOURCE_NODES: Readonly<Record<string, string>> = {
  ImportDeclaration: "importKind",
  ExportNamedDeclaration: "exportKind",
  ExportAllDeclaration: "exportKind",
};

export function moduleImports(code: string): ModuleImports {
  const specifiers: Array<string> = [];
  let computed = 0;
  const pending: Array<unknown> = [
    parse(code, { sourceType: "module", plugins: ["typescript"] }).program,
  ];
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    if (Array.isArray(node)) {
      pending.push(...node);
      continue;
    }
    if (!isSyntaxNode(node)) continue;
    const kindField = STATIC_SOURCE_NODES[node.type];
    if (kindField !== undefined) {
      const source = literalText(node["source"]);
      if (source !== undefined && node[kindField] !== TYPE_ONLY_KIND) specifiers.push(source);
    } else if (node.type === "ImportExpression") {
      const source = literalText(node["source"]);
      if (source === undefined) computed += 1;
      else specifiers.push(source);
    }
    for (const [field, value] of Object.entries(node)) {
      if (field !== "loc" && typeof value === "object") pending.push(value);
    }
  }
  return { specifiers, computed };
}

const BUN_RESOLVE_SCRIPT = `
const requests = JSON.parse(await Bun.stdin.text());
const resolved = requests.map(({ specifier, from }) => {
  try { return Bun.resolveSync(specifier, from); } catch { return null; }
});
process.stdout.write(JSON.stringify(resolved));
`;

function bunResolve(
  requests: ReadonlyArray<{ readonly specifier: string; readonly from: string }>,
): ReadonlyArray<string | null> {
  const run = spawnSync(BUN_RUNTIME, ["-e", BUN_RESOLVE_SCRIPT], {
    input: JSON.stringify(requests),
    encoding: "utf8",
  });
  if (run.error !== undefined) throw run.error;
  if (run.status !== 0)
    throw new Error(`the Bun resolver exited ${String(run.status)}: ${run.stderr}`);
  const parsed: unknown = JSON.parse(run.stdout);
  if (!Array.isArray(parsed) || parsed.length !== requests.length) {
    throw new Error(`the Bun resolver printed ${run.stdout}`);
  }
  return parsed.map((value) => (typeof value === "string" ? value : null));
}

const followsAtRuntime = (specifier: string): boolean =>
  specifier.startsWith("./") ||
  specifier.startsWith("../") ||
  specifier.startsWith("file:") ||
  isAbsolute(specifier);

export function missingModules(root: string, entries: ReadonlyArray<string>): Array<string> {
  const realRoot = realpathSync(root);
  const shown = (file: string): string => relative(realRoot, file).split(sep).join("/");
  const problems: Array<string> = [];
  const seen = new Set<string>();
  let level = entries.map((entry) => ({
    specifier: entry,
    from: realRoot,
    importer: "the manifest",
  }));
  while (level.length > 0) {
    const resolved = bunResolve(level);
    const next: typeof level = [];
    level.forEach(({ specifier, importer }, index) => {
      const target = resolved[index];
      if (target === null || target === undefined) {
        problems.push(`${importer} imports ${specifier}, which does not resolve`);
        return;
      }
      const file = realpathSync(target);
      if (relative(realRoot, file).startsWith("..") || isAbsolute(relative(realRoot, file))) {
        problems.push(`${importer} imports ${specifier}, which resolves outside the package`);
        return;
      }
      if (seen.has(file)) return;
      seen.add(file);
      const imports = moduleImports(readFileSync(file, "utf8"));
      if (imports.computed > 0) {
        problems.push(
          `${shown(file)} has ${String(imports.computed)} dynamic import(s) with a computed specifier, which this check cannot follow`,
        );
      }
      for (const found of imports.specifiers.filter(followsAtRuntime)) {
        next.push({ specifier: found, from: dirname(file), importer: shown(file) });
      }
    });
    level = next;
  }
  return problems;
}
