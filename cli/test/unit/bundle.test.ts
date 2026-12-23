import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import manifest from "../../../package.json" with { type: "json" };
import {
  BUNDLE_PATH,
  buildReleaseBundle,
  bundleDebugId,
  bundledPackages,
  duplicatePackageProblems,
  bundleProblems,
  embeddedPayloadProblem,
  noticeProblems,
  strayOutputs,
} from "../../scripts/build-bundle";
import { PLUGIN_SOURCE_PREFIX, readPayloadFiles } from "../../src/payloadSource";
import { BUN_RUNTIME, buildCliEntry, processCliEntryPath, removeCliEntry } from "../lib/cliEntry";
import { SPAWN_TIMEOUT_MS } from "../lib/spawnTimeout";

const REPO_DIR = resolve(import.meta.dirname, "..", "..", "..");
const SHEBANG = "#!/usr/bin/env bun";
const DEBUG_ID_LINE = "//# debugId=E46DDC915B7C939964756E2164756E21";

// git cannot see an ignored file, and `bun pm pack` ships it, so the guard
// reads the file system.
describe("stray build outputs", () => {
  it("finds no .js or .js.map file under cli/src", () => {
    expect(strayOutputs(join(REPO_DIR, "cli", "src"))).toEqual([]);
  });
});

