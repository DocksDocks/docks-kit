import { describe, expect, it } from "vitest";
import { sdkBoundaryFindings, startTimeWithinLimit } from "../../scripts/package-smoke";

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
    consumerSdkPaths: [],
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

  it("fails a tarball entry below cli/sdk-check", () => {
    const tarballMembers = [...CLEAN.tarballMembers, "package/cli/sdk-check/witness.ts"];
    expect(sdkBoundaryFindings({ ...CLEAN, tarballMembers })).toEqual([
      "package/cli/sdk-check/witness.ts",
    ]);
  });

  it("fails an @oh-my-pi folder in the consumer install", () => {
    const consumerSdkPaths = ["node_modules/@oh-my-pi", "node_modules/@oh-my-pi/pi-ai"];
    expect(sdkBoundaryFindings({ ...CLEAN, consumerSdkPaths })).toEqual([
      "the consumer installs node_modules/@oh-my-pi",
      "the consumer installs node_modules/@oh-my-pi/pi-ai",
    ]);
  });
});
