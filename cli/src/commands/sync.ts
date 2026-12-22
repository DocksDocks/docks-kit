import { Command, Flag } from "effect/cli";
import { Effect } from "effect";
import { bail } from "../bail";
import type { Logger } from "../engine-native/logger";

export const updateNudge = Effect.fn("updateNudge")(
  function* (logger: Logger) {
    const [{ HostProcess, SPAWN_SYNC_MAX_OUTPUT }, { isKitCheckout, kitHome }] =
      yield* Effect.promise(() =>
        Promise.all([import("../engine-native/exec"), import("../kitHome")]),
      );
    const home = yield* kitHome().pipe(Effect.orElseSucceed(() => undefined));
    if (home === undefined || !(yield* isKitCheckout(home))) return;
    const hostProcess = yield* HostProcess;
    const fetch = yield* hostProcess.run("git", ["-C", home, "fetch", "--quiet"], {
      stdio: "ignore",
      timeoutMs: 4000,
      group: "shared",

      waitAtDeadline: false,
    });
    if (fetch.exitCode !== 0) return;
    const res = yield* hostProcess.run("git", ["-C", home, "rev-list", "--count", "HEAD..@{u}"], {
      stdio: ["ignore", "pipe", "ignore"],
      group: "shared",
      writer: false,
      maxOutputBytes: SPAWN_SYNC_MAX_OUTPUT,
    });

    if (res.error !== undefined || res.exitCode !== 0) return;
    const behind = res.stdout.trim();
    if (behind !== "" && behind !== "0") {
      yield* logger.warn(
        `kit checkout is ${behind} commit(s) behind its upstream — run: docks-kit update`,
      );
    }
  },
  (nudge, logger) =>
    nudge.pipe(
      Effect.catchTags({
        HostArgumentRefused: (refused) => bail(refused.message, 2),
        ProcessStopFailed: (failed) => logger.warn(failed.message),
      }),
    ),
);

const KIT_RELEASE_CORE = /^(?:(?:0|[1-9]\d*)\.){2}(?:0|[1-9]\d*)(?:[-+]|$)/;

export const installedVersionNudge = Effect.fn("installedVersionNudge")(
  function* (logger: Logger) {
    const [
      { HostProcess, SPAWN_SYNC_MAX_OUTPUT },
      { isNewer },
      { isKitCheckout, kitHome },
      { KIT_VERSION },
    ] = yield* Effect.promise(() =>
      Promise.all([
        import("../engine-native/exec"),
        import("../engine-native/toolchain"),
        import("../kitHome"),
        import("../kitVersion"),
      ]),
    );
    const home = yield* kitHome().pipe(Effect.orElseSucceed(() => undefined));
    if (home === undefined || !(yield* isKitCheckout(home))) return;
    const res = yield* (yield* HostProcess).run("docks-kit", ["--version"], {
      stdio: ["ignore", "pipe", "ignore"],
      timeoutMs: 4000,
      writer: false,
      maxOutputBytes: SPAWN_SYNC_MAX_OUTPUT,
    });
    if (res.timedOut === true || res.error !== undefined || res.exitCode !== 0) return;
    const line = res.stdout.replace(/\r?\n$/, "");
    if (/[\r\n\u2028\u2029]/.test(line)) return;
    const installed = line.trim();
    if (!KIT_RELEASE_CORE.test(installed) || !isNewer(KIT_VERSION, installed)) return;
    yield* logger.warn(
      `docks-kit on PATH is ${installed}, older than the ${KIT_VERSION} skills that this sync deploys; in the docks-kit repository run every plan command through ./docks-kit, and in any other repository run docks-kit update once ${KIT_VERSION} is released`,
    );
  },
  (nudge, logger) =>
    nudge.pipe(
      Effect.catchTags({
        HostArgumentRefused: (refused) => bail(refused.message, 2),
        ProcessStopFailed: (failed) => logger.warn(failed.message),
      }),
    ),
);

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
          yield* updateNudge(logger);
          yield* installedVersionNudge(logger);
        }
        yield* engine({ command: "sync", dryRun: config.dryRun, verbose: config.verbose });
      }).pipe(Effect.provide(EngineServicesLive));
    }),
).pipe(Command.withDescription("Deploy the SoT to this machine."));
