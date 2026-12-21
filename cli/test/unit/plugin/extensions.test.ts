import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import config from "../../../scripts/pluginContent/config.json" with { type: "json" };
import { checkExtensions } from "../../../scripts/pluginContent/extensions.ts";
import { SDK, SDK_COMPANIONS, sdkDeclarations } from "../../../scripts/sdk-check.ts";
import { TALK_ENTRY, TALK_FILE, TALK_OUT_DIR } from "../../../scripts/build-talk.ts";

/**
 * The extension load check of the kit plugin: each `omp.extensions` entry is a
 * file inside the plugin folder that imports without error and has a default
 * function export.
 */
const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..", "..");

const fixtures: Array<string> = [];

afterEach(() => {
  for (const root of fixtures.splice(0)) rmSync(root, { recursive: true, force: true });
});

const GOOD = "export default function extension(): void {}\n";

function hasOwn(value: unknown, key: string): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && Object.hasOwn(value, key);
}

function liveExtensions(): ReadonlyArray<string> {
  const manifest: unknown = JSON.parse(
    readFileSync(join(REPO_ROOT, config.pluginDir, "package.json"), "utf8"),
  );
  if (!hasOwn(manifest, "omp") || !hasOwn(manifest["omp"], "extensions")) {
    throw new Error(`${config.pluginDir}/package.json: missing omp.extensions`);
  }
  const extensions = manifest["omp"]["extensions"];
  if (
    !Array.isArray(extensions) ||
    !extensions.every((entry: unknown) => typeof entry === "string")
  ) {
    throw new Error(`${config.pluginDir}/package.json: omp.extensions must be an array of strings`);
  }
  return extensions;
}

const BUILT_ENTRY_SOURCES: ReadonlyMap<string, string> = new Map([
  [join(TALK_OUT_DIR, TALK_FILE), TALK_ENTRY],
]);

async function factoriesOutsideWitness(
  repoRoot: string,
  entries: ReadonlyArray<string>,
  factories: ReadonlyArray<unknown>,
): Promise<Array<string>> {
  const problems: Array<string> = [];
  for (const entry of entries) {
    const file = join(repoRoot, config.pluginDir, entry);
    const source = file.endsWith(".ts") ? file : BUILT_ENTRY_SOURCES.get(file);
    if (source === undefined) {
      problems.push(
        `${entry} is not TypeScript, and no build script names its source entry: add the source to the build map of this test and its factory to cli/sdk-check/witness.ts factories`,
      );
      continue;
    }
    const loaded: { readonly default?: unknown } = await import(pathToFileURL(source).href);
    if (!factories.includes(loaded.default)) {
      problems.push(
        `${entry}: add the default export of ${relative(repoRoot, source)} to cli/sdk-check/witness.ts factories`,
      );
    }
  }
  return problems;
}

