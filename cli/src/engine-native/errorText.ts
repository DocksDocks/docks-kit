import { Predicate } from "effect";

export function errorMessage(cause: unknown): string {
  return Predicate.isError(cause) ? cause.message : String(cause);
}

export function errnoCode(cause: unknown): string | undefined {
  const code = Predicate.hasProperty(cause, "code") ? cause.code : undefined;
  return Predicate.isString(code) ? code : undefined;
}

export function printable(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (char) => {
    const code = char.codePointAt(0) ?? 0;
    return code > 0xffff ? `\\u{${code.toString(16)}}` : `\\u${code.toString(16).padStart(4, "0")}`;
  });
}

export const failureText = (cause: unknown): string => {
  if (typeof cause === "string") return cause !== "" ? cause : "unknown error";
  try {
    if (Predicate.isError(cause)) {
      const message: unknown = cause.message;
      if (typeof message === "string" && message !== "") return message;
    }
  } catch {}
  return "unknown error";
};
