import { Argument, Command, Flag } from "effect/cli";
import { Console, Effect, Option } from "effect";
import { bail } from "../engine";
import overview from "../../docs/overview.md" with { type: "text" };
import flags from "../../docs/flags.md" with { type: "text" };
import toolchain from "../../docs/toolchain.md" with { type: "text" };
import syncLayers from "../../docs/sync-layers.md" with { type: "text" };
import install from "../../docs/install.md" with { type: "text" };
import platforms from "../../docs/platforms.md" with { type: "text" };
import ompModels from "../../docs/omp-models.md" with { type: "text" };
import ompContext from "../../docs/omp-context.md" with { type: "text" };
import commandGuards from "../../docs/command-guards.md" with { type: "text" };

const TOPICS: Record<string, { summary: string; body: string }> = {
  overview: { summary: "What docks-kit is and how the pieces fit", body: overview },
  "sync-layers": {
    summary: "How sync deploys the omp SoT, and its additive-by-default semantics",
    body: syncLayers,
  },
  flags: { summary: "Full flag reference", body: flags },
  toolchain: {
    summary: "Verified-version floors, the doctor table, and the upstream outdated report",
    body: toolchain,
  },
  install: {
    summary: "Install paths: repo checkout, bun add -g, POSIX/Windows installers",
    body: install,
  },
  platforms: {
    summary: "Platform support: Linux on x64 and arm64, macOS on arm64, Windows on x64",
    body: platforms,
  },
  "omp-models": {
    summary: "omp role map and the Artificial Analysis snapshot behind it",
    body: ompModels,
  },
  "omp-context": {
    summary: "omp compaction trigger, the reserve-based default, and context-window lanes",
    body: ompContext,
  },
  "command-guards": {
    summary: "Deny and allow rules for destructive shell commands in omp",
    body: commandGuards,
  },
};

const topic = Argument.String("topic").pipe(
  Argument.withDescription(`One of: ${Object.keys(TOPICS).join(", ")}`),
  Argument.optional,
);
const json = Flag.Boolean("json").pipe(
  Flag.withDescription("List topics as JSON"),
  Flag.withDefault(false),
);

export const docsCommand = Command.make("docs", { topic, json }, (config) =>
  Effect.gen(function* () {
    const requested = Option.getOrUndefined(config.topic);

    if (requested === undefined) {
      if (config.json) {
        return yield* Console.log(
          JSON.stringify(
            Object.entries(TOPICS).map(([name, t]) => ({ name, summary: t.summary })),
            null,
            2,
          ),
        );
      }
      yield* Console.log("docks-kit documentation topics (docks-kit docs <topic>):\n");
      for (const [name, t] of Object.entries(TOPICS)) {
        yield* Console.log(`  ${name.padEnd(14)} ${t.summary}`);
      }
      return undefined;
    }

    const entry = Object.hasOwn(TOPICS, requested) ? TOPICS[requested] : undefined;
    if (entry === undefined) {
      return yield* bail(`Unknown topic '${requested}'. Valid: ${Object.keys(TOPICS).join(", ")}`);
    }
    return yield* Console.log(entry.body);
  }),
).pipe(
  Command.withDescription(
    "Self-documentation: the kit's concepts as readable topics, bundled with the CLI — a fresh agent can learn the kit from here alone.",
  ),
);
