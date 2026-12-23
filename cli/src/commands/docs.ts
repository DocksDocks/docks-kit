import { Argument, Command, Flag } from "effect/cli";
import { Console, Effect, Option } from "effect";
import { bail } from "../bail";

const DOC_TOPICS = {
  overview: "What docks-kit is and how the pieces fit",
  "sync-layers": "How sync deploys the omp SoT, and its additive-by-default semantics",
  flags: "Full flag reference",
  toolchain: "Verified-version floors, the doctor table, and the upstream outdated report",
  install: "Install paths: bun add -g, omp plugin install, POSIX/Windows installers, repo checkout",
  platforms: "Platform support: Linux on x64 and arm64, macOS on arm64, Windows on x64",
  "omp-models": "omp role map and the Artificial Analysis snapshot behind it",
  "omp-context": "omp compaction trigger, the reserve-based default, and context-window lanes",
  "command-guards": "Deny and allow rules for destructive shell commands in omp",
} as const;

type DocTopic = keyof typeof DOC_TOPICS;

const DOC_LOADERS: Readonly<Record<DocTopic, () => Promise<{ readonly default: string }>>> = {
  overview: () => import("../../docs/overview.md", { with: { type: "text" } }),
  "sync-layers": () => import("../../docs/sync-layers.md", { with: { type: "text" } }),
  flags: () => import("../../docs/flags.md", { with: { type: "text" } }),
  toolchain: () => import("../../docs/toolchain.md", { with: { type: "text" } }),
  install: () => import("../../docs/install.md", { with: { type: "text" } }),
  platforms: () => import("../../docs/platforms.md", { with: { type: "text" } }),
  "omp-models": () => import("../../docs/omp-models.md", { with: { type: "text" } }),
  "omp-context": () => import("../../docs/omp-context.md", { with: { type: "text" } }),
  "command-guards": () => import("../../docs/command-guards.md", { with: { type: "text" } }),
};

const isDocTopic = (value: string): value is DocTopic => Object.hasOwn(DOC_TOPICS, value);

const topic = Argument.String("topic").pipe(
  Argument.withDescription(`One of: ${Object.keys(DOC_TOPICS).join(", ")}`),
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
            Object.entries(DOC_TOPICS).map(([name, summary]) => ({ name, summary })),
            null,
            2,
          ),
        );
      }
      yield* Console.log("docks-kit documentation topics (docks-kit docs <topic>):\n");
      for (const [name, summary] of Object.entries(DOC_TOPICS)) {
        yield* Console.log(`  ${name.padEnd(14)} ${summary}`);
      }
      return undefined;
    }

    if (!isDocTopic(requested)) {
      return yield* bail(
        `Unknown topic '${requested}'. Valid: ${Object.keys(DOC_TOPICS).join(", ")}`,
      );
    }
    const { default: body } = yield* Effect.promise(() => DOC_LOADERS[requested]());
    return yield* Console.log(body);
  }),
).pipe(
  Command.withDescription(
    "Self-documentation: the kit's concepts as readable topics, bundled with the CLI — a fresh agent can learn the kit from here alone.",
  ),
);
