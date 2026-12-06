import { describe, expect, it, vi } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  consumerSdkScopeFolders,
  installConsumer,
  installedPackageDirs,
  sdkBoundaryFindings,
  sdkDeclarations,
  sourceMapFindings,
  startTimeWithinLimit,
} from "../../scripts/package-smoke";
import { tempDir } from "../lib/extensions/harness";

// Medians measured by `smoke:package` on Linux x64 with Bun 1.4.4: the
// installed bin, the installed cli/src/main.ts, and `bun -e 0`.
const MEASURED = { bundle: 60.3, source: 162.0, bun: 3.8 } as const;

describe("start-time gate", () => {
  it("passes the measured medians", () => {
    expect(startTimeWithinLimit(MEASURED)).toBe(true);
  });

  // A loaded host delays every process start alike, so the delay must not
  // decide the verdict.
  it.each([0, 40, 200])("keeps the verdict when every start is %i ms later", (delay) => {
    expect(
      startTimeWithinLimit({
        bundle: MEASURED.bundle + delay,
        source: MEASURED.source + delay,
        bun: MEASURED.bun + delay,
      }),
    ).toBe(true);
  });

  it("fails a bundle that saves less than half of the source's own start", () => {
    expect(startTimeWithinLimit({ bundle: 100, source: 162, bun: 12 })).toBe(false);
  });
});

describe("omp SDK boundary", () => {
  const CLEAN = {
    packedManifest: {
      name: "docks-kit",
      dependencies: { effect: "4.1.7" },
      devDependencies: { "@types/bun": "1.4.5" },
    },
    tarballMembers: ["package/package.json", "package/cli/dist/docks-kit.js", "package/cli/src/"],
    consumerSdkScopes: [],
    consumerPackages: [
      { path: "node_modules/effect", name: "effect" },
      { path: "node_modules/@effect/platform-bun", name: "@effect/platform-bun" },
    ],
  } as const;

  it("passes a package and an install without the SDK or its check folder", () => {
    expect(sdkBoundaryFindings(CLEAN)).toEqual([]);
  });

  it.each(["dependencies", "optionalDependencies", "peerDependencies"] as const)(
    "fails an @oh-my-pi package in the packed %s",
    (section) => {
      const packedManifest = {
        ...CLEAN.packedManifest,
        [section]: { effect: "4.1.7", "@oh-my-pi/pi-coding-agent": "19.2.1" },
      };
      expect(sdkBoundaryFindings({ ...CLEAN, packedManifest })).toEqual([
        `${section} names @oh-my-pi/pi-coding-agent`,
      ]);
    },
  );

  it.each(["npm:@oh-my-pi/pi-wire@19.2.1", "npm:@oh-my-pi/omptype"])(
    "fails a packed npm alias whose target is %s",
    (range) => {
      const packedManifest = {
        ...CLEAN.packedManifest,
        optionalDependencies: { "omp-wire": range },
      };
      expect(sdkBoundaryFindings({ ...CLEAN, packedManifest })).toEqual([
        `optionalDependencies aliases omp-wire to ${range}`,
      ]);
    },
  );

  it("fails a tarball entry below cli/sdk-check", () => {
    const tarballMembers = [...CLEAN.tarballMembers, "package/cli/sdk-check/witness.ts"];
    expect(sdkBoundaryFindings({ ...CLEAN, tarballMembers })).toEqual([
      "package/cli/sdk-check/witness.ts",
    ]);
  });

  it("fails an @oh-my-pi folder in the consumer install", () => {
    const consumerPackages = [
      ...CLEAN.consumerPackages,
      { path: "node_modules/@oh-my-pi/pi-ai", name: "@oh-my-pi/pi-ai" },
    ];
    const consumerSdkScopes = ["node_modules/@oh-my-pi"];
    expect(sdkBoundaryFindings({ ...CLEAN, consumerSdkScopes, consumerPackages })).toEqual([
      "the consumer has node_modules/@oh-my-pi",
      "the consumer installs @oh-my-pi/pi-ai at node_modules/@oh-my-pi/pi-ai",
    ]);
  });

  it("fails a nested @oh-my-pi scope whose package has an alias manifest name", () => {
    const consumerPackages = [
      ...CLEAN.consumerPackages,
      { path: "node_modules/effect/node_modules/@oh-my-pi/wire", name: "omp-wire" },
    ];
    const consumerSdkScopes = ["node_modules/effect/node_modules/@oh-my-pi"];
    expect(sdkBoundaryFindings({ ...CLEAN, consumerSdkScopes, consumerPackages })).toEqual([
      "the consumer has node_modules/effect/node_modules/@oh-my-pi",
    ]);
  });

  it("fails an installed @oh-my-pi package under an alias folder by its manifest name", () => {
    const consumerPackages = [
      ...CLEAN.consumerPackages,
      { path: "node_modules/omp-wire", name: "@oh-my-pi/omptype" },
    ];
    expect(sdkBoundaryFindings({ ...CLEAN, consumerPackages })).toEqual([
      "the consumer installs @oh-my-pi/omptype at node_modules/omp-wire",
    ]);
  });
});

