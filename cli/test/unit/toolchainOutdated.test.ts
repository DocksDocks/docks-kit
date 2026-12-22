import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BunServices } from "@effect/platform-bun";
import { Clock, Deferred, Effect, Exit, Fiber, FileSystem, Layer, Option, Predicate } from "effect";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";

import type { Ctx } from "../../src/engine-native";
import { writeCache } from "../../src/engine-native/kitDb";
import { makeEngineServices } from "../../src/engine-native/services";
import {
  latestUpstream,
  outdatedReport,
  type UpstreamInputs,
} from "../../src/engine-native/toolchain";
import type { FetchLike } from "../../src/engine-native/sharedTypes";
import { BUN_RUNTIME, cliEntry } from "../lib/cliEntry";
import { REPO_DIR } from "../lib/goldenResources";
import { SPAWN_TIMEOUT_MS } from "../lib/spawnTimeout";
import { verifiedVersion } from "../lib/toolchainManifest";

let home = "";
const NOW = 1_800_000_000_000;
const liveClock = Clock.Clock.defaultValue();

const fixedClock = (read: () => number): Clock.Clock => ({
  currentTimeMillis: Effect.sync(read),
  currentTimeMillisUnsafe: read,
  currentTimeNanos: Effect.sync(() => BigInt(read()) * 1_000_000n),
  currentTimeNanosUnsafe: () => BigInt(read()) * 1_000_000n,
  monotonicTimeNanos: liveClock.monotonicTimeNanos,
  monotonicTimeNanosUnsafe: () => liveClock.monotonicTimeNanosUnsafe(),
  sleep: (duration) => liveClock.sleep(duration),
});
/** The deadline of a spawned CLI child: it ends before the case deadline, so the case can still report and clean up. */
const CHILD_DEADLINE_MS = SPAWN_TIMEOUT_MS - 15_000;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

function makeCtx(stdout: Array<string>): Ctx {
  return {
    repoDir: REPO_DIR,
    home,
    dryRun: false,
    verbose: false,
    services: makeEngineServices({
      sinks: { stderr: () => {}, stdout: (chunk) => stdout.push(chunk) },
    }),
    nextStepTriggers: { ompRestart: false },
    failures: [],
  };
}

const lookup = (tool: string, inputs: UpstreamInputs) =>
  Effect.runPromise(latestUpstream(tool, inputs).pipe(Effect.provide(BunServices.layer)));

const runReport = (
  ctx: Ctx,
  options: { readonly refresh: boolean; readonly fetchImpl?: FetchLike },
) => Effect.runPromise(outdatedReport(ctx, options).pipe(Effect.provide(BunServices.layer)));

/** The manifest tools that `toolchain outdated` looks up: a verified pin and an upstream. */
function upstreamTools(): Array<{ readonly tool: string; readonly verified: string }> {
  const manifest: unknown = JSON.parse(
    readFileSync(join(REPO_DIR, "SoT", "toolchain.json"), "utf8"),
  );
  if (!Predicate.hasProperty(manifest, "tools") || manifest.tools === null) {
    throw new TypeError("toolchain manifest has no tools");
  }
  if (!Predicate.isObjectOrArray(manifest.tools)) return [];
  return Object.entries(manifest.tools).flatMap(([tool, entry]) => {
    if (entry === null) throw new TypeError(`toolchain entry ${tool} is null`);
    return Predicate.isObject(entry) &&
      typeof entry.verified === "string" &&
      entry.verified !== "" &&
      typeof entry.upstream === "object" &&
      entry.upstream !== null
      ? [{ tool, verified: entry.verified }]
      : [];
  });
}

/** A source of lookup deadlines that replaces `AbortSignal.timeout` inside one report. */
type DeadlineFactory = (ms: number) => AbortSignal;

