import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

import { Cause, Console, Effect, FileSystem, Option, Result, Schema } from "effect";
import type { PlatformError } from "effect/PlatformError";

import { errorMessage } from "./errorText";
import { HostProcess, refusalAsResult, type ProcessResult, type ProcessStopFailed } from "./exec";
import { nodeError, readTextKeepingBom } from "./fileText";
import { ensureDirectory } from "./ompFileDeploy";
import { rawPlatform } from "./os";
import { processExited } from "./processes";
import { isSameOrInside, kitCacheDir, removeTemporaryPath } from "./scratch";
import { mutationRegion } from "./signalGuard";
import { runBounded } from "./syncConcurrency";

export const HOUR_MS = 3_600_000;
export const DAY_MS = 24 * HOUR_MS;
const WORKTREE_IDLE_MS = 24 * HOUR_MS;

const STACK_IDLE_MS = 24 * HOUR_MS;
const SCRATCH_IDLE_MS = 7 * DAY_MS;
const LOG_ROTATE_BYTES = 262_144;

const CWD_READ_CONCURRENCY = 8;

export const PROCESS_LIST_UNAVAILABLE = "process list unavailable";
const PROCESS_LIST_UNAVAILABLE_NOTE =
  "process list unavailable; kept every candidate that a running process could use";
const IN_USE = "in use by a running process";
const DOCKER_PS_FORMAT =
  '{{.ID}}\\t{{.State}}\\t{{.Label "com.docker.compose.project"}}\\t{{.Label "com.docker.compose.project.working_dir"}}';

const PROTECTED_NAMES = ["omp", "tern", "docks-kit"] as const;

class TidyCheckFailed extends Schema.TaggedError<
  TidyCheckFailed,
  { readonly brand: unique symbol }
>()("TidyCheckFailed", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export type TidyFailure = TidyCheckFailed | ProcessStopFailed;

function errorCode(cause: unknown): string | undefined {
  return cause instanceof Error && "code" in cause && typeof cause.code === "string"
    ? cause.code
    : undefined;
}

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

function checkFailed(path: string, error: PlatformError): TidyCheckFailed {
  const cause = nodeError(error);
  return new TidyCheckFailed({
    message: `cannot check ${path}: ${errorCode(cause) ?? errorMessage(cause)}`,
    cause,
  });
}

export function agentWorktreeRoot(home: string, env: NodeJS.ProcessEnv): string {
  const xdg = env["XDG_DATA_HOME"];
  const dataHome =
    xdg !== undefined && xdg !== "" && isAbsolute(xdg) ? xdg : join(home, ".local", "share");
  return join(dataHome, "agent-worktrees");
}

export function tidyLogPath(home: string): string {
  return join(kitCacheDir(home), "tidy.log");
}

export const normalizePath = Effect.fnUntraced(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  const resolved = resolve(path);
  return yield* fs.realPath(resolved).pipe(Effect.orElseSucceed(() => resolved));
});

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

type ToolCall = Effect.Effect<TidyProcess, ProcessStopFailed>;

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

function isMissingCommand(result: ProcessResult): boolean {
  const error = result.error;
  if (error === undefined) return false;
  return errorCode(error) === "ENOENT" || error.message.startsWith("command not found on PATH");
}

function runTool(
  hostProcess: HostProcess["Service"],
  command: string,
  args: ReadonlyArray<string>,
  writer: boolean,
): ToolCall {
  return refusalAsResult(
    hostProcess.run(command, args, { stdio: ["ignore", "pipe", "pipe"], writer }),
  ).pipe(
    Effect.map((result) => ({
      code: result.exitCode,
      stdout: result.stdout,
      stderr:
        result.stderr === "" && result.error !== undefined ? result.error.message : result.stderr,
      missing: isMissingCommand(result),
    })),
  );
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

interface PsFields {
  readonly ppid: number;
  readonly ageMs: number;
  readonly rssKb: number;
  readonly args: string;
}

function parsePsFields(
  stdout: string,
  parseAge: (text: string) => number | undefined,
): Map<number, PsFields> | undefined {
  const rows = new Map<number, PsFields>();
  for (const line of stdout.split("\n")) {
    if (line.trim() === "") continue;
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\d+)(?:\s+(.*))?$/.exec(line);
    if (match === null) return undefined;
    const ageMs = parseAge(match[3]!);
    if (ageMs === undefined) return undefined;
    rows.set(Number(match[1]), {
      ppid: Number(match[2]),
      ageMs,
      rssKb: Number(match[4]),
      args: (match[5] ?? "").trim(),
    });
  }
  return rows.size === 0 ? undefined : rows;
}

