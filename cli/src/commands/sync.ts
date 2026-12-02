import { Command, Flag } from "effect/cli";
import { Effect } from "effect";
import { join } from "node:path";
import { bail, engine } from "../engine";
import { HostProcess, SPAWN_SYNC_MAX_OUTPUT } from "../engine-native/exec";
import { pathExists } from "../engine-native/fileText";
import type { Logger } from "../engine-native/logger";
import { kitHome } from "../kitHome";
import { LoggerService } from "../services";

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
    const home = yield* kitHome().pipe(Effect.orElseSucceed(() => undefined));
    if (home === undefined || !(yield* pathExists(join(home, ".git")))) return;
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
      // An output past the budget gives ENOBUFS and no exit code 0: no warning.
      maxOutputBytes: SPAWN_SYNC_MAX_OUTPUT,
    });
    // An output past the budget carries ENOBUFS, also with exit code 0: no count.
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
      // refs, and a preview command must not mutate the checkout.
      if (!config.dryRun) {
        yield* updateNudge(yield* LoggerService);
      }
      yield* engine(args);
    }),
).pipe(Command.withDescription("Deploy the SoT to this machine with EngineNative."));
