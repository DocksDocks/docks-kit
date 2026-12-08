import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  hasExited,
  LABEL_PATTERN as HYGIENE_LABEL_PATTERN,
} from "../../../SoT/.omp/plugin/extensions/hygiene-core.ts";
import { processExited } from "../../src/engine-native/processes";
import { LABEL_PATTERN } from "../../src/engine-native/scratch";

/** What `process.kill(pid, 0)` can do: return, or throw one of these values. */
const KILL_OUTCOMES: ReadonlyArray<readonly [string, () => never | true]> = [
  ["returns", () => true],
  [
    "throws ESRCH",
    () => {
      throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
    },
  ],
  [
    "throws EPERM",
    () => {
      throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
    },
  ],
  [
    "throws EINVAL",
    () => {
      throw Object.assign(new Error("kill EINVAL"), { code: "EINVAL" });
    },
  ],
  [
    "throws an error without a code",
    () => {
      throw new Error("kill failed");
    },
  ],
  [
    "throws a string",
    () => {
      throw "kill failed";
    },
  ],
];

afterEach(() => {
  vi.restoreAllMocks();
});

// The omp extension imports only `node:` modules, so hygiene-core.ts carries
// copies of CLI code. These tests keep each copy in step with its owner.
describe("hygiene-core copies", () => {
  it.each(KILL_OUTCOMES)("hasExited gives the answer of processExited when kill %s", (_, kill) => {
    vi.spyOn(process, "kill").mockImplementation(kill);

    expect(
      hasExited(4242),
      "change hygiene-core.ts hasExited together with processes.ts processExited",
    ).toBe(Effect.runSync(processExited(4242)));
  });

  it("LABEL_PATTERN accepts the scratch labels that the CLI accepts", () => {
    expect(
      HYGIENE_LABEL_PATTERN.source,
      "change hygiene-core.ts LABEL_PATTERN together with scratch.ts LABEL_PATTERN",
    ).toBe(LABEL_PATTERN.source);
  });
});