describe("SDK declarations", () => {
  it("names an @oh-my-pi key and an npm alias to an @oh-my-pi package in the given sections", () => {
    const manifest = {
      dependencies: { effect: "4.1.7", wire: "npm:@oh-my-pi/pi-wire@19.2.1" },
      devDependencies: { "@oh-my-pi/pi-ai": "19.2.1", vitest: "npm:vitest@5.1.2" },
      peerDependencies: { "@oh-my-pi/pi-tui": "19.2.1" },
    };
    expect(sdkDeclarations(manifest, ["dependencies", "devDependencies"])).toEqual([
      "dependencies aliases wire to npm:@oh-my-pi/pi-wire@19.2.1",
      "devDependencies names @oh-my-pi/pi-ai",
    ]);
  });
});

describe("SDK scope folders of a consumer install", () => {
  /** A consumer folder with one manifest for each installed package path. */
  function consumer(packages: Readonly<Record<string, string>>): string {
    const dir = tempDir("package-smoke-consumer-");
    for (const [path, name] of Object.entries(packages)) {
      mkdirSync(join(dir, path), { recursive: true });
      writeFileSync(join(dir, path, "package.json"), JSON.stringify({ name, version: "1.0.0" }));
    }
    return dir;
  }

  it("finds an @oh-my-pi scope at the root and below a nested package", () => {
    const dir = consumer({
      "node_modules/effect": "effect",
      "node_modules/effect/node_modules/@oh-my-pi/wire": "omp-wire",
      "node_modules/@oh-my-pi/pi-ai": "@oh-my-pi/pi-ai",
    });
    const packageDirs = installedPackageDirs(join(dir, "node_modules"));
    expect([...consumerSdkScopeFolders(dir, packageDirs)].sort()).toEqual([
      "node_modules/@oh-my-pi",
      "node_modules/effect/node_modules/@oh-my-pi",
    ]);
  });

  it("finds no scope in an install without @oh-my-pi folders", () => {
    const dir = consumer({
      "node_modules/effect": "effect",
      "node_modules/effect/node_modules/@effect/platform-bun": "@effect/platform-bun",
    });
    const packageDirs = installedPackageDirs(join(dir, "node_modules"));
    expect(consumerSdkScopeFolders(dir, packageDirs)).toEqual([]);
  });
});

