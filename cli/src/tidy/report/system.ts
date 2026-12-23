import { join } from "node:path";

import { Effect, FileSystem, Option } from "effect";

import { errorMessage } from "../../runtime/errorText";
import { nodeError } from "../../runtime/fileText";
import { rawPlatform } from "../../runtime/os";
import { isSameOrInside } from "../../scratch/scratch";
import { localDocker, notLocalMessage } from "../docker";
import { lstatOrUndefined, normalizePath, normalizeUniquePaths, sortedEntries } from "../fs";
import { isProtectedProcess, orphanParents } from "../processes";
import {
  commandName,
  firstLine,
  HOUR_MS,
  PROCESS_LIST_UNAVAILABLE,
  shorten,
  type DockerAccess,
  type ProcessRow,
  type TidyCache,
  type TidyHost,
} from "../types";
import {
  formatAge,
  formatKb,
  FS_CONCURRENCY,
  measureTempDirectorySizes,
  mtimeMs,
  REPORT_PROCESS_AGE_MS,
  ReportSectionFailed,
  TEMP_ENTRY_COUNT,
  TEMP_ROOTS,
} from "./shared";

const DEV_PROCESS =
  /\b(node|bun|deno|npm|pnpm|yarn|npx|bunx|python[0-9.]*|php|ruby|java|cargo|vite|next|webpack|esbuild|tsc|vitest|jest|playwright|chrome|chromium|mysqld|postgres|redis-server|mongod|ssh|kubectl|cloudflared|ngrok|tail|watch)(?![-\w])/;

const DOCKER_HINTS: Readonly<Record<string, string>> = {
  "Build Cache": "docker builder prune --filter until=168h",
  Images: "docker image prune (dangling images only)",
  Containers: "docks-kit tidy --apply removes agent leftovers",
  "Local Volumes": "review named volumes; never prune them blindly",
};

export const memorySection = Effect.fnUntraced(function* (
  rows: ReadonlyArray<ProcessRow> | undefined,
  host: TidyHost,
) {
  const lines: Array<string> = [];
  if (rawPlatform() === "linux") {
    const fs = yield* FileSystem.FileSystem;
    const [meminfo, dfProbe] = yield* Effect.all(
      [
        fs.readFileString("/proc/meminfo").pipe(
          Effect.mapError((error) => {
            const cause = nodeError(error);
            return new ReportSectionFailed({
              message: errorMessage(cause),
              cause,
            });
          }),
        ),
        Effect.gen(function* () {
          const mountCandidates = ["/tmp", "/dev/shm"] as const;
          const stats = yield* Effect.forEach(mountCandidates, (path) => lstatOrUndefined(path), {
            concurrency: 2,
          });
          const mounts = mountCandidates.filter((_, index) => stats[index] !== undefined);
          if (mounts.length === 0) return { mounts, df: undefined };
          const df = yield* host.run("df", ["-kP", ...mounts]);
          return { mounts, df };
        }),
      ],
      { concurrency: "unbounded" },
    );
    const field = (name: string): number | undefined => {
      const match = new RegExp(`^${name}:\\s+(\\d+) kB`, "m").exec(meminfo);
      return match === null ? undefined : Number(match[1]);
    };
    const total = field("SwapTotal");
    const free = field("SwapFree");
    if (total !== undefined && free !== undefined) {
      lines.push(`swap: ${formatKb(total - free)} used of ${formatKb(total)}`);
    }
    const { mounts, df } = dfProbe;
    if (df !== undefined) {
      if (df.code !== 0) lines.push(`unavailable: df: ${firstLine(df)}`);
      else {
        const dfRows = df.stdout
          .split("\n")
          .slice(1)
          .filter((line) => line.trim() !== "");
        dfRows.forEach((line, index) => {
          const fields = line.trim().split(/\s+/);
          const size = Number(fields[1]);
          const used = Number(fields[2]);
          const mount = mounts[index];
          if (mount !== undefined && Number.isFinite(size) && Number.isFinite(used)) {
            lines.push(`${mount}: ${formatKb(used)} used of ${formatKb(size)} (${fields[0]})`);
          }
        });
      }
    }
  }
  if (rows === undefined) {
    lines.push(`unavailable: ${PROCESS_LIST_UNAVAILABLE}`);
    return lines;
  }
  const omp = rows.filter((row) => commandName(row.comm) === "omp");
  if (omp.length > 0) {
    const rss = omp.reduce((sum, row) => sum + row.rssKb, 0);
    lines.push(`omp processes: ${omp.length}, ${formatKb(rss)} resident`);
    lines.push("hint: close idle omp sessions");
  }
  return lines;
});

