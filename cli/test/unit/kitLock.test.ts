/**
 * Spec for `kitLock.ts` (plan #161, D-A). The module API that these tests use:
 *
 *   interface KitLockOptions {
 *     readonly privateDirectory?: boolean; // false keeps the mode of a folder that the caller made
 *   }
 *   tryAcquireKitLock(path: string, options: KitLockOptions): KitLock | undefined; // one try, no wait
 *   releaseKitLock(lock: KitLock): void;
 *
 * `scopedKitLock` closes and reopens on each poll (covered by `RACER` below).
 * The lock is an SQLite `BEGIN IMMEDIATE` transaction on `path`. Another
 * connection, in this process or in another process, cannot take it while the
 * holder keeps it. The OS releases it when the holder process ends.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { BunServices } from "@effect/platform-bun";
import { Effect, Exit, Fiber } from "effect";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import { releaseKitLock, scopedKitLock, tryAcquireKitLock } from "../../src/runtime/kitLock";
import { recordedSignalCode, recordSignal } from "../../src/runtime/signalGuard";
import { BUN_RUNTIME } from "../lib/cliEntry";
import { SPAWN_TIMEOUT_MS } from "../lib/spawnTimeout";

const LOCK_MODULE = resolve(import.meta.dirname, "../../src/runtime/kitLock.ts");
const EFFECT_MODULE = import.meta.resolve("effect");
const BUN_SERVICES_MODULE = import.meta.resolve("@effect/platform-bun");
const RACERS = 8;
const POSIX = process.platform !== "win32";

const sandboxes: Array<string> = [];
const children: Array<ChildProcessWithoutNullStreams> = [];

function sandbox(): string {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "kit-lock-")));
  sandboxes.push(base);
  return base;
}

/** Take the lock that no one holds, or fail the test. */
function take(path: string): Parameters<typeof releaseKitLock>[0] {
  const lock = tryAcquireKitLock(path, {});
  if (lock === undefined) throw new Error(`expected a free lock at ${path}`);
  return lock;
}

/** Try the lock once, release it when the try took it, and return `acquired` or `held`. */
function probe(path: string): string {
  const lock = tryAcquireKitLock(path, {});
  if (lock === undefined) return "held";
  releaseKitLock(lock);
  return "acquired";
}

afterEach(() => {
  for (const base of sandboxes.splice(0)) rmSync(base, { recursive: true, force: true });
});

afterAll(() => {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
});

