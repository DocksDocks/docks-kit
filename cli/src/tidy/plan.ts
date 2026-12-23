import { join } from "node:path";

import { Deferred, Effect, type FileSystem, Result } from "effect";

import { runBounded } from "../engine-native/boundedPool";
import type { ProcessStopFailed } from "../engine-native/exec";
import { isSameOrInside } from "../engine-native/scratch";
import {
  DOCKER_PS_FORMAT,
  localDocker,
  notLocalMessage,
  parseContainerRows,
  resolveDockerAccess,
  type ContainerRow,
} from "./docker";
import {
  agentRoots,
  entryActivity,
  inUseReason,
  lstatIfPresent,
  lstatOrUndefined,
  normalizePath,
  normalizeUniquePaths,
  scratchEntryActivity,
  scratchEntryOf,
  sortedEntries,
} from "./fs";
import { inspectWorktree, listWorktreeCandidates, type PlanContext } from "./git";
import { isProtectedProcess, orphanParents } from "./processes";
import {
  createTidyCache,
  days,
  firstLine,
  hours,
  SCRATCH_IDLE_MS,
  STACK_IDLE_MS,
  type TidyAction,
  type TidyCache,
  type TidyCheckFailed,
  type TidyHost,
  type TidyInputs,
  type TidyKept,
  type TidyPlan,
  type TidyProcess,
} from "./types";

const SCRATCH_SCAN_CONCURRENCY = 4;
const PROCESS_LIST_UNAVAILABLE_NOTE =
  "process list unavailable; kept every candidate that a running process could use";

