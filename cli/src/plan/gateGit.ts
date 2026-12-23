import { Effect } from "effect";

import { refusal, requireGit as requireGitWithPrefix, runGit as runGitWithOptions } from "./git";

export const DISPOSITIONS_REFUSED = "dispositions: refused: ";

export const gateReason = (message: string): string =>
  message.startsWith(DISPOSITIONS_REFUSED) ? message.slice(DISPOSITIONS_REFUSED.length) : message;

export const refused = (reason: string): never => {
  throw refusal(reason, DISPOSITIONS_REFUSED);
};

export const runGit = Effect.fn("plan.gateGit.runGit")(function* (
  args: ReadonlyArray<string>,
  encoding: "utf8" | "latin1" = "utf8",
  prefix = "",
) {
  return yield* runGitWithOptions(args, { encoding, prefix });
});

export const requireGit = Effect.fn("plan.gateGit.requireGit")(function* (
  minor: number,
  what: string,
  prefix = "",
) {
  return yield* requireGitWithPrefix(minor, what, prefix);
});
