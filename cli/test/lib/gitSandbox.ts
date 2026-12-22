import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { gitEnv, git as runGit, isGitVariable } from "./gitFixture";
import { temporaryDir } from "./goldenResources";

const HOUR_MS = 3_600_000;

const emptyRepoTemplates = new Map<string, string>();
const bareRepoTemplates = new Map<string, string>();

function populateAtomicTemplate(setup: (dir: string) => void): string {
  const container = temporaryDir("golden-fixture-");
  const staging = join(container, "staging");
  const published = join(container, "template");
  mkdirSync(staging);
  try {
    setup(staging);
    renameSync(staging, published);
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
  return published;
}

export function copyEmptyGitRepo(
  dest: string,
  options?: {
    readonly initialBranch?: string;
    readonly config?: Readonly<Record<string, string>>;
  },
): void {
  const key = JSON.stringify({
    initialBranch: options?.initialBranch ?? "",
    config: options?.config ?? {},
  });
  let template = emptyRepoTemplates.get(key);
  if (template === undefined) {
    template = populateAtomicTemplate((dir) => {
      const env = gitEnv();
      const args = [
        "init",
        "-q",
        ...(options?.initialBranch === undefined
          ? []
          : [`--initial-branch=${options.initialBranch}`]),
      ];
      runGit(dir, args, env);
      for (const [name, value] of Object.entries(options?.config ?? {})) {
        runGit(dir, ["config", name, value], env);
      }
    });
    emptyRepoTemplates.set(key, template);
  }
  cpSync(template, dest, { recursive: true });
}

export function copyBareGitRepo(dest: string, initialBranch = "main"): void {
  let template = bareRepoTemplates.get(initialBranch);
  if (template === undefined) {
    template = populateAtomicTemplate((dir) => {
      runGit(dir, ["init", "-q", "--bare", `--initial-branch=${initialBranch}`], gitEnv());
    });
    bareRepoTemplates.set(initialBranch, template);
  }
  cpSync(template, dest, { recursive: true });
}

export function createCachedGitTemplate(
  setup: (dir: string, git: (cwd: string, ...args: ReadonlyArray<string>) => string) => void,
): (dest: string) => void {
  let template: string | undefined;
  return (dest: string): void => {
    if (template === undefined) {
      const env = gitEnv();
      template = populateAtomicTemplate((dir) => {
        setup(dir, (cwd, ...args) => runGit(cwd, args, env));
      });
    }
    cpSync(template, dest, { recursive: true });
  };
}

export interface MinimalGitSandbox {
  readonly base: string;
  readonly git: (cwd: string, ...args: ReadonlyArray<string>) => string;
  readonly dispose: () => void;
}

export function createMinimalGitSandbox(prefix = "git-sandbox-"): MinimalGitSandbox {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  const saved = Object.entries(process.env).flatMap(([key, value]) =>
    isGitVariable(key) && value !== undefined ? [[key, value] as const] : [],
  );
  const globalConfig = join(base, "gitconfig");
  writeFileSync(globalConfig, "");
  removeGitVariables();
  process.env["GIT_CONFIG_GLOBAL"] = globalConfig;
  process.env["GIT_CONFIG_NOSYSTEM"] = "1";

  const git = (cwd: string, ...args: ReadonlyArray<string>): string =>
    runGit(
      cwd,
      args,
      gitEnv(Object.fromEntries(Object.entries(process.env).filter(([key]) => isGitVariable(key)))),
    );

  return {
    base,
    git,
    dispose: () => {
      removeGitVariables();
      for (const [key, value] of saved) process.env[key] = value;
      rmSync(base, { recursive: true, force: true });
    },
  };
}

function removeGitVariables(): void {
  for (const key of Object.keys(process.env)) if (isGitVariable(key)) delete process.env[key];
}

interface SandboxWorktrees {
  /** `-b merged`, one commit merged into `origin/main`; clean; idle 48 h. */
  readonly merged: string;
  /** `-b wip`, one unpushed commit; idle 48 h. */
  readonly wip: string;
  /** `-b dirty` plus an untracked file; idle 48 h. */
  readonly dirty: string;
  /** Detached at `main`; fresh admin files. */
  readonly recent: string;
  /** Detached at `main`; idle 48 h. */
  readonly busy: string;
}

export interface GitSandbox {
  readonly base: string;
  readonly home: string;
  readonly remote: string;
  readonly main: string;
  readonly worktreeRoot: string;
  readonly scratchRoot: string;
  readonly worktrees: SandboxWorktrees;
  /** A path under the worktree root that does not exist. */
  readonly gone: string;
  /** A merged local branch that no worktree checks out. */
  readonly doneBranch: string;
  readonly git: (cwd: string, ...args: ReadonlyArray<string>) => string;
  /** Restore the git variables and delete the sandbox. */
  readonly dispose: () => void;
}

/** The admin directory that `<worktree>/.git` names. */
function adminDirectory(worktree: string): string {
  const text = readFileSync(join(worktree, ".git"), "utf8");
  return resolve(worktree, text.slice("gitdir: ".length).trim());
}

/** Set the mtime of the admin files of `worktree` to `ageMs` ago. */
export function ageAdminFiles(worktree: string, ageMs: number): void {
  const admin = adminDirectory(worktree);
  const time = new Date(Date.now() - ageMs);
  for (const file of ["HEAD", "index", join("logs", "HEAD")]) {
    const path = join(admin, file);
    if (existsSync(path)) utimesSync(path, time, time);
  }
}

/**
 * A bare `remote.git`, a clone `main` with `origin/main`, and five linked
 * worktrees under `<base>/worktrees/repo/`. Git reads only an empty global
 * config file and no system config while the sandbox lives.
 */
export function createGitSandbox(): GitSandbox {
  // The native real path also expands a Windows 8.3 short name (`RUNNER~1`),
  // so sandbox paths equal the long paths that git prints on every host.
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "tidy-")));
  const saved = Object.entries(process.env).flatMap(([key, value]) =>
    isGitVariable(key) && value !== undefined ? [[key, value] as const] : [],
  );
  const globalConfig = join(base, "gitconfig");
  writeFileSync(globalConfig, "");
  removeGitVariables();
  process.env["GIT_CONFIG_GLOBAL"] = globalConfig;
  process.env["GIT_CONFIG_NOSYSTEM"] = "1";

  const git = (cwd: string, ...args: ReadonlyArray<string>): string =>
    runGit(
      cwd,
      args,
      gitEnv(Object.fromEntries(Object.entries(process.env).filter(([key]) => isGitVariable(key)))),
    );
  const commit = (cwd: string, file: string, message: string): void => {
    writeFileSync(join(cwd, file), `${message}\n`);
    git(cwd, "add", "--", file);
    git(cwd, "commit", "-q", "-m", message);
  };

  const home = join(base, "home");
  const scratchRoot = join(base, "scratch");
  const worktreeRoot = join(base, "worktrees");
  const repoRoot = join(worktreeRoot, "repo");
  for (const directory of [home, scratchRoot, repoRoot]) mkdirSync(directory, { recursive: true });
  // Like `createScratchDir`: `removeTemporaryPath` refuses an entry below a root
  // that group or others can write, and the umask of the test run decides the
  // mode of a new directory.
  chmodSync(scratchRoot, 0o700);

  const remote = join(base, "remote.git");
  const main = join(base, "main");
  copyBareGitRepo(remote, "main");
  copyEmptyGitRepo(main, { initialBranch: "main" });
  commit(main, "README", "init");
  git(main, "remote", "add", "origin", remote);
  git(main, "push", "-q", "origin", "main");

  const worktrees: SandboxWorktrees = {
    merged: join(repoRoot, "merged"),
    wip: join(repoRoot, "wip"),
    dirty: join(repoRoot, "dirty"),
    recent: join(repoRoot, "recent"),
    busy: join(repoRoot, "busy"),
  };
  git(main, "worktree", "add", "-q", "-b", "merged", worktrees.merged, "main");
  commit(worktrees.merged, "merged.txt", "merged work");
  git(main, "merge", "-q", "--ff-only", "merged");
  git(main, "push", "-q", "origin", "main");
  const doneBranch = "done";
  git(main, "branch", doneBranch);

  git(main, "worktree", "add", "-q", "-b", "wip", worktrees.wip, "main");
  commit(worktrees.wip, "wip.txt", "unpushed work");
  git(main, "worktree", "add", "-q", "-b", "dirty", worktrees.dirty, "main");
  writeFileSync(join(worktrees.dirty, "untracked.txt"), "draft\n");
  git(main, "worktree", "add", "-q", "--detach", worktrees.recent, "main");
  git(main, "worktree", "add", "-q", "--detach", worktrees.busy, "main");
  for (const worktree of [worktrees.merged, worktrees.wip, worktrees.dirty, worktrees.busy]) {
    ageAdminFiles(worktree, 48 * HOUR_MS);
  }

  return {
    base,
    home,
    remote,
    main,
    worktreeRoot,
    scratchRoot,
    worktrees,
    gone: join(repoRoot, "gone"),
    doneBranch,
    git,
    dispose: () => {
      removeGitVariables();
      for (const [key, value] of saved) process.env[key] = value;
      rmSync(base, { recursive: true, force: true });
    },
  };
}
