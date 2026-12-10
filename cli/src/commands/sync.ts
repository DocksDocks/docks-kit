import { Command, Flag } from "effect/cli";
import { Effect } from "effect";
import { join } from "node:path";
import { bail, engine } from "../engine";
import { HostProcess, SPAWN_SYNC_MAX_OUTPUT } from "../engine-native/exec";
import { pathExists } from "../engine-native/fileText";
import type { Logger } from "../engine-native/logger";
import { belowFloor } from "../engine-native/toolchain";
import { GENERATED_PACKAGE_VERSION } from "../generated/sotPayload";
import { kitHome } from "../kitHome";
import { LoggerService } from "../services";

export const updateNudge = Effect.fn("updateNudge")(
  function* (logger: Logger) {
    const home = yield* kitHome().pipe(Effect.orElseSucceed(() => undefined));
    if (home === undefined || !(yield* pathExists(join(home, ".git")))) return;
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

const VERSION_LINE = /^\d+\.\d+\.\d+$/;

export const installedVersionNudge = Effect.fn("installedVersionNudge")(
  function* (logger: Logger) {
    const home = yield* kitHome().pipe(Effect.orElseSucceed(() => undefined));
    if (home === undefined || !(yield* pathExists(join(home, ".git")))) return;
    const res = yield* (yield* HostProcess).run("docks-kit", ["--version"], {
      stdio: ["ignore", "pipe", "ignore"],
      timeoutMs: 4000,
      writer: false,
      maxOutputBytes: SPAWN_SYNC_MAX_OUTPUT,
    });
    if (res.error !== undefined || res.exitCode !== 0) return;
    const installed = res.stdout.trim();
    if (!VERSION_LINE.test(installed) || !belowFloor(installed, GENERATED_PACKAGE_VERSION)) return;
    yield* logger.warn(
      `docks-kit on PATH is ${installed}, older than the ${GENERATED_PACKAGE_VERSION} skills that this sync deploys; in the docks-kit repository run every plan command through ./docks-kit, and in any other repository run docks-kit update once ${GENERATED_PACKAGE_VERSION} is released`,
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
      const args: Array<string> = ["sync"];
      if (config.dryRun) args.push("--dry-run");
      if (config.verbose) args.push("--verbose");

      if (!config.dryRun) {
        const logger = yield* LoggerService;
        yield* updateNudge(logger);
        yield* installedVersionNudge(logger);
      }
      yield* engine(args);
    }),
).pipe(Command.withDescription("Deploy the SoT to this machine with EngineNative."));
