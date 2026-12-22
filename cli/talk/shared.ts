import { createHmac, randomBytes } from "node:crypto";

import { Schema } from "effect";

export const ID_BYTES = 8;
export const ID_HEX_LENGTH = ID_BYTES * 2;

const INSTANCE_ID_PATTERN = new RegExp(`^[0-9a-f]{${ID_HEX_LENGTH}}$`);

export const randomHex = (bytes: number): string => randomBytes(bytes).toString("hex");

export const newId = (): string => randomHex(ID_BYTES);

export const lowercaseHex = (bytes: number) =>
  Schema.String.check(Schema.isPattern(new RegExp(`^[0-9a-f]{${bytes * 2}}$`)));

export const isInstanceId = (value: unknown): value is string =>
  typeof value === "string" && INSTANCE_ID_PATTERN.test(value);

export const present = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim() ?? "";
  return trimmed === "" ? undefined : trimmed;
};

export const holdsUnlessThrows = (check: () => boolean): boolean => {
  try {
    return check();
  } catch {
    return false;
  }
};

export const causeText = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

export const hasProperty = <P extends PropertyKey>(
  value: unknown,
  key: P,
): value is Record<P, unknown> =>
  (typeof value === "object" || typeof value === "function") && value !== null && key in value;

export const isFunction = (value: unknown): value is (...args: ReadonlyArray<unknown>) => unknown =>
  typeof value === "function";

export const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const errorCode = (error: unknown): string | undefined => {
  if (!hasProperty(error, "code")) return undefined;
  const code = error.code;
  return typeof code === "string" ? code : undefined;
};

export const utf8Bytes = (text: string): number => Buffer.byteLength(text, "utf8");

export const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export const utf8Fatal = new TextDecoder("utf-8", { fatal: true });

export const evictOldest = <K, V>(
  map: Map<K, V>,
  limit: number,
  evictable: (value: V) => boolean,
): ReadonlyArray<V> => {
  const evicted: Array<V> = [];
  if (map.size <= limit) return evicted;
  for (const [key, value] of map) {
    if (map.size <= limit) break;
    if (!evictable(value)) continue;
    map.delete(key);
    evicted.push(value);
  }
  return evicted;
};

interface TargetLike {
  readonly instanceId: string;
  readonly sessionId: string;
}

export const targetKey = (target: TargetLike): string =>
  `${target.instanceId}\u0000${target.sessionId}`;

export const sameTarget = (left: TargetLike | undefined, right: TargetLike | undefined): boolean =>
  left !== undefined &&
  right !== undefined &&
  left.instanceId === right.instanceId &&
  left.sessionId === right.sessionId;

export const lengthPrefixedHmac = (
  secret: Uint8Array,
  fields: ReadonlyArray<Uint8Array>,
): Buffer => {
  const mac = createHmac("sha256", secret);
  const length = Buffer.alloc(4);
  for (const field of fields) {
    length.writeUInt32BE(field.byteLength);
    mac.update(length);
    mac.update(field);
  }
  return mac.digest();
};
