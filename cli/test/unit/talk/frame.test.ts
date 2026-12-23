import { Socket } from "node:net";
import { Effect, Schema } from "effect";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";

import { TalkConnectionClosed, makeConnection } from "../../../talk/transport/connection";
import { MAX_FRAME_BYTES, encodeFrame, makeFrameDecoder } from "../../../talk/transport/frame";
import { failure } from "../../lib/talk/helpers";

// Frame codec of #249 E8: a 4-byte big-endian length, then UTF-8 JSON, with a 1 MiB cap.
const NUM_RUNS = 500;
const PROPERTY_TIMEOUT_MS = 60_000;

const encode = (value: Parameters<typeof encodeFrame>[0]): Uint8Array =>
  Effect.runSync(encodeFrame(value));

const header = (length: number): Uint8Array => {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, length);
  return bytes;
};

const rawFrame = (body: Uint8Array): Uint8Array => {
  const bytes = new Uint8Array(4 + body.byteLength);
  bytes.set(header(body.byteLength));
  bytes.set(body, 4);
  return bytes;
};

const concat = (parts: ReadonlyArray<Uint8Array>): Uint8Array => {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.byteLength;
  }
  return bytes;
};

describe("encodeFrame", () => {
  it("writes the UTF-8 byte length as a big-endian 32-bit prefix", () => {
    const bytes = encode("h\u00e9");
    // JSON `"hé"` is 5 bytes in UTF-8.
    expect([...bytes]).toEqual([0, 0, 0, 5, 0x22, 0x68, 0xc3, 0xa9, 0x22]);
  });

  it("accepts a body of exactly the cap", () => {
    // Two quotes plus the string make MAX_FRAME_BYTES bytes of JSON.
    const value = "a".repeat(MAX_FRAME_BYTES - 2);
    const bytes = encode(value);
    expect(bytes.byteLength).toBe(4 + MAX_FRAME_BYTES);
    const decoder = makeFrameDecoder();
    expect(Effect.runSync(decoder.push(bytes))).toEqual([value]);
  });

  it("rejects a body above the cap", () => {
    const error = failure(Effect.runSyncExit(encodeFrame("a".repeat(MAX_FRAME_BYTES - 1))));
    expect(error._tag).toBe("FrameError");
    expect(error.reason).toBe("oversize");
  });
});

