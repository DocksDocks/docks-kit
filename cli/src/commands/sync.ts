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

/** The kit home when it is a git checkout, else undefined: only a sync from a checkout runs its nudges. */
const checkoutHome = Effect.gen(function* () {
  const home = yield* kitHome().pipe(Effect.orElseSucceed(() => undefined));
  return home !== undefined && (yield* pathExists(join(home, ".git"))) ? home : undefined;
});

/**
 * Best-effort update autodetection: warn when the kit checkout is behind its
 * upstream. Silent on detached HEADs, no upstream, no network, no git, and a
 * `rev-list` output past `SPAWN_SYNC_MAX_OUTPUT`. git starts through the
 * process service in the group of the CLI (`"shared"`), so a Windows host
 * never runs a `git.exe` from the current directory and an interrupt stops
 * git. The fetch has a 4 s deadline: on POSIX the deadline sends `SIGTERM`
 * and waits for the exit of git; on Windows it kills git and does not wait.
 * On an interrupt the fetch is a writer (it writes refs), so the stop waits
 * for its exit on every host. The exit status of the fetch decides, as with
 * `spawnSync`: a fetch that the deadline stops but that exits 0 still goes on
 * to `rev-list`. Two cases are not best effort: a value that the host cannot
 * encode exits 2, and a failed stop of git is a warning before the sync goes
 * on.
 */
export const updateNudge = Effect.fn("updateNudge")(
  function* (logger: Logger) {
    const home = yield* checkoutHome;
    if (home === undefined) return;
    const hostProcess = yield* HostProcess;
    const fetch = yield* hostProcess.run("git", ["-C", home, "fetch", "--quiet"], {
      stdio: "ignore",
      timeoutMs: 4000,
      group: "shared",
      // Only at its deadline on Windows is the fetch not waited for: the nudge must not block the sync.
      waitAtDeadline: false,
    });
    if (fetch.exitCode !== 0) return;
    const res = yield* hostProcess.run("git", ["-C", home, "rev-list", "--count", "HEAD..@{u}"], {
      stdio: ["ignore", "pipe", "ignore"],
      group: "shared",
      writer: false,
      maxOutputBytes: SPAWN_SYNC_MAX_OUTPUT,
    });
    // A capture error, such as ENOBUFS past the budget, makes the count invalid at any exit status.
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

/** A version that `docks-kit --version` prints. */
const VERSION_LINE = /^\d+\.\d+\.\d+$/;

/**
 * Warn when the `docks-kit` on PATH is older than this CLI. A sync from a checkout deploys the skills of the checkout,
 * and their plan commands run the `docks-kit` on PATH, which an unreleased checkout can be ahead of (#460). Read-only
 * and best effort: silent outside a checkout, when no `docks-kit` is on PATH, and when its version cannot be read; the
 * probe has the 4 s deadline of the update nudge.
 */
export const installedVersionNudge = Effect.fn("installedVersionNudge")(
  function* (logger: Logger) {
    if ((yield* checkoutHome) === undefined) return;
    const res = yield* (yield* HostProcess).run("docks-kit", ["--version"], {
      stdio: ["ignore", "pipe", "ignore"],
      timeoutMs: 4000,
      group: "shared",
      writer: false,
      maxOutputBytes: SPAWN_SYNC_MAX_OUTPUT,
    });
    if (res.error !== undefined || res.exitCode !== 0) return;
    const installed = res.stdout.trim();
    if (!VERSION_LINE.test(installed) || !belowFloor(installed, GENERATED_PACKAGE_VERSION)) return;
    yield* logger.warn(
      `docks-kit on PATH is ${installed}, older than the ${GENERATED_PACKAGE_VERSION} skills that this sync deploys; run their plan commands through this checkout's launcher, or run docks-kit update once ${GENERATED_PACKAGE_VERSION} is released`,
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

      // Not on --dry-run: the nudge's git fetch writes FETCH_HEAD/remote
      // refs, and a preview command must not mutate the checkout. The version
      // nudge stays with it, so a preview starts no child.
      if (!config.dryRun) {
        const logger = yield* LoggerService;
        yield* updateNudge(logger);
        yield* installedVersionNudge(logger);
      }
      yield* engine(args);
    }),
).pipe(Command.withDescription("Deploy the SoT to this machine with EngineNative."));
