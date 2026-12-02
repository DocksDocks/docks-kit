import { Predicate } from "effect";

/** The message of a caught value: the `message` of an `Error`, else its string form. */
export function errorMessage(cause: unknown): string {
  return Predicate.isError(cause) ? cause.message : String(cause);
}

/**
 * `text` with each control, format (bidirectional marks included), and line
 * or paragraph separator character shown as `\uXXXX` (`\u{…}` above U+FFFF),
 * so text from a file or a path cannot drive the terminal or reorder the
 * line. Other characters, backslashes in Windows paths included, stay.
 */
export function printable(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (char) => {
    const code = char.codePointAt(0) ?? 0;
    return code > 0xffff ? `\\u{${code.toString(16)}}` : `\\u${code.toString(16).padStart(4, "0")}`;
  });
}

/**
 * The text of a failure value, as the engine seam prints it: the message of an
 * `Error`, a non-empty string, else `unknown error`. It never coerces the
 * value and reads `message` once, and a check or a `message` getter that
 * throws also gives `unknown error`, so it cannot throw itself.
 */
export const failureText = (cause: unknown): string => {
  if (typeof cause === "string") return cause !== "" ? cause : "unknown error";
  try {
    if (Predicate.isError(cause)) {
      const message: unknown = cause.message;
      if (typeof message === "string" && message !== "") return message;
    }
  } catch {
    // A value whose check or `message` getter throws has no readable text.
  }
  return "unknown error";
};
