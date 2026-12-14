import { describe, expect, it } from "vitest";

import { scanFences, type FenceRules } from "../../../src/plan/records";

const T = true;
const F = false;

const CASES: ReadonlyArray<{
  readonly name: string;
  readonly lines: ReadonlyArray<string>;
  readonly fenced: Readonly<Record<FenceRules, ReadonlyArray<boolean>>>;
}> = [
  {
    name: "a closer after spaces",
    lines: ["```", "x", "  ```", "y"],
    fenced: { strict: [T, T, T, T], legacy: [T, T, T, F], comment: [T, T, T, F] },
  },
  {
    name: "an opener after spaces",
    lines: ["  ```", "x", "```"],
    fenced: { strict: [F, F, T], legacy: [T, T, T], comment: [F, F, T] },
  },
  {
    name: "a backtick in the info string of a backtick opener",
    lines: ["``` a`b", "x"],
    fenced: { strict: [F, F], legacy: [T, T], comment: [F, F] },
  },
  {
    name: "a carriage return in the info string",
    lines: ["```js\r", "x", "```"],
    fenced: { strict: [F, F, T], legacy: [T, T, T], comment: [T, T, T] },
  },
];

describe("fence rules of plan bodies and review comments", () => {
  for (const { name, lines, fenced } of CASES)
    for (const rules of ["strict", "legacy", "comment"] as const)
      it(`${rules} rules read ${name}`, () => {
        expect(scanFences(lines, rules).fenced).toStrictEqual(fenced[rules]);
      });
});
