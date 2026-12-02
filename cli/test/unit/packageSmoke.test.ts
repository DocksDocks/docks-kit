import { describe, expect, it } from "vitest";
import {
  sdkBoundaryFindings,
  sdkDeclarations,
  startTimeWithinLimit,
} from "../../scripts/package-smoke";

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
    consumerHasSdkScope: false,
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
    expect(sdkBoundaryFindings({ ...CLEAN, consumerHasSdkScope: true, consumerPackages })).toEqual([
      "the consumer has node_modules/@oh-my-pi",
      "the consumer installs @oh-my-pi/pi-ai at node_modules/@oh-my-pi/pi-ai",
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