describe("tryAcquireKitLock in one process", () => {
  it("makes the lock directory and takes a free lock", async () => {
    const base = sandbox();
    const directory = join(base, "cache", "docks-kit");
    const path = join(directory, "test-lock.db");

    const lock = take(path);
    try {
      expect(statSync(directory).isDirectory()).toBe(true);
      if (POSIX) expect(statSync(directory).mode & 0o777).toBe(0o700);
    } finally {
      releaseKitLock(lock);
    }
  });

  it("keeps the mode of the folder when privateDirectory is false", async () => {
    const folder = join(sandbox(), "codex");
    mkdirSync(folder, { mode: 0o755 });
    chmodSync(folder, 0o755);

    const lock = tryAcquireKitLock(join(folder, ".docks-kit-sync-lock.db"), {
      privateDirectory: false,
    });
    if (lock === undefined) throw new Error("expected a free lock");
    try {
      if (POSIX) expect(statSync(folder).mode & 0o777).toBe(0o755);
    } finally {
      releaseKitLock(lock);
    }
  });

  it("refuses a second acquire in the same process while the first holds the lock", async () => {
    const path = join(sandbox(), "test-lock.db");
    const first = take(path);

    expect(tryAcquireKitLock(path, {})).toBeUndefined();
    releaseKitLock(first);
    expect(probe(path)).toBe("acquired");
  });

  it("closes and reopens the lock connection per poll in scopedKitLock on busy, error, and interrupt", async () => {
    const folder = join(sandbox(), "shared");
    mkdirSync(folder, { mode: 0o755 });
    chmodSync(folder, 0o755);
    const path = join(folder, "sync.lock");
    const holder = tryAcquireKitLock(path, { privateDirectory: false });
    if (holder === undefined) throw new Error(`expected a free lock at ${path}`);

    const origExec: (this: DatabaseSync, sql: string) => void = Reflect.get(
      DatabaseSync.prototype,
      "exec",
    );
    const origClose: (this: DatabaseSync) => void = Reflect.get(DatabaseSync.prototype, "close");
    let busyTimeoutCalls = 0;
    let closeCalls = 0;
    const execSpy = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (
      this: DatabaseSync,
      sql: string,
    ) {
      if (sql === "PRAGMA busy_timeout = 0") busyTimeoutCalls += 1;
      return origExec.call(this, sql);
    });
    const closeSpy = vi.spyOn(DatabaseSync.prototype, "close").mockImplementation(function (
      this: DatabaseSync,
    ) {
      closeCalls += 1;
      return origClose.call(this);
    });
    try {
      const heldExit = await Effect.runPromiseExit(
        Effect.scoped(scopedKitLock(path, { waitMs: 120, privateDirectory: false })).pipe(
          Effect.provide(BunServices.layer),
        ),
      );
      expect(Exit.isFailure(heldExit) && heldExit.cause.reasons[0]).toMatchObject({
        error: { _tag: "KitLockHeld" },
      });
      expect(busyTimeoutCalls).toBeGreaterThanOrEqual(2);
      expect(closeCalls).toBe(busyTimeoutCalls);
      if (POSIX) expect(statSync(folder).mode & 0o777).toBe(0o755);

      busyTimeoutCalls = 0;
      closeCalls = 0;
      const fiber = Effect.runFork(
        Effect.scoped(scopedKitLock(path, { waitMs: 5_000, privateDirectory: false })).pipe(
          Effect.provide(BunServices.layer),
        ),
      );
      await vi.waitFor(() => expect(busyTimeoutCalls).toBeGreaterThanOrEqual(1));
      await Effect.runPromise(Fiber.interrupt(fiber));
      expect(closeCalls).toBe(busyTimeoutCalls);

      busyTimeoutCalls = 0;
      closeCalls = 0;
      execSpy.mockImplementation(function (this: DatabaseSync, sql: string) {
        if (sql === "PRAGMA busy_timeout = 0") busyTimeoutCalls += 1;
        if (sql === "BEGIN IMMEDIATE") throw new Error("disk I/O error");
        return origExec.call(this, sql);
      });
      const errExit = await Effect.runPromiseExit(
        Effect.scoped(scopedKitLock(path, { waitMs: 200, privateDirectory: false })).pipe(
          Effect.provide(BunServices.layer),
        ),
      );
      expect(Exit.isFailure(errExit) && errExit.cause.reasons[0]).toMatchObject({
        error: { _tag: "LockAcquireError" },
      });
      expect(busyTimeoutCalls).toBe(1);
      expect(closeCalls).toBe(1);

      let busyAttempts = 0;
      let holderReleased = false;
      execSpy.mockImplementation(function (this: DatabaseSync, sql: string) {
        if (sql === "PRAGMA busy_timeout = 0") busyTimeoutCalls += 1;
        try {
          return origExec.call(this, sql);
        } catch (cause) {
          if (
            sql === "BEGIN IMMEDIATE" &&
            typeof cause === "object" &&
            cause !== null &&
            "errcode" in cause &&
            typeof cause.errcode === "number" &&
            (cause.errcode & 0xff) === 5
          ) {
            busyAttempts += 1;
            if (!holderReleased && busyAttempts === 2) {
              holderReleased = true;
              releaseKitLock(holder);
            }
          }
          throw cause;
        }
      });
      busyTimeoutCalls = 0;
      closeCalls = 0;
      await Effect.runPromise(
        Effect.scoped(scopedKitLock(path, { waitMs: 5_000, privateDirectory: false })).pipe(
          Effect.provide(BunServices.layer),
        ),
      );
      expect(busyAttempts).toBe(2);
      expect(busyTimeoutCalls).toBeGreaterThanOrEqual(2);
      expect(closeCalls).toBe(busyTimeoutCalls + 1);
    } finally {
      execSpy.mockRestore();
      closeSpy.mockRestore();
      try {
        releaseKitLock(holder);
      } catch {}
    }
  });

  it("reopens the lock connection within the deadline on SQLITE_IOERR_FSTAT", async () => {
    const path = join(sandbox(), "deleted.lock");
    const origExec: (this: DatabaseSync, sql: string) => void = Reflect.get(
      DatabaseSync.prototype,
      "exec",
    );
    const origClose: (this: DatabaseSync) => void = Reflect.get(DatabaseSync.prototype, "close");
    let busyTimeoutCalls = 0;
    let closeCalls = 0;
    let injectedOnce = false;
    const execSpy = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (
      this: DatabaseSync,
      sql: string,
    ) {
      if (sql === "PRAGMA busy_timeout = 0") busyTimeoutCalls += 1;
      if (sql === "BEGIN IMMEDIATE" && !injectedOnce) {
        injectedOnce = true;
        throw Object.assign(new Error("disk I/O error"), { errcode: 1802 });
      }
      return origExec.call(this, sql);
    });
    const closeSpy = vi.spyOn(DatabaseSync.prototype, "close").mockImplementation(function (
      this: DatabaseSync,
    ) {
      closeCalls += 1;
      return origClose.call(this);
    });
    try {
      await Effect.runPromise(
        Effect.scoped(scopedKitLock(path, { waitMs: 500, privateDirectory: true })).pipe(
          Effect.provide(BunServices.layer),
        ),
      );
      expect(busyTimeoutCalls).toBe(2);
      expect(closeCalls).toBe(2);
      expect(existsSync(path)).toBe(true);

      busyTimeoutCalls = 0;
      closeCalls = 0;
      execSpy.mockImplementation(function (this: DatabaseSync, sql: string) {
        if (sql === "PRAGMA busy_timeout = 0") busyTimeoutCalls += 1;
        if (sql === "BEGIN IMMEDIATE") {
          throw Object.assign(new Error("disk I/O error"), { errcode: 1802 });
        }
        return origExec.call(this, sql);
      });
      const failExit = await Effect.runPromiseExit(
        Effect.scoped(scopedKitLock(path, { waitMs: 120, privateDirectory: true })).pipe(
          Effect.provide(BunServices.layer),
        ),
      );
      expect(Exit.isFailure(failExit) && failExit.cause.reasons[0]).toMatchObject({
        error: { _tag: "LockAcquireError" },
      });
      expect(busyTimeoutCalls).toBeGreaterThanOrEqual(2);
      expect(closeCalls).toBe(busyTimeoutCalls);
    } finally {
      execSpy.mockRestore();
      closeSpy.mockRestore();
    }
  });

  it("swallows ROLLBACK errors in releaseKitLock, closes the connection, and preserves body failure", async () => {
    const path = join(sandbox(), "rollback-fail.lock");
    const origExec: (this: DatabaseSync, sql: string) => void = Reflect.get(
      DatabaseSync.prototype,
      "exec",
    );
    const origClose: (this: DatabaseSync) => void = Reflect.get(DatabaseSync.prototype, "close");
    let closeCalls = 0;
    const execSpy = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (
      this: DatabaseSync,
      sql: string,
    ) {
      if (sql === "ROLLBACK") throw new Error("cannot rollback - no transaction is active");
      return origExec.call(this, sql);
    });
    const closeSpy = vi.spyOn(DatabaseSync.prototype, "close").mockImplementation(function (
      this: DatabaseSync,
    ) {
      closeCalls += 1;
      return origClose.call(this);
    });
    try {
      const direct = take(path);
      expect(() => releaseKitLock(direct)).not.toThrow();
      expect(closeCalls).toBe(1);

      closeCalls = 0;
      const bodyExit = await Effect.runPromiseExit(
        Effect.scoped(
          Effect.gen(function* () {
            yield* scopedKitLock(path, { waitMs: 200, privateDirectory: true });
            return yield* Effect.fail("original-failure");
          }),
        ).pipe(Effect.provide(BunServices.layer)),
      );
      expect(Exit.isFailure(bodyExit) && bodyExit.cause.reasons).toHaveLength(1);
      expect(Exit.isFailure(bodyExit) && bodyExit.cause.reasons[0]).toMatchObject({
        _tag: "Fail",
        error: "original-failure",
      });
      expect(closeCalls).toBe(1);
    } finally {
      execSpy.mockRestore();
      closeSpy.mockRestore();
    }
  });

  it("resets recordedSignalCode on each recordSignal acquire", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* recordSignal;
          expect(recordedSignalCode()).toBeUndefined();
          const first = process.listeners("SIGINT")[0];
          expect(first).toBeDefined();
          first?.("SIGINT");
          expect(recordedSignalCode()).toBe(130);
        }),
      ),
    );
    expect(recordedSignalCode()).toBe(130);

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* recordSignal;
          expect(recordedSignalCode()).toBeUndefined();
        }),
      ),
    );
    expect(recordedSignalCode()).toBeUndefined();
  });
});

