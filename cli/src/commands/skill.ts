import { Argument, Command } from "effect/cli";
import { Effect } from "effect";

const args: Argument.Argument<ReadonlyArray<string>> = Argument.String("args").pipe(
  Argument.withDescription(
    "guard [--strict] <skill-dir|skills-root>..., score [--per-file] [skills-root] (default .agents/skills)",
  ),
  Argument.variadic(),
);

export const skillCommand = Command.make("skill", { args }, (config) =>
  Effect.promise(() => Promise.all([import("../skills/commands"), import("../skills/files")])).pipe(
    Effect.flatMap(([{ runSkill }, { SkillFiles }]) =>
      runSkill(config.args).pipe(
        Effect.flatMap((code) =>
          Effect.sync(() => {
            process.exitCode = code;
          }),
        ),
        Effect.provide(SkillFiles.layer),
      ),
    ),
  ),
).pipe(
  Command.withDescription(
    "SKILL.md checks of the write-skill and skill-maintenance skills: the portable validator and the 16-point docks rubric score.",
  ),
);