function parsePsNames(stdout: string): Map<number, string> | undefined {
  const names = new Map<number, string>();
  for (const line of stdout.split("\n")) {
    if (line.trim() === "") continue;
    const match = /^\s*(\d+)\s(.*)$/.exec(line);
    if (match === null) return undefined;
    names.set(Number(match[1]), match[2]!.trim());
  }
  return names.size === 0 ? undefined : names;
}

function parseElapsed(text: string): number | undefined {
  const match = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/.exec(text);
  if (match === null) return undefined;
  const [d, h, m, s] = [match[1], match[2], match[3], match[4]].map((part) =>
    part === undefined ? 0 : Number(part),
  );
  return (((d! * 24 + h!) * 60 + m!) * 60 + s!) * 1000;
}

function parseSeconds(text: string): number | undefined {
  return /^\d+$/.test(text) ? Number(text) * 1000 : undefined;
}

function parseLsofCwd(stdout: string): Map<number, string> | undefined {
  const cwds = new Map<number, string>();
  let pid: number | undefined;
  for (const line of stdout.split("\n")) {
    if (line.startsWith("p")) {
      if (!/^p\d+$/.test(line)) return undefined;
      pid = Number(line.slice(1));
    } else if (line.startsWith("n") && pid !== undefined) {
      cwds.set(pid, line.slice(1));
    }
  }
  return cwds;
}

export type ListedProcess = Omit<ProcessRow, "cwd">;

export type CwdProbe =
  | { readonly kind: "cwd"; readonly path: string }
  | { readonly kind: "exited" }
  | { readonly kind: "unreadable" };

const UNREADABLE_CWD_NAMES: ReadonlyArray<string> = [
  "systemd",
  "(sd-pam)",
  "ssh-agent",
  "gpg-agent",
];

export const resolveProcessCwds = Effect.fnUntraced(function* <E, R>(
  rows: ReadonlyArray<ListedProcess>,
  readCwd: (pid: number) => Effect.Effect<CwdProbe, E, R>,
): Effect.fn.Return<ReadonlyArray<ProcessRow> | undefined, E, R> {
  const probes = yield* Effect.forEach(rows, (row) => Effect.exit(readCwd(row.pid)), {
    concurrency: CWD_READ_CONCURRENCY,
  });
  const resolved: Array<ProcessRow> = [];
  for (const [index, row] of rows.entries()) {
    const probe = yield* probes[index]!;
    if (probe.kind === "exited") continue;
    if (probe.kind === "cwd") {
      resolved.push({ ...row, cwd: probe.path });
      continue;
    }

    const known =
      UNREADABLE_CWD_NAMES.includes(row.comm) ||
      UNREADABLE_CWD_NAMES.includes(commandName(row.comm));
    if (!known) return undefined;
    resolved.push({ ...row, cwd: undefined });
  }
  return resolved;
});

function joinRows(
  fields: Map<number, PsFields> | undefined,
  names: Map<number, string> | undefined,
): Array<ListedProcess> | undefined {
  if (fields === undefined || names === undefined) return undefined;
  const rows: Array<ListedProcess> = [];
  for (const [pid, row] of fields) {
    const comm = names.get(pid);
    if (comm === undefined || pid === process.pid) continue;
    rows.push({ pid, ...row, comm });
  }
  return rows;
}

const readLinuxCwd = Effect.fnUntraced(function* (pid: number) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readLink(`/proc/${pid}/cwd`).pipe(
    Effect.map((path): CwdProbe => ({ kind: "cwd", path })),
    Effect.catchTag("PlatformError", (error) => {
      const code = errorCode(nodeError(error));
      return Effect.succeed<CwdProbe>(
        code === "ENOENT" || code === "ESRCH" ? { kind: "exited" } : { kind: "unreadable" },
      );
    }),
  );
});

const linuxProcesses = Effect.fnUntraced(function* (
  hostProcess: HostProcess["Service"],
  uid: number,
) {
  const user = ["-u", String(uid)];
  const [fields, names] = yield* Effect.all(
    [
      runTool(hostProcess, "ps", [...user, "-o", "pid=,ppid=,etimes=,rss=,args="], false),
      runTool(hostProcess, "ps", [...user, "-o", "pid=,comm="], false),
    ],
    { concurrency: "unbounded" },
  );
  if (fields.code !== 0 || names.code !== 0) return undefined;
  const rows = joinRows(parsePsFields(fields.stdout, parseSeconds), parsePsNames(names.stdout));
  return rows === undefined ? undefined : yield* resolveProcessCwds(rows, readLinuxCwd);
});

