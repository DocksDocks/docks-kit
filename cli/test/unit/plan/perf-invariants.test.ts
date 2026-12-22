import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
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
import { passRecord, strictPlan } from "../../../src/plan/dispositions";
import { namedPlans } from "../../../src/plan/planListing";
import { codePlanDiff } from "../../../src/plan/planPass";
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
import { blobPatch } from "../../../src/plan/roundGit";
import {
  HostUptime,
  PlanProcess,
  PlanRepository,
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
              processes.runAsync("sh", ["-c", `sleep 0.2; printf 'ok-%s' '${index}'`], {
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
      expect(elapsed).toBeLessThan(700);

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

  it.skipIf(!PLAN_CLI_HOST_SUPPORTED)(
    "settles PlanProcess.runAsync promptly on timeout and overflow even when grandchildren hold pipes",
    async () => {
      const timeoutStarted = Date.now();
      const timed = await Effect.runPromise(
        Effect.gen(function* () {
          const processes = yield* PlanProcess;
          return yield* processes.runAsync("sh", ["-c", "sleep 5; echo x"], {
            env: { PATH: process.env["PATH"] },
            timeoutMs: 300,
          });
        }).pipe(Effect.provide(PlanProcess.layer)),
      );
      expect(timed.error?.code).toBe("ETIMEDOUT");
      expect(Date.now() - timeoutStarted).toBeLessThan(1_000);

      const overflowStarted = Date.now();
      const overflow = await Effect.runPromise(
        Effect.gen(function* () {
          const processes = yield* PlanProcess;
          return yield* processes.runAsync(
            "sh",
            ["-c", "head -c 2048 /dev/zero | tr '\\0' 'a'; sleep 5"],
            {
              env: { PATH: process.env["PATH"] },
              maxBufferBytes: 256,
            },
          );
        }).pipe(Effect.provide(PlanProcess.layer)),
      );
      expect(overflow.error?.code).toBe("ENOBUFS");
      expect(Date.now() - overflowStarted).toBeLessThan(1_000);
    },
    SPAWN_TIMEOUT_MS,
  );

  it.skipIf(!PLAN_CLI_HOST_SUPPORTED)(
    "allocates a fresh ProcessControl per execution of withProcessScope",
    async () => {
      const shortWindow: PublicationWindow = {
        start: { monotonic: 0n, wall: 0, uptime: 0 },
        milliseconds: 1,
      };
      const scoped = withProcessScope(
        Effect.gen(function* () {
          const processes = yield* PlanProcess;
          const before = yield* processes.windowClosed(shortWindow);
          yield* processes.setWindow(shortWindow);
          const result = yield* processes.runAsync("sh", ["-c", "printf ok"], {
            env: { PATH: process.env["PATH"] },
          });
          const after = yield* processes.windowClosed(shortWindow);
          return { before, code: result.error?.code, after };
        }),
      );
      let uptime = 10;
      const runOnce = () =>
        Effect.runPromise(
          scoped.pipe(
            Effect.provideService(HostUptime, { secondsUnsafe: () => uptime }),
            Effect.provide(PlanProcess.layer),
          ),
        );
      const first = await runOnce();
      uptime = 0;
      const second = await Effect.runPromise(
        withProcessScope(
          Effect.gen(function* () {
            const processes = yield* PlanProcess;
            const before = yield* processes.windowClosed(shortWindow);
            return before;
          }),
        ).pipe(
          Effect.provideService(HostUptime, { secondsUnsafe: () => uptime }),
          Effect.provide(PlanProcess.layer),
        ),
      );
      let call = 0;
      const reusable = withProcessScope(
        Effect.gen(function* () {
          const processes = yield* PlanProcess;
          const id = (call += 1);
          if (id === 1) {
            yield* processes.setWindow(shortWindow);
            yield* processes.runAsync("sh", ["-c", "printf never"], {
              env: { PATH: process.env["PATH"] },
            });
            return yield* processes.windowClosed(shortWindow);
          }
          const clean = yield* processes.runAsync("sh", ["-c", "printf fresh"], {
            env: { PATH: process.env["PATH"] },
          });
          return clean.stdout;
        }),
      );
      uptime = 10;
      const [firstReuse, secondReuse] = await Effect.runPromise(
        Effect.gen(function* () {
          const a = yield* reusable;
          const b = yield* reusable;
          return [a, b] as const;
        }).pipe(
          Effect.provideService(HostUptime, { secondsUnsafe: () => uptime }),
          Effect.provide(PlanProcess.layer),
        ),
      );
      expect(first).toStrictEqual({ before: true, code: "ETIMEDOUT", after: true });
      expect(second).toBe(true);
      expect(firstReuse).toBe(true);
      expect(secondReuse).toBe("fresh");
    },
    SPAWN_TIMEOUT_MS,
  );

  it("rejects unexplained nonzero exits and non-array errors in readTimelineTrustBatch and namedPlans", async () => {
    const repo = { host: "github.com", owner: "DocksDocks", name: "fixture" };
    const validIssue = {
      url: `https://${repo.host}/${repo.owner}/${repo.name}/issues/1`,
      assignedActors: { totalCount: 1, nodes: [{ login: "plan-agent" }] },
      timelineItems: {
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: [],
      },
    };
    const mockFor = (reply: ProcessResult) =>
      Layer.succeed(
        PlanProcess,
        PlanProcess.of({
          run: () => Effect.succeed(reply),
          runAsync: () => Effect.succeed(reply),
          runTimed: () => Effect.die(new Error("unused")),
          runStartingBy: () => Effect.die(new Error("unused")),
          setDeadline: () => Effect.void,
          setWindow: () => Effect.void,
          windowClosed: () => Effect.succeed(false),
        }),
      );

    for (const [label, reply, expectedFailure] of [
      [
        "status 1 with valid JSON and no errors",
        {
          status: 1,
          stdout: `${JSON.stringify({ data: { repository: { i1: validIssue } } })}\n`,
          stderr: "transport failed",
          error: undefined,
        },
        "read-failed",
      ],
      [
        "status null with valid JSON and no errors",
        {
          status: null,
          stdout: `${JSON.stringify({ data: { repository: { i1: validIssue } } })}\n`,
          stderr: "killed",
          error: undefined,
        },
        "read-failed",
      ],
      [
        "status 0 with errors string",
        {
          status: 0,
          stdout: `${JSON.stringify({ data: { repository: { i1: validIssue } }, errors: "wrong" })}\n`,
          stderr: "",
          error: undefined,
        },
        "read-errors",
      ],
      [
        "status 1 with errors string",
        {
          status: 1,
          stdout: `${JSON.stringify({ data: { repository: { i1: validIssue } }, errors: "wrong" })}\n`,
          stderr: "bad error payload",
          error: undefined,
        },
        "read-failed",
      ],
    ] as const) {
      const results = await Effect.runPromise(
        readTimelineTrustBatch(repo, [{ number: 1, read: "plan #1" }]).pipe(
          Effect.provideService(ReadConcurrency, 4),
          Effect.provide(mockFor(reply)),
        ),
      );
      const trust = results.get(1)?.trust;
      expect(trust?.kind, label).toBe("untrusted");
      if (trust?.kind === "untrusted") expect(trust.failure, label).toBe(expectedFailure);
    }

    const planNode = {
      number: 1,
      title: "One",
      state: "OPEN",
      stateReason: null,
      body: "<!-- plan-contract: v5 -->\n",
      createdAt: "2026-08-21T00:00:00Z",
      updatedAt: "2026-08-21T00:00:00Z",
      labels: { nodes: [{ name: "plan" }], pageInfo: { hasNextPage: false, endCursor: null } },
    };
    const runNamed = (reply: ProcessResult) =>
      Effect.runPromise(
        Effect.result(
          namedPlans([1, 2]).pipe(
            Effect.provideService(ReadConcurrency, 4),
            Effect.provide(Layer.merge(mockFor(reply), PlanRepository.layer)),
          ),
        ),
      );

    const erroredAlias = await runNamed({
      status: 1,
      stdout: `${JSON.stringify({
        data: {
          repository: {
            nameWithOwner: "DocksDocks/fixture",
            url: "https://github.com/DocksDocks/fixture",
            i1: planNode,
            i2: null,
          },
        },
        errors: [{ path: ["repository", "i2"], message: "Resource not accessible" }],
      })}\n`,
      stderr: "gh: Resource not accessible",
      error: undefined,
    });
    expect(erroredAlias._tag).toBe("Failure");
    if (erroredAlias._tag === "Failure") {
      expect(erroredAlias.failure._tag).toBe("GraphqlError");
      expect(erroredAlias.failure.message).toContain("Resource not accessible");
    }

    for (const [label, reply, expectedTag] of [
      [
        "status 1 with valid JSON and no errors",
        {
          status: 1,
          stdout: `${JSON.stringify({
            data: {
              repository: {
                nameWithOwner: "DocksDocks/fixture",
                url: "https://github.com/DocksDocks/fixture",
                i1: planNode,
                i2: planNode,
              },
            },
          })}\n`,
          stderr: "boom",
          error: undefined,
        },
        "GhError",
      ],
      [
        "status null with valid JSON and no errors",
        {
          status: null,
          stdout: `${JSON.stringify({
            data: {
              repository: {
                nameWithOwner: "DocksDocks/fixture",
                url: "https://github.com/DocksDocks/fixture",
                i1: planNode,
                i2: planNode,
              },
            },
          })}\n`,
          stderr: "signal",
          error: undefined,
        },
        "GhError",
      ],
      [
        "status 0 with errors string",
        {
          status: 0,
          stdout: `${JSON.stringify({
            data: {
              repository: {
                nameWithOwner: "DocksDocks/fixture",
                url: "https://github.com/DocksDocks/fixture",
                i1: planNode,
                i2: planNode,
              },
            },
            errors: "wrong",
          })}\n`,
          stderr: "",
          error: undefined,
        },
        "GraphqlError",
      ],
    ] as const) {
      const outcome = await runNamed(reply);
      expect(outcome._tag, label).toBe("Failure");
      if (outcome._tag === "Failure") expect(outcome.failure._tag, label).toBe(expectedTag);
    }
  });

  it.skipIf(!PLAN_CLI_HOST_SUPPORTED)(
    "returns same in codePlanDiff for fresh clones without stored loose blobs",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "plan-diff-fresh-"));
      onTestFinished(() => rmSync(root, { recursive: true, force: true }));
      const repo = join(root, "repo");
      mkdirSync(repo, { recursive: true });
      runGit(repo, ["init", "-q", "-b", "main"], GIT_ENV);
      const copy = Buffer.from("<!-- plan-contract: v5 -->\n\n## Goal\n\nSame.\n", "utf8");
      const blob = createHash("sha1").update(`blob ${copy.length}\0`).update(copy).digest("hex");
      const pass = { round: 1, blob };
      const prevCwd = process.cwd();
      process.chdir(repo);
      try {
        const withSections = await Effect.runPromise(
          codePlanDiff("review-inputs: refused: ", pass, copy).pipe(
            Effect.provide(PlanProcess.layer),
          ),
        );
        expect(runGit(repo, ["cat-file", "-t", blob], GIT_ENV).trim()).toBe("blob");
        const withoutSections = await Effect.runPromise(
          codePlanDiff("round-comment: refused: ", pass, copy, {
            storedOid: blob,
            includeSections: false,
          }).pipe(Effect.provide(PlanProcess.layer)),
        );
        expect(withSections).toStrictEqual({ kind: "same", pass });
        expect(withoutSections).toStrictEqual({ kind: "same", pass });
      } finally {
        process.chdir(prevCwd);
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it.skipIf(!PLAN_CLI_HOST_SUPPORTED)(
    "resolves base blobs and symlinks in blob:none and tree:0 partial clones",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "partial-clone-"));
      onTestFinished(() => rmSync(root, { recursive: true, force: true }));
      const seed = join(root, "seed");
      const origin = join(root, "origin.git");
      mkdirSync(join(seed, "deep"), { recursive: true });
      runGit(seed, ["init", "-q", "-b", "main"], GIT_ENV);
      writeFileSync(join(seed, "deep", "rules.md"), "# partial rules\n");
      symlinkSync("rules.md", join(seed, "deep", "CLAUDE.md"));
      runGit(seed, ["add", "-A"], GIT_ENV);
      runGit(seed, ["commit", "-q", "-m", "base"], GIT_ENV);
      const base = runGit(seed, ["rev-parse", "HEAD"], GIT_ENV).trim();
      const expected = runGit(seed, ["rev-parse", `${base}:deep/rules.md`], GIT_ENV).trim();
      runGit(root, ["clone", "--quiet", "--bare", seed, origin], GIT_ENV);
      runGit(origin, ["config", "uploadpack.allowFilter", "true"], GIT_ENV);

      for (const filter of ["blob:none", "tree:0"]) {
        const clone = join(root, `clone-${filter.replace(":", "-")}`);
        runGit(
          root,
          ["clone", "--quiet", "--no-checkout", `--filter=${filter}`, `file://${origin}`, clone],
          GIT_ENV,
        );
        const resolved = await Effect.runPromise(
          resolveBaseBlobs(base, ["deep/rules.md", "deep/CLAUDE.md"], clone).pipe(
            Effect.provide(PlanProcess.layer),
          ),
        );
        expect(resolved.get("deep/rules.md"), filter).toBe(expected);
        expect(resolved.get("deep/CLAUDE.md"), filter).toBe(expected);
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it.skipIf(!PLAN_CLI_HOST_SUPPORTED)(
    "preserves colored patch bytes and exact line counts in blobPatch when color.diff=always",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "blob-patch-color-"));
      onTestFinished(() => rmSync(root, { recursive: true, force: true }));
      const repo = join(root, "repo");
      mkdirSync(repo, { recursive: true });
      runGit(repo, ["init", "-q", "-b", "main"], GIT_ENV);
      runGit(repo, ["config", "color.diff", "always"], GIT_ENV);
      writeFileSync(join(repo, "a.txt"), "one\ntwo\n");
      writeFileSync(join(repo, "b.txt"), "one\nthree\n");
      const oldBlob = runGit(repo, ["hash-object", "-w", "a.txt"], GIT_ENV).trim();
      const newBlob = runGit(repo, ["hash-object", "-w", "b.txt"], GIT_ENV).trim();
      const expected = spawnSync(
        "git",
        [
          "--no-replace-objects",
          "-c",
          "diff.relative=false",
          "diff",
          "--no-relative",
          "--no-ext-diff",
          "--no-textconv",
          "--exit-code",
          oldBlob,
          newBlob,
        ],
        { cwd: repo, env: GIT_ENV, encoding: "latin1" },
      );
      expect(expected.status).toBe(1);
      expect(expected.stdout).toContain("\u001b[");
      const prevCwd = process.cwd();
      process.chdir(repo);
      try {
        const patch = await Effect.runPromise(
          blobPatch("review-inputs: refused: ", oldBlob, newBlob).pipe(
            Effect.provide(PlanProcess.layer),
          ),
        );
        expect(patch).toBeDefined();
        expect(patch?.bytes.toString("latin1")).toBe(expected.stdout);
        expect(patch?.lines).toBe(2);
      } finally {
        process.chdir(prevCwd);
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it("keeps malformed pending-header precedence ahead of conflicting receipts", () => {
    const planText = [
      "<!-- plan-contract: v5 -->",
      "",
      "## Goal",
      "",
      "Keep order.",
      "",
      "## Research",
      "",
      "Notes.",
      "",
      "## Steps",
      "",
      "| # | Id | Task | Files | Depends | Effect | Status | Done when |",
      "|---:|---|---|---|---|---|---|---|",
      "| 1 | s1 | Do work | a.ts | - | local | todo | Done |",
      "",
      "## Acceptance",
      "",
      "| ID | Command | Expected |",
      "|---|---|---|",
      "| a1 | `true` | Exit 0 |",
      "",
      "## Do not touch",
      "",
      "None.",
      "",
      "## Open questions",
      "",
      "None.",
      "",
      "## Verification Results",
      "",
      "Not run.",
      "",
    ].join("\n");
    const blob = createHash("sha1")
      .update(`blob ${Buffer.byteLength(planText, "utf8")}\0`)
      .update(planText, "utf8")
      .digest("hex");
    const source = {
      assignees: [{ login: "plan-agent" }],
      comments: [
        {
          fullDatabaseId: "1",
          author: { login: "plan-agent" },
          createdAt: "2026-08-21T00:00:00Z",
          body: `### Plan review round 3\n\nPlan-review: pass\n\nNone.\n\nReviewed export: plan-review round 3 blob ${blob}`,
        },
        {
          fullDatabaseId: "2",
          author: { login: "plan-agent" },
          createdAt: "2026-08-21T00:01:00Z",
          body: "#### Manager response to round 3\nPlan pass: item 3, round 3\n\nFollow-up issue: pending",
        },
        {
          fullDatabaseId: "3",
          author: { login: "plan-agent" },
          createdAt: "2026-08-21T00:02:00Z",
          body: "Follow-up issue: https://github.com/DocksDocks/fixture/issues/9\nFor: 2",
        },
        {
          fullDatabaseId: "4",
          author: { login: "plan-agent" },
          createdAt: "2026-08-21T00:03:00Z",
          body: "Follow-up issue: https://github.com/DocksDocks/fixture/issues/10\nFor: 2",
        },
      ],
    };
    expect(() =>
      passRecord(source, "plan-agent", "plan", 3, {
        plan: strictPlan(planText, "export"),
        blob,
        closures: [],
        nameWithOwner: "DocksDocks/fixture",
      }),
    ).toThrow(/does not start with the pending header/);
  });
});
