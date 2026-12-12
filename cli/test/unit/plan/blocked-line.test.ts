import { describe, expect, it } from "vitest";

import {
  BLOCKED_GRAMMAR,
  formatBlocked,
  readBlocked,
  splitBlocked,
} from "../../../src/plan/blockedLine";

const malformedNote = (problem: string): string => `not ${BLOCKED_GRAMMAR}: ${problem}`;

describe("readBlocked", () => {
  it("reads a structured line of each kind", () => {
    for (const block of ["waiting", "stall", "paused"] as const)
      expect(
        readBlocked(`Blocked: ${block}: vendor fix; waits on GitHub support; review 2026-12-20`),
      ).toStrictEqual({
        kind: "structured",
        block,
        what: "vendor fix",
        waitsOn: "GitHub support",
        review: "2026-12-20",
      });
  });

  it("keeps a free-text reason as written, also one that starts with a kind word", () => {
    expect(readBlocked("Blocked: waiting on GitHub support\n\nNone.")).toStrictEqual({
      kind: "legacy",
      text: "waiting on GitHub support",
    });
    expect(readBlocked("blocked: Needs: a decision; soon")).toStrictEqual({
      kind: "legacy",
      text: "Needs: a decision; soon",
    });
  });

  it.each([
    ["waiting: ; waits on ops; review 2026-12-20", "no <what>"],
    ["stall: flaky gate; review 2026-12-20", "no waits on <who>"],
    ["paused: other work; waits on me", "no review <YYYY-MM-DD>"],
    ["paused: other work; waits on me; review soon", "no review <YYYY-MM-DD>"],
    ["waiting: fix; waits on ops; review 2026-02-30", "review 2026-02-30 is no calendar date"],
    ["waiting: fix; waits on ops; review 2026-12-20; extra", "a part after the review date"],
  ])("reads the malformed structured line %j as legacy with a note", (reason, problem) => {
    expect(readBlocked(`Blocked: ${reason}`)).toStrictEqual({
      kind: "legacy",
      text: reason,
      note: malformedNote(problem),
    });
  });

  it("reads only a Blocked line at the start of Open questions", () => {
    expect(readBlocked("None.")).toStrictEqual({ kind: "absent" });
    expect(readBlocked("None.\nBlocked: waiting on GitHub support")).toStrictEqual({
      kind: "absent",
    });
  });
});

describe("splitBlocked and formatBlocked", () => {
  it("replaces the Blocked line and the blank lines after it, and only at the start", () => {
    const section = "Blocked: an older reason\n\n  Owner: me\n\nNone.";
    const { line, rest } = splitBlocked(section);
    expect(line).toBe("Blocked: an older reason");
    expect(rest).toBe("Owner: me\n\nNone.");
    expect(formatBlocked(rest, "a new reason")).toBe("Blocked: a new reason\n\nOwner: me\n\nNone.");
    expect(formatBlocked(rest, undefined)).toBe("Owner: me\n\nNone.");
    expect(splitBlocked("None.\nBlocked: later")).toStrictEqual({
      line: undefined,
      rest: "None.\nBlocked: later",
    });
  });

  it("writes a lone Blocked line into an empty section", () => {
    expect(formatBlocked(splitBlocked("").rest, "waiting on GitHub support")).toBe(
      "Blocked: waiting on GitHub support",
    );
  });
});
