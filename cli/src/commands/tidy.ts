import { Command, Flag } from "effect/cli";
import { Console, Effect, type FileSystem, Option } from "effect";
import type { PlatformError } from "effect/PlatformError";

import { bail } from "../bail";
import type { ProcessStopFailed } from "../engine-native/exec";
import type { LockAcquireError } from "../engine-native/kitLock";
import type { ProcessRow, TidyCache, TidyHost, TidyInputs, TidyPlan } from "../tidy/types";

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

export interface TidyOptions {
  readonly apply: boolean;
  readonly report: boolean;
}

function previewHost(host: TidyHost): TidyHost {
  let snapshot: ReadonlyArray<ProcessRow> | undefined;
  return {
    git: (args) => host.git(args),
    docker: (args) => host.docker(args),
    dockerEndpoint: () => host.dockerEndpoint(),
    run: (command, args) => host.run(command, args),
    now: () => host.now(),
    processes: Effect.fnUntraced(function* () {
      snapshot ??= yield* host.processes();
      return snapshot;
    }),
  };
}

export const runTidy = Effect.fn("runTidy")(function* (
  options: TidyOptions,
  inputs: TidyInputs,
  host: TidyHost,
): Effect.fn.Return<
  void,
  ProcessStopFailed | PlatformError | LockAcquireError,
  FileSystem.FileSystem
> {
  const [
    { scopedKitLock },
    { tidyApplyLockPath },
    { actionSubject, actionVerb, createTidyCache },
    { planTidy },
    { applyTidy },
    { buildTidyReport },
  ] = yield* Effect.promise(() =>
    Promise.all([
      import("../engine-native/kitLock"),
      import("../engine-native/cachePaths"),
      import("../tidy/types"),
      import("../tidy/plan"),
      import("../tidy/apply"),
      import("../tidy/report"),
    ]),
  );

  const planAndApply = Effect.fnUntraced(function* (
    perform: boolean,
    planInputs: TidyInputs,
    planHost: TidyHost,
    cache?: TidyCache,
  ): Effect.fn.Return<TidyPlan, ProcessStopFailed | PlatformError, FileSystem.FileSystem> {
    const plan = yield* planTidy(planInputs, planHost, cache);
    for (const action of plan.actions) {
      yield* Console.log(`${actionVerb(action)} ${actionSubject(action)}: ${action.reason}`);
    }
    for (const kept of plan.kept) yield* Console.log(`keep ${kept.subject}: ${kept.reason}`);
    for (const note of plan.notes) yield* Console.log(`note: ${note}`);

    if (plan.actions.length === 0) {
      yield* Console.log("Nothing to tidy.");
    } else if (perform) {
      const outcome = yield* applyTidy(plan, planInputs, planHost);
      if (outcome.failures > 0) {
        yield* Effect.sync(() => {
          process.exitCode = 1;
        });
      }
    } else {
      const applyCommand =
        planInputs.repo === undefined
          ? "docks-kit tidy --apply"
          : `docks-kit tidy --repo ${planInputs.repo} --apply`;
      yield* Console.log(
        `Dry run: ${plan.actions.length} actions. Run '${applyCommand}' to perform them.`,
      );
    }
    return plan;
  });

  const planAndApplyUnderLock = Effect.fnUntraced(function* (
    lockInputs: TidyInputs,
    lockHost: TidyHost,
  ): Effect.fn.Return<
    TidyPlan | undefined,
    ProcessStopFailed | PlatformError | LockAcquireError,
    FileSystem.FileSystem
  > {
    const path = tidyApplyLockPath(lockInputs.home);
    return yield* Effect.scoped(
      Effect.gen(function* () {
        yield* scopedKitLock(path, { waitMs: 0, privateDirectory: true });
        return yield* planAndApply(true, lockInputs, lockHost);
      }),
    ).pipe(
      Effect.catchTag("KitLockHeld", () =>
        Effect.as(Console.log(`another docks-kit tidy run holds ${path}`), undefined),
      ),
    );
  });

  const preview = options.report && !options.apply;
  const cache = preview ? createTidyCache() : undefined;
  const probes = preview ? previewHost(host) : host;
  const plan = options.apply
    ? yield* planAndApplyUnderLock(inputs, host)
    : yield* planAndApply(false, inputs, probes, cache);
  if (plan === undefined || !options.report) return;
  const sections = yield* buildTidyReport(inputs, probes, plan.docker, cache);
  for (const section of sections) {
    yield* Console.log(`== ${section.title}`);
    for (const line of section.lines) yield* Console.log(line);
  }
});

export const tidyCommand = Command.make("tidy", { apply, repo, report }, (config) =>
  Effect.gen(function* () {
    const [
      { resolve },
      { HostProcess },
      { engineHome },
      { scratchRoot },
      { agentWorktreeRoot },
      { defaultTidyHost },
      { mainRepository },
    ] = yield* Effect.promise(() =>
      Promise.all([
        import("node:path"),
        import("../engine-native/exec"),
        import("../engine-native/home"),
        import("../engine-native/scratch"),
        import("../tidy/fs"),
        import("../tidy/processes"),
        import("../tidy/git"),
      ]),
    );
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const host = yield* defaultTidyHost;
        const home = engineHome();
        let repository: string | undefined;
        if (Option.isSome(config.repo)) {
          const typed = config.repo.value;
          repository = yield* mainRepository(resolve(process.cwd(), typed), host);
          if (repository === undefined)
            return yield* bail(`--repo ${typed} is not a git repository`);
        }
        const inputs: TidyInputs = {
          home,
          worktreeRoot: agentWorktreeRoot(home, process.env),
          scratchRoot: scratchRoot(home),
          ...(repository === undefined ? {} : { repo: repository }),
        };
        return yield* runTidy({ apply: config.apply, report: config.report }, inputs, host);
      }),
    ).pipe(
      Effect.provide(HostProcess.layer),
      Effect.catch((error) =>
        Effect.die(error.cause !== undefined ? error.cause : new Error(error.message)),
      ),
    );
  }),
).pipe(
  Command.withDescription(
    "List or remove safe agent leftovers (merged idle worktrees, their containers, orphaned processes in agent directories, idle scratch directories); --report lists other disk and memory use.",
  ),
);