/** The native `AbortSignal.timeout`, bound at module load, before any case replaces it. */
const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
/** The deadline factory of the report that runs in the current async context. */
const reportDeadline = new AsyncLocalStorage<DeadlineFactory>();
/** The one spy on `AbortSignal.timeout`, while any report of `forkWithDeadlines` runs. */
let deadlineSpy: MockInstance<DeadlineFactory> | undefined;
let liveReports = 0;

/**
 * Fork `effect`, whose `AbortSignal.timeout` calls get their deadline from `factory`; a call outside
 * every such report gets the native deadline. The first live report installs the one spy, and the
 * exit of the last live report restores it, also when that exit comes after the case. A report
 * that exits early so leaves the fakes of a report that still runs in place.
 */
function forkWithDeadlines<A, E>(
  factory: DeadlineFactory,
  effect: Effect.Effect<A, E>,
): Fiber.Fiber<A, E> {
  if (liveReports === 0) {
    deadlineSpy = vi
      .spyOn(AbortSignal, "timeout")
      .mockImplementation((ms) => reportDeadline.getStore()?.(ms) ?? nativeTimeout(ms));
  }
  liveReports += 1;
  const fiber = reportDeadline.run(factory, () => Effect.runFork(effect));
  fiber.addObserver(() => {
    liveReports -= 1;
    if (liveReports > 0) return;
    deadlineSpy?.mockRestore();
    deadlineSpy = undefined;
  });
  return fiber;
}

