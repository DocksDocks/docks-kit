import { randomBytes } from "node:crypto";
import type { Socket } from "node:net";

import { Effect, Layer, Predicate } from "effect";
import { expect } from "vitest";

import { type DeliverBody, MAX_MESSAGE_BYTES, messageBytes } from "../../../talk/tool/protocol";
import { TalkDpapi } from "../../../talk/transport/sealWindows";
import { Nonce, PROTOCOL_VERSION, computeHmac } from "../../../talk/transport/handshake";

export const fakeDpapi = Layer.succeed(
  TalkDpapi,
  TalkDpapi.of({
    protect: (items) => Effect.succeed(items.map((item) => new Uint8Array([7, ...item].reverse()))),
    unprotect: (items) =>
      Effect.succeed(
        items.map((item) => {
          const plain = [...item].reverse();
          return plain[0] === 7 ? new Uint8Array(plain.slice(1)) : undefined;
        }),
      ),
  }),
);

export const exactMaxBody = (base: DeliverBody): DeliverBody => {
  const pad = MAX_MESSAGE_BYTES - messageBytes(base);
  return { ...base, text: `${base.text}${"a".repeat(pad)}` };
};

export const rawWireFrame = (jsonText: string): Buffer => {
  const body = Buffer.from(jsonText, "utf8");
  const header = Buffer.alloc(4);
  header.writeUInt32BE(body.byteLength);
  return Buffer.concat([header, body]);
};

export interface RawHandshakeConnection {
  readonly socket: Socket;
  readonly frames: ReadonlyArray<{ readonly type?: string }>;
}

export interface RawHandshakeTarget {
  readonly instanceId: string;
  readonly sessionId: string;
  readonly secret: string;
}

export const authenticateRawConnection = async (
  raw: RawHandshakeConnection,
  entry: RawHandshakeTarget,
  waitFor: (ready: () => boolean) => Promise<void>,
): Promise<void> => {
  const clientNonce = Nonce.make(randomBytes(32).toString("hex"));
  raw.socket.write(
    rawWireFrame(
      JSON.stringify({
        type: "hello",
        version: PROTOCOL_VERSION,
        instanceId: entry.instanceId,
        sessionId: entry.sessionId,
        nonce: clientNonce,
      }),
    ),
  );
  await waitFor(() => raw.frames.length >= 1);
  const challenge = raw.frames[0];
  if (!Predicate.hasProperty(challenge, "nonce") || !Predicate.isString(challenge.nonce)) {
    throw new Error("expected challenge nonce");
  }
  raw.socket.write(
    rawWireFrame(
      JSON.stringify({
        type: "proof",
        hmac: computeHmac(Buffer.from(entry.secret, "hex"), {
          role: "client",
          clientNonce,
          listenerNonce: Nonce.make(challenge.nonce),
          instanceId: entry.instanceId,
          sessionId: entry.sessionId,
        }),
      }),
    ),
  );
  await waitFor(() => raw.frames.length >= 2);
  expect(raw.frames[1]).toEqual({ type: "ready" });
};
