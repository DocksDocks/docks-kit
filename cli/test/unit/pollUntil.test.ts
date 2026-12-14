import { describe, expect, it, vi } from "vitest";

import { endedWhileWaiting, pollUntil } from "../lib/pollUntil";

const NEVER = new Promise<never>(() => undefined);

describe("pollUntil", () => {
  it("resolves once the condition becomes true, with one sleep after each false check", async () => {
    const answers = [false, false, true];
    const check = vi.fn(async () => answers.shift() ?? false);
    const sleep = vi.fn(() => Promise.resolve());
    await pollUntil(check, new AbortController().signal, sleep);
    expect(check).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it("rejects without a check when the signal aborted before the first check", async () => {
    const controller = new AbortController();
    controller.abort();
    const check = vi.fn(() => true);
    await expect(pollUntil(check, controller.signal)).rejects.toThrow(
      endedWhileWaiting(String(check)),
    );
    expect(check).not.toHaveBeenCalled();
  });

  it("rejects without another check when the signal aborts during the sleep", async () => {
    const controller = new AbortController();
    const sleeping = Promise.withResolvers<void>();
    const check = vi.fn(() => false);
    const sleep = vi.fn(() => {
      sleeping.resolve();
      return NEVER;
    });
    const waited = pollUntil(check, controller.signal, sleep);
    await sleeping.promise;
    controller.abort();
    await expect(waited).rejects.toThrow(endedWhileWaiting(String(check)));
    expect(check).toHaveBeenCalledTimes(1);
  });

  it("rejects with the condition when the signal aborts while a check never settles", async () => {
    const controller = new AbortController();
    const checking = Promise.withResolvers<void>();
    const check = (): Promise<boolean> => {
      checking.resolve();
      return NEVER;
    };
    const waited = pollUntil(check, controller.signal, () => Promise.resolve());
    await checking.promise;
    controller.abort();
    await expect(waited).rejects.toThrow(endedWhileWaiting(String(check)));
  });
});