/**
 * Each racer loads the lock module, prints `ready`, and waits for `go <ms>` on
 * stdin. It spins until the clock reaches `<ms>`, so that all racers start at
 * the same moment. It then takes the lock through `scopedKitLock` for the wait
 * from argv, prints the result kind, and holds it until `release`. So no late
 * racer can find the lock free. The module path comes from argv, so the child
 * loads it with `import()`.
 */
const RACER = `
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
const [modulePath, lockPath, waitMs, effectUrl, bunServicesUrl] = process.argv.slice(2);
const { scopedKitLock } = await import(pathToFileURL(modulePath).href);
const { Effect, Exit } = await import(effectUrl);
const { BunServices } = await import(bunServicesUrl);
const commands = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
process.stdout.write("ready\\n");
const go = await commands.next();
const startAt = Number(String(go.value).split(" ")[1]);
while (Date.now() < startAt) {}
const exit = await Effect.runPromiseExit(
  Effect.scoped(
    Effect.gen(function* () {
      yield* scopedKitLock(lockPath, { waitMs: Number(waitMs), privateDirectory: true });
      process.stdout.write("acquired\\n");
      yield* Effect.promise(() => commands.next());
    }),
  ).pipe(Effect.provide(BunServices.layer)),
);
if (Exit.isFailure(exit)) {
  const held = exit.cause.reasons.some(
    (reason) => reason._tag === "Fail" && reason.error?._tag === "KitLockHeld",
  );
  if (!held) throw new Error(String(exit.cause));
  process.stdout.write("held\\n");
  await commands.next();
}
process.exit(0);
`;

