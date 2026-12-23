import { createHash } from "node:crypto";
import { join, resolve } from "node:path";

import { Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";

import { baseBlob } from "../../../src/plan/checkout";
import { runPlanWithServices } from "../../../src/plan/commands";
import {
  BRANCH_NAME,
  chunksOf,
  DAY_MS,
  gitBlobId,
  isCalendarDate,
  isCalendarTime,
  parseCalendarDate,
  sha256Hex,
} from "../../../src/plan/core";
import { gitResult, parseCatFileBatchBlobs, requireGit, runGit } from "../../../src/plan/git";
import { classifyGraphqlBatch, graphqlErrorMessage } from "../../../src/plan/graphqlBatch";
import { landConfirm, MERGED_EVENT_QUERY } from "../../../src/plan/landing";
import {
  PlanOutput,
  printErrorLine,
  printLine,
  writeError,
  writeOut,
} from "../../../src/plan/output";
import { boundReceipt } from "../../../src/plan/receipts";
import type { ReceiptCandidate } from "../../../src/plan/reviews";
import {
  PlanFiles,
  PlanProcess,
  PlanRepository,
  PlanWaits,
  type ProcessOptions,
  type ProcessResult,
  type PublicationWindow,
} from "../../../src/plan/services";

const HOST = "github.com";
const OWNER = "DocksDocks";
const NAME = "fixture";
const PR = "7";
const HEAD = "a1".repeat(20);
const BASE = "b2".repeat(20);
const MERGE = "d4".repeat(20);

const okProcess = (stdout: string, stderr = "", status: number | null = 0): ProcessResult => ({
  status,
  stdout,
  stderr,
  error: undefined,
});

function mockProcessLayer(
  handler: (
    command: string,
    args: ReadonlyArray<string>,
    options?: ProcessOptions,
  ) => ProcessResult,
): Layer.Layer<PlanProcess> {
  return Layer.succeed(
    PlanProcess,
    PlanProcess.of({
      run: (command, args, options) => Effect.succeed(handler(command, args, options)),
      runAsync: (command, args, options) => Effect.succeed(handler(command, args, options)),
      runTimed: (command, args, options) =>
        Effect.succeed({
          result: handler(command, args, options),
          ended: { monotonic: 0n, wall: 0, uptime: 0 },
        }),
      runStartingBy: (_window, command, args, options) =>
        Effect.succeed(handler(command, args, options)),
      setDeadline: () => Effect.void,
      setWindow: () => Effect.void,
      windowClosed: () => Effect.succeed(false),
    }),
  );
}

function makeReceipt(id: string, urlLine: string, pendingId: string): ReceiptCandidate {
  return {
    comment: {
      fullDatabaseId: id,
      body: `${urlLine}\nFor: ${pendingId}`,
      createdAt: "2026-01-01T00:00:00Z",
      author: { login: "plan-agent" },
    },
    lines: [urlLine, `For: ${pendingId}`],
  };
}

describe("core helpers and receipts", () => {
  it("computes sha256Hex for strings and byte arrays", () => {
    const expected = createHash("sha256").update("hello docks", "utf8").digest("hex");
    expect(sha256Hex("hello docks")).toBe(expected);
    expect(sha256Hex(Buffer.from("hello docks", "utf8"))).toBe(expected);
    expect(sha256Hex(new Uint8Array([104, 101, 108, 108, 111]))).toBe(sha256Hex("hello"));
  });

  it("computes gitBlobId for sha1 and sha256 object formats", () => {
    const payload = Buffer.from("plan body\n", "utf8");
    const expectedSha1 = createHash("sha1")
      .update(`blob ${payload.byteLength}\0`)
      .update(payload)
      .digest("hex");
    const expectedSha256 = createHash("sha256")
      .update(`blob ${payload.byteLength}\0`)
      .update(payload)
      .digest("hex");
    expect(gitBlobId(payload, "sha1")).toBe(expectedSha1);
    expect(gitBlobId(payload, "sha256")).toBe(expectedSha256);
    expect(gitBlobId(payload, "sha1")).toHaveLength(40);
    expect(gitBlobId(payload, "sha256")).toHaveLength(64);
  });

  it("splits arrays with chunksOf and rejects non-positive sizes", () => {
    expect(chunksOf([], 3)).toEqual([]);
    expect(chunksOf([1, 2, 3, 4], 2)).toEqual([
      [1, 2],
      [3, 4],
    ]);
    expect(chunksOf([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(() => chunksOf([1], 0)).toThrow(RangeError);
    expect(() => chunksOf([1], -2)).toThrow(RangeError);
    expect(() => chunksOf([1], 1.5)).toThrow(RangeError);
  });

  it("validates calendar dates, calendar timestamps, DAY_MS, and BRANCH_NAME", () => {
    expect(DAY_MS).toBe(86_400_000);
    expect(parseCalendarDate("2024-02-29")).toBe(Date.UTC(2024, 1, 29));
    expect(isCalendarDate("2024-02-29")).toBe(true);
    expect(parseCalendarDate("2023-02-29")).toBeUndefined();
    expect(isCalendarDate("2023-02-29")).toBe(false);
    expect(isCalendarDate("2024-04-31")).toBe(false);
    expect(isCalendarDate("2024-2-01")).toBe(false);
    expect(isCalendarTime("2024-02-29T12:34:56Z")).toBe(true);
    expect(isCalendarTime("2024-02-29T12:34:56.789Z")).toBe(true);
    expect(isCalendarTime("2023-02-29T12:34:56Z")).toBe(false);
    expect(BRANCH_NAME.test("main")).toBe(true);
    expect(BRANCH_NAME.test("release/v1.0_rc-1")).toBe(true);
    expect(BRANCH_NAME.test("bad branch")).toBe(false);
  });

  it("validates and deduplicates receipts via boundReceipt", () => {
    expect(boundReceipt([], "100")).toBeUndefined();
    const first = makeReceipt(
      "201",
      "Follow-up issue: https://github.com/DocksDocks/fixture/issues/9",
      "100",
    );
    const same = makeReceipt(
      "202",
      "Follow-up issue: https://github.com/DocksDocks/fixture/issues/9",
      "100",
    );
    const other = makeReceipt(
      "203",
      "Follow-up issue: https://github.com/DocksDocks/fixture/issues/10",
      "100",
    );
    expect(boundReceipt([first, same], "100")).toBe(first);
    expect(() => boundReceipt([first, other], "100")).toThrow(
      "the pending response 100 has receipts for 2 follow-up issues",
    );
    const bad = makeReceipt("204", "Follow-up issue: not-a-url", "100");
    expect(() => boundReceipt([bad], "100")).toThrow(
      "the receipt 204 of the pending response 100 holds Follow-up issue: not-a-url, which names no issue URL",
    );
  });
});

describe("GraphQL batch-alias classification", () => {
  const aliases = new Set(["i1", "i2"]);

  it("classifies empty errors: [] cleanly", () => {
    const classified = classifyGraphqlBatch(
      { data: { repository: { i1: { state: "OPEN" }, i2: { state: "CLOSED" } } }, errors: [] },
      { aliases },
    );
    expect(classified.hasRepo).toBe(true);
    expect(classified.hasErrorsKey).toBe(true);
    expect(classified.malformedErrors).toBe(false);
    expect(classified.errors).toEqual([]);
    expect(classified.globalErrors).toEqual([]);
    expect(classified.aliasErrors.size).toBe(0);
    expect(classified.fieldErrors.size).toBe(0);
  });

  it("classifies malformed errors", () => {
    for (const bad of ["boom", 42, null, { message: "not an array" }]) {
      const classified = classifyGraphqlBatch(
        { data: { repository: {} }, errors: bad },
        { aliases },
      );
      expect(classified.hasErrorsKey).toBe(true);
      expect(classified.malformedErrors).toBe(true);
      expect(classified.errors).toEqual([]);
    }
  });

  it("routes per-alias, field-local, and global errors distinctly", () => {
    const aliasErr = { path: ["repository", "i1"], message: "Could not resolve issue" };
    const fieldErr = {
      path: ["repository", "i2", "labeledEvents"],
      message: "Could not resolve labeledEvents",
    };
    const globalNoPath = { message: "Rate limit exceeded" };
    const globalUnknownAlias = { path: ["repository", "i99"], message: "Unknown alias" };
    const classified = classifyGraphqlBatch(
      {
        data: { repository: { i1: null, i2: { url: "https://example.com" } } },
        errors: [aliasErr, fieldErr, globalNoPath, globalUnknownAlias],
      },
      {
        aliases,
        fieldErrorPredicates: (_alias, fieldName) => fieldName === "labeledEvents",
      },
    );
    expect(classified.malformedErrors).toBe(false);
    expect(classified.aliasErrors.get("i1")).toEqual([aliasErr]);
    expect(classified.aliasErrors.has("i2")).toBe(false);
    expect(classified.fieldErrors.get("i2")?.get("labeledEvents")).toEqual([fieldErr]);
    expect(classified.globalErrors).toEqual([globalNoPath, globalUnknownAlias]);
  });

  it("treats non-null node alias errors as global when requireMissingNode is set", () => {
    const partialErr = { path: ["repository", "i1", "body"], message: "partial failure" };
    const missingErr = { path: ["repository", "i2"], message: "missing issue" };
    const classified = classifyGraphqlBatch(
      {
        data: { repository: { i1: { number: 1 }, i2: null } },
        errors: [partialErr, missingErr],
      },
      { aliases, requireMissingNode: true },
    );
    expect(classified.globalErrors).toEqual([partialErr]);
    expect(classified.aliasErrors.get("i2")).toEqual([missingErr]);
    expect(graphqlErrorMessage(partialErr)).toBe("partial failure");
    expect(graphqlErrorMessage({ message: 500 })).toBe("500");
    expect(graphqlErrorMessage({ message: false })).toBe("false");
    expect(graphqlErrorMessage({ message: null })).toBe("malformed errors");
  });
});

describe("confirmLanding check 1 GraphQL error handling", () => {
  const repoGitDir = resolve("/tmp/repo/.git");
  const landingFile = (kind: "deviation" | "confirmed") =>
    join(repoGitDir, "docks-review", `land-${PR}.${kind}`);

  function runLandConfirmWithGraphql(graphqlReply: ProcessResult) {
    const calls: Array<readonly [string, ReadonlyArray<string>]> = [];
    const written = new Map<string, string>();
    const removed: Array<string> = [];
    const stdout: Array<string> = [];
    const stderr: Array<string> = [];

    const record = [
      `host ${HOST}`,
      `repository ${OWNER}/${NAME}`,
      "default main",
      `pull request ${PR}`,
      `head ${HEAD}`,
      `base ${BASE}`,
      "path unattended",
      "",
    ].join("\n");

    const processes = mockProcessLayer((command, args) => {
      calls.push([command, args]);
      if (command === "git" && args.includes("--version")) return okProcess("git version 2.45.0\n");
      if (command === "git" && args.includes("--git-common-dir"))
        return okProcess(`${repoGitDir}\n`);
      if (command === "gh" && args[0] === "api" && args[1] === "graphql") return graphqlReply;
      if (command === "gh" && args.some((arg) => arg.includes(`compare/${MERGE}...main`)))
        return okProcess(JSON.stringify({ status: "identical" }));
      if (command === "gh" && args.some((arg) => arg.includes(`commits/${MERGE}`)))
        return okProcess(JSON.stringify({ parents: [{ sha: BASE }, { sha: HEAD }] }));
      return okProcess("", "unexpected call", 1);
    });

    const files = Layer.succeed(
      PlanFiles,
      PlanFiles.of({
        ...PlanFiles.direct,
        ensurePrivateDirectory: () => Effect.void,
        readBytes: (target) => {
          const key = Buffer.isBuffer(target) ? target.toString("latin1") : target;
          return Effect.succeed(
            key.endsWith(`land-${PR}.record`) ? Buffer.from(record, "utf8") : undefined,
          );
        },
        writeFile: (target, data) => {
          const key = Buffer.isBuffer(target) ? target.toString("latin1") : target;
          written.set(key, data);
          return Effect.void;
        },
        chmod: () => Effect.void,
        remove: (target) => {
          removed.push(Buffer.isBuffer(target) ? target.toString("latin1") : target);
          return Effect.void;
        },
      }),
    );

    const output = {
      writeOut: (chunk: string | Uint8Array) => {
        stdout.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      },
      writeError: (chunk: string | Uint8Array) => {
        stderr.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      },
    };

    const effect = landConfirm(["--pr", PR, "--merge", MERGE, "--base", BASE, "--head", HEAD]).pipe(
      Effect.result,
      Effect.provide(Layer.merge(processes, files)),
      Effect.provideService(PlanOutput, output),
    );

    return Effect.runPromise(effect).then((outcome) => ({
      outcome,
      calls,
      written,
      removed,
      stdout: stdout.join(""),
      stderr: stderr.join(""),
    }));
  }

  const mergedPayload = {
    repository: {
      pullRequest: {
        state: "MERGED",
        mergeCommit: { oid: MERGE },
        timelineItems: { nodes: [{ mergeRefName: "main", commit: { oid: MERGE } }] },
      },
    },
  };

  it("fails check 1 when GraphQL returns errors even if pullRequest is MERGED with matching oid", async () => {
    const result = await runLandConfirmWithGraphql(
      okProcess(
        JSON.stringify({
          data: mergedPayload,
          errors: [{ message: "partial timeline error" }],
        }),
      ),
    );
    expect(result.outcome._tag).toBe("Failure");
    if (result.outcome._tag === "Failure") {
      expect(result.outcome.failure.message).toBe(
        "land-confirm: check 1 merged failed: gh api graphql returned errors: partial timeline error; report a landing deviation and run no later step",
      );
    }
    const ghCalls = result.calls.filter(([command]) => command === "gh");
    expect(ghCalls).toHaveLength(1);
    expect(ghCalls[0]?.[1]).toEqual([
      "api",
      "graphql",
      "--hostname",
      HOST,
      "-f",
      `owner=${OWNER}`,
      "-f",
      `repo=${NAME}`,
      "-F",
      `number=${PR}`,
      "-f",
      `query=${MERGED_EVENT_QUERY}`,
    ]);
    expect(result.written.has(landingFile("deviation"))).toBe(true);
    expect(result.written.has(landingFile("confirmed"))).toBe(false);
  });

  it("fails check 1 when GraphQL returns malformed errors alongside MERGED data", async () => {
    const result = await runLandConfirmWithGraphql(
      okProcess(JSON.stringify({ data: mergedPayload, errors: "malformed" })),
    );
    expect(result.outcome._tag).toBe("Failure");
    if (result.outcome._tag === "Failure") {
      expect(result.outcome.failure.message).toBe(
        "land-confirm: check 1 merged failed: gh api graphql returned errors: malformed errors; report a landing deviation and run no later step",
      );
    }
  });

  it("preserves check 1 gh exit, timeout, invalid JSON, and missing-data diagnostics", async () => {
    const failed = await runLandConfirmWithGraphql(okProcess("", "gh: HTTP 502\n", 1));
    expect(failed.outcome._tag).toBe("Failure");
    if (failed.outcome._tag === "Failure") {
      expect(failed.outcome.failure.message).toBe(
        `land-confirm: check 1 merged failed: cannot read pull request ${PR}: gh: HTTP 502; report a landing deviation and run no later step`,
      );
    }
    expect(failed.written.has(landingFile("deviation"))).toBe(true);
    expect(failed.written.has(landingFile("confirmed"))).toBe(false);

    const exitOnly = await runLandConfirmWithGraphql(okProcess("", "", 1));
    expect(exitOnly.outcome._tag).toBe("Failure");
    if (exitOnly.outcome._tag === "Failure") {
      expect(exitOnly.outcome.failure.message).toBe(
        `land-confirm: check 1 merged failed: cannot read pull request ${PR}: exit 1; report a landing deviation and run no later step`,
      );
    }

    const timedOut = await runLandConfirmWithGraphql({
      status: null,
      stdout: "",
      stderr: "",
      error: Object.assign(new Error("spawnSync gh ETIMEDOUT"), { code: "ETIMEDOUT" }),
    });
    expect(timedOut.outcome._tag).toBe("Failure");
    if (timedOut.outcome._tag === "Failure") {
      expect(timedOut.outcome.failure.message).toBe(
        "land-confirm: check 1 merged failed: gh api graphql did not finish within its deadline; report a landing deviation and run no later step",
      );
    }

    const invalidJson = await runLandConfirmWithGraphql(okProcess("{not json"));
    expect(invalidJson.outcome._tag).toBe("Failure");
    if (invalidJson.outcome._tag === "Failure") {
      expect(invalidJson.outcome.failure.message).toBe(
        `land-confirm: check 1 merged failed: cannot read pull request ${PR}: gh returned invalid JSON; report a landing deviation and run no later step`,
      );
    }

    const missingData = await runLandConfirmWithGraphql(okProcess(JSON.stringify({})));
    expect(missingData.outcome._tag).toBe("Failure");
    if (missingData.outcome._tag === "Failure") {
      expect(missingData.outcome.failure.message).toBe(
        `land-confirm: check 1 merged failed: pull request ${PR} is undefined, not MERGED; report a landing deviation and run no later step`,
      );
    }
  });

  it("passes check 1 when GraphQL returns empty errors: [] with valid MERGED data", async () => {
    const result = await runLandConfirmWithGraphql(
      okProcess(JSON.stringify({ data: mergedPayload, errors: [] })),
    );
    expect(result.outcome._tag).toBe("Success");
    expect(result.stdout).toContain("land-confirm: the landing holds (unattended path)\n");
    expect(result.written.has(landingFile("confirmed"))).toBe(true);
  });
});

describe("shared git wrapper, cat-file batch framing, and PlanOutput", () => {
  it("uses caller-supplied prefix with no hardcoded dispositions default", async () => {
    const failing = mockProcessLayer(() => okProcess("", "fatal: bad revision\n", 128));
    const customError = await Effect.runPromise(
      runGit(["rev-parse", "HEAD"], { prefix: "custom-cmd: refused: " }).pipe(
        Effect.flip,
        Effect.provide(failing),
      ),
    );
    expect(customError.message).toBe(
      "custom-cmd: refused: git rev-parse HEAD failed: fatal: bad revision",
    );

    const bareError = await Effect.runPromise(
      gitResult(["status"], { prefix: "" }).pipe(Effect.flip, Effect.provide(failing)),
    );
    expect(bareError.message).toBe("git status failed: fatal: bad revision");
    expect(bareError.message).not.toContain("dispositions: refused:");

    const oldGit = mockProcessLayer(() => okProcess("git version 2.30.0\n"));
    const versionError = await Effect.runPromise(
      requireGit(45, "my-check", "my-check: refused: ").pipe(Effect.flip, Effect.provide(oldGit)),
    );
    expect(versionError.message).toBe(
      "my-check: refused: my-check needs Git 2.45 or later, and git reports git version 2.30.0",
    );
  });

  it("parses cat-file --batch blobs while skipping missing and non-blob entries", () => {
    const spoofed = "e5".repeat(20);
    const commitPayload = `${spoofed} blob 5\nspoof`;
    const output = [
      `${HEAD} missing`,
      `${BASE} commit ${commitPayload.length}`,
      commitPayload,
      `${MERGE} blob 5`,
      "hello",
      `${"c3".repeat(20)} blob 0`,
      "",
      "",
    ].join("\n");
    const parsed = parseCatFileBatchBlobs(output);
    expect(parsed.size).toBe(2);
    expect(parsed.get(MERGE)).toBe("hello");
    expect(parsed.get("c3".repeat(20))).toBe("");
    expect(parsed.has(HEAD)).toBe(false);
    expect(parsed.has(BASE)).toBe(false);
    expect(parsed.has(spoofed)).toBe(false);
  });

  it("routes checkout and output helpers through PlanOutput", async () => {
    const out: Array<string> = [];
    const err: Array<string> = [];
    const capture = {
      writeOut: (chunk: string | Uint8Array) => {
        out.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("latin1"));
      },
      writeError: (chunk: string | Uint8Array) => {
        err.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("latin1"));
      },
    };
    const exit = await Effect.runPromise(
      Effect.gen(function* () {
        yield* printLine("line");
        yield* writeOut(Buffer.from("raw", "latin1"));
        yield* printErrorLine("err-line");
        yield* writeError(Buffer.from("err-raw", "latin1"));
        return yield* baseBlob([]);
      }).pipe(
        Effect.provide(
          Layer.merge(
            mockProcessLayer(() => okProcess("")),
            Layer.succeed(PlanFiles, PlanFiles.direct),
          ),
        ),
        Effect.provideService(PlanOutput, capture),
      ),
    );
    expect(exit).toBe(2);
    expect(out.join("")).toBe("line\nraw");
    expect(err.join("")).toBe("err-line\nerr-rawusage: docks-kit plan base-blob <commit> <path>\n");
  });

  it("runs plan commands in process via runPlanWithServices without requiring FileSystem", async () => {
    const out: Array<string> = [];
    const err: Array<string> = [];
    const capture = {
      writeOut: (chunk: string | Uint8Array) => {
        out.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      },
      writeError: (chunk: string | Uint8Array) => {
        err.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      },
    };
    const services = Layer.mergeAll(
      mockProcessLayer((command, args) => {
        if (command === "git" && args.includes("ls-tree"))
          return okProcess(`100644 blob ${HEAD}\tREADME.md\0`);
        return okProcess("");
      }),
      Layer.succeed(PlanFiles, PlanFiles.direct),
      PlanWaits.layer,
      PlanRepository.layer,
    );

    const okCode = await Effect.runPromise(
      runPlanWithServices(["base-blob", BASE, "README.md"]).pipe(
        Effect.provide(services),
        Effect.provideService(PlanOutput, capture),
      ),
    );
    expect(okCode).toBe(0);
    expect(out.join("")).toBe(`${HEAD}\n`);
    expect(err.join("")).toBe("");

    const badCode = await Effect.runPromise(
      runPlanWithServices(["no-such-command"]).pipe(
        Effect.provide(services),
        Effect.provideService(PlanOutput, capture),
      ),
    );
    expect(badCode).toBe(1);
    expect(err.join("")).toContain("usage: docks-kit plan <");
  });

  it("isolates ProcessScope across runPlanWithServices calls", async () => {
    const out: Array<string> = [];
    const err: Array<string> = [];
    const capture = {
      writeOut: (chunk: string | Uint8Array) => {
        out.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      },
      writeError: (chunk: string | Uint8Array) => {
        err.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      },
    };
    const services = Layer.mergeAll(
      PlanProcess.layer,
      Layer.succeed(PlanFiles, PlanFiles.direct),
      PlanWaits.layer,
      PlanRepository.layer,
    );
    const closedWindow: PublicationWindow = {
      start: { monotonic: 0n, wall: 0, uptime: 0 },
      milliseconds: 0,
    };
    const previousDeadline = process.env["PLAN_CLI_ROUND_DEADLINE_MS"];
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const processes = yield* PlanProcess;
        yield* processes.setWindow(closedWindow);
        const isolatedWindowExit = yield* runPlanWithServices([
          "base-blob",
          "HEAD",
          "package.json",
        ]);
        yield* processes.setWindow(undefined);

        process.env["PLAN_CLI_ROUND_DEADLINE_MS"] = "1";
        const firstCallExit = yield* runPlanWithServices(["round-comment"]);
        const outerRun = yield* processes.run(process.execPath, ["-e", "setTimeout(() => {}, 80)"]);
        const secondCallExit = yield* runPlanWithServices(["base-blob", "HEAD", "package.json"]);
        return { isolatedWindowExit, firstCallExit, outerRun, secondCallExit };
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (previousDeadline === undefined) delete process.env["PLAN_CLI_ROUND_DEADLINE_MS"];
            else process.env["PLAN_CLI_ROUND_DEADLINE_MS"] = previousDeadline;
          }),
        ),
        Effect.provide(services),
        Effect.provideService(PlanOutput, capture),
      ),
    );
    expect(outcome.isolatedWindowExit).toBe(0);
    expect(outcome.firstCallExit).toBe(1);
    expect(outcome.outerRun.error).toBeUndefined();
    expect(outcome.outerRun.status).toBe(0);
    expect(outcome.secondCallExit).toBe(0);
    expect(out.join("").trim().split("\n")).toHaveLength(2);
    expect(err.join("")).not.toContain("ETIMEDOUT");
  });
});