describe("source map check", () => {
  const BUNDLE_ID = "0a1b2c3d";
  const MAIN = "../src/main.ts";
  const SCAN = "../src/testGuard/scan.ts";
  const PARSER = "../../node_modules/@babel/parser/lib/index.js";
  /** A map as build:bundle writes it: each cli/src source with its text, each dependency source without. */
  const BUNDLE_MAP = {
    version: 3,
    debugId: BUNDLE_ID,
    sources: [MAIN, SCAN, PARSER],
    sourcesContent: ["main text", "scan text", null],
    mappings: "",
  } as const;

  it("passes the map of the bundle with the cli/src text and no dependency text", () => {
    expect(typeof sourceMapFindings, "sourceMapFindings is exported").toBe("function");
    // One row per install layout: hoisted, and Bun's isolated `node_modules/.bun/<scope>+<name>@<version>/`.
    const layouts = [
      BUNDLE_MAP,
      {
        ...BUNDLE_MAP,
        sources: [
          MAIN,
          SCAN,
          "../../node_modules/.bun/@babel+parser@8.1.5/node_modules/@babel/parser/lib/index.js",
        ],
      },
    ];
    expect(layouts.map((map) => sourceMapFindings(map, BUNDLE_ID))).toEqual([[], []]);
  });

  it.each([
    [
      "belongs to another bundle",
      { ...BUNDLE_MAP, debugId: "ffff" },
      [`debug id "ffff" differs from the bundle debug id "${BUNDLE_ID}"`],
    ],
    [
      "lists no parser source",
      { ...BUNDLE_MAP, sources: [MAIN, SCAN, "../../node_modules/effect/dist/index.js"] },
      ["no source under node_modules/@babel/parser/"],
    ],
    [
      "holds dependency source text",
      { ...BUNDLE_MAP, sourcesContent: ["main text", "scan text", "parser text"] },
      ["1 dependency source(s) with text"],
    ],
    [
      "drops the cli/src source text",
      { ...BUNDLE_MAP, sourcesContent: [null, null, null] },
      ["2 cli/src source(s) without text"],
    ],
    [
      "lists no cli/src/main.ts",
      { ...BUNDLE_MAP, sources: [SCAN, PARSER], sourcesContent: ["scan text", null] },
      ["no ../src/main.ts source"],
    ],
    [
      "holds a source entry that is not a string or null",
      { ...BUNDLE_MAP, sources: [[MAIN], SCAN, PARSER] },
      [
        "1 source entries that are neither a string nor null",
        "1 source text(s) at an entry that names no source",
        "no ../src/main.ts source",
      ],
    ],
    [
      "lists no sources",
      { debugId: BUNDLE_ID, sourcesContent: BUNDLE_MAP.sourcesContent },
      ["the map is not an object with a sources array"],
    ],
    [
      "holds an object as its sources",
      { ...BUNDLE_MAP, sources: { 0: MAIN } },
      ["the map is not an object with a sources array"],
    ],
    [
      "truncates its sourcesContent",
      { ...BUNDLE_MAP, sourcesContent: ["main text", "scan text"] },
      ["sourcesContent holds 2 entries for 3 sources"],
    ],
    [
      "holds an object in a content slot",
      { ...BUNDLE_MAP, sourcesContent: ["main text", "scan text", {}] },
      ["1 sourcesContent entries that are neither a string nor null"],
    ],
    [
      "holds text at an entry with no source",
      {
        ...BUNDLE_MAP,
        sources: [MAIN, SCAN, PARSER, null],
        sourcesContent: ["main text", "scan text", null, "stray text"],
      },
      ["1 source text(s) at an entry that names no source"],
    ],
    [
      "lists a lookalike parser path",
      {
        ...BUNDLE_MAP,
        sources: [MAIN, SCAN, "../src/fake_node_modules/@babel/parser/index.js"],
        sourcesContent: ["main text", "scan text", "fake parser text"],
      },
      ["no source under node_modules/@babel/parser/"],
    ],
    [
      "sets a sourceRoot",
      { ...BUNDLE_MAP, sourceRoot: "../../node_modules/example/dist" },
      ['the map sets sourceRoot "../../node_modules/example/dist"'],
    ],
    [
      "lists a path with an inner .. segment",
      { ...BUNDLE_MAP, sources: [MAIN, SCAN, "../../node_modules/@babel/parser/../../x/a.js"] },
      [
        "1 source path(s) outside the build:bundle path format",
        "no source under node_modules/@babel/parser/",
      ],
    ],
    [
      "lists a path with a . segment",
      { ...BUNDLE_MAP, sources: [MAIN, "../src/./testGuard/scan.ts", PARSER] },
      ["1 source path(s) outside the build:bundle path format"],
    ],
    [
      "lists an encoded dot segment",
      {
        ...BUNDLE_MAP,
        sources: [MAIN, SCAN, "../../node_modules/@babel/parser/%2e%2e/other.js"],
      },
      [
        "1 source path(s) outside the build:bundle path format",
        "no source under node_modules/@babel/parser/",
      ],
    ],
    [
      "lists a path with a query string",
      { ...BUNDLE_MAP, sources: [MAIN, `${SCAN}?raw`, PARSER] },
      ["1 source path(s) outside the build:bundle path format"],
    ],
    [
      "has a sections field beside flat fields",
      { ...BUNDLE_MAP, sections: [] },
      ["the map has a sections field: build:bundle writes no index map"],
    ],
    [
      "is an index map without flat fields",
      { version: 3, debugId: BUNDLE_ID, sections: [] },
      ["the map has a sections field: build:bundle writes no index map"],
    ],
  ])("names a map that %s", (_label, map, findings) => {
    expect(typeof sourceMapFindings, "sourceMapFindings is exported").toBe("function");
    expect(sourceMapFindings(map, BUNDLE_ID)).toEqual(findings);
  });
});

describe("consumer install", () => {
  it.each([
    ["unset", {}, ["add"]],
    ["0", { DOCKS_KIT_SMOKE_PREFER_OFFLINE: "0" }, ["add"]],
    ["1", { DOCKS_KIT_SMOKE_PREFER_OFFLINE: "1" }, ["add", "--prefer-offline"]],
  ])(
    "gives bun the tarball, with --prefer-offline only for a truthy DOCKS_KIT_SMOKE_PREFER_OFFLINE, and logs a placeholder (%s)",
    (_label, env, flags) => {
      const workDir = tempDir("package-smoke-install-");
      const tarball = join(workDir, "docks-kit-1.0.0.tgz");
      const spawned: Array<{ command: string; args: ReadonlyArray<string>; cwd: unknown }> = [];
      const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
      try {
        const consumerDir = installConsumer(workDir, tarball, env, (command, args, options) => {
          spawned.push({ command, args: [...args], cwd: options.cwd });
          return { pid: 0, output: [], stdout: "", stderr: "", status: 0, signal: null };
        });
        expect(spawned).toEqual([{ command: "bun", args: [...flags, tarball], cwd: consumerDir }]);
        expect(log.mock.calls).toEqual([
          [`[package-smoke] consumer bun ${[...flags, "<tarball>"].join(" ")}`],
        ]);
      } finally {
        log.mockRestore();
      }
    },
  );
});
