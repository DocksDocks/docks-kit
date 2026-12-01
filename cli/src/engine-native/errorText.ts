/** The message of a caught value: the `message` of an `Error`, else its string form. */
export function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
