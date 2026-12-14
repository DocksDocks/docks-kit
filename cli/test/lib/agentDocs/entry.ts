/** The helper word of `docks-kit agent-docs <helper>`. */
export type Helper = "pr-template" | "verify-skill" | "agent-first";

/** The commands of each helper, as its usage line lists them. */
const COMMANDS: Readonly<Record<Helper, string>> = {
  "pr-template": "detect | gate",
  "verify-skill": "detect | write-gate <path>... | entry-gate",
  "agent-first": "detect | check | convert-agent <path>",
};

/** The usage line, without its newline, that `docks-kit agent-docs <helper>` prints. */
export function usageLine(helper: Helper): string {
  return `usage: docks-kit agent-docs ${helper} ${COMMANDS[helper]}`;
}