const BUSY_WAITER = `
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
const [modulePath, lockPath, waitMs, effectUrl, bunServicesUrl] = process.argv.slice(2);
const origExec = Reflect.get(DatabaseSync.prototype, "exec");
let notifiedBusy = false;
DatabaseSync.prototype.exec = function (sql) {
  try {
    return origExec.call(this, sql);
  } catch (cause) {
    if (
      !notifiedBusy &&
      sql === "BEGIN IMMEDIATE" &&
      typeof cause === "object" &&
      cause !== null &&
      "errcode" in cause &&
      typeof cause.errcode === "number" &&
      (cause.errcode & 0xff) === 5
    ) {
      notifiedBusy = true;
      process.stdout.write("busy\\n");
    }
    throw cause;
  }
};
const { scopedKitLock } = await import(pathToFileURL(modulePath).href);
const { Effect, Exit } = await import(effectUrl);
const { BunServices } = await import(bunServicesUrl);
const commands = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
process.stdout.write("ready\\n");
await commands.next();
const exit = await Effect.runPromiseExit(
  Effect.scoped(
    Effect.gen(function* () {
      yield* scopedKitLock(lockPath, { waitMs: Number(waitMs), privateDirectory: true });
      process.stdout.write("acquired\\n");
      yield* Effect.promise(() => commands.next());
    }),
  ).pipe(Effect.provide(BunServices.layer)),
);
if (Exit.isFailure(exit)) {
  const held = exit.cause.reasons.some(
    (reason) => reason._tag === "Fail" && reason.error?._tag === "KitLockHeld",
  );
  if (!held) throw new Error(String(exit.cause));
  process.stdout.write("held\\n");
  await commands.next();
}
process.exit(0);
`;

/** The time from the `go` command to the shared start, so that every racer has read it. */
const START_DELAY_MS = 200;

/**
 * The holder takes the lock with one try inside a function and keeps no
 * reference to the result. It prints the result kind, forces a full garbage collection three
 * times, prints `collected`, and then waits on stdin until the test stops it.
 * The module path comes from argv, so the child loads it with `import()`.
 * The short real sleep between two collections lets pending finalizers run;
 * no fake clock can drive the garbage collector.
 */
