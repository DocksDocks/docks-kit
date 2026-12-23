import { Cause, Effect, Exit, type FileSystem, Schema } from "effect";
import type { PlatformError } from "effect/PlatformError";

import { errnoCode, errorMessage } from "../engine-native/errorText";
import type { ProcessStopFailed } from "../engine-native/exec";
import { nodeError } from "../engine-native/fileText";

export const HOUR_MS = 3_600_000;
export const DAY_MS = 24 * HOUR_MS;
export const WORKTREE_IDLE_MS = 24 * HOUR_MS;
export const STACK_IDLE_MS = 24 * HOUR_MS;
export const SCRATCH_IDLE_MS = 7 * DAY_MS;

export const CWD_READ_CONCURRENCY = 8;

export const PROCESS_LIST_UNAVAILABLE = "process list unavailable";
export const IN_USE = "in use by a running process";

export class TidyCheckFailed extends Schema.TaggedError<
  TidyCheckFailed,
  { readonly brand: unique symbol }
>()("TidyCheckFailed", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export type TidyFailure = TidyCheckFailed | ProcessStopFailed;

interface TaggedFailure {
  readonly _tag: string;
  readonly message: string;
  readonly cause?: unknown;
}

export function causeMessage(cause: Cause.Cause<TaggedFailure>): string {
  const reason = cause.reasons.find((entry) => !Cause.isInterruptReason(entry));
  if (reason === undefined) return errorMessage(undefined);
  if (!Cause.isFailReason(reason)) return errorMessage(reason.defect);
  return reason.error.message;
}

export function checkFailed(path: string, error: PlatformError): TidyCheckFailed {
  const cause = nodeError(error);
  return new TidyCheckFailed({
    message: `cannot check ${path}: ${errnoCode(cause) ?? errorMessage(cause)}`,
    cause,
  });
}

interface MemoMap<A, E, R> {
  readonly getOrCompute: (
    key: string,
    compute: () => Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
  readonly alias: (existingKey: string, aliasKey: string) => void;
}

function createMemoMap<A, E, R>(): MemoMap<A, E, R> {
  const entries = new Map<string, Effect.Effect<A, E, R>>();
  return {
    getOrCompute: (key, compute) =>
      Effect.suspend(() => {
        const existing = entries.get(key);
        if (existing !== undefined) return existing;
        let entry: Effect.Effect<A, E, R> | undefined;
        const evict = () => {
          if (entry === undefined) return;
          for (const [entryKey, entryValue] of entries) {
            if (entryValue === entry) entries.delete(entryKey);
          }
        };
        const guarded = compute().pipe(
          Effect.onExit((exit) =>
            Exit.isSuccess(exit) && exit.value !== undefined ? Effect.void : Effect.sync(evict),
          ),
        );
        return Effect.cached(guarded).pipe(
          Effect.flatMap((cached) => {
            const winner = entries.get(key);
            if (winner !== undefined) return winner;
            entry = cached;
            entries.set(key, cached);
            return cached;
          }),
        );
      }),
    alias: (existingKey, aliasKey) => {
      const existing = entries.get(existingKey);
      if (existing !== undefined && !entries.has(aliasKey)) {
        entries.set(aliasKey, existing);
      }
    },
  };
}

export interface GitLocation {
  readonly common: string;
  readonly repo: string;
}

export interface WorktreeCandidate {
  readonly path: string;
  readonly admin: string | undefined;
}

export interface TidyKept {
  readonly subject: string;
  readonly reason: string;
}

export interface WorktreeListing {
  readonly candidates: ReadonlyArray<WorktreeCandidate>;
  readonly kept: ReadonlyArray<TidyKept>;
  readonly notes: ReadonlyArray<string>;
}

export interface WorktreeEntry {
  readonly path: string;
  readonly prunable: boolean;
  readonly branch: string | undefined;
}

export interface TidyCache {
  readonly realPath: MemoMap<string, never, FileSystem.FileSystem>;
  readonly defaultBranch: MemoMap<string | undefined, ProcessStopFailed, never>;
  readonly gitLocation: MemoMap<GitLocation | undefined, ProcessStopFailed, FileSystem.FileSystem>;
  readonly worktreeList: MemoMap<
    ReadonlyArray<WorktreeEntry> | undefined,
    ProcessStopFailed,
    FileSystem.FileSystem
  >;
  readonly worktreeListing: MemoMap<WorktreeListing, ProcessStopFailed, FileSystem.FileSystem>;
}

export function createTidyCache(): TidyCache {
  return {
    realPath: createMemoMap(),
    defaultBranch: createMemoMap(),
    gitLocation: createMemoMap(),
    worktreeList: createMemoMap(),
    worktreeListing: createMemoMap(),
  };
}

export interface TidyProcess {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly missing: boolean;
}

export interface ProcessRow {
  readonly pid: number;
  readonly ppid: number;
  readonly ageMs: number;
  readonly rssKb: number;
  readonly comm: string;
  readonly args: string;
  readonly cwd: string | undefined;
}

export type ListedProcess = Omit<ProcessRow, "cwd">;

export type CwdProbe =
  | { readonly kind: "cwd"; readonly path: string }
  | { readonly kind: "exited" }
  | { readonly kind: "unreadable" };

export type ToolCall = Effect.Effect<TidyProcess, ProcessStopFailed>;

export interface TidyHost {
  readonly git: (args: ReadonlyArray<string>) => ToolCall;
  readonly docker: (args: ReadonlyArray<string>) => ToolCall;
  readonly dockerEndpoint: () => ToolCall;
  readonly run: (command: string, args: ReadonlyArray<string>) => ToolCall;
  readonly processes: () => Effect.Effect<
    ReadonlyArray<ProcessRow> | undefined,
    ProcessStopFailed,
    FileSystem.FileSystem
  >;
  readonly now: () => number;
}

export type DockerAccess =
  | { readonly kind: "local"; readonly endpoint: string }
  | { readonly kind: "missing"; readonly reason: string }
  | { readonly kind: "not-local"; readonly endpoint: string };

export type DockerRunner = (args: ReadonlyArray<string>) => ToolCall;

export type TidyAction =
  | {
      readonly kind: "remove-worktree";
      readonly path: string;
      readonly repo: string;
      readonly containerIds: ReadonlyArray<string>;
      readonly projects: ReadonlyArray<string>;
      readonly reason: string;
    }
  | {
      readonly kind: "stop-containers";
      readonly project: string;
      readonly workingDir: string;
      readonly ids: ReadonlyArray<string>;
      readonly reason: string;
    }
  | {
      readonly kind: "remove-containers";
      readonly project: string;
      readonly workingDir: string;
      readonly ids: ReadonlyArray<string>;
      readonly reason: string;
    }
  | {
      readonly kind: "stop-process";
      readonly pid: number;
      readonly args: string;
      readonly cwd: string;
      readonly reason: string;
    }
  | { readonly kind: "remove-scratch"; readonly path: string; readonly reason: string };

export interface TidyPlan {
  readonly actions: ReadonlyArray<TidyAction>;
  readonly kept: ReadonlyArray<TidyKept>;
  readonly notes: ReadonlyArray<string>;
  readonly docker: DockerAccess;
}

export interface TidyInputs {
  readonly home: string;
  readonly worktreeRoot: string;
  readonly scratchRoot: string;
  readonly repo?: string;
}

export interface AgentRoots {
  readonly worktreeRoot: string | undefined;
  readonly scratchRoot: string | undefined;
  readonly home: string;
  readonly notes: ReadonlyArray<string>;
}

export function firstLine(result: TidyProcess): string {
  const line = [...result.stderr.split("\n"), ...result.stdout.split("\n")]
    .map((text) => text.trim())
    .find((text) => text !== "");
  if (line !== undefined) return line;
  return result.missing ? "command not found" : `exit ${String(result.code)}`;
}

export function commandName(comm: string): string {
  return comm.split("/").at(-1) ?? comm;
}

export function shorten(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}

export function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

export function hours(ms: number): number {
  return Math.max(0, Math.floor(ms / HOUR_MS));
}

export function days(ms: number): number {
  return Math.max(0, Math.floor(ms / DAY_MS));
}

export function actionVerb(action: TidyAction): "remove" | "stop" {
  return action.kind === "stop-containers" || action.kind === "stop-process" ? "stop" : "remove";
}

export function actionSubject(action: TidyAction): string {
  let subject: string;
  switch (action.kind) {
    case "remove-worktree":
      subject =
        action.containerIds.length === 0
          ? `worktree ${action.path}`
          : `worktree ${action.path} with ${plural(action.containerIds.length, "container")}`;
      break;
    case "stop-containers":
    case "remove-containers":
      subject = `${plural(action.ids.length, "container")} of ${action.project || "(no project)"} in ${action.workingDir}`;
      break;
    case "stop-process":
      subject = `process ${action.pid} (${shorten(action.args, 80)}) in ${action.cwd}`;
      break;
    case "remove-scratch":
      subject = `scratch ${action.path}`;
      break;
  }
  return subject;
}
