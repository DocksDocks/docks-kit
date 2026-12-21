import { Predicate } from "effect";

import manifest from "../../../SoT/toolchain.json" with { type: "json" };

/**
 * Read a tool's `verified` version from `SoT/toolchain.json`.
 *
 * A test that asserts a kit-driven install must derive the version from the
 * manifest. A hardcoded literal decays on the next pin bump: the assertion
 * either fails for the wrong reason or, when the literal feeds a `replace` or
 * a fixture argument, keeps passing while it proves nothing.
 */
export function verifiedVersion(tool: string): string {
  return manifestVersion(tool, "verified");
}

/** Read a tool's `floor` version from `SoT/toolchain.json`, for the same reason. */
export function floorVersion(tool: string): string {
  return manifestVersion(tool, "floor");
}

function manifestVersion(tool: string, key: "verified" | "floor"): string {
  const tools: Readonly<Record<string, unknown>> = manifest.tools;
  if (!(tool in tools)) {
    throw new Error(`toolchain manifest has no ${tool} entry`);
  }
  const entry = tools[tool];
  if (typeof entry !== "object" || !Predicate.hasProperty(entry, key)) {
    throw new Error(`toolchain entry ${tool} has no ${key} version`);
  }
  const version = entry[key];
  if (typeof version !== "string" || version === "") {
    throw new Error(`toolchain entry ${tool} has a non-string ${key} version`);
  }
  return version;
}
