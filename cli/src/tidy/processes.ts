import { Effect, FileSystem } from "effect";

import { errnoCode } from "../engine-native/errorText";
import {
  HostProcess,
  refusalAsResult,
  type ProcessResult,
  type ProcessStopFailed,
} from "../engine-native/exec";
import { nodeError } from "../engine-native/fileText";
import { rawPlatform } from "../engine-native/os";
import { processExited } from "../engine-native/processes";
import {
  commandName,
  CWD_READ_CONCURRENCY,
  type CwdProbe,
  type ListedProcess,
  type ProcessRow,
  type TidyHost,
  type ToolCall,
} from "./types";

const PROTECTED_NAMES = ["omp", "tern", "docks-kit"] as const;

const UNREADABLE_CWD_NAMES: ReadonlyArray<string> = [
  "systemd",
  "(sd-pam)",
  "ssh-agent",
  "gpg-agent",
];

function isMissingCommand(result: ProcessResult): boolean {
  const error = result.error;
  if (error === undefined) return false;
  return errnoCode(error) === "ENOENT" || error.message.startsWith("command not found on PATH");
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
    const ageMs = parseAge(match[3]);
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
    names.set(Number(match[1]), match[2].trim());
  }
  return names.size === 0 ? undefined : names;
}

function parseElapsed(text: string): number | undefined {
  const match = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/.exec(text);
  if (match === null) return undefined;
  const [d, h, m, s] = [match[1], match[2], match[3], match[4]].map((part) =>
    part === undefined ? 0 : Number(part),
  );
  return (((d * 24 + h) * 60 + m) * 60 + s) * 1000;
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

export const resolveProcessCwds = Effect.fnUntraced(function* <E, R>(
  rows: ReadonlyArray<ListedProcess>,
  readCwd: (pid: number) => Effect.Effect<CwdProbe, E, R>,
): Effect.fn.Return<ReadonlyArray<ProcessRow> | undefined, E, R> {
  const probes = yield* Effect.forEach(rows, (row) => Effect.exit(readCwd(row.pid)), {
    concurrency: CWD_READ_CONCURRENCY,
  });
  const resolved: Array<ProcessRow> = [];
  for (const [index, row] of rows.entries()) {
    const probe = yield* probes[index];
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
      const code = errnoCode(nodeError(error));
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
