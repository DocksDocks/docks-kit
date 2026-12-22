import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect, Layer } from "effect";
import { describe, expect, it, onTestFinished } from "vitest";

import {
  BLOB_ABSENT,
  BLOB_FAILED,
  createCommitTreeResolver,
  resolveBaseBlobs,
} from "../../../src/plan/checkout";
import {
  blockHiddenExample,
  commentDocument,
  evidenceLines,
  managerOwnedLine,
  parseReceipt,
  parseReviewComment,
  receiptCandidate,
  receiptIndex,
  reviewedHead,
  reviewPart,
  unsafeMarkup,
} from "../../../src/plan/reviews";
import {
  HostUptime,
  PlanProcess,
  ReadConcurrency,
  withProcessScope,
  type ProcessResult,
  type PublicationWindow,
} from "../../../src/plan/services";
import {
  readTimelineTrustBatch,
  TIMELINE_BATCH_SIZE,
  TIMELINE_TRUST_QUERY,
} from "../../../src/plan/timelineTrust";
import { git as runGit, gitEnv } from "../../lib/gitFixture";
import { PLAN_CLI_HOST_SUPPORTED } from "../../lib/plan/harness";
import { SPAWN_TIMEOUT_MS } from "../../lib/spawnTimeout";

const GIT_ENV = gitEnv();