export const temporarySection = Effect.fnUntraced(function* (
  host: TidyHost,
  now: number,
  cache: TidyCache,
  tempRoots: ReadonlyArray<string> = TEMP_ROOTS,
) {
  const uid = process.getuid?.();
  const roots = [
    ...new Set(
      yield* Effect.forEach(tempRoots, (root) => normalizePath(root, cache), {
        concurrency: FS_CONCURRENCY,
      }),
    ),
  ];
  const perRootEntries = yield* Effect.forEach(
    roots,
    (root) =>
      Effect.gen(function* () {
        const names = yield* sortedEntries(root);
        const statsList = yield* Effect.forEach(
          names,
          (name) => lstatOrUndefined(join(root, name)),
          { concurrency: FS_CONCURRENCY },
        );
        const entries: Array<{
          readonly path: string;
          readonly ageMs: number;
          readonly directory: boolean;
          readonly kb: number;
        }> = [];
        names.forEach((name, index) => {
          const stats = statsList[index];
          if (stats === undefined) return;
          const owner = Option.getOrUndefined(stats.uid);
          if (uid !== undefined && owner !== uid) return;
          const mtime = mtimeMs(stats);
          if (mtime === undefined) return;
          const blocks = Option.getOrElse(stats.blocks, () => 0n);
          entries.push({
            path: join(root, name),
            ageMs: now - mtime,
            directory: stats.type === "Directory",
            kb: Math.ceil((Number(blocks) * 512) / 1024),
          });
        });
        return entries;
      }),
    { concurrency: FS_CONCURRENCY },
  );

  const entries = perRootEntries.flat();
  const directoryGroups = perRootEntries
    .map((group) => group.filter((entry) => entry.directory).map((entry) => entry.path))
    .filter((group) => group.length > 0);
  const directorySizes =
    directoryGroups.length === 0
      ? new Map<string, number>()
      : yield* measureTempDirectorySizes(directoryGroups, host);

  const measured = [
    ...entries.filter((entry) => !entry.directory),
    ...entries.flatMap((entry) => {
      if (!entry.directory) return [];
      const kb = directorySizes.get(entry.path);
      return kb === undefined ? [] : [{ ...entry, kb }];
    }),
  ];
  const largest = measured.sort((a, b) => b.kb - a.kb).slice(0, TEMP_ENTRY_COUNT);
  if (largest.length === 0) return [];
  return [
    ...largest.map(
      (entry) => `${formatKb(entry.kb)}  ${formatAge(entry.ageMs)} old  ${entry.path}`,
    ),
    "hint: docks-kit scratch remove <path> removes an entry that an agent created",
  ];
});

const listeningPorts = Effect.fnUntraced(function* (host: TidyHost) {
  const ports = new Map<number, Set<string>>();
  const result = yield* host.run("ss", ["-ltnpH"]);
  if (result.code !== 0) return ports;
  for (const line of result.stdout.split("\n")) {
    const local = line.trim().split(/\s+/)[3];
    const port = local?.slice(local.lastIndexOf(":") + 1);
    if (port === undefined || port === "") continue;
    for (const match of line.matchAll(/pid=(\d+)/g)) {
      const pid = Number(match[1]);
      ports.set(pid, (ports.get(pid) ?? new Set()).add(port));
    }
  }
  return ports;
});

export const processSection = Effect.fnUntraced(function* (
  rows: ReadonlyArray<ProcessRow> | undefined,
  territory: ReadonlyArray<string>,
  host: TidyHost,
  cache: TidyCache,
) {
  if (rows === undefined) return [`unavailable: ${PROCESS_LIST_UNAVAILABLE}`];
  const parents = orphanParents(rows);
  const candidates: Array<{ readonly row: ProcessRow; readonly devOrphan: boolean }> = [];
  const cwdsToNormalize: Array<string> = [];
  for (const row of rows) {
    if (row.ageMs < REPORT_PROCESS_AGE_MS || isProtectedProcess(row)) continue;
    const names = row.args
      .split(/\s+/)
      .map((word) => word.slice(word.lastIndexOf("/") + 1))
      .join(" ");
    const devOrphan = parents.has(row.ppid) && DEV_PROCESS.test(names);
    if (devOrphan) {
      candidates.push({ row, devOrphan: true });
      continue;
    }
    if (row.cwd === undefined) continue;
    candidates.push({ row, devOrphan: false });
    cwdsToNormalize.push(row.cwd);
  }
  if (cwdsToNormalize.length > 0) {
    yield* normalizeUniquePaths(cwdsToNormalize, cache);
  }
  const selected: Array<ProcessRow> = [];
  for (const { row, devOrphan } of candidates) {
    if (devOrphan) {
      selected.push(row);
      continue;
    }
    if (row.cwd === undefined) continue;
    const cwd = yield* normalizePath(row.cwd, cache);
    if (territory.some((root) => isSameOrInside(root, cwd))) selected.push(row);
  }
  if (selected.length === 0) return [];
  const ports =
    rawPlatform() === "linux" ? yield* listeningPorts(host) : new Map<number, Set<string>>();
  return [
    ...selected.map((row) => {
      const listening = [...(ports.get(row.pid) ?? [])];
      const suffix = listening.length === 0 ? "" : ` ports ${listening.join(",")}`;
      return `${row.pid} ${Math.floor(row.ageMs / HOUR_MS)} h ${formatKb(row.rssKb)} ${row.cwd ?? "?"} ${shorten(row.args, 100)}${suffix}`;
    }),
    "hint: kill <pid> after you confirm that nothing uses it",
  ];
});

export const dockerSection = Effect.fnUntraced(function* (host: TidyHost, docker: DockerAccess) {
  if (docker.kind === "missing") {
    return yield* new ReportSectionFailed({ message: "docker is not on PATH" });
  }
  const runDocker = localDocker(host, docker);
  if (runDocker === undefined) {
    return yield* new ReportSectionFailed({ message: notLocalMessage(docker.endpoint) });
  }
  const result = yield* runDocker([
    "system",
    "df",
    "--format",
    "{{.Type}}\\t{{.Size}}\\t{{.Reclaimable}}",
  ]);
  if (result.code !== 0) {
    return yield* new ReportSectionFailed({ message: `docker system df: ${firstLine(result)}` });
  }
  return result.stdout
    .split("\n")
    .filter((line) => line.trim() !== "")
    .flatMap((line) => {
      const [type = "", size = "", reclaimable = ""] = line.trim().split("\t");
      const hint = DOCKER_HINTS[type];
      return [
        `${type}: ${size}, reclaimable ${reclaimable}`,
        ...(hint === undefined ? [] : [`hint: ${hint}`]),
      ];
    });
});
