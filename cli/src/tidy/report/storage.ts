import { join } from "node:path";

import { Effect, Option } from "effect";

import { runBounded } from "../../engine-native/boundedPool";
import { readTextKeepingBom } from "../../engine-native/fileText";
import { parseJson } from "../../engine-native/jq";
import { rawPlatform } from "../../engine-native/os";
import { isSameOrInside } from "../../engine-native/scratch";
import { lstatOrUndefined, sortedEntries } from "../fs";
import {
  defaultBranchRef,
  listWorktreeCandidates,
  mainRepository,
  repositoryWorktrees,
  shortRef,
  worktreeRepository,
} from "../git";
import type { TidyCache, TidyHost, TidyInputs } from "../types";
import {
  formatKb,
  FS_CONCURRENCY,
  mtimeMs,
  RECENT_MS,
  recentNames,
  sizeKb,
  sizeLines,
} from "./shared";

export const CACHES: ReadonlyArray<{ readonly path: string; readonly hint?: string }> = [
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

export const HISTORIES: ReadonlyArray<{ readonly path: string; readonly hint?: string }> = [
  { path: ".omp/agent/sessions", hint: "omp gc --apply" },
  { path: ".claude/projects" },
  { path: ".codex/sessions" },
];

export const trashSection = Effect.fnUntraced(function* (home: string, host: TidyHost) {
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

export const gitSection = Effect.fnUntraced(function* (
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
    if (worktreesResult !== undefined && mergedResult !== undefined) {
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

const CRON_SETTING = /^(?:"[^"=]+"|'[^'=]+'|[^\s=]+)\s*=/u;

export const scheduledSection = Effect.fnUntraced(function* (
  home: string,
  host: TidyHost,
  now: number,
) {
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

export const globalSection = Effect.fnUntraced(function* (
  home: string,
  host: TidyHost,
  now: number,
) {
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