describe("plan performance invariants", () => {
  it.skipIf(!PLAN_CLI_HOST_SUPPORTED)(
    "runs PlanProcess.runAsync concurrently and isolates ProcessScope per operation",
    async () => {
      const started = Date.now();
      const outputs = await Effect.runPromise(
        Effect.gen(function* () {
          const processes = yield* PlanProcess;
          return yield* Effect.forEach(
            [1, 2, 3, 4],
            (index) =>
              processes.runAsync("sh", ["-c", `sleep 0.08; printf 'ok-%s' '${index}'`], {
                env: { PATH: process.env["PATH"] },
              }),
            { concurrency: 4 },
          );
        }).pipe(Effect.provide(PlanProcess.layer)),
      );
      const elapsed = Date.now() - started;
      expect(outputs.map((result) => result.stdout)).toStrictEqual([
        "ok-1",
        "ok-2",
        "ok-3",
        "ok-4",
      ]);
      expect(elapsed).toBeLessThan(300);

      const isolated = await Effect.runPromise(
        Effect.gen(function* () {
          const processes = yield* PlanProcess;
          const shortWindow: PublicationWindow = {
            start: { monotonic: 0n, wall: 0, uptime: 0 },
            milliseconds: 1,
          };
          const [timedOut, unaffected] = yield* Effect.all(
            [
              withProcessScope(
                Effect.gen(function* () {
                  yield* processes.setDeadline(150);
                  yield* processes.setWindow(shortWindow);
                  const res = yield* processes.runAsync("sh", ["-c", "echo never"], {
                    env: { PATH: process.env["PATH"] },
                  });
                  const closed = yield* processes.windowClosed(shortWindow);
                  return { code: res.error?.code, closed };
                }),
              ),
              withProcessScope(
                Effect.gen(function* () {
                  yield* processes.setDeadline(5_000);
                  const res = yield* processes.runAsync("sh", ["-c", "printf 'clean'"], {
                    env: { PATH: process.env["PATH"] },
                  });
                  return { status: res.status, stdout: res.stdout, error: res.error };
                }),
              ),
            ],
            { concurrency: 2 },
          );
          return { timedOut, unaffected };
        }).pipe(
          Effect.provideService(HostUptime, { secondsUnsafe: () => 10 }),
          Effect.provide(PlanProcess.layer),
        ),
      );
      expect(isolated.timedOut).toStrictEqual({ code: "ETIMEDOUT", closed: true });
      expect(isolated.unaffected).toStrictEqual({ status: 0, stdout: "clean", error: undefined });
    },
    SPAWN_TIMEOUT_MS,
  );

  it.skipIf(!PLAN_CLI_HOST_SUPPORTED)(
    "preserves ETIMEDOUT, SIGKILL, ENOBUFS, ENOENT, and latin1 in PlanProcess.runAsync",
    async () => {
      const results = await Effect.runPromise(
        Effect.gen(function* () {
          const processes = yield* PlanProcess;
          const timed = yield* processes.runAsync(
            "sh",
            ["-c", "trap '' TERM; printf ready; exec sleep 60"],
            { env: { PATH: process.env["PATH"] }, timeoutMs: 250 },
          );
          const overflow = yield* processes.runAsync(
            "sh",
            ["-c", "head -c 2048 /dev/zero | tr '\\0' 'a'"],
            { env: { PATH: process.env["PATH"] }, maxBufferBytes: 256 },
          );
          const missing = yield* processes.runAsync("nonexistent-docks-kit-binary-xyz", []);
          const raw = yield* processes.runAsync("sh", ["-c", "printf '\\377\\376'"], {
            env: { PATH: process.env["PATH"] },
            encoding: "latin1",
          });
          return { timed, overflow, missing, raw };
        }).pipe(Effect.provide(PlanProcess.layer)),
      );
      expect(results.timed.error?.code).toBe("ETIMEDOUT");
      expect(results.timed.stdout).toBe("ready");
      expect(results.overflow.error?.code).toBe("ENOBUFS");
      expect(results.missing.error?.code).toBe("ENOENT");
      expect(Buffer.from(results.raw.stdout, "latin1")).toStrictEqual(Buffer.from([0xff, 0xfe]));
    },
    SPAWN_TIMEOUT_MS,
  );

  it.skipIf(!PLAN_CLI_HOST_SUPPORTED)(
    "caches commit trees and symlink blobs in createCommitTreeResolver and resolveBaseBlobs",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "checkout-cache-"));
      onTestFinished(() => rmSync(root, { recursive: true, force: true }));
      const repo = join(root, "repo");
      mkdirSync(join(repo, "deep"), { recursive: true });
      runGit(repo, ["init", "-q", "-b", "main"], GIT_ENV);
      writeFileSync(join(repo, "deep", "rules.md"), "# rules\n");
      for (let hop = 1; hop <= 8; hop += 1) {
        symlinkSync(hop === 8 ? "rules.md" : `a${hop + 1}`, join(repo, "deep", `a${hop}`));
      }
      symlinkSync("a1", join(repo, "deep", "CLAUDE.md"));
      symlinkSync("/etc/hosts", join(repo, "deep", "abs.md"));
      symlinkSync("loop", join(repo, "deep", "loop"));
      runGit(repo, ["add", "-A"], GIT_ENV);
      runGit(repo, ["commit", "-q", "-m", "base"], GIT_ENV);
      const base = runGit(repo, ["rev-parse", "HEAD"], GIT_ENV).trim();
      const expected = runGit(repo, ["rev-parse", `${base}:deep/rules.md`], GIT_ENV).trim();

      let gitCalls = 0;
      const countingLayer = Layer.effect(
        PlanProcess,
        Effect.map(PlanProcess, (inner) =>
          PlanProcess.of({
            ...inner,
            run: (command, args, options) => {
              if (command === "git") gitCalls += 1;
              return inner.run(command, args, options);
            },
          }),
        ),
      ).pipe(Layer.provide(PlanProcess.layer));

      const resolved = await Effect.runPromise(
        Effect.gen(function* () {
          const map = yield* resolveBaseBlobs(
            base,
            ["deep/CLAUDE.md", "deep/a2", "deep/abs.md", "deep/loop", "deep/missing.md"],
            repo,
          );
          const bad = yield* createCommitTreeResolver("0".repeat(40), repo).resolve(
            "deep/rules.md",
          );
          return { map, bad };
        }).pipe(Effect.provide(countingLayer)),
      );
      expect(resolved.map.get("deep/CLAUDE.md")).toBe(expected);
      expect(resolved.map.get("deep/a2")).toBe(expected);
      expect(resolved.map.get("deep/abs.md")).toBe(BLOB_ABSENT);
      expect(resolved.map.get("deep/loop")).toBe(BLOB_ABSENT);
      expect(resolved.map.get("deep/missing.md")).toBe(BLOB_ABSENT);
      expect(resolved.bad).toBe(BLOB_FAILED);
      expect(gitCalls).toBeLessThanOrEqual(5);
    },
    SPAWN_TIMEOUT_MS,
  );

  it("chunks readTimelineTrustBatch, isolates per-alias partial errors, and falls back only on hasNextPage", async () => {
    const repo = { host: "github.com", owner: "DocksDocks", name: "fixture" };
    const total = TIMELINE_BATCH_SIZE + 2;
    const numbers = Array.from({ length: total }, (_, index) => index + 1);
    const paginatedNumber = 3;
    const erroredNumber = 5;
    const calls: Array<ReadonlyArray<string>> = [];

    const makeIssue = (number: number, hasNextPage: boolean, blocked: boolean) => ({
      url: `https://${repo.host}/${repo.owner}/${repo.name}/issues/${number}`,
      assignedActors: { totalCount: 1, nodes: [{ login: "plan-agent" }] },
      timelineItems: {
        pageInfo: { hasNextPage, endCursor: hasNextPage ? "c1" : null },
        nodes: [
          {
            __typename: "IssueComment",
            fullDatabaseId: String(number * 10),
            author: { login: "plan-agent" },
            createdAt: "2026-08-21T00:00:00Z",
            lastEditedAt: null,
            body: `note ${number}`,
          },
        ],
      },
      ...(blocked
        ? {
            labeledEvents: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [{ createdAt: "2026-08-20T00:00:00Z", label: { name: "plan:blocked" } }],
            },
          }
        : {}),
    });

    const handleGh = (args: ReadonlyArray<string>): ProcessResult => {
      calls.push(args);
      const queryArg = args.find((arg) => arg.startsWith("query=")) ?? "";
      if (queryArg === `query=${TIMELINE_TRUST_QUERY}`) {
        const nArg = args.find((arg) => arg.startsWith("n=")) ?? "";
        const number = Number(nArg.slice(2));
        const page1 = {
          data: { repository: { issue: makeIssue(number, true, false) } },
        };
        const page2 = {
          data: {
            repository: {
              issue: {
                url: `https://${repo.host}/${repo.owner}/${repo.name}/issues/${number}`,
                assignedActors: { totalCount: 1, nodes: [{ login: "plan-agent" }] },
                timelineItems: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [
                    {
                      __typename: "IssueComment",
                      fullDatabaseId: String(number * 10 + 1),
                      author: { login: "plan-agent" },
                      createdAt: "2026-08-21T01:00:00Z",
                      lastEditedAt: null,
                      body: `page 2 ${number}`,
                    },
                  ],
                },
              },
            },
          },
        };
        return {
          status: 0,
          stdout: `${JSON.stringify(page1)}\n${JSON.stringify(page2)}\n`,
          stderr: "",
          error: undefined,
        };
      }
      const matches = [...queryArg.matchAll(/i(\d+): issue\(number: \d+\)/g)].map((match) =>
        Number(match[1]),
      );
      const repository: Record<string, unknown> = {};
      const errors: Array<unknown> = [];
      for (const number of matches) {
        if (number === erroredNumber) {
          repository[`i${number}`] = null;
          errors.push({
            path: ["repository", `i${number}`],
            message: "Could not resolve to an Issue",
          });
        } else {
          repository[`i${number}`] = makeIssue(number, number === paginatedNumber, number === 1);
        }
      }
      return {
        status: errors.length > 0 ? 1 : 0,
        stdout: `${JSON.stringify(errors.length > 0 ? { data: { repository }, errors } : { data: { repository } })}\n`,
        stderr: errors.length > 0 ? "gh: partial error" : "",
        error: undefined,
      };
    };

    const mockProcess = Layer.succeed(
      PlanProcess,
      PlanProcess.of({
        run: (_cmd, args) => Effect.succeed(handleGh(args)),
        runAsync: (_cmd, args) => Effect.succeed(handleGh(args)),
        runTimed: () => Effect.die(new Error("unused")),
        runStartingBy: () => Effect.die(new Error("unused")),
        setDeadline: () => Effect.void,
        setWindow: () => Effect.void,
        windowClosed: () => Effect.succeed(false),
      }),
    );

    const results = await Effect.runPromise(
      readTimelineTrustBatch(
        repo,
        numbers.map((number) => ({
          number,
          read: `plan #${number}`,
          labeledEvents: number === 1,
        })),
      ).pipe(Effect.provideService(ReadConcurrency, 4), Effect.provide(mockProcess)),
    );

    expect(calls).toHaveLength(3);
    expect(results.get(erroredNumber)?.trust).toStrictEqual({
      kind: "untrusted",
      failure: "read-errors",
      message: `plan #${erroredNumber} returned errors`,
    });
    const paginated = results.get(paginatedNumber)?.trust;
    expect(paginated?.kind).toBe("trusted");
    if (paginated?.kind === "trusted") expect(paginated.trusted).toHaveLength(2);
    const first = results.get(1);
    expect(first?.trust.kind).toBe("trusted");
    expect(first?.labeledEvents?.complete).toBe(true);
    expect(first?.labeledEvents?.events).toHaveLength(1);
    for (const number of numbers) {
      if (number !== erroredNumber) expect(results.get(number)?.trust.kind).toBe("trusted");
    }
  });

  it("keeps CommentDocument and parseReceipt aligned with string parsing", () => {
    const blob = "a".repeat(40);
    const body = [
      "### Plan review round 1",
      "",
      "Plan-review: pass",
      "",
      "```text",
      "Plan-review: blocked",
      "```",
      "",
      `Reviewed export: plan-review round 1 blob ${blob}`,
      "",
    ].join("\n");
    const doc = commentDocument(body);
    expect(parseReviewComment(doc)).toStrictEqual(parseReviewComment(body));
    expect(evidenceLines(doc)).toStrictEqual(evidenceLines(body));
    expect(unsafeMarkup(doc)).toBe(unsafeMarkup(body));
    expect(blockHiddenExample(doc)).toStrictEqual(blockHiddenExample(body));
    expect(receiptIndex(doc, 1)).toBe(receiptIndex(body, 1));
    expect(reviewedHead(doc)).toStrictEqual(reviewedHead(body));
    expect(reviewPart(doc)).toBe(reviewPart(body));
    expect(managerOwnedLine(doc)).toBe(managerOwnedLine(body));

    const validComment = {
      fullDatabaseId: "42",
      body: "Follow-up issue: https://github.com/DocksDocks/fixture/issues/99\nFor: 10\n",
      createdAt: "2026-08-21T00:00:00Z",
      author: { login: "plan-agent" },
    };
    const candidate = receiptCandidate(validComment);
    expect(candidate).toBeDefined();
    expect(candidate && parseReceipt(candidate, "10")).toMatchObject({
      kind: "valid",
      pendingId: "10",
      url: "https://github.com/DocksDocks/fixture/issues/99",
    });
    expect(candidate && parseReceipt(candidate, "11")?.kind).toBe("malformed-shape");

    const bareCr = receiptCandidate({
      ...validComment,
      body: "Follow-up issue: https://github.com/DocksDocks/fixture/issues/99\rFor: 10\n",
    });
    expect(bareCr && parseReceipt(bareCr)?.kind).toBe("line-break");
  });
});
