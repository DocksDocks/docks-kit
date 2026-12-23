import { Console, Effect, FileSystem, Result } from "effect";
import type { PlatformError } from "effect/PlatformError";

import { kitCacheDir } from "../engine-native/cachePaths";
import { errnoCode, errorMessage } from "../engine-native/errorText";
import type { ProcessStopFailed } from "../engine-native/exec";
import { ensureDirectory, nodeError } from "../engine-native/fileText";
import { removeTemporaryPath } from "../engine-native/scratch";
import { mutationRegion } from "../engine-native/signalGuard";
import { localDocker, notLocalMessage, removeProjectNetworks } from "./docker";
import { agentRoots, entryActivity, tidyLogPath } from "./fs";
import {
  actionSubject,
  causeMessage,
  firstLine,
  hours,
  plural,
  SCRATCH_IDLE_MS,
  TidyCheckFailed,
  type TidyAction,
  type TidyHost,
  type TidyInputs,
  type TidyPlan,
} from "./types";

const LOG_ROTATE_BYTES = 262_144;
const APPLY_CONCURRENCY = 4;

function logFailed(error: PlatformError): TidyCheckFailed {
  const cause = nodeError(error);
  return new TidyCheckFailed({ message: errorMessage(cause), cause });
}

const appendLog = Effect.fnUntraced(function* (
  log: string,
  lines: ReadonlyArray<string>,
  now: number,
) {
  if (lines.length === 0) return;
  const fs = yield* FileSystem.FileSystem;
  const size = yield* fs.stat(log).pipe(
    Effect.map((info) => info.size),
    Effect.catchTag("PlatformError", (error) =>
      errnoCode(nodeError(error)) === "ENOENT" ? Effect.undefined : Effect.fail(logFailed(error)),
    ),
  );

  if (size !== undefined && size > BigInt(LOG_ROTATE_BYTES)) {
    yield* fs.rename(log, `${log}.1`).pipe(Effect.mapError(logFailed));
  }
  const stamp = new Date(now).toISOString();
  yield* fs
    .writeFileString(log, lines.map((line) => `${stamp} ${line}\n`).join(""), {
      flag: "a",
      mode: 0o600,
    })
    .pipe(Effect.mapError(logFailed));
});

export const applyTidy = Effect.fn("applyTidy")(function* (
  plan: TidyPlan,
  inputs: TidyInputs,
  host: TidyHost,
): Effect.fn.Return<
  { readonly failures: number; readonly lines: ReadonlyArray<string> },
  ProcessStopFailed | PlatformError,
  FileSystem.FileSystem
> {
  const outcome: ApplyOutcome = { lines: [], failures: 0 };
  yield* applyActions(plan, inputs, host, outcome).pipe(
    Effect.onExit(() => mutationRegion(logAndPrint(inputs, host, outcome))),
  );
  return outcome;
});

interface ApplyOutcome {
  readonly lines: Array<string>;
  failures: number;
}

const logAndPrint = Effect.fnUntraced(function* (
  inputs: TidyInputs,
  host: TidyHost,
  outcome: ApplyOutcome,
) {
  const logFailure = yield* Effect.suspend(() =>
    appendLog(tidyLogPath(inputs.home), outcome.lines, host.now()),
  ).pipe(
    Effect.as(undefined),
    Effect.catchCause((cause) => Effect.succeed(causeMessage(cause))),
  );
  if (logFailure !== undefined) {
    outcome.failures += 1;
    outcome.lines.push(`failed log ${tidyLogPath(inputs.home)}: ${logFailure}`);
  }
  for (const line of outcome.lines) yield* Console.log(line);
});

