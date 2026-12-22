/**
 * One framed connection of the talk transport over a `node:net` socket
 * (#249 E8 Frames). Reads give one decoded frame value at a time, in order;
 * a frame above 1 MiB fails the read, and the caller closes the connection.
 * Unread input is bounded: the socket pauses while more than
 * `MAX_BUFFERED_BYTES` wait, also before authentication.
 */
import type { Socket } from "node:net";

import { Cause, Effect, Queue, Schema } from "effect";

import {
  type DecodedFrame,
  FRAME_HEADER_BYTES,
  type FrameError,
  MAX_FRAME_BYTES,
  encodeFrame,
  makeFrameDecoder,
} from "./frame";

// A connection that ends gracefully gets this long to flush its last frame before it is destroyed.
const FINISH_GRACE_MS = 1_000;

/** The most unread input bytes that a connection buffers before it pauses the socket: one maximum frame. */
export const MAX_BUFFERED_BYTES = MAX_FRAME_BYTES + FRAME_HEADER_BYTES;

/** The connection closed, or the socket failed. */
export class TalkConnectionClosed extends Schema.TaggedError<
  TalkConnectionClosed,
  { readonly brand: unique symbol }
>()("TalkConnectionClosed", {
  reason: Schema.String,
}) {}

/** The state of one tracked frame write (#260 H5). */
export type WriteState = "pending" | "done" | "failed";

export interface Connection {
  /** The next frame value. */
  readonly read: Effect.Effect<unknown, TalkConnectionClosed | FrameError>;
  readonly readSized: Effect.Effect<DecodedFrame, TalkConnectionClosed | FrameError>;
  /**
   * Writes one frame. `track` gets `pending` when the socket write starts,
   * then `done` or `failed` from the completion of that write; a closed
   * connection gives `failed` at once.
   */
  readonly write: (
    value: Schema.Json,
    track?: (state: WriteState) => void,
  ) => Effect.Effect<void, TalkConnectionClosed | FrameError>;
  /** Ends the connection after the written frames, then destroys it. */
  readonly finish: Effect.Effect<void>;
  /** Destroys the connection at once. */
  readonly close: Effect.Effect<void>;
  /** The unread input bytes that wait in the buffer. */
  readonly bufferedBytes: () => number;
}

const waitDrain = (socket: Socket): Effect.Effect<void, TalkConnectionClosed> =>
  Effect.callback<void, TalkConnectionClosed>((resume) => {
    if (socket.destroyed || !socket.writable) {
      resume(Effect.fail(new TalkConnectionClosed({ reason: "the connection closed" })));
      return Effect.void;
    }
    const cleanup = (): void => {
      socket.off("drain", onDrain);
      socket.off("close", onClose);
      socket.off("error", onError);
    };
    const onDrain = (): void => {
      cleanup();
      resume(Effect.void);
    };
    const onClose = (): void => {
      cleanup();
      resume(Effect.fail(new TalkConnectionClosed({ reason: "the connection closed" })));
    };
    const onError = (error: Error): void => {
      cleanup();
      resume(Effect.fail(new TalkConnectionClosed({ reason: error.message })));
    };
    socket.once("drain", onDrain);
    socket.once("close", onClose);
    socket.once("error", onError);
    return Effect.sync(cleanup);
  });

/** Wraps a connected socket. */
export const makeConnection = Effect.fnUntraced(function* (socket: Socket) {
  const chunks = yield* Queue.unbounded<Uint8Array, TalkConnectionClosed>();
  const decoder = makeFrameDecoder();
  const ready: Array<DecodedFrame> = [];
  let buffered = 0;
  const closed = (reason: string): void => {
    Queue.failCauseUnsafe(chunks, Cause.fail(new TalkConnectionClosed({ reason })));
  };
  socket.on("data", (chunk: Uint8Array) => {
    const previous = buffered;
    buffered += chunk.byteLength;
    Queue.offerUnsafe(chunks, chunk);
    if (previous <= MAX_BUFFERED_BYTES && buffered > MAX_BUFFERED_BYTES) socket.pause();
  });
  socket.on("error", (error) => closed(error.message));
  socket.on("end", () => closed("the peer ended the connection"));
  socket.on("close", () => closed("the connection closed"));

  const readSized = Effect.gen(function* () {
    while (ready.length === 0) {
      const chunk = yield* Queue.take(chunks);
      const previous = buffered;
      buffered -= chunk.byteLength;
      if (previous > MAX_BUFFERED_BYTES && buffered <= MAX_BUFFERED_BYTES) socket.resume();
      for (const frame of yield* decoder.pushSized(chunk)) ready.push(frame);
    }
    return ready.shift()!;
  });

  const read = Effect.map(readSized, (frame) => frame.value);

  const write = Effect.fnUntraced(function* (
    value: Schema.Json,
    track?: (state: WriteState) => void,
  ) {
    const frame = yield* encodeFrame(value);
    if (socket.destroyed || !socket.writable) {
      track?.("failed");
      return yield* new TalkConnectionClosed({ reason: "the connection is closed" });
    }
    let drained: boolean;
    // An untracked frame, such as a handshake frame or a ping, needs no completion callback.
    if (track === undefined) {
      drained = socket.write(frame);
    } else {
      track("pending");
      // Bun can return false and report EPIPE later, so only the completion tells whether the socket took the bytes.
      drained = socket.write(frame, (error) => {
        track(error === undefined || error === null ? "done" : "failed");
      });
    }
    if (!drained) yield* waitDrain(socket);
    return undefined;
  });

  const connection: Connection = {
    read,
    readSized,
    write,
    finish: Effect.sync(() => {
      socket.end();
      if (socket.destroyed) return;
      const timer = setTimeout(() => socket.destroy(), FINISH_GRACE_MS);
      timer.unref();
      socket.once("close", () => clearTimeout(timer));
    }),
    close: Effect.sync(() => {
      socket.destroy();
    }),
    bufferedBytes: () => buffered,
  };
  return connection;
});
