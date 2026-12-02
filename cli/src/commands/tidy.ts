import { resolve } from "node:path";

import { Command, Flag } from "effect/cli";
import { Console, Effect, type FileSystem, Option, Schema } from "effect";
import type { PlatformError } from "effect/PlatformError";

import { bail } from "../engine";
import { bridgeSync, type LegacyStepFailed } from "../engine-native/bridge";
import { errorMessage } from "../engine-native/errorText";
import { engineHome } from "../engine-native/home";
import { releaseKitLock, tryAcquireKitLock } from "../engine-native/kitLock";
import { scratchRoot, tidyApplyLockPath } from "../engine-native/scratch";
import { exitOnSignal, PUBLIC_SIGNAL_EXIT_CODES } from "../engine-native/signalGuard";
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

/** The try of the tidy lock failed; `cause` is the error of the lock primitive. */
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

/**
 * Print the plan, then perform it when `perform` is true or print the dry-run
 * line. Return the plan. The apply and the printing of its result run as one
 * region that an interrupt does not stop, in a scope that defers a signal exit
 * (`applyTidy`) and closes right after the printing.
 */
const planAndApply = Effect.fnUntraced(function* (
  perform: boolean,
  inputs: TidyInputs,
  host: TidyHost,
): Effect.fn.Return<TidyPlan, LegacyStepFailed | PlatformError, FileSystem.FileSystem> {
  const plan = yield* planTidy(inputs, host);
  for (const action of plan.actions) {
    yield* Console.log(`${actionVerb(action)} ${actionSubject(action)}: ${action.reason}`);
  }
  for (const kept of plan.kept) yield* Console.log(`keep ${kept.subject}: ${kept.reason}`);
  for (const note of plan.notes) yield* Console.log(`note: ${note}`);

  if (plan.actions.length === 0) {
    yield* Console.log("Nothing to tidy.");
  } else if (perform) {
    yield* Effect.uninterruptible(
      Effect.scoped(
        Effect.gen(function* () {
          const outcome = yield* applyTidy(plan, inputs, host);
          for (const line of outcome.lines) yield* Console.log(line);
          if (outcome.failures > 0) {
            yield* Effect.sync(() => {
              process.exitCode = 1;
            });
          }
        }),
      ),
    );
  } else {
    // In --repo mode a bare `tidy --apply` would perform a different plan.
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

/**
 * Plan and apply under the tidy lock, so that a second run cannot act on a
 * plan that the first run makes stale. The lock is one try with no wait
 * (`tryAcquireKitLock`), released when the scope closes. When another run
 * holds the lock, print only the held line, with no plan, and return
 * `undefined`. The exit code stays unset.
 */
const planAndApplyUnderLock = Effect.fnUntraced(function* (
  inputs: TidyInputs,
  host: TidyHost,
): Effect.fn.Return<
  TidyPlan | undefined,
  LegacyStepFailed | PlatformError | TidyLockFailed,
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

/**
 * Run `docks-kit tidy` with resolved inputs. `apply` takes the tidy lock
 * before `planTidy` and releases it before `--report` runs; a dry run and
 * `--report` take no lock.
 */
export const runTidy = Effect.fn("runTidy")(function* (
  options: TidyOptions,
  inputs: TidyInputs,
  host: TidyHost,
): Effect.fn.Return<
  void,
  LegacyStepFailed | PlatformError | TidyLockFailed,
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

/**
 * Resolve the inputs and run tidy inside `exitOnSignal`: a SIGINT or SIGTERM
 * exits with 130 at once, except inside the apply, which defers it. A typed
 * failure ends the command as a defect of its original cause (the Node error
 * of a failed file operation), so the runtime prints it and exits 1.
 */
export const tidyCommand = Command.make("tidy", { apply, repo, report }, (config) =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* exitOnSignal(PUBLIC_SIGNAL_EXIT_CODES);
      const host = defaultTidyHost();
      const home = yield* bridgeSync("engineHome", () => engineHome());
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