const HOLDER = `
import { pathToFileURL } from "node:url";
const [modulePath, lockPath] = process.argv.slice(2);
const { tryAcquireKitLock } = await import(pathToFileURL(modulePath).href);
function takeAndDrop() {
  return tryAcquireKitLock(lockPath, {}) === undefined ? "held" : "acquired";
}
process.stdout.write(takeAndDrop() + "\\n");
for (let round = 0; round < 3; round += 1) {
  Bun.gc(true);
  await Bun.sleep(20);
}
process.stdout.write("collected\\n");
process.stdin.resume();
`;

/** A child process, its stdout lines, and the text that it wrote to stderr. */
interface Child {
  readonly child: ChildProcessWithoutNullStreams;
  readonly lines: AsyncIterator<string>;
  /** Settles with the exit code and the signal when the child exits and closes its pipes. */
  readonly closed: Promise<Array<unknown>>;
  stderr: string;
  stdinError: string;
}

function startChild(script: string, lock: string, args: ReadonlyArray<string> = []): Child {
  // Bun runs the child, because it loads the TypeScript module without a build step.
  const child = spawn(BUN_RUNTIME, [script, LOCK_MODULE, lock, ...args], { stdio: "pipe" });
  children.push(child);
  const started: Child = {
    child,
    lines: createInterface({ input: child.stdout })[Symbol.asyncIterator](),
    closed: once(child, "close"),
    stderr: "",
    stdinError: "",
  };
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    started.stderr += chunk;
  });
  // A child that exits early closes its stdin, so a later write fails with EPIPE.
  child.stdin.on("error", (cause: NodeJS.ErrnoException) => {
    started.stdinError = cause.code ?? cause.message;
  });
  return started;
}

async function nextLine(started: Child): Promise<string> {
  const line = await started.lines.next();
  return line.done === true ? "closed" : line.value;
}

function send(started: ReadonlyArray<Child>, command: string): void {
  for (const one of started) one.child.stdin.write(`${command}\n`);
}

/**
 * Fail when a child printed a line that is not in `allowed`. The message shows
 * the line, the exit code, the signal, and the stderr of each such child. The
 * check stops all children first, so that each child has an exit status.
 */
async function expectLines(
  started: ReadonlyArray<Child>,
  lines: ReadonlyArray<string>,
  allowed: Record<string, true>,
): Promise<void> {
  const strays = lines.flatMap((line, index) => (Object.hasOwn(allowed, line) ? [] : [index]));
  if (strays.length === 0) return;
  for (const one of started) one.child.kill();
  const reports = await Promise.all(
    strays.map(async (index) => {
      const one = started[index];
      const [code, signal] = await one.closed;
      return [
        `child ${index} printed ${JSON.stringify(lines[index])}`,
        `exit code ${String(code)}, signal ${String(signal)}`,
        ...(one.stdinError === "" ? [] : [`stdin write error ${one.stdinError}`]),
        `stderr:\n${one.stderr === "" ? "(empty)" : one.stderr}`,
      ].join("\n");
    }),
  );
  expect(
    strays.map((index) => lines[index]),
    `\n${reports.join("\n\n")}\n`,
  ).toEqual([]);
}

/** One round: start `count` racers on one lock, release them all, and return their results. */
async function raceOnce(
  lock: string,
  script: string,
  count: number,
  waitMs: number,
): Promise<Array<string>> {
  const racers = Array.from({ length: count }, () =>
    startChild(script, lock, [String(waitMs), EFFECT_MODULE, BUN_SERVICES_MODULE]),
  );

  await expectLines(racers, await Promise.all(racers.map(nextLine)), { ready: true });
  send(racers, `go ${Date.now() + START_DELAY_MS}`);
  const results = await Promise.all(racers.map(nextLine));
  send(racers, "release");
  await Promise.all(racers.map((racer) => racer.closed));
  await expectLines(racers, results, { acquired: true, held: true });
  return results;
}

