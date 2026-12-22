/**
 * Frame codec of the talk transport (#249 E8, #248 D2 Frames). A frame is a 4-byte big-endian body length, then the
 * body: one JSON value in UTF-8. The decoder rejects a declared length above `MAX_FRAME_BYTES` as soon as it reads
 * the length, before it buffers the body.
 */
import { Effect, Schema } from "effect";

/** The largest body length that a frame can declare: 1 MiB. */
export const MAX_FRAME_BYTES = 1_048_576;

/** The byte count of the length header of a frame. */
export const FRAME_HEADER_BYTES = 4;

/** A frame that the codec cannot write or read. The connection that carries it closes. */
export class FrameError extends Schema.TaggedError<FrameError, { readonly brand: unique symbol }>()(
  "FrameError",
  {
    reason: Schema.Literals(["oversize", "utf8", "json"]),
    message: Schema.String,
  },
) {}

const JsonText = Schema.fromJsonString(Schema.Unknown);
const encodeJson = Schema.encodeUnknownEffect(JsonText);
const decodeJson = Schema.decodeUnknownEffect(JsonText);
const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const oversize = (length: number): FrameError =>
  new FrameError({
    reason: "oversize",
    message: `Frame length ${length} is above the limit of ${MAX_FRAME_BYTES} bytes.`,
  });

/** Write one JSON value as a frame. Fails when the JSON body is above `MAX_FRAME_BYTES`. */
export const encodeFrame = Effect.fnUntraced(function* (value: Schema.Json) {
  const text = yield* encodeJson(value).pipe(
    Effect.mapError(
      (issue) =>
        new FrameError({ reason: "json", message: `Value is not valid JSON: ${issue.message}` }),
    ),
  );
  const length = Buffer.byteLength(text, "utf8");
  if (length > MAX_FRAME_BYTES) return yield* oversize(length);
  const frame = Buffer.allocUnsafe(FRAME_HEADER_BYTES + length);
  frame.writeUInt32BE(length, 0);
  frame.write(text, FRAME_HEADER_BYTES, length, "utf8");
  return frame;
});

const decodeBody = Effect.fnUntraced(function* (body: Uint8Array) {
  const text = yield* Effect.try({
    try: () => utf8Decoder.decode(body),
    catch: () => new FrameError({ reason: "utf8", message: "Frame body is not valid UTF-8." }),
  });
  return yield* decodeJson(text).pipe(
    Effect.mapError(
      (issue) =>
        new FrameError({
          reason: "json",
          message: `Frame body is not valid JSON: ${issue.message}`,
        }),
    ),
  );
});

export interface DecodedFrame {
  readonly value: unknown;
  readonly bytes: number;
}

/** Incremental frame reader for one connection. */
export interface FrameDecoder {
  /**
   * Add the next chunk, at any byte boundary. Gives the values of the frames that the chunk completes, in order.
   * After a failure, each later push fails with the same error.
   */
  readonly push: (chunk: Uint8Array) => Effect.Effect<ReadonlyArray<unknown>, FrameError>;
  readonly pushSized: (chunk: Uint8Array) => Effect.Effect<ReadonlyArray<DecodedFrame>, FrameError>;
}

type DecoderState =
  | { readonly _tag: "Header"; fill: number }
  | { readonly _tag: "Body"; readonly bytes: Uint8Array; fill: number }
  | { readonly _tag: "Failed"; readonly error: FrameError };

/** Make a frame reader with an empty buffer. */
export const makeFrameDecoder = (): FrameDecoder => {
  const header = new Uint8Array(FRAME_HEADER_BYTES);
  const headerView = new DataView(header.buffer);
  const readingHeader = { _tag: "Header", fill: 0 } satisfies DecoderState;
  let state: DecoderState = readingHeader;

  const read = Effect.fnUntraced(function* (chunk: Uint8Array) {
    if (state._tag === "Failed") return yield* state.error;
    const frames: Array<DecodedFrame> = [];
    const end = chunk.byteLength;
    let offset = 0;
    while (offset < end) {
      if (state._tag === "Body") {
        const count = Math.min(state.bytes.byteLength - state.fill, end - offset);
        state.bytes.set(chunk.subarray(offset, offset + count), state.fill);
        state.fill += count;
        offset += count;
        if (state.fill < state.bytes.byteLength) break;
        const body = state.bytes;
        state = readingHeader;
        frames.push({ value: yield* decodeBody(body), bytes: body.byteLength });
        continue;
      }
      const count = Math.min(FRAME_HEADER_BYTES - state.fill, end - offset);
      header.set(chunk.subarray(offset, offset + count), state.fill);
      state.fill += count;
      offset += count;
      if (state.fill < FRAME_HEADER_BYTES) break;
      state.fill = 0;
      const length = headerView.getUint32(0);
      if (length > MAX_FRAME_BYTES) return yield* oversize(length);
      if (end - offset >= length) {
        frames.push({
          value: yield* decodeBody(chunk.subarray(offset, offset + length)),
          bytes: length,
        });
        offset += length;
        continue;
      }
      state = { _tag: "Body", bytes: new Uint8Array(length), fill: 0 };
    }
    return frames;
  });

  const pushSized = (chunk: Uint8Array) =>
    read(chunk).pipe(
      Effect.tapError((error) =>
        Effect.sync(() => {
          if (state._tag !== "Failed") state = { _tag: "Failed", error };
        }),
      ),
    );

  return {
    push: (chunk) => Effect.map(pushSized(chunk), (frames) => frames.map((frame) => frame.value)),
    pushSized,
  };
};
