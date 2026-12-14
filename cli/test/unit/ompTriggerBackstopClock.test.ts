import { describe, expect, it } from "vitest";

import { chooseClock, clockStep, pairFault, timePair } from "../lib/ompTriggerBackstop";

const WINDOWS_TICK_MS = 15.625;
const LOOP_MS = 0.0005;
const MS_PER_CHAR = 0.0001;

const timeline = () => {
  let now = 0;
  return {
    advance: (ms: number): void => {
      now += ms;
    },
    exact: (): number => now,
    stepped: (step: number) => (): number => {
      now += LOOP_MS;
      return Math.floor(now / step) * step;
    },
  };
};

describe("clock of the trigger backstop", () => {
  it.each([
    [0.001, "processor"],
    [1, "wall"],
    [WINDOWS_TICK_MS, "wall"],
  ] as const)(
    "measures a processor clock step of %s ms and chooses the %s clock",
    (step, clock) => {
      const time = timeline();
      const measured = clockStep(time.stepped(step), time.exact);
      expect(measured).toBeCloseTo(step, 6);
      expect(chooseClock(measured, undefined)).toBe(clock);
    },
  );

  it("takes a forced clock whatever the step, and refuses another name", () => {
    expect(chooseClock(0.001, "wall")).toBe("wall");
    expect(chooseClock(WINDOWS_TICK_MS, "processor")).toBe("processor");
    expect(() => chooseClock(0.001, "cpu")).toThrow("--clock must be processor or wall, not cpu");
  });

  it("times a linear pair of a few milliseconds with the clock that it chooses for a 15.6 ms processor step", () => {
    const time = timeline();
    const clocks = { processor: time.stepped(WINDOWS_TICK_MS), wall: time.exact };
    const chosen = clocks[chooseClock(clockStep(clocks.processor, time.exact), undefined)];
    const regex = {
      test: (text: string): boolean => {
        time.advance(text.length * MS_PER_CHAR);
        return false;
      },
    };
    const pair = timePair(chosen, regex, "x".repeat(16_000), "x".repeat(64_000));
    expect(pair.smallMs).toBeCloseTo(16_000 * MS_PER_CHAR, 6);
    expect(pair.largeMs).toBeCloseTo(64_000 * MS_PER_CHAR, 6);
    expect(pairFault(pair)).toBeUndefined();
  });
});