const darwinProcesses = Effect.fnUntraced(function* (
  hostProcess: HostProcess["Service"],
  uid: number,
) {
  const user = ["-x", "-U", String(uid)];
  const [fields, names, lsof] = yield* Effect.all(
    [
      runTool(hostProcess, "ps", [...user, "-o", "pid=,ppid=,etime=,rss=,args="], false),
      runTool(hostProcess, "ps", [...user, "-o", "pid=,comm="], false),
      runTool(hostProcess, "lsof", ["-nP", "-a", "-u", String(uid), "-d", "cwd", "-Fpn"], false),
    ],
    { concurrency: "unbounded" },
  );
  if (fields.code !== 0 || names.code !== 0 || lsof.code !== 0) return undefined;
  const cwds = parseLsofCwd(lsof.stdout);
  const rows = joinRows(parsePsFields(fields.stdout, parseElapsed), parsePsNames(names.stdout));
  if (cwds === undefined || rows === undefined) return undefined;

  return yield* resolveProcessCwds(rows, (pid) => {
    const cwd = cwds.get(pid);
    if (cwd !== undefined) return Effect.succeed<CwdProbe>({ kind: "cwd", path: cwd });
    return processExited(pid).pipe(
      Effect.map((exited): CwdProbe => (exited ? { kind: "exited" } : { kind: "unreadable" })),
    );
  });
});

function listProcesses(
  hostProcess: HostProcess["Service"],
): Effect.Effect<ReadonlyArray<ProcessRow> | undefined, ProcessStopFailed, FileSystem.FileSystem> {
  const uid = process.getuid?.();
  if (uid === undefined) return Effect.undefined;
  if (rawPlatform() === "linux") return linuxProcesses(hostProcess, uid);
  if (rawPlatform() === "darwin") return darwinProcesses(hostProcess, uid);
  return Effect.undefined;
}

export const defaultTidyHost = Effect.gen(function* () {
  const hostProcess = yield* HostProcess;
  const host: TidyHost = {
    git: (args) => runTool(hostProcess, "git", args, true),
    docker: (args) => runTool(hostProcess, "docker", args, true),
    dockerEndpoint: () =>
      runTool(
        hostProcess,
        "docker",
        ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"],
        false,
      ),
    run: (command, args) => runTool(hostProcess, command, args, false),
    processes: () => listProcesses(hostProcess),
    now: () => Date.now(),
  };
  return host;
});

export function orphanParents(rows: ReadonlyArray<ProcessRow>): ReadonlySet<number> {
  const parents = new Set<number>([1]);
  for (const row of rows) if (commandName(row.comm) === "systemd") parents.add(row.pid);
  return parents;
}

export function isLocalDockerEndpoint(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f || char === "\\") return false;
  }
  return /^unix:\/\/\/.+$/.test(value) || /^npipe:\/\/\/\/\.\/pipe\/[^/]+$/.test(value);
}

export type DockerAccess =
  | { readonly kind: "local"; readonly endpoint: string }
  | { readonly kind: "missing"; readonly reason: string }
  | { readonly kind: "not-local"; readonly endpoint: string };

const resolveDockerAccess = Effect.fnUntraced(function* (
  host: TidyHost,
): Effect.fn.Return<DockerAccess, ProcessStopFailed> {
  const result = yield* host.dockerEndpoint();
  if (result.missing) return { kind: "missing", reason: firstLine(result) };
  const endpoint = result.code === 0 ? result.stdout.trim() : "";
  return isLocalDockerEndpoint(endpoint)
    ? { kind: "local", endpoint }
    : { kind: "not-local", endpoint };
});

export function notLocalMessage(endpoint: string): string {
  return `docker endpoint ${endpoint === "" ? "<empty>" : endpoint} is not local`;
}

export type DockerRunner = (args: ReadonlyArray<string>) => ToolCall;

export function localDocker(host: TidyHost, access: DockerAccess): DockerRunner | undefined {
  if (access.kind !== "local" || !isLocalDockerEndpoint(access.endpoint)) return undefined;
  const endpoint = access.endpoint;
  return (args) => host.docker(["--host", endpoint, ...args]);
}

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