const applyActions = Effect.fnUntraced(function* (
  plan: TidyPlan,
  inputs: TidyInputs,
  host: TidyHost,
  outcome: ApplyOutcome,
) {
  yield* ensureDirectory(kitCacheDir(inputs.home));
  const lines = outcome.lines;
  const done = (result: "removed" | "stopped", subject: string): void => {
    lines.push(`${result} ${subject}`);
  };
  const failed = (subject: string, detail: string): void => {
    outcome.failures += 1;
    lines.push(`failed ${subject}: ${detail}`);
  };
  const byKind = <K extends TidyAction["kind"]>(kind: K) =>
    plan.actions.filter(
      (action): action is Extract<TidyAction, { kind: K }> => action.kind === kind,
    );

  for (const action of byKind("stop-process")) {
    const subject = actionSubject(action);

    yield* mutationRegion(
      Effect.result(
        Effect.try({
          try: () => process.kill(action.pid, "SIGTERM"),
          catch: (cause) => new TidyCheckFailed({ message: errorMessage(cause), cause }),
        }),
      ).pipe(
        Effect.map((sent) => {
          if (Result.isSuccess(sent) || errnoCode(sent.failure.cause) === "ESRCH") {
            done("stopped", subject);
          } else {
            failed(subject, sent.failure.message);
          }
        }),
      ),
    );
  }

  const runDocker = localDocker(host, plan.docker);
  const noDocker =
    plan.docker.kind === "missing" ? "docker unavailable" : notLocalMessage(plan.docker.endpoint);

  const worktreeActions = byKind("remove-worktree");
  if (worktreeActions.length > 0) {
    const worktreeGroups: Array<{
      readonly repo: string;
      readonly items: Array<{
        readonly index: number;
        readonly action: Extract<TidyAction, { kind: "remove-worktree" }>;
      }>;
    }> = [];
    const groupByRepo = new Map<
      string,
      Array<{
        readonly index: number;
        readonly action: Extract<TidyAction, { kind: "remove-worktree" }>;
      }>
    >();
    worktreeActions.forEach((action, index) => {
      let items = groupByRepo.get(action.repo);
      if (items === undefined) {
        items = [];
        groupByRepo.set(action.repo, items);
        worktreeGroups.push({ repo: action.repo, items });
      }
      items.push({ index, action });
    });
    const actionResults = Array.from<
      { readonly line: string; readonly failed: boolean } | undefined
    >({ length: worktreeActions.length });
    const pendingResults = Array.from<string | undefined>({ length: worktreeActions.length });
    const pruneFailures = Array.from<string | undefined>({ length: worktreeGroups.length });
    const flushWorktrees = Effect.sync(() => {
      for (let index = 0; index < worktreeActions.length; index += 1) {
        const entry = actionResults[index];
        if (entry !== undefined) {
          lines.push(entry.line);
          if (entry.failed) outcome.failures += 1;
          continue;
        }
        const pending = pendingResults[index];
        if (pending !== undefined) lines.push(pending);
      }
      for (const pruneFailure of pruneFailures) {
        if (pruneFailure === undefined) continue;
        lines.push(pruneFailure);
        outcome.failures += 1;
      }
    });
    yield* Effect.forEach(
      worktreeGroups,
      (group, groupIndex) =>
        Effect.gen(function* () {
          let touched = false;
          for (const { index, action } of group.items) {
            const subject = actionSubject(action);
            if (action.containerIds.length > 0) {
              if (runDocker === undefined) {
                actionResults[index] = { line: `failed ${subject}: ${noDocker}`, failed: true };
                continue;
              }
              const removed = yield* runDocker([
                "rm",
                "--force",
                "--volumes",
                ...action.containerIds,
              ]);
              if (removed.code !== 0) {
                actionResults[index] = {
                  line: `failed ${subject}: docker rm: ${firstLine(removed)}`,
                  failed: true,
                };
                continue;
              }
              pendingResults[index] =
                `removed ${plural(action.containerIds.length, "container")} of worktree ${action.path}`;
              yield* removeProjectNetworks(action.projects, runDocker);
            }
            touched = true;
            const result = yield* host.git([
              "-C",
              action.repo,
              "worktree",
              "remove",
              "--",
              action.path,
            ]);
            pendingResults[index] = undefined;
            actionResults[index] =
              result.code === 0
                ? { line: `removed ${subject}`, failed: false }
                : { line: `failed ${subject}: ${firstLine(result)}`, failed: true };
          }
          if (touched) {
            const result = yield* host.git(["-C", group.repo, "worktree", "prune"]);
            if (result.code !== 0) {
              pruneFailures[groupIndex] =
                `failed worktree prune in ${group.repo}: ${firstLine(result)}`;
            }
          }
        }),
      { concurrency: APPLY_CONCURRENCY },
    ).pipe(Effect.onExit(() => flushWorktrees));
  }

  const stopContainerActions = byKind("stop-containers");
  if (stopContainerActions.length > 0) {
    const results = Array.from<{ readonly line: string; readonly failed: boolean } | undefined>({
      length: stopContainerActions.length,
    });
    const flushStop = Effect.sync(() => {
      for (const entry of results) {
        if (entry === undefined) continue;
        lines.push(entry.line);
        if (entry.failed) outcome.failures += 1;
      }
    });
    yield* Effect.forEach(
      stopContainerActions,
      (action, index) =>
        Effect.gen(function* () {
          const subject = actionSubject(action);
          if (runDocker === undefined) {
            results[index] = { line: `failed ${subject}: ${noDocker}`, failed: true };
            return;
          }
          const result = yield* runDocker(["stop", ...action.ids]);
          results[index] =
            result.code === 0
              ? { line: `stopped ${subject}`, failed: false }
              : { line: `failed ${subject}: ${firstLine(result)}`, failed: true };
        }),
      { concurrency: APPLY_CONCURRENCY },
    ).pipe(Effect.onExit(() => flushStop));
  }

  const removeContainerActions = byKind("remove-containers");
  if (removeContainerActions.length > 0) {
    const results = Array.from<{ readonly line: string; readonly failed: boolean } | undefined>({
      length: removeContainerActions.length,
    });
    const flushRemove = Effect.sync(() => {
      for (const entry of results) {
        if (entry === undefined) continue;
        lines.push(entry.line);
        if (entry.failed) outcome.failures += 1;
      }
    });
    yield* Effect.forEach(
      removeContainerActions,
      (action, index) =>
        Effect.gen(function* () {
          const subject = actionSubject(action);
          if (runDocker === undefined) {
            results[index] = { line: `failed ${subject}: ${noDocker}`, failed: true };
            return;
          }
          const result = yield* runDocker(["rm", "--force", "--volumes", ...action.ids]);
          if (result.code === 0) {
            results[index] = { line: `removed ${subject}`, failed: false };
            yield* removeProjectNetworks([action.project], runDocker);
          } else {
            results[index] = { line: `failed ${subject}: ${firstLine(result)}`, failed: true };
          }
        }),
      { concurrency: APPLY_CONCURRENCY },
    ).pipe(Effect.onExit(() => flushRemove));
  }

  const scratch = (yield* agentRoots(inputs)).scratchRoot;
  for (const action of byKind("remove-scratch")) {
    const subject = actionSubject(action);
    if (scratch === undefined) {
      failed(subject, "the scratch root is refused");
      continue;
    }
    const checked = yield* Effect.result(entryActivity(action.path));
    if (Result.isFailure(checked)) {
      lines.push(`kept ${subject}: ${checked.failure.message}`);
      continue;
    }
    const activity = checked.success;

    if (activity === undefined) {
      failed(subject, "does not exist");
      continue;
    }
    if (host.now() - activity < SCRATCH_IDLE_MS) {
      lines.push(`kept ${subject}: active ${hours(host.now() - activity)} h ago`);
      continue;
    }

    yield* mutationRegion(
      removeTemporaryPath(action.path, [scratch], inputs.home).pipe(
        Effect.map((removal) => {
          if (removal.kind === "removed") done("removed", subject);
          else failed(subject, removal.reason);
        }),
      ),
    );
  }
});
