/**
 * The output of `docks-kit plan`: domain output on stdout, failure lines on stderr, and the refusal of a command.
 */
import { Effect } from "effect";

import { PlanRefusal } from "./types";

/** Write domain output to stdout as is. */
export const writeOut = (text: string | Uint8Array): Effect.Effect<void> =>
  Effect.sync(() => {
    process.stdout.write(text);
  });
export const printLine = (line: string): Effect.Effect<void> => writeOut(`${line}\n`);
export const printErrorLine = (line: string): Effect.Effect<void> =>
  Effect.sync(() => {
    process.stderr.write(`${line}\n`);
  });

export const refuse = (message: string): PlanRefusal => new PlanRefusal({ message });