interface TidyKept {
  readonly subject: string;
  readonly reason: string;
}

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

export function shorten(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

export function actionVerb(action: TidyAction): "remove" | "stop" {
  return action.kind === "stop-containers" || action.kind === "stop-process" ? "stop" : "remove";
}

export function actionSubject(action: TidyAction): string {
  switch (action.kind) {
    case "remove-worktree":
      return action.containerIds.length === 0
        ? `worktree ${action.path}`
        : `worktree ${action.path} with ${plural(action.containerIds.length, "container")}`;
    case "stop-containers":
    case "remove-containers":
      return `${plural(action.ids.length, "container")} of ${action.project || "(no project)"} in ${action.workingDir}`;
    case "stop-process":
      return `process ${action.pid} (${shorten(action.args, 80)}) in ${action.cwd}`;
    case "remove-scratch":
      return `scratch ${action.path}`;
  }
}

interface AgentRoots {
  readonly worktreeRoot: string | undefined;
  readonly scratchRoot: string | undefined;
  readonly home: string;
  readonly notes: ReadonlyArray<string>;
}

export const agentRoots = Effect.fnUntraced(function* (
  inputs: TidyInputs,
): Effect.fn.Return<AgentRoots, never, FileSystem.FileSystem> {
  const home = yield* normalizePath(inputs.home);
  const notes: Array<string> = [];
  const guard = Effect.fnUntraced(function* (root: string) {
    const path = yield* normalizePath(root);
    if (!isSameOrInside(path, home)) return path;
    notes.push(`refusing root ${path}: it contains the home directory`);
    return undefined;
  });
  return {
    worktreeRoot: yield* guard(inputs.worktreeRoot),
    scratchRoot: yield* guard(inputs.scratchRoot),
    home,
    notes,
  };
});

interface WorktreeCandidate {
  readonly path: string;

  readonly admin: string | undefined;
}

export interface WorktreeListing {
  readonly candidates: ReadonlyArray<WorktreeCandidate>;
  readonly kept: ReadonlyArray<TidyKept>;
  readonly notes: ReadonlyArray<string>;
}

export const lstatOrUndefined = Effect.fnUntraced(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.lstat(path).pipe(Effect.orElseSucceed(() => undefined));
});

export const sortedEntries = Effect.fnUntraced(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readDirectory(directory).pipe(
    Effect.map((names) => names.sort()),
    Effect.orElseSucceed((): Array<string> => []),
  );
});

const adminDirectory = Effect.fnUntraced(function* (worktree: string) {
  const text = yield* readTextKeepingBom(join(worktree, ".git")).pipe(Effect.option);
  if (Option.isNone(text) || !text.value.startsWith("gitdir: ")) return undefined;
  return yield* normalizePath(resolve(worktree, text.value.slice("gitdir: ".length).trim()));
});

const scanWorktreeRoot = Effect.fnUntraced(function* (root: string) {
  const candidates: Array<WorktreeCandidate> = [];
  const kept: Array<TidyKept> = [];
  const visit = (
    directory: string,
    depth: number,
  ): Effect.Effect<void, never, FileSystem.FileSystem> =>
    Effect.gen(function* () {
      for (const entry of yield* sortedEntries(directory)) {
        const path = join(directory, entry);
        if ((yield* lstatOrUndefined(path))?.type !== "Directory") continue;
        const marker = yield* lstatOrUndefined(join(path, ".git"));
        if (marker === undefined) {
          if (depth === 0) yield* visit(path, 1);
          continue;
        }
        const admin = marker.type === "File" ? yield* adminDirectory(path) : undefined;
        if (admin === undefined)
          kept.push({ subject: `directory ${path}`, reason: "not a linked worktree" });
        else candidates.push({ path, admin });
      }
    });
  yield* visit(root, 0);
  return { candidates, kept };
});

export interface WorktreeEntry {
  readonly path: string;
  readonly prunable: boolean;

  readonly branch: string | undefined;
}

function parseWorktreeList(
  stdout: string,
): Effect.Effect<Array<WorktreeEntry>, never, FileSystem.FileSystem> {
  const blocks = stdout
    .split(/\r?\n\r?\n/)
    .map((block) => block.split(/\r?\n/).filter((line) => line !== ""))
    .filter((lines) => lines.length > 0 && lines[0]!.startsWith("worktree "));
  return Effect.forEach(blocks, (lines) =>
    normalizePath(lines[0]!.slice("worktree ".length)).pipe(
      Effect.map((path) => ({
        path,
        prunable: lines.some((line) => line === "prunable" || line.startsWith("prunable ")),
        branch: lines.find((line) => line.startsWith("branch "))?.slice("branch ".length),
      })),
    ),
  );
}

