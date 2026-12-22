import { Command, Flag } from "effect/cli";
import { Effect } from "effect";
import { bail, engine } from "../engine";
import {
  HostProcess,
  SPAWN_SYNC_MAX_OUTPUT,
  type HostArgumentRefused,
  type ProcessStopFailed,
} from "../engine-native/exec";
import type { Logger } from "../engine-native/logger";
import { isNewer } from "../engine-native/toolchain";
import { isKitCheckout, kitHome } from "../kitHome";
import { KIT_VERSION } from "../kitVersion";
import { LoggerService } from "../services";

const kitCheckoutHome = Effect.fnUntraced(function* () {
  const home = yield* kitHome().pipe(Effect.orElseSucceed(() => undefined));
  if (home === undefined || !(yield* isKitCheckout(home))) return undefined;
  return home;
});

const updateNudgeWarning = Effect.fnUntraced(function* (home: string) {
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

const collectWarning = <R>(
  effect: Effect.Effect<string | undefined, HostArgumentRefused | ProcessStopFailed, R>,
) =>
  effect.pipe(
    Effect.catchTags({
      HostArgumentRefused: (refused) => bail(refused.message, 2),
      ProcessStopFailed: (failed) => Effect.succeed<string | undefined>(failed.message),
    }),
  );

export const updateNudge = Effect.fn("updateNudge")(function* (logger: Logger) {
  const home = yield* kitCheckoutHome();
  if (home === undefined) return;
  const warning = yield* collectWarning(updateNudgeWarning(home));
  if (warning !== undefined) yield* logger.warn(warning);
});

export const installedVersionNudge = Effect.fn("installedVersionNudge")(function* (logger: Logger) {
  if ((yield* kitCheckoutHome()) === undefined) return;
  const warning = yield* collectWarning(installedVersionNudgeWarning());
  if (warning !== undefined) yield* logger.warn(warning);
});

export const runSyncNudges = Effect.fn("runSyncNudges")(function* (logger: Logger) {
  const home = yield* kitCheckoutHome();
  if (home === undefined) return;
  const warnings = yield* Effect.all(
    [collectWarning(updateNudgeWarning(home)), collectWarning(installedVersionNudgeWarning())],
    { concurrency: 2 },
  );
  for (const warning of warnings) {
    if (warning !== undefined) yield* logger.warn(warning);
  }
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
      if (!config.dryRun) {
        const logger = yield* LoggerService;
        yield* runSyncNudges(logger);
      }
      yield* engine({ command: "sync", dryRun: config.dryRun, verbose: config.verbose });
    }),
).pipe(Command.withDescription("Deploy the SoT to this machine."));
