/**
 * The bridge into engine code that is not Effect code yet (plan #290, D1): an
 * interrupt waits until the bridged work settles, and a throw or a rejection
 * becomes `LegacyStepFailed` with the step and the original message.
 */
import { setImmediate as nextTurn } from "node:timers/promises";
import { Effect, Exit, Fiber } from "effect";
import { describe, expect, it } from "vitest";

import { bridgePromise, bridgeSync } from "../../src/engine-native/bridge";

describe("bridgePromise", () => {
  it("ends an interrupted run only after the bridged Promise settles", async () => {
    const gate = Promise.withResolvers<string>();
    const started = Promise.withResolvers<void>();
    const events: Array<string> = [];
    const fiber = Effect.runFork(
      bridgePromise("gated step", () => {
        started.resolve();
        return gate.promise.then((value) => {
          events.push(`settled ${value}`);
          return value;
        });
      }),
    );
    try {
      await started.promise;

      const interrupted = Effect.runPromise(Fiber.interrupt(fiber)).then(() => {
        events.push("interrupt returned");
      });
      for (let turn = 0; turn < 5; turn += 1) await nextTurn();
      expect(events).toEqual([]);

      gate.resolve("late");
      await interrupted;
      expect(events).toEqual(["settled late", "interrupt returned"]);
      expect(Exit.hasInterrupts(await Effect.runPromise(Fiber.await(fiber)))).toBe(true);
    } finally {
      // A failed assertion must not leave the fiber waiting on the gate.
      gate.resolve("cleanup");
      await Effect.runPromise(Fiber.interrupt(fiber));
    }
  });

  it("keeps a rejection value without a string form as the cause, with the text unknown error", async () => {
    const cause: unknown = Object.create(null);
    const error = await Effect.runPromise(
      Effect.flip(bridgePromise("plugin pass", () => Promise.reject(cause))),
    );

    expect(error).toMatchObject({
      _tag: "LegacyStepFailed",
      step: "plugin pass",
      message: "unknown error",
    });
    expect(error.cause).toBe(cause);
  });

  it("fails with the step and the message of a rejection", async () => {
    const cause = new Error("install failed");
    const error = await Effect.runPromise(
      Effect.flip(bridgePromise("bun install", () => Promise.reject(cause))),
    );

    expect(error).toMatchObject({
      _tag: "LegacyStepFailed",
      step: "bun install",
      message: "install failed",
    });
    expect(error.cause).toBe(cause);
  });

  it("keeps an Error whose message getter throws as the cause, with the text unknown error", async () => {
    const cause = new Error("hidden");
    Object.defineProperty(cause, "message", {
      get: () => {
        throw new Error("message getter failed");
      },
    });
    const error = await Effect.runPromise(
      Effect.flip(bridgePromise("plugin pass", () => Promise.reject(cause))),
    );

    expect(error.message).toBe("unknown error");
    expect(error.cause).toBe(cause);
  });

  it("fails with the step and the message of a throw before the Promise", async () => {
    const error = await Effect.runPromise(
      Effect.flip(
        bridgePromise("plugin pass", () => {
          throw new Error("no inventory");
        }),
      ),
    );

    expect(error).toMatchObject({
      _tag: "LegacyStepFailed",
      step: "plugin pass",
      message: "no inventory",
    });
  });
});

describe("bridgeSync", () => {
  it("fails with the step and the message of a throw", () => {
    const cause = new Error("EACCES: permission denied");
    const error = Effect.runSync(
      Effect.flip(
        bridgeSync("deploy AGENTS.md", () => {
          throw cause;
        }),
      ),
    );

    expect(error).toMatchObject({
      _tag: "LegacyStepFailed",
      step: "deploy AGENTS.md",
      message: "EACCES: permission denied",
    });
    expect(error.cause).toBe(cause);
  });
});
