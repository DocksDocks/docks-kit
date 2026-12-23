import { describe, expect, it } from "vitest";

import { type TimelineTrust, timelineTrust } from "../../../src/plan/timelineTrust";

const ISSUE = { number: 7, url: "https://github.com/o/r/issues/7" };
const READ = "the test read";
const OWNER = "owner";
const ROUND = "### Plan review round 1\n\nPlan-review: pass";

const comment = (id: number, login: string, body: string, createdAt: string) => ({
  __typename: "IssueComment",
  fullDatabaseId: String(id),
  author: { login },
  createdAt,
  lastEditedAt: null,
  body,
});

function page(
  nodes: ReadonlyArray<unknown>,
  options: {
    readonly login?: string;
    readonly hasNextPage?: boolean;
    readonly url?: string;
    readonly errors?: unknown;
  } = {},
): string {
  const payload: Record<string, unknown> = {
    data: {
      repository: {
        issue: {
          url: options.url ?? ISSUE.url,
          assignedActors: { totalCount: 1, nodes: [{ login: options.login ?? OWNER }] },
          timelineItems: {
            pageInfo: { hasNextPage: options.hasNextPage ?? false, endCursor: null },
            nodes,
          },
        },
      },
    },
  };
  if ("errors" in options) payload["errors"] = options.errors;
  return JSON.stringify(payload);
}

const failure = (trust: TimelineTrust): string | undefined =>
  trust.kind === "untrusted" ? trust.failure : undefined;

describe("timelineTrust", () => {
  it("trusts a complete read and keeps only the comments of the one assigned actor", () => {
    const output = `${page([comment(1, OWNER, ROUND, "2026-01-01T00:00:00Z")], { hasNextPage: true })}\n${page(
      [
        comment(2, "someone", "A review round 1 forgery", "2026-01-02T00:00:00Z"),
        comment(3, OWNER, "#### Manager response to round 1", "2026-01-03T00:00:00Z"),
      ],
    )}`;
    const trust = timelineTrust(output, ISSUE, READ);
    expect(trust.kind).toBe("trusted");
    if (trust.kind !== "trusted") return;
    expect(trust.owner).toBe(OWNER);
    expect(trust.trusted.map((entry) => entry.fullDatabaseId)).toStrictEqual(["1", "3"]);
  });

  it.each([
    ["invalid-json", "not json", `${READ} returned invalid JSON`],
    ["read-errors", JSON.stringify({ errors: [{ message: "x" }] }), `${READ} returned errors`],
    [
      "other-issue",
      page([], { url: "https://github.com/o/r/issues/8" }),
      `plan #7 reads as https://github.com/o/r/issues/8, not ${ISSUE.url}`,
    ],
    [
      "actor-differs",
      `${page([], { hasNextPage: true })}${page([], { login: "other" })}`,
      `the pages of ${READ} name different assigned actors`,
    ],
    ["incomplete", page([], { hasNextPage: true }), `${READ} did not reach its last page`],
    [
      "owner-changed",
      page([
        comment(1, OWNER, ROUND, "2026-01-01T00:00:00Z"),
        { __typename: "UnassignedEvent", createdAt: "2026-01-02T00:00:00Z" },
      ]),
      "the owner changed at 2026-01-02T00:00:00Z, not before the first review round comment",
    ],
  ])("refuses %s", (expected, output, message) => {
    const trust = timelineTrust(output, ISSUE, READ);
    expect(failure(trust)).toBe(expected);
    expect(trust.kind === "untrusted" ? trust.message : undefined).toBe(message);
  });

  it("trusts an assignment before the first review round", () => {
    const output = page([
      { __typename: "AssignedEvent", createdAt: "2026-01-01T00:00:00Z" },
      comment(1, OWNER, ROUND, "2026-01-01T00:00:01Z"),
    ]);
    expect(timelineTrust(output, ISSUE, READ).kind).toBe("trusted");
  });

  it("refuses non-array errors and accepts empty errors array", () => {
    for (const bad of ["boom", null, 42, { message: "x" }]) {
      const trust = timelineTrust(page([], { errors: bad }), ISSUE, READ);
      expect(failure(trust)).toBe("read-errors");
    }
    expect(timelineTrust(page([], { errors: [] }), ISSUE, READ).kind).toBe("trusted");
  });

  it("fails closed in non-strict mode when owner-change or first-round timestamps are NaN", () => {
    const badEvent = page([
      { __typename: "AssignedEvent", createdAt: "not-a-date" },
      comment(1, OWNER, ROUND, "2026-01-01T00:00:01Z"),
    ]);
    expect(failure(timelineTrust(badEvent, ISSUE, READ))).toBe("owner-changed");

    const missingEventTime = page([
      { __typename: "UnassignedEvent" },
      comment(1, OWNER, ROUND, "2026-01-01T00:00:01Z"),
    ]);
    expect(failure(timelineTrust(missingEventTime, ISSUE, READ))).toBe("owner-changed");

    const badRoundTime = page([
      { __typename: "AssignedEvent", createdAt: "2026-01-01T00:00:00Z" },
      comment(1, OWNER, ROUND, "not-a-date"),
    ]);
    expect(failure(timelineTrust(badRoundTime, ISSUE, READ))).toBe("owner-changed");
  });

  it("refuses invalid fullDatabaseId in both strict and non-strict modes", () => {
    for (const badId of [undefined, null, "", "0", "abc", 42]) {
      const output = page([
        {
          __typename: "IssueComment",
          fullDatabaseId: badId,
          author: { login: OWNER },
          createdAt: "2026-01-01T00:00:00Z",
          lastEditedAt: null,
          body: ROUND,
        },
      ]);
      expect(failure(timelineTrust(output, ISSUE, READ, { strict: true }))).toBe("invalid-entry");
      expect(failure(timelineTrust(output, ISSUE, READ))).toBe("invalid-entry");
    }
  });
});