/** A temporary repository root with a plugin that has `files` and `extensions`. */
function pluginFixture(files: Readonly<Record<string, string>>, extensions: unknown): string {
  const root = mkdtempSync(join(tmpdir(), "kit-plugin-extensions-"));
  fixtures.push(root);
  const plugin = join(root, config.pluginDir);
  mkdirSync(plugin, { recursive: true });
  writeFileSync(
    join(plugin, "package.json"),
    JSON.stringify({ name: "fixture", type: "module", omp: { extensions } }),
  );
  for (const [name, text] of Object.entries(files)) {
    const file = join(plugin, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
  return root;
}

function expectFailure(failures: ReadonlyArray<string>, entry: string, detail: string): void {
  expect(
    failures.some((failure) => failure.includes(`entry ${entry} `) && failure.includes(detail)),
    `no failure names ${entry} with "${detail}"; failures: ${JSON.stringify(failures)}`,
  ).toBe(true);
}

describe("kit plugin extensions", () => {
  it("imports each live manifest extension with a default function export", async () => {
    expect(await checkExtensions(REPO_ROOT)).toEqual([]);
  });

  it("lists the generated talk bundle in the live manifest", () => {
    expect(liveExtensions()).toContain("./extensions/talk.js");
  });

  it("type-checks the factory of each manifest extension, or of its build source, in the SDK witness", async () => {
    const witnessTypedOnlyBySdkCheck = pathToFileURL(
      join(REPO_ROOT, "cli", "sdk-check", "witness.ts"),
    ).href;
    const witness: { readonly factories?: ReadonlyArray<unknown> } = await import(
      witnessTypedOnlyBySdkCheck
    );
    const factories = witness.factories ?? [];
    const entries = liveExtensions();
    expect(await factoriesOutsideWitness(REPO_ROOT, entries, factories)).toEqual([]);
    expect(factories).toHaveLength(entries.length);
  });

  it("fails a built entry that no build script names and a TypeScript entry outside the witness", async () => {
    const root = pluginFixture({ "extensions/new.js": GOOD, "extensions/new.ts": GOOD }, []);
    const entries = ["./extensions/new.js", "./extensions/new.ts"];
    const problems = await factoriesOutsideWitness(root, entries, []);
    expect(problems.map((problem) => problem.split(/[ :]/u)[0])).toEqual(entries);
  });

  it("pins the SDK check package to the verified omp and keeps the SDK out of the root manifest", () => {
    // The fields of a JSON value; `Object` gives no fields for a missing section.
    const fields = (value: unknown): Readonly<Record<string, unknown>> => Object(value);
    const json = (path: string): unknown => JSON.parse(readFileSync(join(REPO_ROOT, path), "utf8"));
    const verified = fields(fields(fields(json("SoT/toolchain.json")).tools).omp).verified;
    const checkDependencies = fields(fields(json("cli/sdk-check/package.json")).devDependencies);
    expect(typeof verified, "SoT/toolchain.json must pin tools.omp.verified").toBe("string");
    // omp releases the SDK and the packages that tool-schemas.ts imports in one version.
    for (const name of [SDK, ...SDK_COMPANIONS]) {
      expect(checkDependencies[name], `the cli/sdk-check pin of ${name}`).toBe(verified);
    }

    const root = json("package.json");
    const sections = [
      "dependencies",
      "devDependencies",
      "optionalDependencies",
      "peerDependencies",
    ];
    expect(
      sdkDeclarations(root, sections),
      "a root dependency section names or aliases an @oh-my-pi/ package",
    ).toEqual([]);
    expect(Object.keys(fields(root)), "the root manifest has workspaces").not.toContain(
      "workspaces",
    );
  });

  it("passes a file entry and a folder entry with a default function export", async () => {
    const root = pluginFixture({ "extensions/one.ts": GOOD, "extensions/two/index.ts": GOOD }, [
      "./extensions/one.ts",
      "./extensions/two",
    ]);
    expect(await checkExtensions(root)).toEqual([]);
  });

  it("fails an entry without a default export", async () => {
    const root = pluginFixture({ "extensions/none.ts": "export const value = 1;\n" }, [
      "./extensions/none.ts",
    ]);
    expectFailure(
      await checkExtensions(root),
      "./extensions/none.ts",
      "has no default function export",
    );
  });

  it("fails an entry outside the plugin folder", async () => {
    const root = pluginFixture({}, ["../outside.ts"]);
    writeFileSync(join(root, "SoT", ".omp", "outside.ts"), GOOD);
    expectFailure(await checkExtensions(root), "../outside.ts", "is outside the plugin folder");
  });

  it("fails an entry that a symbolic link puts outside the plugin folder", async () => {
    const root = pluginFixture({}, ["./extensions/link.ts"]);
    const outside = join(root, "outside.ts");
    writeFileSync(outside, GOOD);
    mkdirSync(join(root, config.pluginDir, "extensions"));
    symlinkSync(outside, join(root, config.pluginDir, "extensions", "link.ts"));
    expectFailure(
      await checkExtensions(root),
      "./extensions/link.ts",
      "is outside the plugin folder after symbolic links resolve",
    );
  });

  it("fails a missing entry and a module that throws at import", async () => {
    const root = pluginFixture(
      {
        "extensions/throws.ts": 'throw new Error("boom");\nexport default function x(): void {}\n',
      },
      ["./extensions/missing.ts", "./extensions/throws.ts"],
    );
    const failures = await checkExtensions(root);
    expectFailure(failures, "./extensions/missing.ts", "is not a file");
    expectFailure(failures, "./extensions/throws.ts", "throws at import: boom");
  });

  it("fails an extensions value that is not a list of strings", async () => {
    const root = pluginFixture({}, "./extensions/one.ts");
    expect(await checkExtensions(root)).toEqual([
      `${config.pluginDir}/package.json: omp.extensions must be an array of strings`,
    ]);
  });
});
