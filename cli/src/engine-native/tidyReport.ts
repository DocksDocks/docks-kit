import { join } from "node:path";

import { Cause, Effect, FileSystem, Option, Schema } from "effect";

import { errorMessage } from "./errorText";
import { nodeError, readTextKeepingBom } from "./fileText";
import { parseJson } from "./jq";
import { rawPlatform } from "./os";
import { isSameOrInside } from "./scratch";
import { runBounded } from "./boundedPool";
import {
  agentRoots,
  causeMessage,
  commandName,
  createTidyCache,
  DAY_MS,
  defaultBranchRef,
  firstLine,
  HOUR_MS,
  listWorktreeCandidates,
  isProtectedProcess,
  lstatOrUndefined,
  localDocker,
  mainRepository,
  normalizePath,
  normalizeUniquePaths,
  notLocalMessage,
  orphanParents,
  PROCESS_LIST_UNAVAILABLE,
  repositoryWorktrees,
  shorten,
  shortRef,
  sortedEntries,
  worktreeRepository,
  type DockerAccess,
  type ProcessRow,
  type TidyCache,
  type TidyFailure,
  type TidyHost,
  type TidyInputs,
} from "./tidy";

export interface TidyReportSection {
  readonly title: string;
  readonly lines: ReadonlyArray<string>;
}

class ReportSectionFailed extends Schema.TaggedError<
  ReportSectionFailed,
  { readonly brand: unique symbol }