describe("makeFrameDecoder", () => {
  it(
    "returns the encoded values over random chunk boundaries",
    () => {
      fc.assert(
        fc.property(
          fc.array(fc.jsonValue().map(Schema.decodeUnknownSync(Schema.Json)), { maxLength: 8 }),
          fc.array(fc.nat(), { maxLength: 16 }),
          (values, cuts) => {
            const stream = concat(values.map((value) => encode(value)));
            const points = [
              ...new Set(
                cuts.map((cut) => (stream.byteLength === 0 ? 0 : cut % stream.byteLength)),
              ),
            ].sort((a, b) => a - b);
            const bounds = [0, ...points, stream.byteLength];
            const decoder = makeFrameDecoder();
            const decoded: Array<unknown> = [];
            for (let index = 1; index < bounds.length; index += 1) {
              const chunk = stream.subarray(bounds[index - 1], bounds[index]);
              decoded.push(...Effect.runSync(decoder.push(chunk)));
            }
            expect(decoded).toEqual(values.map((value) => JSON.parse(JSON.stringify(value))));
          },
        ),
        { numRuns: NUM_RUNS },
      );
    },
    PROPERTY_TIMEOUT_MS,
  );

  it("returns several frames from one chunk in order", () => {
    const decoder = makeFrameDecoder();
    const chunk = concat([encode(1), encode({ a: [true, null] }), encode("x")]);
    expect(Effect.runSync(decoder.push(chunk))).toEqual([1, { a: [true, null] }, "x"]);
  });

  it("keeps a partial frame until the rest arrives", () => {
    const decoder = makeFrameDecoder();
    const bytes = encode({ k: "v" });
    expect(Effect.runSync(decoder.push(bytes.subarray(0, 2)))).toEqual([]);
    expect(Effect.runSync(decoder.push(bytes.subarray(2, 7)))).toEqual([]);
    expect(Effect.runSync(decoder.push(bytes.subarray(7)))).toEqual([{ k: "v" }]);
  });

  it("rejects a declared length above the cap from the header alone", () => {
    const decoder = makeFrameDecoder();
    const error = failure(Effect.runSyncExit(decoder.push(header(MAX_FRAME_BYTES + 1))));
    expect(error.reason).toBe("oversize");
  });

  it("rejects an oversize header that arrives in two chunks", () => {
    const decoder = makeFrameDecoder();
    const bytes = header(0xffff_ffff);
    expect(Effect.runSync(decoder.push(bytes.subarray(0, 2)))).toEqual([]);
    expect(failure(Effect.runSyncExit(decoder.push(bytes.subarray(2)))).reason).toBe("oversize");
  });

  it("waits for the body of a declared length at the cap", () => {
    const decoder = makeFrameDecoder();
    expect(Effect.runSync(decoder.push(header(MAX_FRAME_BYTES)))).toEqual([]);
  });

  it("rejects malformed JSON", () => {
    const decoder = makeFrameDecoder();
    const error = failure(
      Effect.runSyncExit(decoder.push(rawFrame(new TextEncoder().encode("{bad")))),
    );
    expect(error.reason).toBe("json");
  });

  it("rejects an empty body", () => {
    const decoder = makeFrameDecoder();
    expect(failure(Effect.runSyncExit(decoder.push(header(0)))).reason).toBe("json");
  });

  it("rejects invalid UTF-8", () => {
    const decoder = makeFrameDecoder();
    const error = failure(
      Effect.runSyncExit(decoder.push(rawFrame(Uint8Array.of(0x22, 0xff, 0x22)))),
    );
    expect(error.reason).toBe("utf8");
  });

  it("returns the original error on every later push", () => {
    const decoder = makeFrameDecoder();
    const first = failure(
      Effect.runSyncExit(decoder.push(rawFrame(new TextEncoder().encode("{bad")))),
    );
    expect(failure(Effect.runSyncExit(decoder.push(new Uint8Array())))).toBe(first);
    expect(failure(Effect.runSyncExit(decoder.push(encode(1))))).toBe(first);
  });
});

describe("makeConnection", () => {
  it("fails read immediately for a pre-destroyed or readableEnded socket", async () => {
    const destroyed = new Socket();
    const closed = new Promise<void>((resolve) => {
      destroyed.once("close", () => resolve());
    });
    destroyed.destroy();
    await closed;
    expect(destroyed.destroyed).toBe(true);
    expect(destroyed.readableEnded).toBe(false);
    const destroyedConn = await Effect.runPromise(makeConnection(destroyed));
    const destroyedError = await Effect.runPromise(Effect.flip(destroyedConn.read));
    expect(destroyedError).toBeInstanceOf(TalkConnectionClosed);
    expect(destroyedError.reason).toBe("the connection closed");

    const ended = new Socket({ allowHalfOpen: true });
    let closeFired = false;
    ended.once("close", () => {
      closeFired = true;
    });
    try {
      const endSeen = new Promise<void>((resolve) => {
        ended.once("end", () => resolve());
      });
      ended.push(null);
      ended.resume();
      await endSeen;
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(ended.readableEnded).toBe(true);
      expect(ended.destroyed).toBe(false);
      expect(closeFired).toBe(false);
      const endedConn = await Effect.runPromise(makeConnection(ended));
      const endedError = await Effect.runPromise(Effect.flip(endedConn.read));
      expect(endedError).toBeInstanceOf(TalkConnectionClosed);
      expect(endedError.reason).toBe("the peer ended the connection");
      expect(ended.destroyed).toBe(false);
      expect(closeFired).toBe(false);
    } finally {
      ended.destroy();
    }
  });

  it("makes connection.finish idempotent without arming duplicate close listeners", async () => {
    const socket = new Socket();
    const endSpy = vi.spyOn(socket, "end").mockReturnValue(socket);
    const connection = await Effect.runPromise(makeConnection(socket));
    const closeListenersBefore = socket.listenerCount("close");
    await Effect.runPromise(connection.finish);
    await Effect.runPromise(connection.finish);
    expect(endSpy).toHaveBeenCalledTimes(1);
    expect(socket.listenerCount("close")).toBe(closeListenersBefore + 1);
    socket.destroy();
  });
});
