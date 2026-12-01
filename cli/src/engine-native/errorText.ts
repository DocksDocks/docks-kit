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