describe("embedded payload proof", () => {
  const mapDir = join(REPO_DIR, "cli", "dist");
  const payloadModule =
    'export const payloadFiles = () => new Map([["SoT/toolchain.json","{}"]]);\n';
  const mapWith = (content: string) => ({
    sources: ["../src/payload.ts", "../src/payloadSource.ts"],
    sourcesContent: ["import {} from './payloadSource';\n", content],
  });

  it(
    "preserves every checkout path and file in order after bundling",
    () => {
      const source = join(REPO_DIR, "cli", "src", "payloadSource.ts");
      const bundle = processCliEntryPath(source);
      const expected = Buffer.from(JSON.stringify([...readPayloadFiles(REPO_DIR)]));
      try {
        buildCliEntry(bundle, source);
        const moduleUrl = JSON.stringify(pathToFileURL(bundle).href);
        const pluginPrefix = JSON.stringify(PLUGIN_SOURCE_PREFIX);
        const script = `
          import assert from "node:assert/strict";
          const decompress = Bun.zstdDecompressSync;
          let decoded = 0;
          Bun.zstdDecompressSync = (...args) => {
            const bytes = decompress(...args);
            decoded += bytes.byteLength;
            return bytes;
          };
          const { payloadFiles } = await import(${moduleUrl});
          const files = payloadFiles();
          const paths = [...files.keys()];
          assert.equal(decoded, 0, "listing paths");
          let required = 0;
          for (const plugin of [false, true]) {
            for (const path of paths) {
              if (path.startsWith(${pluginPrefix}) === plugin) {
                required += Buffer.byteLength(files.get(path));
              }
            }
            assert.equal(decoded, required, plugin ? "all files" : "fixed files");
          }
          const entries = paths.map(path => [path, files.get(path)]);
          for (const path of paths) {
            const bytes = files.getBytes(path);
            const expectedText = files.get(path);
            assert.ok(Buffer.isBuffer(bytes));
            assert.equal(bytes.equals(Buffer.from(expectedText)), true);
            if (bytes.length > 0) {
              bytes[0] ^= 0xff;
              assert.equal(files.getBytes(path).equals(Buffer.from(expectedText)), true);
              assert.equal(files.get(path), expectedText);
            }
          }
          assert.equal(decoded, required, "repeated reads");
          process.stdout.write(JSON.stringify(entries));
        `;
        const output = execFileSync(BUN_RUNTIME, ["--no-env-file", "--no-install", "-e", script], {
          maxBuffer: expected.length + 1,
          timeout: SPAWN_TIMEOUT_MS,
        });
        expect(output.equals(expected)).toBe(true);
      } finally {
        removeCliEntry(bundle);
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "returns defensive Buffer copies from payloadBytes in bundled mode",
    () => {
      const source = join(REPO_DIR, "cli", "src", "payload.ts");
      const bundle = processCliEntryPath(source);
      try {
        buildCliEntry(bundle, source);
        const moduleUrl = JSON.stringify(pathToFileURL(bundle).href);
        const script = `
          import assert from "node:assert/strict";
          const { payloadBytes, payloadText } = await import(${moduleUrl});
          const beforeText = payloadText("SoT/toolchain.json");
          const bytes = payloadBytes("SoT/toolchain.json");
          const expected = Buffer.from(beforeText);
          assert.equal(bytes.equals(expected), true);
          bytes[0] ^= 0xff;
          assert.equal(payloadBytes("SoT/toolchain.json").equals(expected), true);
          assert.equal(payloadText("SoT/toolchain.json"), beforeText);
        `;
        execFileSync(BUN_RUNTIME, ["--no-env-file", "--no-install", "-e", script], {
          timeout: SPAWN_TIMEOUT_MS,
        });
      } finally {
        removeCliEntry(bundle);
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it.each([
    ["stable mapping", "quiet: true\n", true],
    ["invalid YAML", "quiet: [\n", false],
    ["scalar root", "true\n", false],
    ["reformatted mapping", "quiet:    true\n", false],
    ["retired key", "display:\n  showTokenUsage: true\n", false],
    ["unresolved alias", "value: *missing\n", false],
  ] as const)("decides whether to reuse configuration checks for %s", (_label, config, stable) => {
    const script = `
      import { embeddedPayloadModule } from "./cli/scripts/build-bundle.ts";
      const source = embeddedPayloadModule(new Map([["SoT/.omp/config.yml", ${JSON.stringify(config)}]]));
      const url = "data:text/javascript;base64," + Buffer.from(source).toString("base64");
      const { CONFIG_PATH, CONFIG_IS_STABLE, payloadFiles } = await import(url);
      process.stdout.write(JSON.stringify([CONFIG_IS_STABLE, payloadFiles().get(CONFIG_PATH)]));
    `;
    const output = execFileSync(BUN_RUNTIME, ["--no-env-file", "--no-install", "-e", script], {
      cwd: REPO_DIR,
      encoding: "utf8",
      timeout: SPAWN_TIMEOUT_MS,
    });
    expect(output).toBe(JSON.stringify([stable, config]));
  });

  it(
    "compresses cli/docs/*.md and decompresses them only when a doc topic is read",
    () => {
      const source = join(REPO_DIR, "cli", "src", "main.ts");
      const bundle = processCliEntryPath(source);
      const expectedOverview = readFileSync(join(REPO_DIR, "cli", "docs", "overview.md"), "utf8");
      try {
        buildCliEntry(bundle, source);
        const bundledText = readFileSync(bundle, "utf8");
        expect(bundledText).not.toContain(expectedOverview.slice(0, 80));
        const moduleUrl = JSON.stringify(pathToFileURL(bundle).href);
        const runSpawn = (cliArgs: ReadonlyArray<string>) => {
          const script = `
            const decompress = Bun.zstdDecompressSync;
            let calls = 0;
            Bun.zstdDecompressSync = (...args) => {
              calls += 1;
              return decompress(...args);
            };
            process.on("beforeExit", () => {
              process.stderr.write("DECOMPRESS_CALLS=" + calls + "\\n");
            });
            process.argv = ["bun", "docks-kit", ...${JSON.stringify(cliArgs)}];
            await import(${moduleUrl});
          `;
          const result = spawnSync(BUN_RUNTIME, ["--no-env-file", "--no-install", "-e", script], {
            encoding: "utf8",
            timeout: SPAWN_TIMEOUT_MS,
          });
          const match = /DECOMPRESS_CALLS=(\d+)/.exec(result.stderr);
          return {
            status: result.status,
            calls: match ? Number(match[1]) : -1,
            stdout: result.stdout,
          };
        };
        const listed = runSpawn(["docs"]);
        expect(listed.status).toBe(0);
        expect(listed.calls).toBe(0);
        const shown = runSpawn(["docs", "overview"]);
        expect(shown.status).toBe(0);
        expect(shown.calls).toBe(1);
        expect(shown.stdout).toBe(`${expectedOverview}\n`);
      } finally {
        removeCliEntry(bundle);
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it("accepts a map whose payload source is the module that the build passed in", () => {
    expect(embeddedPayloadProblem(mapWith(payloadModule), mapDir, REPO_DIR, payloadModule)).toBe(
      undefined,
    );
  });

  it("names a bundle that holds the disk reader", () => {
    const diskReader = readFileSync(join(REPO_DIR, "cli", "src", "payloadSource.ts"), "utf8");
    expect(embeddedPayloadProblem(mapWith(diskReader), mapDir, REPO_DIR, payloadModule)).toBe(
      "the bundle holds the disk reader cli/src/payloadSource.ts, not the embedded SoT/ payload: the embedded-payload plugin of cli/scripts/build-bundle.ts did not replace that module",
    );
  });

  it("names a map without the payload source", () => {
    const map = { sources: ["../src/payload.ts"], sourcesContent: [""] };
    expect(embeddedPayloadProblem(map, mapDir, REPO_DIR, payloadModule)).toBe(
      "the source map lists 0 sources cli/src/payloadSource.ts, not 1",
    );
  });
});

describe("bundle checks", () => {
  it("accepts a bundle with the shebang and a closing debug id", () => {
    expect(bundleProblems(`${SHEBANG}\n// @bun\nvar a=1;\n\n${DEBUG_ID_LINE}\n`)).toEqual([]);
  });

  it("rejects a bundle without the shebang", () => {
    expect(bundleProblems(`// @bun\nvar a=1;\n${DEBUG_ID_LINE}\n`)).toEqual([
      `the first line is not "${SHEBANG}"`,
    ]);
  });

  it("rejects a bundle without a closing debug id", () => {
    expect(bundleProblems(`${SHEBANG}\nvar a=1;\n`)).toEqual([
      'the last line is not "//# debugId=<hex>"',
    ]);
  });

  // The package smoke reads the debug id of a supplied bundle with `bundleDebugId` too.
  it("reads no debug id when a blank line follows it, and rejects that bundle", () => {
    const bundle = `${SHEBANG}\nvar a=1;\n${DEBUG_ID_LINE}\n`;
    expect([
      bundleDebugId(bundle),
      bundleDebugId(`${bundle}\n`),
      bundleProblems(`${bundle}\n`),
    ]).toEqual([
      "E46DDC915B7C939964756E2164756E21",
      undefined,
      ['the last line is not "//# debugId=<hex>"'],
    ]);
  });

  it("rejects a bundle that links a source map", () => {
    expect(
      bundleProblems(
        `${SHEBANG}\nvar a=1;\n//# sourceMappingURL=docks-kit.js.map\n${DEBUG_ID_LINE}\n`,
      ),
    ).toEqual(["the bundle holds a sourceMappingURL line"]);
  });
});

describe("license notices", () => {
  const MAP_DIR = join(REPO_DIR, "cli", "dist");

  it("names each package of the map sources once, in a hoisted and an isolated install", () => {
    expect(
      bundledPackages(
        [
          "../src/main.ts",
          "../../node_modules/yaml/dist/index.js",
          "../../node_modules/yaml/dist/parse.js",
          "../../node_modules/.bun/@effect+platform-bun@4.2.1/node_modules/@effect/platform-bun/dist/a.js",
        ],
        MAP_DIR,
      ),
    ).toEqual([
      {
        name: "@effect/platform-bun",
        dir: join(
          REPO_DIR,
          "node_modules",
          ".bun",
          "@effect+platform-bun@4.2.1",
          "node_modules",
          "@effect",
          "platform-bun",
        ),
      },
      { name: "yaml", dir: join(REPO_DIR, "node_modules", "yaml") },
    ]);
  });

  it("names a package that the bundle holds in two copies", () => {
    const nested = "../../node_modules/@effect/platform-bun/node_modules/effect/dist/index.js";
    expect(
      duplicatePackageProblems(
        bundledPackages(
          ["../../node_modules/effect/dist/index.js", nested, "../../node_modules/yaml/a.js"],
          MAP_DIR,
        ),
      ),
    ).toEqual([
      `the bundle holds 2 copies of effect (${join(REPO_DIR, "node_modules", "effect")}, ${join(REPO_DIR, "node_modules", "@effect", "platform-bun", "node_modules", "effect")}): pin one version of it in package.json, so that one copy is installed`,
    ]);
  });

  it("names each package whose section is missing or holds another license text", () => {
    const notices = "# Notices\n\n## `effect`\n\nMIT text\n\n## `yaml`\n\nISC text\n";
    expect(
      noticeProblems(notices, [
        { source: "effect", text: "MIT text\n" },
        { source: "yaml", text: "MIT text\n" },
        { source: "@babel/parser", text: "MIT text\n" },
      ]),
    ).toEqual([
      'THIRD_PARTY_NOTICES.md lacks the license of yaml, whose code the bundle holds: add a section "## `yaml`" with the text of its LICENSE file',
      'THIRD_PARTY_NOTICES.md lacks the license of @babel/parser, whose code the bundle holds: add a section "## `@babel/parser`" with the text of its LICENSE file',
    ]);
  });

  it("normalizes CRLF line endings in notices and licenses and detects duplicate headings", () => {
    const crlfNotices =
      "# Notices\r\n\r\n## `effect`\r\n\r\nMIT line 1\r\nMIT line 2\r\n\r\n## `yaml`\r\n\r\nISC text\r\n";
    expect(
      noticeProblems(crlfNotices, [
        { source: "effect", text: "MIT line 1\r\nMIT line 2\r\n" },
        { source: "yaml", text: "ISC text\n" },
      ]),
    ).toEqual([]);

    const duplicateNotices = "# Notices\n\n## `effect`\n\nMIT text\n\n## `effect`\n\nOther text\n";
    expect(noticeProblems(duplicateNotices, [{ source: "effect", text: "MIT text\n" }])).toEqual([
      'THIRD_PARTY_NOTICES.md has duplicate section "## `effect`"',
    ]);
  });
});

describe("atomic release bundle build and CLI args", () => {
  it("exits 2 with usage on unknown options", () => {
    const result = spawnSync(
      BUN_RUNTIME,
      ["--no-env-file", "--no-install", "cli/scripts/build-bundle.ts", "--bogus"],
      { cwd: REPO_DIR, encoding: "utf8", timeout: SPAWN_TIMEOUT_MS },
    );
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("--bogus");
    expect(result.stderr).toContain("usage: bun cli/scripts/build-bundle.ts");
  });

  it(
    "preserves prior artifacts and removes the staging directory when validation fails",
    () => {
      expect(typeof buildReleaseBundle).toBe("function");
      const base = mkdtempSync(join(tmpdir(), "bundle-atomic-"));
      try {
        const outDir = join(base, "dist");
        const emptyNotice = join(base, "THIRD_PARTY_NOTICES.md");
        writeFileSync(emptyNotice, "# Notices\n");
        const runFailure = (targetDir: string) => {
          const script = `
            import { buildReleaseBundle } from "./cli/scripts/build-bundle.ts";
            try {
              await buildReleaseBundle({
                outDir: ${JSON.stringify(targetDir)},
                noticeFile: ${JSON.stringify(emptyNotice)},
              });
              process.exit(0);
            } catch (error) {
              console.error(error instanceof Error ? error.message : String(error));
              process.exit(1);
            }
          `;
          return spawnSync(BUN_RUNTIME, ["--no-env-file", "--no-install", "-e", script], {
            cwd: REPO_DIR,
            encoding: "utf8",
            timeout: SPAWN_TIMEOUT_MS,
          });
        };

        const first = runFailure(outDir);
        expect(first.status).toBe(1);
        expect(first.stderr).toContain("THIRD_PARTY_NOTICES.md lacks the license");
        expect(existsSync(outDir)).toBe(false);
        expect(readdirSync(base)).toEqual(["THIRD_PARTY_NOTICES.md"]);

        mkdirSync(outDir, { recursive: true });
        writeFileSync(join(outDir, "docks-kit.js"), "prior-bundle\n");
        writeFileSync(join(outDir, "docks-kit.js.map"), "prior-map\n");

        const second = runFailure(outDir);
        expect(second.status).toBe(1);
        expect(readFileSync(join(outDir, "docks-kit.js"), "utf8")).toBe("prior-bundle\n");
        expect(readFileSync(join(outDir, "docks-kit.js.map"), "utf8")).toBe("prior-map\n");
        expect(readdirSync(base).sort()).toEqual(["THIRD_PARTY_NOTICES.md", "dist"]);
      } finally {
        rmSync(base, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "restores the prior map or deletes the new map when the second rename fails",
    () => {
      const base = mkdtempSync(join(tmpdir(), "bundle-rename-fail-"));
      try {
        const existingDir = join(base, "existing");
        const freshDir = join(base, "fresh");
        const priorDebugId = "0123456789abcdef";
        const priorBundle = `#!/usr/bin/env bun\nconsole.log("prior");\n//# debugId=${priorDebugId}\n`;
        const priorMap = JSON.stringify({
          version: 3,
          debugId: priorDebugId,
          sources: [],
          mappings: "",
        });
        mkdirSync(existingDir, { recursive: true });
        writeFileSync(join(existingDir, "docks-kit.js"), priorBundle);
        writeFileSync(join(existingDir, "docks-kit.js.map"), priorMap);

        const script = `
          import { renameSync } from "node:fs";
          import { buildReleaseBundle } from "./cli/scripts/build-bundle.ts";
          const runWithFailingSecondRename = async (outDir) => {
            try {
              await buildReleaseBundle({
                outDir,
                rename: (from, to) => {
                  if (to.endsWith("docks-kit.js")) throw new Error("simulated second rename failure");
                  renameSync(from, to);
                },
              });
              throw new Error("expected buildReleaseBundle to fail");
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              if (message !== "simulated second rename failure") throw error;
            }
          };
          await runWithFailingSecondRename(${JSON.stringify(existingDir)});
          await runWithFailingSecondRename(${JSON.stringify(freshDir)});
        `;
        const result = spawnSync(BUN_RUNTIME, ["--no-env-file", "--no-install", "-e", script], {
          cwd: REPO_DIR,
          encoding: "utf8",
          timeout: SPAWN_TIMEOUT_MS,
        });
        expect(result.status).toBe(0);

        const onDiskBundle = readFileSync(join(existingDir, "docks-kit.js"), "utf8");
        const onDiskMap = readFileSync(join(existingDir, "docks-kit.js.map"), "utf8");
        expect(onDiskBundle).toBe(priorBundle);
        expect(onDiskMap).toBe(priorMap);
        expect(bundleDebugId(onDiskBundle)).toBe(priorDebugId);
        const parsedMap: unknown = JSON.parse(onDiskMap);
        expect(
          typeof parsedMap === "object" && parsedMap !== null && "debugId" in parsedMap
            ? parsedMap.debugId
            : undefined,
        ).toBe(priorDebugId);

        expect(existsSync(join(freshDir, "docks-kit.js"))).toBe(false);
        expect(existsSync(join(freshDir, "docks-kit.js.map"))).toBe(false);
        expect(readdirSync(base).sort()).toEqual(["existing", "fresh"]);
      } finally {
        rmSync(base, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "surfaces both publish and rollback failures when restoring the prior map also throws",
    () => {
      const base = mkdtempSync(join(tmpdir(), "bundle-rollback-fail-"));
      try {
        const outDir = join(base, "existing");
        mkdirSync(outDir, { recursive: true });
        writeFileSync(join(outDir, "docks-kit.js"), "prior-bundle\n");
        writeFileSync(join(outDir, "docks-kit.js.map"), "prior-map\n");

        const script = `
          import assert from "node:assert/strict";
          import { renameSync } from "node:fs";
          import { buildReleaseBundle } from "./cli/scripts/build-bundle.ts";
          let calls = 0;
          try {
            await buildReleaseBundle({
              outDir: ${JSON.stringify(outDir)},
              rename: (from, to) => {
                calls += 1;
                if (calls === 1) {
                  renameSync(from, to);
                  return;
                }
                if (calls === 2) throw new Error("simulated publish rename failure");
                throw new Error("simulated rollback rename failure");
              },
            });
            throw new Error("expected buildReleaseBundle to fail");
          } catch (error) {
            assert.ok(error instanceof AggregateError, "expected AggregateError");
            assert.equal(error.errors.length, 2);
            assert.equal(
              error.errors[0] instanceof Error ? error.errors[0].message : String(error.errors[0]),
              "simulated publish rename failure",
            );
            assert.equal(
              error.errors[1] instanceof Error ? error.errors[1].message : String(error.errors[1]),
              "simulated rollback rename failure",
            );
            assert.match(error.message, /simulated publish rename failure/);
            assert.match(error.message, /simulated rollback rename failure/);
            assert.match(error.message, /docks-kit\\.js and docks-kit\\.js\\.map may be mismatched/);
          }
        `;
        const result = spawnSync(BUN_RUNTIME, ["--no-env-file", "--no-install", "-e", script], {
          cwd: REPO_DIR,
          encoding: "utf8",
          timeout: SPAWN_TIMEOUT_MS,
        });
        expect(result.status).toBe(0);
        expect(readdirSync(base)).toEqual(["existing"]);
      } finally {
        rmSync(base, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT_MS,
  );
});

describe("package entry", () => {
  it("ships the command entry and the bundle without its map", () => {
    expect(manifest.files).toContain(manifest.bin["docks-kit"]);
    expect(manifest.files).toContain(BUNDLE_PATH);
    expect(
      manifest.files.filter((entry) => entry.endsWith(".map") || entry === "cli/dist"),
    ).toEqual([]);
  });

  it("builds a fresh bundle on every pack", () => {
    expect(manifest.scripts["build:bundle"]).toBe("bun cli/scripts/build-bundle.ts");
    expect(manifest.scripts["prepack"]).toBe(
      "bun run check:generated && bun run check:payload && bun run build:bundle",
    );
  });
});
