import { describe, expect, it } from "vitest";
import { inspectSourceMap, startTimeWithinLimit } from "../../scripts/package-smoke";

const STARTS = { bundle: 60.3, checkout: 162.0, bun: 3.8 } as const;

describe("start-time gate", () => {
  // A loaded host delays every process start alike, so the delay must not
  // decide the verdict.
  it.each([0, 40, 200])("keeps the verdict when every start is %i ms later", (delay) => {
    expect(
      startTimeWithinLimit({
        bundle: STARTS.bundle + delay,
        checkout: STARTS.checkout + delay,
        bun: STARTS.bun + delay,
      }),
    ).toBe(true);
  });

  it("accepts exactly half the checkout launcher start above Bun", () => {
    expect(startTimeWithinLimit({ bundle: 87, checkout: 162, bun: 12 })).toBe(true);
  });

  it("fails a bundle that saves less than half of the checkout launcher start above Bun", () => {
    expect(startTimeWithinLimit({ bundle: 100, checkout: 162, bun: 12 })).toBe(false);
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
    expect(layouts.map((map) => inspectSourceMap(map, BUNDLE_ID).findings)).toEqual([[], []]);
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
    expect(inspectSourceMap(map, BUNDLE_ID).findings).toEqual(findings);
  });
});