export const repositoryWorktrees = Effect.fnUntraced(function* (repo: string, host: TidyHost) {
  const result = yield* host.git(["-C", repo, "worktree", "list", "--porcelain"]);
  return result.code === 0 ? yield* parseWorktreeList(result.stdout) : undefined;
});

export const listWorktreeCandidates = Effect.fnUntraced(function* (
  inputs: TidyInputs,
  host: TidyHost,
): Effect.fn.Return<WorktreeListing, ProcessStopFailed, FileSystem.FileSystem> {
  if (inputs.repo !== undefined) {
    const entries = yield* repositoryWorktrees(inputs.repo, host);
    if (entries === undefined) {
      return { candidates: [], kept: [], notes: [`git worktree list failed in ${inputs.repo}`] };
    }
    const candidates = yield* Effect.forEach(
      entries.slice(1).filter((entry) => !entry.prunable),
      (entry) =>
        adminDirectory(entry.path).pipe(Effect.map((admin) => ({ path: entry.path, admin }))),
    );
    return { candidates, kept: [], notes: [] };
  }
  const root = (yield* agentRoots(inputs)).worktreeRoot;
  if (root === undefined) return { candidates: [], kept: [], notes: [] };
  if ((yield* lstatOrUndefined(root))?.type !== "Directory") {
    return { candidates: [], kept: [], notes: [`worktree root ${root} does not exist`] };
  }
  return { ...(yield* scanWorktreeRoot(root)), notes: [] };
});

export const defaultBranchRef = Effect.fnUntraced(function* (
  directory: string,
  host: TidyHost,
): Effect.fn.Return<string | undefined, ProcessStopFailed> {
  const symbolic = yield* host.git([
    "-C",
    directory,
    "symbolic-ref",
    "--quiet",
    "refs/remotes/origin/HEAD",
  ]);
  const refs = ["refs/remotes/origin/main", "refs/remotes/origin/master"];
  if (symbolic.code === 0 && symbolic.stdout.trim() !== "") refs.unshift(symbolic.stdout.trim());
  for (const ref of refs) {
    const verify = yield* host.git([
      "-C",
      directory,
      "rev-parse",
      "--verify",
      "--quiet",
      `${ref}^{commit}`,
    ]);
    if (verify.code === 0) return ref;
  }
  return undefined;
});

export function shortRef(ref: string): string {
  return ref.replace(/^refs\/(remotes|heads)\//, "");
}

interface GitLocation {
  readonly common: string;

  readonly repo: string;
}

const gitLocation = Effect.fnUntraced(function* (
  directory: string,
  host: TidyHost,
): Effect.fn.Return<GitLocation | undefined, ProcessStopFailed, FileSystem.FileSystem> {
  const result = yield* host.git([
    "-C",
    directory,
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  ]);
  if (result.code !== 0 || result.stdout.trim() === "") return undefined;
  const common = yield* normalizePath(result.stdout.trim());
  return { common, repo: basename(common) === ".git" ? dirname(common) : common };
});

export const mainRepository = Effect.fn("mainRepository")(function* (
  directory: string,
  host: TidyHost,
) {
  return (yield* gitLocation(directory, host))?.repo;
});

export const worktreeRepository = Effect.fnUntraced(function* (
  worktree: string,
  admin: string,
  host: TidyHost,
) {
  const location = yield* gitLocation(worktree, host);
  if (location === undefined) return undefined;
  const expected = yield* normalizePath(join(location.common, "worktrees"));
  return (yield* normalizePath(dirname(admin))) === expected ? location.repo : undefined;
});

const lstatIfPresent = Effect.fnUntraced(function* (
  path: string,
  absent: ReadonlyArray<string> = ["ENOENT", "ENOTDIR"],
) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.lstat(path).pipe(
    Effect.catchTag("PlatformError", (error) => {
      const code = errorCode(nodeError(error));
      return code !== undefined && absent.includes(code)
        ? Effect.undefined
        : Effect.fail(checkFailed(path, error));
    }),
  );
});