describe("toolchain outdated", () => {
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "docks-outdated-"));
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it("strips the GitHub tag prefix", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ tag_name: "bun-v1.4.3" }));

    const result = await lookup("bun", {
      home,
      refresh: false,
      now: NOW,
      fetchImpl,
      env: {},
    });

    expect(result).toEqual({ ok: true, version: "1.4.3" });
  });

  it("rejects a GitHub release tag without the manifest prefix", async () => {
    const result = await lookup("bun", {
      home,
      refresh: false,
      now: NOW,
      fetchImpl: async () => jsonResponse({ tag_name: "v1.4.3" }),
      env: {},
    });

    expect(result).toEqual({ ok: false, reason: "unexpected tag v1.4.3" });
  });

  it("reports a failed lookup in the row, reads only GitHub, and still exits 0", async () => {
    const fetchImpl = vi.fn(async (_url: string) => jsonResponse({ message: "rate limited" }, 403));
    const stdout: Array<string> = [];

    const code = await runReport(makeCtx(stdout), { refresh: false, fetchImpl });

    const output = stdout.join("");
    expect(code).toBe(0);
    const bunRow = output.split("\n").find((line) => line.startsWith("bun "));
    expect(bunRow).toMatch(
      /^bun\s+managed\s+\S+\s+-\s+lookup failed: HTTP 403 github oven-sh\/bun$/,
    );
    expect(bunRow?.trim().split(/\s+/)[2]).toBe(verifiedVersion("bun"));
    expect(output).toMatch(
      /^omp\s+check\s+\S+\s+-\s+lookup failed: HTTP 403 github can1357\/oh-my-pi$/m,
    );
    expect(output).toContain("Report only: update a verified pin after testing that release");
    const urls = fetchImpl.mock.calls.map(([url]) => url);
    expect(urls.length).toBeGreaterThan(0);
    expect(urls.filter((url) => !url.startsWith("https://api.github.com/repos/"))).toEqual([]);
  });

  it("distinguishes a newer release from a release matching the verified pin", async () => {
    // The bun upstream answers with the next patch release after the verified pin, so the row stays newer after
    // each pin move.
    const bunPin = verifiedVersion("bun");
    const [major, minor, patch] = bunPin.split(".").map(Number);
    const bunNewer = `${major}.${minor}.${patch + 1}`;
    const fetchImpl: FetchLike = async (address) => {
      if (address.includes("/repos/oven-sh/bun/"))
        return jsonResponse({ tag_name: `bun-v${bunNewer}` });
      if (address.includes("/repos/can1357/oh-my-pi/"))
        return jsonResponse({ tag_name: `v${verifiedVersion("omp")}` });
      throw new Error(`unexpected upstream ${address}`);
    };
    const stdout: Array<string> = [];

    expect(await runReport(makeCtx(stdout), { refresh: false, fetchImpl })).toBe(0);
    const output = stdout.join("");
    const bunRow = `^bun\\s+managed\\s+${bunPin.replaceAll(".", "\\.")}\\s+${bunNewer.replaceAll(".", "\\.")}`;
    expect(output).toMatch(new RegExp(`${bunRow}\\s+newer\\s+github oven-sh/bun$`, "m"));
    const ompPin = verifiedVersion("omp").replaceAll(".", "\\.");
    expect(output).toMatch(
      new RegExp(
        `^omp\\s+check\\s+${ompPin}\\s+${ompPin}\\s+current\\s+github can1357/oh-my-pi$`,
        "m",
      ),
    );
    expect(output).not.toMatch(/^pi-intercom\s/m);
  });

  it.each(["1.6.0pre", "1.6.0!", "99.0.0-01", "99.0.0-rc.01+build"])(
    "reports an unreadable release %s as unknown on refresh and from cache",
    async (version) => {
      for (const refresh of [true, false]) {
        const stdout: Array<string> = [];
        const fetchImpl: FetchLike = async (url) => {
          if (!refresh) throw new Error("expected a cache hit");
          const tag = url.includes("/repos/oven-sh/bun/")
            ? `bun-v${version}`
            : `v${verifiedVersion("omp")}`;
          return jsonResponse({ tag_name: tag });
        };
        expect(await runReport(makeCtx(stdout), { refresh, fetchImpl })).toBe(0);
        expect
          .soft(stdout.join(""))
          .toMatch(/^bun\s+managed\s+\S+\s+\?\s+unknown\s+github oven-sh\/bun$/m);
      }
    },
  );

  it("uses cached success within 24 h but refreshes on request", async () => {
    const fetchImpl = vi
      .fn(async () => jsonResponse({ tag_name: "v1.7.0" }))
      .mockResolvedValueOnce(jsonResponse({ tag_name: "v1.7.0" }))
      .mockResolvedValueOnce(jsonResponse({ tag_name: "v1.8.0" }));

    const first = await lookup("omp", {
      home,
      refresh: false,
      now: NOW,
      fetchImpl,
    });
    const cached = await lookup("omp", {
      home,
      refresh: false,
      now: NOW + 23 * 3600_000,
      fetchImpl,
    });
    expect(first).toEqual({ ok: true, version: "1.7.0" });
    expect(cached).toEqual(first);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    const refreshed = await lookup("omp", {
      home,
      refresh: true,
      now: NOW + 23 * 3600_000,
      fetchImpl,
    });
    expect(refreshed).toEqual({ ok: true, version: "1.8.0" });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("retries a transport failure rather than caching it", async () => {
    const fetchImpl = vi
      .fn(async () => jsonResponse({ tag_name: "v1.7.0" }))
      .mockRejectedValueOnce(new Error("network unavailable"));

    const failed = await lookup("omp", {
      home,
      refresh: false,
      now: NOW,
      fetchImpl,
    });
    const recovered = await lookup("omp", {
      home,
      refresh: false,
      now: NOW,
      fetchImpl,
    });

    expect(failed).toEqual({ ok: false, reason: "network unavailable" });
    expect(recovered).toEqual({ ok: true, version: "1.7.0" });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("starts every lookup before any settles and expires one deadline during its body read", async () => {
    const bunUrl = "https://api.github.com/repos/oven-sh/bun/releases/latest";
    const ompUrl = "https://api.github.com/repos/can1357/oh-my-pi/releases/latest";
    // Each lookup of the report gets its deadline from AbortSignal.timeout; the
    // case owns each one. The fake applies only in the async context of the
    // report, and every other call gets the native deadline.
    const deadlines: Array<AbortController> = [];
    const fakeDeadline: DeadlineFactory = () => {
      const deadline = new AbortController();
      deadlines.push(deadline);
      return deadline.signal;
    };
    const started: Array<string> = [];
    const bodies: Array<ReturnType<typeof Promise.withResolvers<string>>> = [];
    const omp = Promise.withResolvers<ReturnType<typeof Promise.withResolvers<string>>>();
    let bunBodyStarted = false;
    let ended = false;
    const fetchImpl: FetchLike = async (address, init) => {
      started.push(address);
      const body = Promise.withResolvers<string>();
      body.promise.catch(() => {});
      bodies.push(body);
      if (address === ompUrl) omp.resolve(body);
      init?.signal?.addEventListener("abort", () => body.reject(init.signal?.reason));
      if (ended) body.reject(new Error("case ended"));
      // The headers arrive at once; the body read waits for the case or the deadline.
      const response = new Response(null, { status: 200 });
      response.text = () => {
        if (address === bunUrl) bunBodyStarted = true;
        return body.promise;
      };
      return response;
    };
    const stdout: Array<string> = [];
    // The case owns the report: the teardown cancels it and awaits its exit.
    const report = forkWithDeadlines(
      fakeDeadline,
      outdatedReport(makeCtx(stdout), { refresh: true, fetchImpl }).pipe(
        Effect.provide(BunServices.layer),
      ),
    );
    let caseError: unknown;
    try {
      // Each wait is bounded, so a failure reaches the teardown.
      await vi.waitFor(() => expect([...started].sort()).toEqual([bunUrl, ompUrl].sort()));
      await vi.waitFor(() => expect(bunBodyStarted).toBe(true));
      expect(deadlines).toHaveLength(2);
      deadlines[started.indexOf(bunUrl)].abort(
        new DOMException("The operation timed out.", "TimeoutError"),
      );
      (await omp.promise).resolve(JSON.stringify({ tag_name: `v${verifiedVersion("omp")}` }));
      const exit = await Effect.runPromise(
        Fiber.await(report).pipe(Effect.timeoutOption("2 seconds")),
      );
      expect(Option.isSome(exit) && Exit.isSuccess(exit.value) && exit.value.value).toBe(0);
    } catch (error) {
      caseError = error;
    }
    // The teardown runs also after a failed assertion. A late request gets a
    // rejected body at once.
    ended = true;
    for (const deadline of deadlines) deadline.abort();
    for (const body of bodies) body.reject(new Error("case ended"));
    const settled = await Effect.runPromise(
      Fiber.interrupt(report).pipe(Effect.timeoutOption("2 seconds")),
    );
    if (Option.isNone(settled)) {
      throw new Error("the report did not exit by the teardown deadline", { cause: caseError });
    }
    if (caseError !== undefined) throw caseError;
    const output = stdout.join("");
    expect(output).toMatch(
      /^bun\s+managed\s+\S+\s+-\s+lookup failed: The operation timed out\.\s+github oven-sh\/bun$/m,
    );
    const ompPin = verifiedVersion("omp").replaceAll(".", "\\.");
    expect(output).toMatch(
      new RegExp(
        `^omp\\s+check\\s+${ompPin}\\s+${ompPin}\\s+current\\s+github can1357/oh-my-pi$`,
        "m",
      ),
    );
  });

  it("keeps the deadline fake of a running report when an earlier report exits", async () => {
    const fakes = { a: new Array<AbortSignal>(), b: new Array<AbortSignal>() };
    const recordTo =
      (list: Array<AbortSignal>): DeadlineFactory =>
      () => {
        const { signal } = new AbortController();
        list.push(signal);
        return signal;
      };
    const report = outdatedReport(makeCtx([]), {
      refresh: true,
      fetchImpl: async () => new Response("", { status: 503 }),
    }).pipe(Effect.provide(BunServices.layer));
    const lookups = upstreamTools().length;
    // A starts first, so it installs the spy, and B starts second; each waits for its gate. A then
    // runs and exits before B asks for its deadlines, as when a first attempt ends during a retry.
    const gateA = Promise.withResolvers<void>();
    const gateB = Promise.withResolvers<void>();
    const a = forkWithDeadlines(
      recordTo(fakes.a),
      Effect.promise(() => gateA.promise).pipe(Effect.andThen(report)),
    );
    const b = forkWithDeadlines(
      recordTo(fakes.b),
      Effect.promise(() => gateB.promise).pipe(Effect.andThen(report)),
    );
    const exitOf = (fiber: typeof a) =>
      Effect.runPromise(Fiber.await(fiber).pipe(Effect.timeoutOption("2 seconds")));
    try {
      gateA.resolve();
      const exitA = await exitOf(a);
      expect(Option.isSome(exitA) && Exit.isSuccess(exitA.value)).toBe(true);
      expect(fakes.a).toHaveLength(lookups);
      expect(fakes.b, "report B asked for a deadline before A exited").toHaveLength(0);
      const outside = AbortSignal.timeout(60_000);
      expect([...fakes.a, ...fakes.b], "a call outside both reports got a fake").not.toContain(
        outside,
      );
      gateB.resolve();
      const exitB = await exitOf(b);
      expect(Option.isSome(exitB) && Exit.isSuccess(exitB.value)).toBe(true);
      expect(fakes.b, "report B got the native deadline").toHaveLength(lookups);
      expect(
        vi.isMockFunction(Reflect.get(AbortSignal, "timeout")),
        "the spy outlived both reports",
      ).toBe(false);
    } finally {
      gateA.resolve();
      gateB.resolve();
      for (const fiber of [a, b]) {
        await Effect.runPromise(Fiber.interrupt(fiber).pipe(Effect.timeoutOption("2 seconds")));
      }
    }
  });

  it("batches cache reads and writes in outdatedReport into one store open each", async () => {
    const origExec: (this: DatabaseSync, sql: string) => void = Reflect.get(
      DatabaseSync.prototype,
      "exec",
    );
    let walOpens = 0;
    const spy = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (
      this: DatabaseSync,
      sql: string,
    ) {
      if (sql.includes("PRAGMA journal_mode = WAL")) walOpens += 1;
      return origExec.call(this, sql);
    });
    const fetchImpl: FetchLike = async (url) =>
      jsonResponse({
        tag_name: url.includes("/repos/oven-sh/bun/")
          ? `bun-v${verifiedVersion("bun")}`
          : `v${verifiedVersion("omp")}`,
      });
    try {
      expect(await runReport(makeCtx([]), { refresh: true, fetchImpl })).toBe(0);
      expect(walOpens).toBe(1);

      walOpens = 0;
      const cachedFetch = vi.fn<FetchLike>(async () => {
        throw new Error("expected cache hit");
      });
      expect(await runReport(makeCtx([]), { refresh: false, fetchImpl: cachedFetch })).toBe(0);
      expect(walOpens).toBe(1);
      expect(cachedFetch).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("does not let an older overlapping report overwrite a newer refresh in cache", async () => {
    const slowGate = Promise.withResolvers<void>();
    let slowStarted = 0;
    const toolsCount = upstreamTools().length;
    const slowFetch: FetchLike = async (url) => {
      slowStarted += 1;
      await slowGate.promise;
      return jsonResponse({
        tag_name: url.includes("/repos/oven-sh/bun/") ? "bun-v1.0.0" : "v1.0.0",
      });
    };
    const fastFetch: FetchLike = async (url) =>
      jsonResponse({
        tag_name: url.includes("/repos/oven-sh/bun/") ? "bun-v2.0.0" : "v2.0.0",
      });

    const slowReport = runReport(makeCtx([]), { refresh: false, fetchImpl: slowFetch });
    try {
      await vi.waitFor(() => expect(slowStarted).toBe(toolsCount));
      const beforeRefresh = Date.now();
      await vi.waitFor(() => expect(Date.now()).toBeGreaterThan(beforeRefresh));
      expect(await runReport(makeCtx([]), { refresh: true, fetchImpl: fastFetch })).toBe(0);
    } finally {
      slowGate.resolve();
    }
    expect(await slowReport).toBe(0);

    const cachedOut: Array<string> = [];
    const neverFetch = vi.fn<FetchLike>(async () => {
      throw new Error("expected cache hit");
    });
    expect(await runReport(makeCtx(cachedOut), { refresh: false, fetchImpl: neverFetch })).toBe(0);
    expect(neverFetch).not.toHaveBeenCalled();
    expect(cachedOut.join("")).toMatch(/^bun\s+managed\s+\S+\s+2\.0\.0\s/m);
    expect(cachedOut.join("")).toMatch(/^omp\s+check\s+\S+\s+2\.0\.0\s/m);
  });

  it("preserves a committed refresh on equal timestamps, paused pre-DB writes, and recovers future-dated rows", async () => {
    const versionFetch =
      (version: string): FetchLike =>
      async (url) =>
        jsonResponse({
          tag_name: url.includes("/repos/oven-sh/bun/") ? `bun-v${version}` : `v${version}`,
        });
    const neverFetch = vi.fn<FetchLike>(async () => {
      throw new Error("expected cache hit");
    });

    let clockMs = 100;
    const clock = fixedClock(() => clockMs);
    const runAtClock = (
      ctx: Ctx,
      options: { readonly refresh: boolean; readonly fetchImpl?: FetchLike },
    ) =>
      Effect.runPromise(
        outdatedReport(ctx, options).pipe(
          Effect.provide(BunServices.layer),
          Effect.provideService(Clock.Clock, clock),
        ),
      );

    const tieGate = Promise.withResolvers<void>();
    let tieStarted = 0;
    const toolsCount = upstreamTools().length;
    const tieSlowFetch: FetchLike = async (url) => {
      tieStarted += 1;
      await tieGate.promise;
      return versionFetch("1.0.0")(url);
    };
    const tieSlow = runAtClock(makeCtx([]), { refresh: false, fetchImpl: tieSlowFetch });
    try {
      await vi.waitFor(() => expect(tieStarted).toBe(toolsCount));
      expect(
        await runAtClock(makeCtx([]), { refresh: true, fetchImpl: versionFetch("2.0.0") }),
      ).toBe(0);
    } finally {
      tieGate.resolve();
    }
    expect(await tieSlow).toBe(0);

    const tieOut: Array<string> = [];
    expect(await runAtClock(makeCtx(tieOut), { refresh: false, fetchImpl: neverFetch })).toBe(0);
    expect(tieOut.join("")).toMatch(/^bun\s+managed\s+\S+\s+2\.0\.0\s/m);
    expect(tieOut.join("")).toMatch(/^omp\s+check\s+\S+\s+2\.0\.0\s/m);

    rmSync(home, { recursive: true, force: true });
    home = mkdtempSync(join(tmpdir(), "docks-outdated-paused-"));
    clockMs = 100;
    const reached = Deferred.makeUnsafe<void>();
    const dbGate = Deferred.makeUnsafe<void>();
    let gatedOnce = false;
    const gatedFiles = Layer.unwrap(
      Effect.map(FileSystem.FileSystem, (real) =>
        FileSystem.layerNoop({
          ...real,
          makeDirectory: (path, options) => {
            if (!gatedOnce && path.endsWith(".docks-kit")) {
              gatedOnce = true;
              return Deferred.succeed(reached, undefined).pipe(
                Effect.andThen(Deferred.await(dbGate)),
                Effect.andThen(real.makeDirectory(path, options)),
              );
            }
            return real.makeDirectory(path, options);
          },
        }),
      ),
    ).pipe(Layer.provide(BunServices.layer));

    const pausedFiber = Effect.runFork(
      outdatedReport(makeCtx([]), { refresh: false, fetchImpl: versionFetch("1.0.0") }).pipe(
        Effect.provide(gatedFiles),
        Effect.provideService(Clock.Clock, clock),
      ),
    );
    await Effect.runPromise(Deferred.await(reached));

    clockMs = 110;
    expect(await runAtClock(makeCtx([]), { refresh: true, fetchImpl: versionFetch("2.0.0") })).toBe(
      0,
    );

    clockMs = 120;
    await Effect.runPromise(Deferred.succeed(dbGate, undefined));
    expect(await Effect.runPromise(Fiber.join(pausedFiber))).toBe(0);

    const pausedOut: Array<string> = [];
    expect(await runAtClock(makeCtx(pausedOut), { refresh: false, fetchImpl: neverFetch })).toBe(0);
    expect(pausedOut.join("")).toMatch(/^bun\s+managed\s+\S+\s+2\.0\.0\s/m);
    expect(pausedOut.join("")).toMatch(/^omp\s+check\s+\S+\s+2\.0\.0\s/m);

    for (const { tool } of upstreamTools()) {
      await Effect.runPromise(
        writeCache(home, `upstream:${tool}`, "9.9.9", 500, 500).pipe(
          Effect.provide(BunServices.layer),
        ),
      );
    }
    clockMs = 120;
    expect(
      await runAtClock(makeCtx([]), { refresh: false, fetchImpl: versionFetch("3.0.0") }),
    ).toBe(0);

    const recoveredOut: Array<string> = [];
    expect(await runAtClock(makeCtx(recoveredOut), { refresh: false, fetchImpl: neverFetch })).toBe(
      0,
    );
    expect(neverFetch).not.toHaveBeenCalled();
    expect(recoveredOut.join("")).toMatch(/^bun\s+managed\s+\S+\s+3\.0\.0\s/m);
    expect(recoveredOut.join("")).toMatch(/^omp\s+check\s+\S+\s+3\.0\.0\s/m);
  });

  it("does not let a paused latestUpstream overwrite a newer refresh committed before its DB transaction", async () => {
    let clockMs = 100;
    const clock = fixedClock(() => clockMs);
    const reached = Deferred.makeUnsafe<void>();
    const dbGate = Deferred.makeUnsafe<void>();
    let gatedOnce = false;
    const gatedFiles = Layer.unwrap(
      Effect.map(FileSystem.FileSystem, (real) =>
        FileSystem.layerNoop({
          ...real,
          makeDirectory: (path, options) => {
            if (!gatedOnce && path.endsWith(".docks-kit")) {
              gatedOnce = true;
              return Deferred.succeed(reached, undefined).pipe(
                Effect.andThen(Deferred.await(dbGate)),
                Effect.andThen(real.makeDirectory(path, options)),
              );
            }
            return real.makeDirectory(path, options);
          },
        }),
      ),
    ).pipe(Layer.provide(BunServices.layer));

    const pausedFiber = Effect.runFork(
      latestUpstream("omp", {
        home,
        refresh: false,
        now: clockMs,
        fetchImpl: async () => jsonResponse({ tag_name: "v1.0.0" }),
      }).pipe(Effect.provide(gatedFiles), Effect.provideService(Clock.Clock, clock)),
    );
    try {
      await Effect.runPromise(Deferred.await(reached));

      clockMs = 110;
      expect(
        await Effect.runPromise(
          latestUpstream("omp", {
            home,
            refresh: true,
            now: clockMs,
            fetchImpl: async () => jsonResponse({ tag_name: "v2.0.0" }),
          }).pipe(Effect.provide(BunServices.layer), Effect.provideService(Clock.Clock, clock)),
        ),
      ).toEqual({ ok: true, version: "2.0.0" });

      clockMs = 120;
    } finally {
      await Effect.runPromise(Deferred.succeed(dbGate, undefined));
    }
    expect(await Effect.runPromise(Fiber.join(pausedFiber))).toEqual({
      ok: true,
      version: "1.0.0",
    });

    const neverFetch = vi.fn<FetchLike>(async () => {
      throw new Error("expected cache hit");
    });
    expect(
      await Effect.runPromise(
        latestUpstream("omp", {
          home,
          refresh: false,
          now: clockMs,
          fetchImpl: neverFetch,
        }).pipe(Effect.provide(BunServices.layer), Effect.provideService(Clock.Clock, clock)),
      ),
    ).toEqual({ ok: true, version: "2.0.0" });
    expect(neverFetch).not.toHaveBeenCalled();
  });

  describe("spawned CLI", () => {
    it(
      "prints the seeded upstream versions from a fresh cache without a network request",
      async () => {
        // Every proxy variable points at this listener, so a request that the cache
        // should answer reaches it instead of the network.
        const connections: Array<string> = [];
        const listener = createServer((socket) => {
          connections.push(`${socket.remoteAddress}:${socket.remotePort}`);
          socket.destroy();
        });
        try {
          listener.listen(0, "127.0.0.1");
          await once(listener, "listening");
          const address = listener.address();
          if (address === null || typeof address === "string") {
            throw new Error("the proxy is not listening on a TCP port");
          }
          const proxy = `http://127.0.0.1:${address.port}`;
          const tools = upstreamTools();
          expect(tools.length).toBeGreaterThan(0);
          for (const { tool } of tools) {
            await Effect.runPromise(
              writeCache(home, `upstream:${tool}`, "999.0.0", Date.now()).pipe(
                Effect.provide(BunServices.layer),
              ),
            );
          }

          // The environment starts empty and Bun reads no `.env` file, so no
          // proxy, token, engine, or NO_PROXY value of the runner leaks in.
          const child = spawn(BUN_RUNTIME, ["--no-env-file", cliEntry(), "toolchain", "outdated"], {
            cwd: REPO_DIR,
            env: {
              HOME: home,
              USERPROFILE: home,
              PATH: process.env["PATH"] ?? "",
              LC_ALL: "C",
              TERM: "dumb",
              HTTP_PROXY: proxy,
              HTTPS_PROXY: proxy,
              ALL_PROXY: proxy,
              http_proxy: proxy,
              https_proxy: proxy,
              all_proxy: proxy,
              NO_PROXY: "",
              no_proxy: "",
            },
            stdio: ["ignore", "pipe", "pipe"],
          });
          let stdout = "";
          let stderr = "";
          child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
          child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
          // A real-time watchdog, not a wait: the child gets its own deadline before
          // the case deadline. On expiry the test kills the child and waits for its
          // exit, so no child outlives the case.
          let expired = false;
          const deadline = setTimeout(() => {
            expired = true;
            child.kill("SIGKILL");
          }, CHILD_DEADLINE_MS);
          let code: number | null;
          try {
            await once(child, "close");
            code = child.exitCode;
          } finally {
            clearTimeout(deadline);
          }

          expect(expired, `the child did not exit within ${CHILD_DEADLINE_MS} ms`).toBe(false);
          expect(stderr).toBe("");
          expect(code).toBe(0);
          expect(stdout).not.toContain("lookup failed");
          for (const { tool, verified } of tools) {
            const pin = verified.replaceAll(".", "\\.");
            expect(stdout).toMatch(
              new RegExp(`^${tool}\\s+\\S+\\s+${pin}\\s+999\\.0\\.0\\s+newer\\s`, "m"),
            );
          }
          expect(connections).toEqual([]);
        } finally {
          if (listener.listening) {
            listener.close();
            await once(listener, "close");
          }
        }
      },
      SPAWN_TIMEOUT_MS,
    );
  });
});
