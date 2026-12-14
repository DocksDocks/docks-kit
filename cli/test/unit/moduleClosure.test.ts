import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { tempDir } from "../lib/extensions/harness";
import { missingModules, moduleImports } from "../lib/moduleClosure";

const EVERY_FORM = [
  'import value from "./static.ts";',
  'import "./side-effect.ts";',
  'export { named } from "./re-export.ts";',
  'export * from "./star.ts";',
  'export * as space from "./star-as.ts";',
  'const loaded = await import("./dynamic.ts");',
  "const templated = await import(`./template.ts`);",
  'import type { Shape } from "./type-only.ts";',
  'export type { Other } from "./type-re-export.ts";',
  'import { readFileSync } from "node:fs";',
  "const computed = await import(`./${name}.ts`);",
  "const variable = await import(name);",
  '// import "./comment.ts";',
  "const text = 'from \"./string.ts\"';",
].join("\n");

describe("moduleImports", () => {
  it("lists each runtime import form and counts each dynamic import with a computed specifier", () => {
    const found = moduleImports(EVERY_FORM);
    expect([...found.specifiers].sort()).toEqual(
      [
        "./static.ts",
        "./side-effect.ts",
        "./re-export.ts",
        "./star.ts",
        "./star-as.ts",
        "./dynamic.ts",
        "./template.ts",
        "node:fs",
      ].sort(),
    );
    expect(found.computed).toBe(2);
  });
});

describe("missingModules", () => {
  function packageWith(files: Readonly<Record<string, string>>): string {
    const base = tempDir("module-closure-");
    const root = join(base, "package");
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(join(root, name, ".."), { recursive: true });
      writeFileSync(join(root, name), text);
    }
    writeFileSync(join(base, "outside.ts"), "export const outside = 1;\n");
    return root;
  }

  it("resolves as Bun does and names each import that is missing or outside the package", () => {
    const root = packageWith({
      "extensions/entry.ts": [
        'import "./bare";',
        'import "./mapped.js";',
        'import "./folder";',
        'export * from "./chained.ts";',
        'import "./gone.ts";',
        'import "../../outside.ts";',
      ].join("\n"),
      "extensions/bare.ts": "export const bare = 1;\n",
      "extensions/mapped.ts": "export const mapped = 1;\n",
      "extensions/folder/index.ts": "export const folder = 1;\n",
      "extensions/chained.ts": 'export const chained = await import("./also-gone.ts");\n',
    });
    expect(missingModules(root, ["./extensions/entry.ts"]).sort()).toEqual(
      [
        "extensions/entry.ts imports ./gone.ts, which does not resolve",
        "extensions/entry.ts imports ../../outside.ts, which resolves outside the package",
        "extensions/chained.ts imports ./also-gone.ts, which does not resolve",
      ].sort(),
    );
  });

  it("refuses an extension module with a dynamic import that it cannot follow", () => {
    const root = packageWith({
      "extensions/entry.ts": "export default (name: string) => import(`./${name}.ts`);\n",
    });
    expect(missingModules(root, ["./extensions/entry.ts"])).toEqual([
      "extensions/entry.ts has 1 dynamic import(s) with a computed specifier, which this check cannot follow",
    ]);
  });
});