function mtimeOf(
  path: string,
  info: { readonly mtime: Option.Option<Date> },
): Effect.Effect<number, TidyCheckFailed> {
  return Option.match(info.mtime, {
    onNone: () =>
      Effect.fail(new TidyCheckFailed({ message: `cannot check ${path}: no modification time` })),
    onSome: (mtime) => Effect.succeed(mtime.getTime()),
  });
}

const latestMtime = Effect.fnUntraced(function* (paths: ReadonlyArray<string>) {
  let latest: number | undefined;
  for (const path of paths) {
    const stats = yield* lstatIfPresent(path);
    if (stats === undefined) continue;
    const mtime = yield* mtimeOf(path, stats);
    if (latest === undefined || mtime > latest) latest = mtime;
  }
  return latest;
});

const entryActivity = Effect.fnUntraced(function* (path: string) {
  const stats = yield* lstatIfPresent(path, ["ENOENT"]);
  if (stats === undefined) return undefined;
  const entryMtime = yield* mtimeOf(path, stats);
  if (stats.type !== "Directory") return entryMtime;
  const fs = yield* FileSystem.FileSystem;
  const children = yield* fs
    .readDirectory(path)
    .pipe(Effect.mapError((error) => checkFailed(path, error)));
  const latest = yield* latestMtime(children.map((entry) => join(path, entry)));
  const again = yield* lstatIfPresent(path);
  if (
    again === undefined ||
    (yield* mtimeOf(path, again)) !== entryMtime ||
    Option.getOrUndefined(again.ino) !== Option.getOrUndefined(stats.ino)
  ) {
    return yield* new TidyCheckFailed({
      message: `cannot check ${path}: changed during the check`,
    });
  }
  return latest === undefined || latest < entryMtime ? entryMtime : latest;
});

function changedPaths(worktree: string, stdout: string): Array<string> {
  const fields = stdout.split("\0");
  const paths: Array<string> = [];
  for (let index = 0; index < fields.length; index += 1) {
    const entry = fields[index]!;
    if (entry.length < 4) continue;
    paths.push(resolve(worktree, entry.slice(3)));
    if (/[RC]/.test(entry.slice(0, 2))) index += 1;
  }
  return paths;
}

interface InspectedWorktree {
  readonly path: string;
  readonly repo: string | undefined;

  readonly stackActivity: number | undefined;
  readonly verdict: { readonly remove: boolean; readonly reason: string };
}

interface PlanContext {
  readonly home: string;
  readonly now: number;
  readonly inUse: ReadonlyArray<string> | undefined;
  readonly host: TidyHost;
}

function hours(ms: number): number {
  return Math.max(0, Math.floor(ms / HOUR_MS));
}

function days(ms: number): number {
  return Math.max(0, Math.floor(ms / DAY_MS));
}

function inUseReason(path: string, inUse: ReadonlyArray<string> | undefined): string | undefined {
  if (inUse === undefined) return PROCESS_LIST_UNAVAILABLE;
  return inUse.some((cwd) => isSameOrInside(path, cwd)) ? IN_USE : undefined;
}

function inspectWorktree(
  candidate: WorktreeCandidate,
  context: PlanContext,
): Effect.Effect<InspectedWorktree, never, FileSystem.FileSystem> {
  return checkWorktree(candidate, context).pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.succeed({
            path: candidate.path,
            repo: undefined,
            stackActivity: undefined,
            verdict: { remove: false, reason: causeMessage(cause) },
          }),
    ),
  );
}