>()("ReportSectionFailed", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

type SectionLines = Effect.Effect<
  ReadonlyArray<string>,
  TidyFailure | ReportSectionFailed,
  FileSystem.FileSystem
>;

const REPORT_PROCESS_AGE_MS = 12 * HOUR_MS;
const RECENT_MS = 30 * DAY_MS;
const TEMP_ENTRY_COUNT = 5;
const TEMP_ROOTS = ["/tmp", "/var/tmp"] as const;
const FS_CONCURRENCY = 16;
const DU_BATCH_SIZE = 48;

const DEV_PROCESS =
  /\b(node|bun|deno|npm|pnpm|yarn|npx|bunx|python[0-9.]*|php|ruby|java|cargo|vite|next|webpack|esbuild|tsc|vitest|jest|playwright|chrome|chromium|mysqld|postgres|redis-server|mongod|ssh|kubectl|cloudflared|ngrok|tail|watch)(?![-\w])/;

const DOCKER_HINTS: Readonly<Record<string, string>> = {
  "Build Cache": "docker builder prune --filter until=168h",
  Images: "docker image prune (dangling images only)",
  Containers: "docks-kit tidy --apply removes agent leftovers",
  "Local Volumes": "review named volumes; never prune them blindly",
};

const CACHES: ReadonlyArray<{ readonly path: string; readonly hint?: string }> = [
  { path: ".npm", hint: "npm cache verify" },
  { path: ".bun/install/cache", hint: "bun pm cache rm" },
  { path: ".cache/pnpm", hint: "pnpm store prune" },
  { path: ".local/share/pnpm/store", hint: "pnpm store prune" },
  { path: "/tmp/.pnpm-store", hint: "pnpm store prune" },
  { path: ".cache/uv", hint: "uv cache prune" },
  { path: ".cache/pip", hint: "pip cache purge" },
  { path: ".cache/composer", hint: "composer clear-cache" },
  { path: ".cache/go-build", hint: "go clean -cache" },
  { path: ".cache/ms-playwright" },
  { path: ".cache/puppeteer" },
  { path: ".cache/huggingface" },
];

const HISTORIES: ReadonlyArray<{ readonly path: string; readonly hint?: string }> = [
  { path: ".omp/agent/sessions", hint: "omp gc --apply" },
  { path: ".claude/projects" },
  { path: ".codex/sessions" },
];

function formatKb(kb: number): string {
  return kb >= 1024 * 1024 ? `${(kb / 1024 / 1024).toFixed(1)} GB` : `${(kb / 1024).toFixed(1)} MB`;
}

function formatAge(ms: number): string {
  return ms < 2 * DAY_MS ? `${Math.floor(ms / HOUR_MS)} h` : `${Math.floor(ms / DAY_MS)} d`;
}

function mtimeMs(info: { readonly mtime: Option.Option<Date> }): number | undefined {
  return Option.getOrUndefined(Option.map(info.mtime, (mtime) => mtime.getTime()));
}

const sizeKb = Effect.fnUntraced(function* (path: string, host: TidyHost) {
  const result = yield* host.run("du", ["-sk", path]);
  const kb = Number.parseInt(result.stdout.trim().split(/\s+/)[0] ?? "", 10);
  if (Number.isFinite(kb)) return kb;
  return yield* new ReportSectionFailed({
    message: result.missing ? "du is not on PATH" : `du ${path}: ${firstLine(result)}`,
  });
});

const optionalTempSizeKb = Effect.fnUntraced(function* (path: string, host: TidyHost) {
  const result = yield* host.run("du", ["-sk", "--", path]);
  if (result.missing) {
    return yield* new ReportSectionFailed({ message: "du is not on PATH" });
  }
  const kb = Number.parseInt(result.stdout.trim().split(/\s+/)[0] ?? "", 10);
  if (Number.isFinite(kb)) return kb;
  if ((yield* lstatOrUndefined(path)) === undefined) return undefined;
  return yield* new ReportSectionFailed({ message: `du ${path}: ${firstLine(result)}` });
});

function parseDuBatchOutput(stdout: string): Map<string, number> {
  const sizes = new Map<string, number>();
  for (const line of stdout.split(/\r?\n/)) {
    if (line === "") continue;
    const tab = line.indexOf("\t");
    if (tab <= 0) continue;
    const kb = Number.parseInt(line.slice(0, tab).trim(), 10);
    if (!Number.isFinite(kb)) continue;
    sizes.set(line.slice(tab + 1), kb);
  }
  return sizes;
}

export const measureTempDirectorySizes = Effect.fnUntraced(function* (
  groups: ReadonlyArray<ReadonlyArray<string>>,
  host: TidyHost,
): Effect.fn.Return<Map<string, number>, TidyFailure | ReportSectionFailed, FileSystem.FileSystem> {
  const chunks: Array<ReadonlyArray<string>> = [];
  const singles: Array<string> = [];
  for (const group of groups) {
    const batchable: Array<string> = [];
    for (const path of group) {
      if (path.includes("\n") || path.includes("\r")) singles.push(path);
      else batchable.push(path);
    }
    for (let index = 0; index < batchable.length; index += DU_BATCH_SIZE) {
      chunks.push(batchable.slice(index, index + DU_BATCH_SIZE));
    }
  }

  const measureChunk = Effect.fnUntraced(function* (chunk: ReadonlyArray<string>) {
    const result = yield* host.run("du", ["-sk", "--", ...chunk]);
    if (result.missing) {
      return yield* new ReportSectionFailed({ message: "du is not on PATH" });
    }
    const parsed = parseDuBatchOutput(result.stdout);
    const out = new Map<string, number>();
    const missing: Array<string> = [];
    for (const path of chunk) {
      const kb = parsed.get(path);
      if (kb !== undefined) out.set(path, kb);
      else missing.push(path);
    }
    if (missing.length > 0) {
      const fallbackSizes = yield* runBounded(
        missing.map((path) =>
          Effect.gen(function* () {
            if ((yield* lstatOrUndefined(path)) === undefined) return undefined;
            return yield* optionalTempSizeKb(path, host);
          }),
        ),
        3,
      );
      missing.forEach((path, index) => {
        const kb = fallbackSizes[index];
        if (kb !== undefined) out.set(path, kb);
      });
    }
    return out;
  });

  const [chunkMaps, singleSizes] = yield* Effect.all(
    [
      runBounded(
        chunks.map((chunk) => measureChunk(chunk)),
        3,
      ),
      runBounded(
        singles.map((path) => optionalTempSizeKb(path, host)),
        3,
      ),
    ],
    { concurrency: "unbounded" },
  );

  const combined = new Map<string, number>();
  for (const map of chunkMaps) {
    for (const [path, kb] of map) combined.set(path, kb);
  }
  singles.forEach((path, index) => {
    const kb = singleSizes[index];
    if (kb !== undefined) combined.set(path, kb);
  });
  return combined;
});

const sizeLines = Effect.fnUntraced(function* (
  entries: ReadonlyArray<{ readonly path: string; readonly hint?: string }>,
  home: string,
  host: TidyHost,
) {
  const resolved = entries.map((entry) => ({
    ...entry,
    path: entry.path.startsWith("/") ? entry.path : join(home, entry.path),
  }));
  const stats = yield* Effect.forEach(resolved, (entry) => lstatOrUndefined(entry.path), {
    concurrency: FS_CONCURRENCY,
  });
  const present = resolved.filter((_, index) => stats[index]?.type === "Directory");
  const sizes = yield* runBounded(
    present.map((entry) => sizeKb(entry.path, host)),
    3,
  );
  const hints = [
    ...new Set(present.flatMap((entry) => (entry.hint === undefined ? [] : [entry.hint]))),
  ];
  return [
    ...present.map((entry, index) => `${formatKb(sizes[index])}  ${entry.path}`),
    ...hints.map((hint) => `hint: ${hint}`),
  ];
});

const memorySection = Effect.fnUntraced(function* (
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

const temporarySection = Effect.fnUntraced(function* (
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

const processSection = Effect.fnUntraced(function* (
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

const dockerSection = Effect.fnUntraced(function* (host: TidyHost, docker: DockerAccess) {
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

const trashSection = Effect.fnUntraced(function* (home: string, host: TidyHost) {
  if (rawPlatform() === "darwin") return yield* sizeLines([{ path: ".Trash" }], home, host);
  const files = join(home, ".local", "share", "Trash", "files");
  if ((yield* lstatOrUndefined(files))?.type !== "Directory") return [];
  const info = join(home, ".local", "share", "Trash", "info");
  const [kb, oldest, setting] = yield* Effect.all(
    [
      sizeKb(files, host),
      Effect.gen(function* () {
        const infoNames = (yield* sortedEntries(info)).filter((name) =>
          name.endsWith(".trashinfo"),
        );
        const texts = yield* Effect.forEach(
          infoNames,
          (name) => readTextKeepingBom(join(info, name)).pipe(Effect.option),
          { concurrency: FS_CONCURRENCY },
        );
        let earliest: string | undefined;
        for (const text of texts) {
          if (Option.isNone(text)) continue;
          const date = /^DeletionDate=(.+)$/m.exec(text.value)?.[1]?.trim();
          if (date !== undefined && (earliest === undefined || date < earliest)) earliest = date;
        }
        return earliest;
      }),
      host.run("gsettings", ["get", "org.gnome.desktop.privacy", "remove-old-trash-files"]),
    ],
    { concurrency: "unbounded" },
  );
  const lines = [`${formatKb(kb)}  ${files}`];
  if (oldest !== undefined) lines.push(`oldest item deleted ${oldest}`);
  if (setting.code === 0 && setting.stdout.trim() === "false") {
    lines.push("hint: gsettings set org.gnome.desktop.privacy remove-old-trash-files true");
  }
  return lines;
});

const gitSection = Effect.fnUntraced(function* (
  inputs: TidyInputs,
  worktreeRoot: string | undefined,
  host: TidyHost,
  cache: TidyCache,
) {
  const repos = new Set<string>();
  if (inputs.repo !== undefined) {
    const repo = yield* mainRepository(inputs.repo, host, cache);
    if (repo !== undefined) repos.add(repo);
  } else {
    const listing = yield* listWorktreeCandidates(inputs, host, cache);
    const withAdmin = listing.candidates.filter(
      (candidate): candidate is { readonly path: string; readonly admin: string } =>
        candidate.admin !== undefined,
    );
    const resolved = yield* runBounded(
      withAdmin.map((candidate) =>
        worktreeRepository(candidate.path, candidate.admin, host, cache),
      ),
      3,
    );
    for (const repo of resolved) {
      if (repo !== undefined) repos.add(repo);
    }
  }
  const sortedRepos = [...repos].sort();
  const inspectRepo = Effect.fnUntraced(function* (repo: string) {
    const [worktreesResult, mergedResult, stash] = yield* Effect.all(
      [
        repositoryWorktrees(repo, host, cache),
        defaultBranchRef(repo, host, cache).pipe(
          Effect.flatMap((ref) =>
            ref === undefined
              ? Effect.undefined
              : host
                  .git(["-C", repo, "branch", "--merged", ref, "--format=%(refname)"])
                  .pipe(Effect.map((merged) => ({ ref, merged }))),
          ),
        ),
        host.git(["-C", repo, "stash", "list"]),
      ],
      { concurrency: "unbounded" },
    );
    const lines: Array<string> = [];
    const worktrees = worktreesResult ?? [];
    if (mergedResult !== undefined) {
      const { ref, merged } = mergedResult;
      const defaultBranch = ref.replace(/^refs\/remotes\/[^/]+\//, "refs/heads/");
      const checkedOut = new Set(
        worktrees.flatMap((entry) => (entry.branch === undefined ? [] : [entry.branch])),
      );
      const branches = merged.stdout
        .split(/\r?\n/u)
        .filter(
          (branch) =>
            branch.startsWith("refs/heads/") && branch !== defaultBranch && !checkedOut.has(branch),
        )
        .map(shortRef);
      if (merged.code === 0 && branches.length > 0) {
        lines.push(
          `${repo}: local branches merged into ${shortRef(ref)} (${branches.length}): ${branches.join(", ")}`,
        );
        lines.push("hint: git branch -d <branch>");
      }
    }
    const stashes = stash.stdout.split("\n").filter((line) => line.trim() !== "").length;
    if (stash.code === 0 && stashes > 0) lines.push(`${repo}: stash entries: ${stashes}`);
    const outside = worktrees
      .slice(1)
      .filter(
        (entry) => worktreeRoot === undefined || !isSameOrInside(worktreeRoot, entry.path),
      ).length;
    if (outside > 0) {
      lines.push(
        `${repo}: linked worktrees outside ${worktreeRoot ?? "the agent worktree root"}: ${outside}`,
      );
      lines.push(`hint: docks-kit tidy --repo ${repo}`);
    }
    return lines;
  });
  const perRepo = yield* runBounded(
    sortedRepos.map((repo) => inspectRepo(repo)),
    3,
  );
  return perRepo.flat();
});

const recentNames = Effect.fnUntraced(function* (
  directory: string,
  now: number,
  keep: (name: string) => boolean,
) {
  const candidates = (yield* sortedEntries(directory)).filter(keep);
  const statsList = yield* Effect.forEach(
    candidates,
    (name) => lstatOrUndefined(join(directory, name)),
    { concurrency: FS_CONCURRENCY },
  );
  const names: Array<string> = [];
  candidates.forEach((name, index) => {
    const stats = statsList[index];
    const mtime = stats === undefined ? undefined : mtimeMs(stats);
    if (mtime !== undefined && now - mtime <= RECENT_MS) names.push(name);
  });
  return names;
});

const CRON_SETTING = /^(?:"[^"=]+"|'[^'=]+'|[^\s=]+)\s*=/u;

const scheduledSection = Effect.fnUntraced(function* (home: string, host: TidyHost, now: number) {
  const [crontab, units] = yield* Effect.all(
    [
      host.run("crontab", ["-l"]),
      rawPlatform() === "darwin"
        ? recentNames(join(home, "Library", "LaunchAgents"), now, (name) => name.endsWith(".plist"))
        : recentNames(join(home, ".config", "systemd", "user"), now, (name) =>
            /\.(service|timer|path)$/.test(name),
          ),
    ],
    { concurrency: "unbounded" },
  );
  const lines: Array<string> = [];
  if (crontab.code === 0) {
    const entries = crontab.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "" && !line.startsWith("#") && !CRON_SETTING.test(line)).length;
    if (entries > 0) lines.push(`crontab: ${entries} entries`);
  }
  if (units.length > 0) {
    const label = rawPlatform() === "darwin" ? "launch agents" : "systemd user units";
    lines.push(`${label} changed in the last 30 days: ${units.join(", ")}`);
  }
  return lines;
});

const bunGlobalPackages = Effect.fnUntraced(function* (home: string) {
  const text = yield* readTextKeepingBom(
    join(home, ".bun", "install", "global", "package.json"),
  ).pipe(Effect.option);
  const manifest = Option.isNone(text) ? undefined : parseJson(text.value);
  const dependencies =
    typeof manifest === "object" && manifest !== null && "dependencies" in manifest
      ? manifest["dependencies"]
      : undefined;
  return typeof dependencies === "object" && dependencies !== null
    ? Object.keys(dependencies).sort()
    : [];
});

const globalSection = Effect.fnUntraced(function* (home: string, host: TidyHost, now: number) {
  const keep = (name: string): boolean => name !== ".bin" && name !== ".cache";
  const bunModules = join(home, ".bun", "install", "global", "node_modules");
  const [bun, npm] = yield* Effect.all(
    [
      Effect.gen(function* () {
        const packages = yield* bunGlobalPackages(home);
        const statsList = yield* Effect.forEach(
          packages,
          (name) => lstatOrUndefined(join(bunModules, name)),
          { concurrency: FS_CONCURRENCY },
        );
        const recent: Array<string> = [];
        packages.forEach((name, index) => {
          const stats = statsList[index];
          const mtime = stats === undefined ? undefined : mtimeMs(stats);
          if (mtime !== undefined && now - mtime <= RECENT_MS) recent.push(name);
        });
        return recent;
      }),
      Effect.gen(function* () {
        const npmRoot = yield* host.run("npm", ["root", "-g"]);
        const root = npmRoot.code === 0 ? npmRoot.stdout.trim() : "";
        return root === "" ? [] : yield* recentNames(root, now, keep);
      }),
    ],
    { concurrency: "unbounded" },
  );
  const lines: Array<string> = [];
  if (bun.length > 0)
    lines.push(`bun global installs changed in the last 30 days: ${bun.join(", ")}`);
  if (npm.length > 0)
    lines.push(`npm global installs changed in the last 30 days: ${npm.join(", ")}`);
  return lines;
});

function section(
  title: string,
  build: SectionLines,
): Effect.Effect<TidyReportSection | undefined, never, FileSystem.FileSystem> {
  return build.pipe(
    Effect.map((lines) => (lines.length === 0 ? undefined : { title, lines })),
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.succeed({ title, lines: [`unavailable: ${causeMessage(cause)}`] }),
    ),
  );
}

export const buildTidyReport = Effect.fn("buildTidyReport")(function* (
  inputs: TidyInputs,
  host: TidyHost,
  docker: DockerAccess,
  sharedCache?: TidyCache,
): Effect.fn.Return<ReadonlyArray<TidyReportSection>, never, FileSystem.FileSystem> {
  if (rawPlatform() === "win32") {
    return [{ title: "Report", lines: ["docks-kit tidy --report supports Linux and macOS"] }];
  }
  const cache = sharedCache ?? createTidyCache();
  const now = host.now();
  const [roots, rows, normalizedTempRoots] = yield* Effect.all(
    [
      agentRoots(inputs, cache),
      host
        .processes()
        .pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.undefined,
          ),
        ),
      Effect.forEach(TEMP_ROOTS, (root) => normalizePath(root, cache), {
        concurrency: FS_CONCURRENCY,
      }),
    ],
    { concurrency: "unbounded" },
  );
  const home = roots.home;

  const territory: Array<string> = [];
  for (const root of [roots.worktreeRoot, roots.scratchRoot]) {
    if (root !== undefined) territory.push(root);
  }
  TEMP_ROOTS.forEach((root, index) => {
    territory.push(root, normalizedTempRoots[index]);
  });
  const sections = yield* Effect.all(
    [
      section("Memory", memorySection(rows, host)),
      section("Temporary directories", temporarySection(host, now, cache)),
      section("Processes", processSection(rows, territory, host, cache)),
      section("Docker", dockerSection(host, docker)),
      section("Package and tool caches", sizeLines(CACHES, home, host)),
      section("Trash", trashSection(home, host)),
      section("Git", gitSection(inputs, roots.worktreeRoot, host, cache)),
      section("Agent histories", sizeLines(HISTORIES, home, host)),
      section("Scheduled jobs and services", scheduledSection(home, host, now)),
      section("Global installs", globalSection(home, host, now)),
    ],
    { concurrency: "unbounded" },
  );
  return sections.filter((entry): entry is TidyReportSection => entry !== undefined);
});
