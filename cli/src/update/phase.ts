import { Console, Effect } from "effect";
import { isAbsolute } from "node:path";

import type { ProcessOptions } from "../runtime/exec";
import type { HostOs } from "../runtime/os";
import { loadExecModule, loadOsModule, loadPostUpdateModules } from "./loaders";

type UpdateRetry = "docks-kit update" | "docks-kit update --no-sync";

export interface PackagePhase {
  readonly kind: "add" | "root";
  readonly retry: UpdateRetry;
}

export interface PreInstallPhase {
  readonly kind: "pre-install";
  readonly retry: UpdateRetry;
}

export interface SyncPhase {
  readonly kind: "sync";
  readonly newHome?: string | undefined;
}

export type UpdatePhase =
  | PackagePhase
  | PreInstallPhase
  | SyncPhase
  | {
      readonly kind: "install";
      readonly home: string;
      readonly skipSync: boolean;
      readonly restoreLockfile?: boolean;
    };

interface BailExit {
  readonly _tag: "BailExit";
  readonly message: string;
  readonly code: number;
}

export const failBail = (message: string, code = 2): Effect.Effect<never, BailExit> =>
  Effect.fail({ _tag: "BailExit", message, code });

export const bunRecovery = (host: HostOs): string => {
  const advice = "put the absolute directory of a separate Bun executable first on PATH";
  return host.id === "windows" ? `${advice} (run the updater from a different directory)` : advice;
};

const UNRESOLVED_ROOT =
  "global package update completed, but the updated package root could not be resolved";

export const updateRetry = (skipSync: boolean): UpdateRetry =>
  skipSync ? "docks-kit update --no-sync" : "docks-kit update";

export const movedSyncAdvice = (home: string) =>
  `Set DOCKS_KIT_HOME to ${home}. Put this package's docks-kit launcher first on PATH. Run: docks-kit sync`;

export const activeTargetHasFullSync = Effect.gen(function* () {
  const [[{ engineHome }, { hasOmpFullSync }, { ompPaths }], { rawPlatform }] =
    yield* Effect.promise(() => Promise.all([loadPostUpdateModules(), loadOsModule()]));
  return yield* ompPaths({
    home: engineHome(),
    env: process.env,
    platform: rawPlatform(),
  }).pipe(Effect.flatMap(hasOmpFullSync));
});

export const phaseFailure = Effect.fnUntraced(function* (
  phase: UpdatePhase,
  reason: string,
  status = 1,
) {
  if (phase.kind === "pre-install") {
    return yield* failBail(
      `update aborted before merge: ${reason}, then re-run '${phase.retry}'`,
      status,
    );
  }
  if (phase.kind === "install") {
    const sync = !phase.skipSync && (yield* activeTargetHasFullSync) ? " and docks-kit sync" : "";
    const recovery = phase.restoreLockfile
      ? `restore bun.lock in ${phase.home} first, then run 'bun install --frozen-lockfile'${sync}`
      : `then run 'bun install --frozen-lockfile' in ${phase.home}${sync}`;
    return yield* failBail(`dependencies changed but ${reason}, ${recovery}`, status);
  }
  if (phase.kind === "sync") {
    const recovery =
      phase.newHome === undefined
        ? ", then run 'docks-kit sync'"
        : `. ${movedSyncAdvice(phase.newHome)}`;
    return yield* failBail(`${reason}${recovery}`, status);
  }
  const prefix = phase.kind === "root" ? `${UNRESOLVED_ROOT}: ` : "";
  return yield* failBail(`${prefix}${reason}, then run '${phase.retry}'`, status);
});

export const runHostProcess = (
  command: string,
  args: ReadonlyArray<string>,
  options: ProcessOptions,
) =>
  Effect.gen(function* () {
    const { HostProcess, SPAWN_SYNC_MAX_OUTPUT } = yield* Effect.promise(loadExecModule);
    const hostProcess = yield* HostProcess;
    return yield* hostProcess.run(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
      ...options,
      exactExecutable: isAbsolute(command),
      group: "shared",
      maxOutputBytes: SPAWN_SYNC_MAX_OUTPUT,
    });
  });

export const runChild = (
  command: string,
  args: ReadonlyArray<string>,
  options: ProcessOptions,
  phase: UpdatePhase | "git",
) =>
  Effect.gen(function* () {
    const [, { hostOs }] = yield* Effect.promise(() =>
      Promise.all([loadExecModule(), loadOsModule()]),
    );
    return yield* runHostProcess(command, args, options).pipe(
      Effect.catchTag("HostArgumentRefused", (refused) => {
        if (phase === "git") return failBail(refused.message, 2);
        const fix =
          phase.kind === "install" || phase.kind === "pre-install" || phase.kind === "sync"
            ? bunRecovery(hostOs())
            : "fix the package manager command";
        return phaseFailure(phase, `${refused.message} To continue, ${fix}`, 2);
      }),
    );
  });

export const chainSync = Effect.fnUntraced(function* (
  bun: string,
  entry: string,
  phase: SyncPhase,
) {
  const { hostOs } = yield* Effect.promise(loadOsModule);
  const { newHome } = phase;
  const res = yield* runChild(
    bun,
    [entry, "sync"],
    {
      stdio: "inherit",
      ...(newHome === undefined ? {} : { env: { ...process.env, DOCKS_KIT_HOME: newHome } }),
    },
    phase,
  );
  if (res.error !== undefined) {
    return yield* phaseFailure(
      phase,
      `could not start sync with Bun at ${bun}: ${res.error.message} - ${bunRecovery(hostOs())}`,
    );
  }
  if (res.exitCode !== 0) return yield* Effect.sync(() => process.exit(res.exitCode ?? 1));
  return undefined;
});

export const printPluginOnlySteps = (newHome?: string) =>
  Effect.gen(function* () {
    const [, , , { KIT_PLUGIN_NAME }] = yield* Effect.promise(loadPostUpdateModules);
    yield* Console.log(
      [
        "Sync did not run: the active omp target has no full-sync record.",
        `To update the omp plugin only, run: omp plugin upgrade ${KIT_PLUGIN_NAME}`,
        newHome === undefined
          ? "To install the full kit with its omp config, run: docks-kit sync"
          : `To install the full kit with its omp config: ${movedSyncAdvice(newHome)}`,
      ].join("\n"),
    );
  });