const checkWorktree = Effect.fnUntraced(function* (
  candidate: WorktreeCandidate,
  context: PlanContext,
): Effect.fn.Return<InspectedWorktree, TidyFailure, FileSystem.FileSystem> {
  const { path, admin } = candidate;
  const { host, now } = context;
  const keep = (reason: string, stackActivity?: number): InspectedWorktree => ({
    path,
    repo: undefined,
    stackActivity,
    verdict: { remove: false, reason },
  });
  if (isSameOrInside(path, context.home)) return keep("contains the home directory");
  if (admin === undefined || (yield* lstatIfPresent(admin)) === undefined) {
    return keep("main repository is missing");
  }
  const adminFiles = [join(admin, "HEAD"), join(admin, "index"), join(admin, "logs", "HEAD")];
  let activity = yield* latestMtime(adminFiles);
  if (activity === undefined) {
    const stats = yield* lstatIfPresent(path);
    if (stats !== undefined) activity = yield* mtimeOf(path, stats);
  }
  const status = yield* host.git([
    "-C",
    path,
    "--no-optional-locks",
    "status",
    "--porcelain",
    "-z",
  ]);
  const changed = status.code === 0 ? changedPaths(path, status.stdout) : [];
  const latest = (yield* latestMtime([...adminFiles, ...changed])) ?? activity;
  if ((yield* lstatIfPresent(join(admin, "locked"))) !== undefined) return keep("locked", latest);
  if (status.code !== 0) return keep(`git status failed: ${firstLine(status)}`, latest);
  if (changed.length > 0) return keep("has changes", latest);
  const ref = yield* defaultBranchRef(path, host);
  if (ref === undefined) return keep("no remote default branch", latest);
  const merged = yield* host.git(["-C", path, "merge-base", "--is-ancestor", "HEAD", ref]);
  if (merged.code !== 0) return keep(`not merged into ${shortRef(ref)}`, latest);

  const newest =
    activity === undefined || (latest !== undefined && latest > activity) ? latest : activity;
  const idle = newest === undefined ? 0 : now - newest;
  if (idle < WORKTREE_IDLE_MS) return keep(`active ${hours(idle)} h ago`, latest);
  const blocked = inUseReason(path, context.inUse);
  if (blocked !== undefined) return keep(blocked, latest);
  const repo = yield* worktreeRepository(path, admin, host);
  if (repo === undefined) return keep("not a linked worktree", latest);
  return {
    path,
    repo,
    stackActivity: latest,
    verdict: { remove: true, reason: `merged into ${shortRef(ref)}, idle ${hours(idle)} h` },
  };
});

interface ContainerRow {
  readonly id: string;
  readonly state: string;
  readonly project: string;
  readonly workingDir: string;
}

const parseContainerRows = Effect.fnUntraced(function* (stdout: string) {
  const rows: Array<ContainerRow> = [];
  for (const line of stdout.split("\n")) {
    const [id = "", state = "", project = "", workingDir = ""] = line.trim().split("\t");
    if (id === "" || workingDir.trim() === "") continue;
    rows.push({ id, state, project, workingDir: yield* normalizePath(workingDir.trim()) });
  }
  return rows;
});

function scratchEntryOf(scratchRoot: string | undefined, path: string): string | undefined {
  if (scratchRoot === undefined || !isSameOrInside(scratchRoot, path)) return undefined;
  const [first] = relative(scratchRoot, path).split(/[\\/]/);
  return first === undefined || first === "" ? undefined : join(scratchRoot, first);
}

const scratchEntryActivity = Effect.fnUntraced(function* (path: string) {
  if ((yield* lstatIfPresent(path))?.type === "SymbolicLink") return "symbolic link" as const;
  return yield* entryActivity(path);
});

