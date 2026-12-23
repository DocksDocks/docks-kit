import { Effect } from "effect";

import type { FileError } from "../fileOperation";
import type { SpawnError } from "../plan/types";
import { runAgentFirst } from "./agentFirstCheck";
import type { AgentRefusal, AgentUnreadable } from "./convertAgent";
import { runPrTemplate } from "./prTemplate";
import { writeStderr, writeStdout } from "./services";
import { UsageError } from "./shared";
import { runVerifySkill } from "./verifySkill";

const USAGE = "usage: docks-kit agent-docs pr-template|verify-skill|agent-first <command> [args]";

const HELPERS = {
  "pr-template": runPrTemplate,
  "verify-skill": runVerifySkill,
  "agent-first": runAgentFirst,
} as const;

const isHelper = (word: string | undefined): word is keyof typeof HELPERS =>
  word !== undefined && Object.hasOwn(HELPERS, word);

const printUsage = (error: UsageError): Effect.Effect<number> =>
  writeStderr(`${error.usage}\n`).pipe(Effect.as(1));

const printRefusal = (error: AgentRefusal): Effect.Effect<number> =>
  writeStdout(`ERROR convert-agent ${error.file}: ${error.reason}; port it by hand\n`).pipe(
    Effect.as(2),
  );

const printUnreadable = (error: AgentUnreadable): Effect.Effect<number> =>
  writeStderr(`agent-first-check: cannot read ${error.file} (${error.detail})\n`).pipe(
    Effect.andThen(writeStdout(`ERROR convert-agent ${error.file}: cannot read the file\n`)),
    Effect.as(2),
  );

const printCrash = (error: FileError | SpawnError): Effect.Effect<number> =>
  writeStderr(`agent-docs: ${error.message}\n`).pipe(Effect.as(1));

export const runAgentDocs = Effect.fn("agentDocs.run")(function* (args: ReadonlyArray<string>) {
  const [helper, ...rest] = args;
  const outcome = isHelper(helper)
    ? HELPERS[helper](rest)
    : Effect.fail(new UsageError({ usage: USAGE }));
  return yield* outcome.pipe(
    Effect.catchTags({
      UsageError: printUsage,
      AgentRefusal: printRefusal,
      AgentUnreadable: printUnreadable,
      FileError: printCrash,
      SpawnError: printCrash,
    }),
  );
});