describe("tryAcquireKitLock across processes", () => {
  it(
    "lets exactly one of 8 racing processes take the lock, in each of 5 rounds",
    async () => {
      const base = sandbox();
      const script = join(base, "racer.mjs");
      writeFileSync(script, RACER);
      const lock = join(base, "race-lock.db");

      for (let round = 0; round < 5; round += 1) {
        const results = await raceOnce(lock, script, RACERS, 500);
        expect(results.filter((result) => result === "acquired")).toHaveLength(1);
        expect(results.filter((result) => result === "held")).toHaveLength(RACERS - 1);
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  // With `BEGIN EXCLUSIVE`, each racer holds SHARED while it tries to move up,
  // so all racers could fail at once (self-review round 1 of plan #161).
  it(
    "lets exactly one of 4 racers that start at the same moment take the lock with no wait, in each of 10 rounds",
    async () => {
      const base = sandbox();
      const script = join(base, "racer.mjs");
      writeFileSync(script, RACER);
      const lock = join(base, "zero-wait-lock.db");

      for (let round = 0; round < 10; round += 1) {
        const results = await raceOnce(lock, script, 4, 0);
        expect(results.filter((result) => result === "acquired")).toHaveLength(1);
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "lets a contender take the lock after the holder process gets SIGKILL",
    async () => {
      const base = sandbox();
      const script = join(base, "holder.mjs");
      writeFileSync(script, HOLDER);
      const lock = join(base, "kill-lock.db");
      const holder = startChild(script, lock);

      await expectLines([holder], [await nextLine(holder)], { acquired: true });
      expect(probe(lock)).toBe("held");

      holder.child.kill("SIGKILL");
      const [, signal] = await holder.closed;
      if (POSIX) expect(signal).toBe("SIGKILL");

      // The OS can release the lock a little after the close of the pipes.
      await vi.waitFor(() => expect(probe(lock)).toBe("acquired"), {
        timeout: 5_000,
        interval: 50,
      });
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "keeps the lock across a forced garbage collection in the holder process",
    async () => {
      const base = sandbox();
      const script = join(base, "holder.mjs");
      writeFileSync(script, HOLDER);
      const lock = join(base, "gc-lock.db");
      const holder = startChild(script, lock);

      const lines = [await nextLine(holder), await nextLine(holder)];
      await expectLines([holder], lines.slice(0, 1), { acquired: true });
      await expectLines([holder], lines.slice(1), { collected: true });

      expect(probe(lock)).toBe("held");
      holder.child.kill();
      await holder.closed;
    },
    SPAWN_TIMEOUT_MS,
  );

  it.skipIf(!POSIX)(
    "fails with KitLockHeld when the lock file is replaced by another holder while a waiter polls",
    async () => {
      const base = sandbox();
      const racerScript = join(base, "racer.mjs");
      const waiterScript = join(base, "waiter.mjs");
      writeFileSync(racerScript, RACER);
      writeFileSync(waiterScript, BUSY_WAITER);
      const lock = join(base, "replace-lock.db");
      const replacement = join(base, "replacement-lock.db");

      const holderA = startChild(racerScript, lock, ["0", EFFECT_MODULE, BUN_SERVICES_MODULE]);
      const holderC = startChild(racerScript, replacement, [
        "0",
        EFFECT_MODULE,
        BUN_SERVICES_MODULE,
      ]);
      const waiterB = startChild(waiterScript, lock, ["500", EFFECT_MODULE, BUN_SERVICES_MODULE]);

      try {
        await expectLines(
          [holderA, holderC, waiterB],
          await Promise.all([nextLine(holderA), nextLine(holderC), nextLine(waiterB)]),
          { ready: true },
        );

        send([holderA], "go 0");
        await expectLines([holderA], [await nextLine(holderA)], { acquired: true });

        send([holderC], "go 0");
        await expectLines([holderC], [await nextLine(holderC)], { acquired: true });

        send([waiterB], "go");
        await expectLines([waiterB], [await nextLine(waiterB)], { busy: true });

        renameSync(replacement, lock);
        send([holderA], "release");
        await holderA.closed;

        await expectLines([waiterB], [await nextLine(waiterB)], { held: true });
        expect(probe(lock)).toBe("held");
      } finally {
        const live = [holderA, holderC, waiterB].filter(
          (one) => one.child.exitCode === null && one.child.signalCode === null,
        );
        send(live, "release");
        await Promise.all([holderA.closed, holderC.closed, waiterB.closed]);
      }
    },
    SPAWN_TIMEOUT_MS,
  );
});
