import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hasExited } from "../../../SoT/.omp/plugin/extensions/hygiene-sweep-core.ts";
import { processExited } from "../../src/runtime/processes";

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
});
