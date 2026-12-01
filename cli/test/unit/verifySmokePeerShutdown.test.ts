import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { peerShutdown } from "../../../.agents/skills/verify/scripts/smokePeerShutdown.ts";

function fixture() {
  const pipe = new PassThrough();
  let output = "";
  pipe.setEncoding("utf8").on("data", (text: string) => {
    output += text;
  });
  const endInput = vi.fn();
  const signal = vi.fn();
  const unref = vi.fn();
  const peer = peerShutdown({
    endInput,
    signal,
    unref,
    release: () => {
      pipe.destroy();
      return output;
    },
  });
  return { peer, pipe, endInput, signal, unref };
}

describe("verification peer shutdown", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps the exit code and accepts buffered output across the final kill deadline", async () => {
    const { peer, pipe, signal, unref } = fixture();
    const result = peer.close();
    await vi.advanceTimersByTimeAsync(29_999);
    expect(signal.mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]]);
    peer.exited(47);
    await vi.advanceTimersByTimeAsync(2);
    pipe.write("buffered after exit");
    await vi.advanceTimersByTimeAsync(248);
    expect(pipe.destroyed).toBe(true);
    expect(await result).toEqual({ kind: "exited", code: 47, stderr: "buffered after exit" });
    expect(unref).not.toHaveBeenCalled();
  });

  it("reports an unconfirmed exit at the final deadline even when a clean exit arrives later", async () => {
    const { peer, pipe, unref } = fixture();
    const result = peer.close();
    pipe.write("last diagnostic");
    await vi.advanceTimersByTimeAsync(30_000);
    const end = await result;
    expect(end).toEqual({
      kind: "unconfirmed",
      reason: "the peer omp exit was not confirmed after SIGKILL",
      stderr: "last diagnostic",
    });
    expect(pipe.destroyed).toBe(true);
    expect(unref).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    peer.exited(0);
    peer.pipesClosed();
    expect(await peer.close()).toBe(end);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([0, null])(
    "does not signal after observing exit %s while the pipes drain",
    async (code) => {
      const { peer, signal, endInput } = fixture();
      const first = peer.close();
      expect(peer.close()).toBe(first);
      await vi.advanceTimersByTimeAsync(9_999);
      peer.exited(code);
      await vi.advanceTimersByTimeAsync(2);
      peer.pipesClosed();
      expect(await first).toEqual({ kind: "exited", code, stderr: "" });
      expect(endInput).toHaveBeenCalledTimes(1);
      expect(signal).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("does not treat missing pipes after spawn failure as an observed exit", async () => {
    const { peer, endInput, signal } = fixture();
    peer.failedToStart();
    peer.pipesClosed();
    expect(await peer.close()).toEqual({
      kind: "unconfirmed",
      reason: "the peer omp did not start",
      stderr: "",
    });
    expect(endInput).not.toHaveBeenCalled();
    expect(signal).not.toHaveBeenCalled();
  });
});
