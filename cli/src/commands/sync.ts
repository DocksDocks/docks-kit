import { Command, Flag } from "effect/cli";
import { Effect } from "effect";
import { bail } from "../bail";
import type { HostArgumentRefused, ProcessStopFailed } from "../engine-native/exec";
import type { Logger } from "../engine-native/logger";

const kitCheckoutHome = Effect.fnUntraced(function* () {
  const { isKitCheckout, kitHome } = yield* Effect.promise(() => import("../kitHome"));
  const home = yield* kitHome().pipe(Effect.orElseSucceed(() => undefined));
  if (home === undefined || !(yield* isKitCheckout(home))) return undefined;
  return home;
});

const updateNudgeWarning = Effect.fnUntraced(function* (home: string) {
  const { HostProcess, SPAWN_SYNC_MAX_OUTPUT } = yield* Effect.promise(
    () => import("../engine-native/exec"),
  );
  const hostProcess = yield* HostProcess;
  const fetch = yield* hostProcess.run("git", ["-C", home, "fetch", "--quiet"], {
    stdio: "ignore",
    timeoutMs: 4000,
    group: "shared",

    waitAtDeadline: false,
  });
  if (fetch.exitCode !== 0) return undefined;
  const res = yield* hostProcess.run("git", ["-C", home, "rev-list", "--count", "HEAD..@{u}"], {
    stdio: ["ignore", "pipe", "ignore"],
    group: "shared",
    writer: false,
    maxOutputBytes: SPAWN_SYNC_MAX_OUTPUT,
  });

  if (res.error !== undefined || res.exitCode !== 0) return undefined;
  const behind = res.stdout.trim();
  return behind !== "" && behind !== "0"
    ? `kit checkout is ${behind} commit(s) behind its upstream — run: docks-kit update`
    : undefined;
});

const KIT_RELEASE_CORE = /^(?:(?:0|[1-9]\d*)\.){2}(?:0|[1-9]\d*)(?:[-+]|$)/;

const installedVersionNudgeWarning = Effect.fnUntraced(function* () {
  const [{ HostProcess, SPAWN_SYNC_MAX_OUTPUT }, { isNewer }, { KIT_VERSION }] =
    yield* Effect.promise(() =>
      Promise.all([
        import("../engine-native/exec"),
        import("../engine-native/toolchain"),
        import("../kitVersion"),
      ]),
    );
  const res = yield* (yield* HostProcess).run("docks-kit", ["--version"], {
    stdio: ["ignore", "pipe", "ignore"],
    timeoutMs: 4000,
    writer: false,
    maxOutputBytes: SPAWN_SYNC_MAX_OUTPUT,
  });
  if (res.timedOut === true || res.error !== undefined || res.exitCode !== 0) return undefined;
  const line = res.stdout.replace(/\r?\n$/, "");
  if (/[\r\n\u2028\u2029]/.test(line)) return undefined;
  const installed = line.trim();
  if (!KIT_RELEASE_CORE.test(installed) || !isNewer(KIT_VERSION, installed)) return undefined;
  return `docks-kit on PATH is ${installed}, older than the ${KIT_VERSION} skills that this sync deploys; in the docks-kit repository run every plan command through ./docks-kit, and in any other repository run docks-kit update once ${KIT_VERSION} is released`;
});

type NudgeOutcome =
  | { readonly kind: "warning"; readonly message: string }
  | { readonly kind: "refused"; readonly message: string }
  | { readonly kind: "none" };

const collectWarning = <R>(
  effect: Effect.Effect<string | undefined, HostArgumentRefused | ProcessStopFailed, R>,
) =>
  effect.pipe(
    Effect.map((message): NudgeOutcome =>
      message === undefined ? { kind: "none" } : { kind: "warning", message },
    ),
    Effect.catchTags({
      HostArgumentRefused: (refused) =>
        Effect.succeed<NudgeOutcome>({ kind: "refused", message: refused.message }),
      ProcessStopFailed: (failed) =>
        Effect.succeed<NudgeOutcome>({ kind: "warning", message: failed.message }),
    }),
  );

const emitNudgeOutcomes = Effect.fnUntraced(function* (
  logger: Logger,
  outcomes: ReadonlyArray<NudgeOutcome>,
) {
  for (const outcome of outcomes) {
    if (outcome.kind === "refused") return yield* bail(outcome.message, 2);
    if (outcome.kind === "warning") yield* logger.warn(outcome.message);
  }
  return undefined;
});

export const updateNudge = Effect.fn("updateNudge")(function* (logger: Logger) {
  const home = yield* kitCheckoutHome();
  if (home === undefined) return;
  yield* emitNudgeOutcomes(logger, [yield* collectWarning(updateNudgeWarning(home))]);
});

export const installedVersionNudge = Effect.fn("installedVersionNudge")(function* (logger: Logger) {
  if ((yield* kitCheckoutHome()) === undefined) return;
  yield* emitNudgeOutcomes(logger, [yield* collectWarning(installedVersionNudgeWarning())]);
});

export const runSyncNudges = Effect.fn("runSyncNudges")(function* (logger: Logger) {
  const home = yield* kitCheckoutHome();
  if (home === undefined) return;
  const outcomes = yield* Effect.all(
    [collectWarning(updateNudgeWarning(home)), collectWarning(installedVersionNudgeWarning())],
    { concurrency: 2 },
  );
  yield* emitNudgeOutcomes(logger, outcomes);
});

const dryRun = Flag.Boolean("dry-run").pipe(
  Flag.withDescription("Preview without applying"),
  Flag.withDefault(false),
);
const verbose = Flag.Boolean("verbose").pipe(
  Flag.withAlias("v"),
  Flag.withDescription("Also print no-op confirmations (already in sync, up to date, left as-is)"),
  Flag.withDefault(false),
);

export const syncCommand = Command.make(
  "sync",
  {
    dryRun,
    verbose,
  },
  (config) =>
    Effect.gen(function* () {
      const [{ engine }, { EngineServicesLive, LoggerService }] = yield* Effect.promise(() =>
        Promise.all([import("../engine"), import("../services")]),
      );
      return yield* Effect.gen(function* () {
        if (!config.dryRun) {
          const logger = yield* LoggerService;
          yield* runSyncNudges(logger);
        }
        yield* engine({ command: "sync", dryRun: config.dryRun, verbose: config.verbose });
      }).pipe(Effect.provide(EngineServicesLive));
    }),
).pipe(Command.withDescription("Deploy the SoT to this machine."));
