import { Context, Effect } from "effect";

import { PlanRefusal } from "./types";

interface PlanOutputService {
  readonly writeOut: (text: string | Uint8Array) => void;
  readonly writeError: (text: string | Uint8Array) => void;
}

export const PlanOutput = Context.Reference<PlanOutputService>("docks-kit/plan/PlanOutput", {
  defaultValue: () => ({
    writeOut: (text) => {
      process.stdout.write(text);
    },
    writeError: (text) => {
      process.stderr.write(text);
    },
  }),
});

export const writeOut = (text: string | Uint8Array): Effect.Effect<void> =>
  Effect.gen(function* () {
    const output = yield* PlanOutput;
    output.writeOut(text);
  });

export const writeError = (text: string | Uint8Array): Effect.Effect<void> =>
  Effect.gen(function* () {
    const output = yield* PlanOutput;
    output.writeError(text);
  });

export const printLine = (line: string): Effect.Effect<void> => writeOut(`${line}\n`);
export const printErrorLine = (line: string): Effect.Effect<void> => writeError(`${line}\n`);

export const refuse = (message: string): PlanRefusal => new PlanRefusal({ message });
