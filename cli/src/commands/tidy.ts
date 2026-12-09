import { resolve } from "node:path";

import { Command, Flag } from "effect/cli";
import { Console, Effect, type FileSystem, Option, Schema } from "effect";
import type { PlatformError } from "effect/PlatformError";

import { bail } from "../engine";
import { errorMessage } from "../engine-native/errorText";
import type { ProcessStopFailed } from "../engine-native/exec";
import { engineHome } from "../engine-native/home";
import { releaseKitLock, tryAcquireKitLock } from "../engine-native/kitLock";
import { scratchRoot, tidyApplyLockPath } from "../engine-native/scratch";
import {
  actionSubject,
  actionVerb,
  agentWorktreeRoot,
  applyTidy,
  defaultTidyHost,
  mainRepository,
  planTidy,
  type TidyHost,
  type TidyInputs,
  type TidyPlan,
} from "../engine-native/tidy";
import { buildTidyReport } from "../engine-native/tidyReport";

const apply = Flag.Boolean("apply").pipe(
  Flag.withDescription("Perform the listed actions"),
  Flag.withDefault(false),
);
const repo = Flag.String("repo").pipe(
  Flag.withDescription("Take worktree candidates only from this repository, at any location"),
  Flag.optional,
);
const report = Flag.Boolean("report").pipe(
  Flag.withDescription("Also list other disk and memory use (read-only)"),
  Flag.withDefault(false),
);

class TidyLockFailed extends Schema.TaggedError<
  TidyLockFailed,
  { readonly brand: unique symbol }
>()("TidyLockFailed", {
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

export interface TidyOptions {
  readonly apply: boolean;
  readonly report: boolean;
}

const planAndApply = Effect.fnUntraced(function* (
  perform: boolean,
  inputs: TidyInputs,
  host: TidyHost,
): Effect.fn.Return<TidyPlan, ProcessStopFailed | PlatformError, FileSystem.FileSystem> {
  const plan = yield* planTidy(inputs, host);
  for (const action of plan.actions) {
    yield* Console.log(`${actionVerb(action)} ${actionSubject(action)}: ${action.reason}`);
  }
  for (const kept of plan.kept) yield* Console.log(`keep ${kept.subject}: ${kept.reason}`);
  for (const note of plan.notes) yield* Console.log(`note: ${note}`);

  if (plan.actions.length === 0) {
    yield* Console.log("Nothing to tidy.");
  } else if (perform) {
    const outcome = yield* applyTidy(plan, inputs, host);
    if (outcome.failures > 0) {
      yield* Effect.sync(() => {
        process.exitCode = 1;
      });
    }
  } else {
    const applyCommand =
      inputs.repo === undefined
        ? "docks-kit tidy --apply"
        : `docks-kit tidy --repo ${inputs.repo} --apply`;
    yield* Console.log(
      `Dry run: ${plan.actions.length} actions. Run '${applyCommand}' to perform them.`,
    );
  }
  return plan;
});

const planAndApplyUnderLock = Effect.fnUntraced(function* (
  inputs: TidyInputs,
  host: TidyHost,
): Effect.fn.Return<
  TidyPlan | undefined,
  ProcessStopFailed | PlatformError | TidyLockFailed,
  FileSystem.FileSystem
> {
  const path = tidyApplyLockPath(inputs.home);
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const lock = yield* Effect.acquireRelease(
        Effect.try({
          try: () => tryAcquireKitLock(path, { privateDirectory: true }),
          catch: (cause) => new TidyLockFailed({ message: errorMessage(cause), cause }),
        }),
        (held) =>
          Effect.sync(() => {
            if (held !== undefined) releaseKitLock(held);
          }),
      );
      if (lock === undefined) {
        yield* Console.log(`another docks-kit tidy run holds ${path}`);
        return undefined;
      }
      return yield* planAndApply(true, inputs, host);
    }),
  );
});

export const runTidy = Effect.fn("runTidy")(function* (
  options: TidyOptions,
  inputs: TidyInputs,
  host: TidyHost,
): Effect.fn.Return<
  void,
  ProcessStopFailed | PlatformError | TidyLockFailed,
  FileSystem.FileSystem
> {
  const plan = options.apply
    ? yield* planAndApplyUnderLock(inputs, host)
    : yield* planAndApply(false, inputs, host);
  if (plan === undefined || !options.report) return;
  const sections = yield* buildTidyReport(inputs, host, plan.docker);
  for (const section of sections) {
    yield* Console.log(`== ${section.title}`);
    for (const line of section.lines) yield* Console.log(line);
  }
});

export const tidyCommand = Command.make("tidy", { apply, repo, report }, (config) =>
  Effect.scoped(
    Effect.gen(function* () {
      const host = yield* defaultTidyHost;
      const home = engineHome();
      let repository: string | undefined;
      if (Option.isSome(config.repo)) {
        const typed = config.repo.value;
        repository = yield* mainRepository(resolve(process.cwd(), typed), host);
        if (repository === undefined) return yield* bail(`--repo ${typed} is not a git repository`);
      }
      const inputs: TidyInputs = {
        home,
        worktreeRoot: agentWorktreeRoot(home, process.env),
        scratchRoot: scratchRoot(home),
        ...(repository === undefined ? {} : { repo: repository }),
      };
      yield* runTidy({ apply: config.apply, report: config.report }, inputs, host);
    }),
  ).pipe(
    Effect.catch((error) =>
      Effect.die(error.cause !== undefined ? error.cause : new Error(error.message)),
    ),
  ),
).pipe(
  Command.withDescription(
    "List or remove safe agent leftovers (merged idle worktrees, their containers, orphaned processes in agent directories, idle scratch directories); --report lists other disk and memory use.",
  ),
);