export const planTidy = Effect.fn("planTidy")(function* (
  inputs: TidyInputs,
  host: TidyHost,
): Effect.fn.Return<TidyPlan, ProcessStopFailed, FileSystem.FileSystem> {
  const roots = yield* agentRoots(inputs);
  const notes: Array<string> = [...roots.notes];
  const kept: Array<TidyKept> = [];
  const now = host.now();
  const rows = yield* host.processes();
  if (rows === undefined) notes.push(PROCESS_LIST_UNAVAILABLE_NOTE);
  const inUse =
    rows === undefined
      ? undefined
      : yield* Effect.forEach(
          rows.flatMap((row) => (row.cwd === undefined ? [] : [row.cwd])),
          (cwd) => normalizePath(cwd),
        );
  const context: PlanContext = { home: roots.home, now, inUse, host };

  const listing = yield* listWorktreeCandidates(inputs, host);
  kept.push(...listing.kept);
  notes.push(...listing.notes);
  const inspected = yield* runBounded(
    listing.candidates.map((candidate) => inspectWorktree(candidate, context)),
    3,
  );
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
  const docker = yield* resolveDockerAccess(host);
  const runDocker = localDocker(host, docker);

  let containersUnknown: string | undefined;
  if (docker.kind === "missing") {
    notes.push(`docker unavailable: ${docker.reason}`);
  } else if (runDocker === undefined) {
    notes.push(`${notLocalMessage(docker.endpoint)}; skipped container rules`);
    containersUnknown = "docker endpoint not local";
  } else {
    const listed = yield* runDocker(["ps", "-a", "--no-trunc", "--format", DOCKER_PS_FORMAT]);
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
    for (const row of listed.code === 0 ? yield* parseContainerRows(listed.stdout) : []) {
      const key = `${row.project}\0${row.workingDir}`;
      groups.set(key, [...(groups.get(key) ?? []), row]);
    }
    for (const group of groups.values()) {
      const { project, workingDir } = group[0]!;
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
      const cwd = yield* normalizePath(row.cwd);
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
  const scratch = roots.scratchRoot;
  if (scratch !== undefined && (yield* lstatOrUndefined(scratch))?.type === "Directory") {
    for (const entry of yield* sortedEntries(scratch)) {
      const path = join(scratch, entry);
      const subject = `scratch ${path}`;
      const checked = yield* Effect.result(scratchEntryActivity(path));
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

export function isProtectedProcess(row: ProcessRow): boolean {
  const name = commandName(row.comm);
  if (
    PROTECTED_NAMES.some(
      (protectedName) => name === protectedName || name.startsWith(`${protectedName} `),
    )
  ) {
    return true;
  }
  return row.args.includes("/.omp/") || row.args.includes("/tern/");
}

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
      errorCode(nodeError(error)) === "ENOENT" ? Effect.undefined : Effect.fail(logFailed(error)),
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

const removeProjectNetworks = Effect.fnUntraced(function* (
  projects: ReadonlyArray<string>,
  runDocker: DockerRunner,
) {
  for (const project of projects) {
    const list = yield* runDocker([
      "network",
      "ls",
      "-q",
      "--filter",
      `label=com.docker.compose.project=${project}`,
    ]);
    const ids =
      list.code === 0
        ? list.stdout
            .split("\n")
            .map((id) => id.trim())
            .filter((id) => id !== "")
        : [];

    if (ids.length > 0) yield* runDocker(["network", "rm", ...ids]);
  }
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
  const outcome: ApplyOutcome = { lines: [], failures: 0, unfinished: undefined };
  yield* applyActions(plan, inputs, host, outcome).pipe(
    Effect.onExit(() => mutationRegion(logAndPrint(inputs, host, outcome))),
  );
  return outcome;
});

interface ApplyOutcome {
  readonly lines: Array<string>;
  failures: number;

  unfinished: string | undefined;
}

const logAndPrint = Effect.fnUntraced(function* (
  inputs: TidyInputs,
  host: TidyHost,
  outcome: ApplyOutcome,
) {
  if (outcome.unfinished !== undefined) outcome.lines.push(outcome.unfinished);
  outcome.unfinished = undefined;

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
          if (Result.isSuccess(sent) || errorCode(sent.failure.cause) === "ESRCH") {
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

  const touched = new Set<string>();
  for (const action of byKind("remove-worktree")) {
    const subject = actionSubject(action);
    if (action.containerIds.length > 0) {
      if (runDocker === undefined) {
        failed(subject, noDocker);
        continue;
      }
      const removed = yield* runDocker(["rm", "--force", "--volumes", ...action.containerIds]);
      if (removed.code !== 0) {
        failed(subject, `docker rm: ${firstLine(removed)}`);
        continue;
      }

      outcome.unfinished = `removed ${plural(action.containerIds.length, "container")} of worktree ${action.path}`;
      yield* removeProjectNetworks(action.projects, runDocker);
    }
    touched.add(action.repo);
    const result = yield* host.git(["-C", action.repo, "worktree", "remove", "--", action.path]);
    outcome.unfinished = undefined;
    if (result.code === 0) done("removed", subject);
    else failed(subject, firstLine(result));
  }
  for (const repo of touched) {
    const result = yield* host.git(["-C", repo, "worktree", "prune"]);
    if (result.code !== 0) failed(`worktree prune in ${repo}`, firstLine(result));
  }

  for (const action of byKind("stop-containers")) {
    if (runDocker === undefined) {
      failed(actionSubject(action), noDocker);
      continue;
    }
    const result = yield* runDocker(["stop", ...action.ids]);
    if (result.code === 0) done("stopped", actionSubject(action));
    else failed(actionSubject(action), firstLine(result));
  }

  for (const action of byKind("remove-containers")) {
    if (runDocker === undefined) {
      failed(actionSubject(action), noDocker);
      continue;
    }
    const result = yield* runDocker(["rm", "--force", "--volumes", ...action.ids]);
    if (result.code !== 0) {
      failed(actionSubject(action), firstLine(result));
      continue;
    }

    done("removed", actionSubject(action));
    yield* removeProjectNetworks(action.project === "" ? [] : [action.project], runDocker);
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
