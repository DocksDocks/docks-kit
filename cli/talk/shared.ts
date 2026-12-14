import { randomBytes } from "node:crypto";

import { Predicate, Schema } from "effect";

export const ID_BYTES = 8;
export const ID_HEX_LENGTH = ID_BYTES * 2;

export const randomHex = (bytes: number): string => randomBytes(bytes).toString("hex");

export const newId = (): string => randomHex(ID_BYTES);

export const lowercaseHex = (bytes: number) =>
  Schema.String.check(Schema.isPattern(new RegExp(`^[0-9a-f]{${bytes * 2}}$`)));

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
  Predicate.isError(cause) ? cause.message : String(cause);