export const planTidy = Effect.fn("planTidy")(function* (
  inputs: TidyInputs,
  host: TidyHost,
  sharedCache?: TidyCache,
): Effect.fn.Return<TidyPlan, ProcessStopFailed, FileSystem.FileSystem> {
  const cache = sharedCache ?? createTidyCache();
  const roots = yield* agentRoots(inputs, cache);
  const notes: Array<string> = [...roots.notes];
  const kept: Array<TidyKept> = [];
  const now = host.now();
  const inUseDeferred = yield* Deferred.make<ReadonlyArray<string> | undefined>();
  const context: PlanContext = {
    home: roots.home,
    now,
    inUse: Deferred.await(inUseDeferred),
    host,
    cache,
  };

  const processesProbe = Effect.gen(function* () {
    const rows = yield* host.processes();
    const inUse =
      rows === undefined
        ? undefined
        : yield* normalizeUniquePaths(
            rows.flatMap((row) => (row.cwd === undefined ? [] : [row.cwd])),
            cache,
          );
    yield* Deferred.succeed(inUseDeferred, inUse);
    return { rows, inUse };
  });

  const worktreesProbe = Effect.gen(function* () {
    const listing = yield* listWorktreeCandidates(inputs, host, cache, roots);
    const inspected = yield* runBounded(
      listing.candidates.map((candidate) => inspectWorktree(candidate, context)),
      3,
    );
    return { listing, inspected };
  });

  const dockerProbe = Effect.gen(function* () {
    const docker = yield* resolveDockerAccess(host);
    const runDocker = localDocker(host, docker);
    if (runDocker === undefined) {
      return {
        docker,
        listed: undefined as TidyProcess | undefined,
        containerRows: [] as ReadonlyArray<ContainerRow>,
      };
    }
    const listed = yield* runDocker(["ps", "-a", "--no-trunc", "--format", DOCKER_PS_FORMAT]);
    const containerRows = listed.code === 0 ? yield* parseContainerRows(listed.stdout, cache) : [];
    return { docker, listed, containerRows };
  });

  const scratchProbe = Effect.gen(function* () {
    const scratch = roots.scratchRoot;
    if (scratch === undefined || (yield* lstatOrUndefined(scratch))?.type !== "Directory") {
      return [] as ReadonlyArray<{
        readonly path: string;
        readonly checked: Result.Result<number | "symbolic link" | undefined, TidyCheckFailed>;
      }>;
    }
    const entries = yield* sortedEntries(scratch);
    return yield* Effect.forEach(
      entries,
      (entry) => {
        const path = join(scratch, entry);
        return Effect.result(scratchEntryActivity(path)).pipe(
          Effect.map((checked) => ({ path, checked })),
        );
      },
      { concurrency: SCRATCH_SCAN_CONCURRENCY },
    );
  });

  const [processResult, worktreeResult, dockerResult, scratchEntries] = yield* Effect.all(
    [processesProbe, worktreesProbe, dockerProbe, scratchProbe],
    { concurrency: "unbounded" },
  );

  const { rows, inUse } = processResult;
  if (rows === undefined) notes.push(PROCESS_LIST_UNAVAILABLE_NOTE);

  const { listing, inspected } = worktreeResult;
  kept.push(...listing.kept);
  notes.push(...listing.notes);
  const removals = new Map<
    string,
    { repo: string; reason: string; containerIds: Array<string>; projects: Array<string> }
  >();
  for (const worktree of inspected) {
    if (worktree.verdict.remove && worktree.repo !== undefined) {
      removals.set(worktree.path, {
        repo: worktree.repo,
        reason: worktree.verdict.reason,
        containerIds: [],
        projects: [],
      });
    } else {
      kept.push({ subject: `worktree ${worktree.path}`, reason: worktree.verdict.reason });
    }
  }

  const stopContainers: Array<TidyAction> = [];
  const removeContainers: Array<TidyAction> = [];
  const { docker, listed, containerRows } = dockerResult;

  let containersUnknown: string | undefined;
  if (docker.kind === "missing") {
    notes.push(`docker unavailable: ${docker.reason}`);
  } else if (listed === undefined) {
    notes.push(`${notLocalMessage(docker.endpoint)}; skipped container rules`);
    containersUnknown = "docker endpoint not local";
  } else {
    if (listed.code !== 0) {
      notes.push(`docker unavailable: ${firstLine(listed)}`);
      containersUnknown = "container list unavailable";
    }
    const territory = [
      roots.worktreeRoot,
      roots.scratchRoot,
      ...(inputs.repo === undefined ? [] : listing.candidates.map((candidate) => candidate.path)),
    ].filter((path): path is string => path !== undefined);
    const groups = new Map<string, Array<ContainerRow>>();
    for (const row of containerRows) {
      const key = `${row.project}\0${row.workingDir}`;
      groups.set(key, [...(groups.get(key) ?? []), row]);
    }
    for (const group of groups.values()) {
      const { project, workingDir } = group[0];
      const subject = `containers of ${project || "(no project)"} in ${workingDir}`;
      const ids = group.map((row) => row.id);
      const removal = [...removals].find(([path]) => isSameOrInside(path, workingDir))?.[1];
      if (removal !== undefined) {
        removal.containerIds.push(...ids);
        if (project !== "" && !removal.projects.includes(project)) removal.projects.push(project);
        continue;
      }
      if (!territory.some((root) => isSameOrInside(root, workingDir))) continue;

      const presence = yield* Effect.result(lstatIfPresent(workingDir));
      if (Result.isFailure(presence)) {
        notes.push(presence.failure.message);
        continue;
      }
      if (presence.success === undefined) {
        removeContainers.push({
          kind: "remove-containers",
          project,
          workingDir,
          ids,
          reason: "directory is gone",
        });
        continue;
      }
      const running = group.filter((row) => row.state === "running").map((row) => row.id);
      if (running.length === 0) continue;
      const worktree = inspected.find((entry) => isSameOrInside(entry.path, workingDir));
      const owner = worktree?.path ?? scratchEntryOf(roots.scratchRoot, workingDir);
      if (owner === undefined) {
        kept.push({ subject, reason: "not in a linked worktree or a scratch entry" });
        continue;
      }
      const checked = yield* Effect.result(
        worktree !== undefined ? Effect.succeed(worktree.stackActivity) : entryActivity(owner),
      );
      if (Result.isFailure(checked)) {
        kept.push({ subject, reason: checked.failure.message });
        continue;
      }
      const activity = checked.success;
      if (activity === undefined) {
        kept.push({ subject, reason: "idle time unknown" });
        continue;
      }
      const idle = now - activity;
      if (idle < STACK_IDLE_MS) {
        kept.push({ subject, reason: `active ${hours(idle)} h ago` });
        continue;
      }
      const blocked = inUseReason(owner, inUse);
      if (blocked !== undefined) {
        kept.push({ subject, reason: blocked });
        continue;
      }
      stopContainers.push({
        kind: "stop-containers",
        project,
        workingDir,
        ids: running,
        reason: `idle ${hours(idle)} h`,
      });
    }
  }
  if (containersUnknown !== undefined) {
    for (const path of removals.keys()) {
      kept.push({ subject: `worktree ${path}`, reason: containersUnknown });
    }
    removals.clear();
  }

  const stopProcesses: Array<TidyAction> = [];
  if (rows !== undefined) {
    const parents = orphanParents(rows);
    const processRoots = [roots.worktreeRoot, roots.scratchRoot].filter(
      (path): path is string => path !== undefined,
    );
    for (const row of rows) {
      if (!parents.has(row.ppid) || row.ageMs < STACK_IDLE_MS || row.cwd === undefined) continue;
      if (isProtectedProcess(row)) continue;
      const cwd = yield* normalizePath(row.cwd, cache);
      if (!processRoots.some((root) => isSameOrInside(root, cwd))) continue;
      stopProcesses.push({
        kind: "stop-process",
        pid: row.pid,
        args: row.args,
        cwd,
        reason: `orphaned for ${hours(row.ageMs)} h`,
      });
    }
  }

  const removeScratch: Array<TidyAction> = [];
  for (const { path, checked } of scratchEntries) {
    const subject = `scratch ${path}`;
    if (Result.isFailure(checked)) {
      kept.push({ subject, reason: checked.failure.message });
      continue;
    }
    const activity = checked.success;
    if (activity === "symbolic link") {
      kept.push({ subject, reason: "is a symbolic link" });
      continue;
    }
    if (activity === undefined) continue;
    const idle = now - activity;
    if (idle < SCRATCH_IDLE_MS) {
      kept.push({ subject, reason: `active ${hours(idle)} h ago` });
      continue;
    }
    const blocked = inUseReason(path, inUse);
    if (blocked !== undefined) {
      kept.push({ subject, reason: blocked });
      continue;
    }
    removeScratch.push({ kind: "remove-scratch", path, reason: `idle ${days(idle)} d` });
  }

  const removeWorktrees: Array<TidyAction> = [...removals].map(([path, removal]) => ({
    kind: "remove-worktree",
    path,
    ...removal,
  }));
  return {
    actions: [
      ...stopProcesses,
      ...removeWorktrees,
      ...stopContainers,
      ...removeContainers,
      ...removeScratch,
    ],
    kept,
    notes,
    docker,
  };
});
