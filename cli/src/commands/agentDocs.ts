import { Argument, Command } from "effect/cli";
import { Effect } from "effect";

const args: Argument.Argument<ReadonlyArray<string>> = Argument.String("args").pipe(
  Argument.withDescription(
    "pr-template detect|gate, verify-skill detect|write-gate <path>...|entry-gate, agent-first detect|check|convert-agent <path>",
  ),
  Argument.variadic(),
);

export const agentDocsCommand = Command.make("agent-docs", { args }, (config) =>
  Effect.promise(() =>
    Promise.all([import("../agentDocs/commands"), import("../agentDocs/services")]),
  ).pipe(
    Effect.flatMap(([{ runAgentDocs }, { AgentDocsServicesLive }]) =>
      runAgentDocs(config.args).pipe(
        Effect.flatMap((code) =>
          Effect.sync(() => {
            process.exitCode = code;
          }),
        ),
        Effect.provide(AgentDocsServicesLive),
      ),
    ),
  ),
).pipe(
  Command.withDescription(
    "Agent-doc checks of the agent-first-setup and plan-workspace skills: pull-request templates, the verify skill, and the agent-first check.",
  ),
);
