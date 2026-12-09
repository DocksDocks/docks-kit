import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  hasExited,
  LABEL_PATTERN as HYGIENE_LABEL_PATTERN,
} from "../../../SoT/.omp/plugin/extensions/hygiene-core.ts";
import { processExited } from "../../src/engine-native/processes";
import { LABEL_PATTERN } from "../../src/engine-native/scratch";

const ESRCH = (): never => {
  throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
};

/**
 * What `process.kill(pid, 0)` can do: return, or throw one of these values,
 * and whether the process has exited after that outcome.
 */
const KILL_OUTCOMES: ReadonlyArray<readonly [string, () => never | true, boolean]> = [
  ["returns", () => true, false],
  ["throws ESRCH", ESRCH, true],
  [
    "throws EPERM",
    () => {
      throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
    },
    false,
  ],
  [
    "throws EINVAL",
    () => {
      throw Object.assign(new Error("kill EINVAL"), { code: "EINVAL" });
    },
    false,
  ],
  [
    "throws an error without a code",
    () => {
      throw new Error("kill failed");
    },
    false,
  ],
  [
    "throws a string",
    () => {
      throw "kill failed";
    },
    false,
  ],
];

const STUBBED_PID = 4242;

/** Scratch labels and whether the CLI accepts them. */
const LABELS: ReadonlyArray<readonly [string, boolean]> = [
  ["a", true],
  ["0", true],
  ["build.v2_x-y", true],
  ["a".repeat(64), true],
  ["a".repeat(65), false],
  ["", false],
  [".hidden", false],
  ["-flag", false],
  ["_x", false],
  ["a/b", false],
  ["../a", false],
  ["a b", false],
  ["a\n", false],
  ["é", false],
];

afterEach(() => {
  vi.restoreAllMocks();
});

// The omp extension imports only `node:` modules, so hygiene-core.ts carries
// copies of CLI code. These tests keep each copy in step with its owner.
describe("hygiene-core copies", () => {
  it.each(KILL_OUTCOMES)(
    "hasExited gives the answer of processExited when kill %s",
    (_, outcome, exited) => {
      // Only a probe of STUBBED_PID with signal 0 gets `outcome`. Any other PID
      // or signal gets the opposite answer, so a copy that probes the wrong
      // process or sends a real signal gives a wrong result.
      const kill = vi
        .spyOn(process, "kill")
        .mockImplementation((pid: number, signal?: string | number) =>
          pid === STUBBED_PID && signal === 0 ? outcome() : exited ? true : ESRCH(),
        );

      expect(Effect.runSync(processExited(STUBBED_PID))).toBe(exited);
      expect(
        hasExited(STUBBED_PID),
        "change hygiene-core.ts hasExited together with processes.ts processExited",
      ).toBe(exited);
      expect(kill.mock.calls).toEqual([
        [STUBBED_PID, 0],
        [STUBBED_PID, 0],
      ]);
    },
  );

  it("LABEL_PATTERN accepts the scratch labels that the CLI accepts, on each call", () => {
    // Three passes over the list find a matcher that keeps state between calls.
    const answers = (pattern: RegExp): Array<boolean> =>
      [1, 2, 3].flatMap(() => LABELS.map(([label]) => pattern.test(label)));
    const expected = [1, 2, 3].flatMap(() => LABELS.map(([, accepted]) => accepted));

    expect(answers(LABEL_PATTERN)).toEqual(expected);
    expect(
      answers(HYGIENE_LABEL_PATTERN),
      "change hygiene-core.ts LABEL_PATTERN together with scratch.ts LABEL_PATTERN",
    ).toEqual(expected);
  });
});
