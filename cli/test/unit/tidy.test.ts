import { spawn, spawnSync, type ChildProcess, type ChildProcessByStdio } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import type { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { BunServices } from "@effect/platform-bun";
import { Deferred, Effect, Fiber, FileSystem, Option, type Scope } from "effect";
import { systemError } from "effect/PlatformError";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { runTidy } from "../../src/commands/tidy";
import { errnoCode } from "../../src/engine-native/errorText";
import { releaseKitLock, tryAcquireKitLock } from "../../src/engine-native/kitLock";
import { kitCacheDir, tidyApplyLockPath } from "../../src/engine-native/cachePaths";
import { scratchRoot } from "../../src/engine-native/scratch";
import { applyTidy } from "../../src/tidy/apply";
import { isLocalDockerEndpoint } from "../../src/tidy/docker";
import { tidyLogPath } from "../../src/tidy/fs";
import { worktreeRepository } from "../../src/tidy/git";
import { planTidy } from "../../src/tidy/plan";
import { defaultTidyHost, orphanParents, resolveProcessCwds } from "../../src/tidy/processes";
import {
  actionSubject,
  createTidyCache,
  type CwdProbe,
  type ListedProcess,
  type ProcessRow,
  type TidyAction,
  type TidyHost,
  type TidyInputs,
  type TidyPlan,
  type TidyProcess,
} from "../../src/tidy/types";
import { HostProcess } from "../../src/engine-native/exec";
import { BUN_RUNTIME, cliEntry } from "../lib/cliEntry";
import { git as runGit } from "../lib/gitFixture";
import { ageAdminFiles, createGitSandbox, type GitSandbox } from "../lib/gitSandbox";
import { REPO_DIR, childEnv, processIsAlive } from "../lib/goldenResources";
import { SPAWN_TIMEOUT_MS } from "../lib/spawnTimeout";
import { PID_RECORD_ENV } from "../lib/supervisedRun";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const POSIX = process.platform !== "win32";
/** Mode 000 blocks `lstat` below a directory only for a POSIX user that is not root. */
const CAN_DENY = POSIX && process.getuid?.() !== 0;
/** `tidy.ts LOG_ROTATE_BYTES`: a log past this size moves to `tidy.log.1` before the append. */
const LOG_ROTATE_BYTES = 262_144;

let sandbox: GitSandbox;
let inputs: TidyInputs;
let rows: Array<ProcessRow>;
let busyChild: ChildProcess;
let wipOrphan: ChildProcess;
let srvOrphan: ChildProcess;
let wipOrphanExit: Promise<Ending>;
const children: Array<ChildProcess> = [];
const calls: Array<string> = [];
const srvApp = resolve("/srv/app");
const srvOther = resolve("/srv/other");
const LOCAL_ENDPOINT = "unix:///run/stub/docker.sock";

/** Tidy may signal only these children. */
function spawnIdle(): ChildProcess {
  const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], {
    stdio: ["pipe", "ignore", "ignore"],
  });
  children.push(child);
  return child;
}

function ok(stdout = ""): TidyProcess {
  return { code: 0, stdout, stderr: "", missing: false };
}

interface StubOptions {
  readonly processes?: () => Effect.Effect<ReadonlyArray<ProcessRow> | undefined>;
  /** The `docker context inspect` result; a local socket by default. */
  readonly endpoint?: TidyProcess;
  /** The `docker ps` result; the four stub containers by default. */
  readonly ps?: TidyProcess;
  /** The `docker network ls` result; no network by default. */
  readonly networks?: TidyProcess;
}

function stubHost(options: StubOptions = {}): TidyHost {
  const real = Effect.runSync(defaultTidyHost.pipe(Effect.provide(HostProcess.layer)));
  const containerRows = [
    ["c-merged", "running", "proj-merged", sandbox.worktrees.merged],
    ["c-wip", "running", "proj-wip", sandbox.worktrees.wip],
    ["c-gone", "exited", "proj-gone", sandbox.gone],
    ["c-other", "running", "proj-other", srvOther],
  ]
    .map((fields) => fields.join("\t"))
    .join("\n");
  return {
    git: (args) =>
      Effect.suspend(() => {
        calls.push(`git ${args.join(" ")}`);
        return real.git(args);
      }),
    docker: (args) =>
      Effect.sync(() => {
        calls.push(`docker ${args.join(" ")}`);
        if (args[2] === "ps") return options.ps ?? ok(`${containerRows}\n`);
        if (args[2] === "network" && args[3] === "ls") return options.networks ?? ok();
        return ok();
      }),
    dockerEndpoint: () => Effect.succeed(options.endpoint ?? ok(`${LOCAL_ENDPOINT}\n`)),
    run: () => Effect.succeed({ code: null, stdout: "", stderr: "", missing: true }),
    processes: options.processes ?? (() => Effect.succeed(rows)),
    now: () => Date.now(),
  };
}

/** Run a tidy Effect with the Bun services, as the CLI does. */
function runWithServices<A, E>(
  effect: Effect.Effect<A, E, FileSystem.FileSystem | Scope.Scope>,
): Promise<A> {
  return Effect.runPromise(effect.pipe(Effect.scoped, Effect.provide(BunServices.layer)));
}

function plan(tidyInputs: TidyInputs, host: TidyHost): Promise<TidyPlan> {
  return runWithServices(planTidy(tidyInputs, host));
}

/**
 * Run a tidy Effect with the Bun services, except the `FileSystem` methods
 * that `wrap` returns for the real `FileSystem`.
 */
function withFileSystem<A, E>(
  effect: Effect.Effect<A, E, FileSystem.FileSystem | Scope.Scope>,
  wrap: (fs: FileSystem.FileSystem) => Partial<FileSystem.FileSystem>,
): Promise<A> {
  return runWithServices(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      return yield* effect.pipe(
        Effect.provideService(
          FileSystem.FileSystem,
          FileSystem.FileSystem.of({ ...fs, ...wrap(fs) }),
        ),
      );
    }),
  );
}

function apply(tidyPlan: TidyPlan, tidyInputs: TidyInputs, host: TidyHost) {
  return runWithServices(applyTidy(tidyPlan, tidyInputs, host));
}

function dockerCalls(): Array<string> {
  return calls.filter((call) => call.startsWith("docker "));
}

function kinds(tidyPlan: TidyPlan, kind: TidyAction["kind"]): Array<TidyAction> {
  return tidyPlan.actions.filter((action) => action.kind === kind);
}

function keptReason(tidyPlan: TidyPlan, subject: string): string | undefined {
  return tidyPlan.kept.find((entry) => entry.subject === subject)?.reason;
}

function setAge(path: string, ageMs: number): void {
  const time = new Date(Date.now() - ageMs);
  utimesSync(path, time, time);
}

/** An idle scratch entry with one file, both `ageMs` old. */
function seedScratchEntry(path: string, ageMs = 8 * DAY_MS): void {
  // Private, like the folders of a real home: `removeTemporaryPath` refuses an
  // entry below a folder that another user can change, and the umask of the
  // test run decides the mode of a new folder.
  mkdirSync(path, { recursive: true, mode: 0o700 });
  writeFileSync(join(path, "result.txt"), "x\n");
  setAge(join(path, "result.txt"), ageMs);
  setAge(path, ageMs);
}

/**
 * A separate home with empty roots and no containers below the sandbox, so a
 * plan or an apply there changes nothing in the shared sandbox. Its folders
 * have mode 0700, as `createScratchDir` gives the scratch root.
 */
function quietInputs(name: string): TidyInputs {
  const quiet = join(sandbox.base, name);
  const quietHome: TidyInputs = {
    home: join(quiet, "home"),
    worktreeRoot: join(quiet, "worktrees"),
    scratchRoot: join(quiet, "scratch"),
  };
  for (const directory of Object.values(quietHome)) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
  }
  return quietHome;
}

/** A plan with only `actions` and the verified local endpoint. */
function planOf(actions: ReadonlyArray<TidyAction>): TidyPlan {
  return {
    actions,
    kept: [],
    notes: [],
    docker: { kind: "local", endpoint: LOCAL_ENDPOINT },
  };
}

beforeAll(() => {
  sandbox = createGitSandbox();
  inputs = {
    home: sandbox.home,
    worktreeRoot: sandbox.worktreeRoot,
    scratchRoot: sandbox.scratchRoot,
  };
  seedScratchEntry(join(sandbox.scratchRoot, "old-ab12"));
  mkdirSync(join(sandbox.scratchRoot, "fresh-cd34"));

  busyChild = spawnIdle();
  wipOrphan = spawnIdle();
  srvOrphan = spawnIdle();
  const exited = Promise.withResolvers<Ending>();
  function onExit(code: number | null, signal: NodeJS.Signals | null) {
    wipOrphan.off("error", onError);
    exited.resolve({ code, signal });
  }
  function onError(error: Error) {
    wipOrphan.off("exit", onExit);
    exited.reject(error);
  }
  wipOrphan.once("exit", onExit);
  wipOrphan.once("error", onError);
  wipOrphanExit = exited.promise;
  const row = (child: ChildProcess, fields: Partial<ProcessRow>): ProcessRow => ({
    pid: child.pid!,
    ppid: 1,
    ageMs: 30 * HOUR_MS,
    rssKb: 1024,
    comm: "node",
    args: "node server.js",
    cwd: undefined,
    ...fields,
  });
  rows = [
    row(busyChild, { ppid: process.pid, ageMs: HOUR_MS, cwd: sandbox.worktrees.busy }),
    row(wipOrphan, { cwd: sandbox.worktrees.wip }),
    row(srvOrphan, { cwd: srvApp }),
  ];
});

afterAll(() => {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
  sandbox.dispose();
});

it("exits when the worker closes the idle child input", async () => {
  const child = spawnIdle();
  const exited = once(child, "exit");
  child.stdin?.end();
  expect(await exited).toEqual([0, null]);
});

describe("resolveProcessCwds", () => {
  const listed = (pid: number, comm: string, ppid = 1): ListedProcess => ({
    pid,
    ppid,
    ageMs: 30 * HOUR_MS,
    rssKb: 1024,
    comm,
    args: comm,
  });
  /** Reads that the test names per PID; a PID it does not name has `/w`. */
  const reader =
    (probes: Record<number, CwdProbe>) =>
    (pid: number): Effect.Effect<CwdProbe> =>
      Effect.succeed(probes[pid] ?? { kind: "cwd", path: "/w" });
  const resolveCwds = (
    listedRows: ReadonlyArray<ListedProcess>,
    probes: Record<number, CwdProbe>,
  ): ReadonlyArray<ProcessRow> | undefined =>
    Effect.runSync(resolveProcessCwds(listedRows, reader(probes)));

  it("drops a process that exited during the probe", () => {
    const resolved = resolveCwds([listed(10, "node"), listed(11, "node")], {
      11: { kind: "exited" },
    });

    expect(resolved?.map((row) => row.pid)).toEqual([10]);
  });

  it("keeps an unreadable systemd row without a cwd, so that its children stay orphans", () => {
    const resolved = resolveCwds(
      [listed(2005, "systemd"), listed(2021, "(sd-pam)", 2005), listed(3000, "node", 2005)],
      { 2005: { kind: "unreadable" }, 2021: { kind: "unreadable" } },
    );

    expect(resolved).toBeDefined();
    expect(resolved!.find((row) => row.pid === 2005)?.cwd).toBeUndefined();
    expect(resolved!.find((row) => row.pid === 2021)?.cwd).toBeUndefined();
    expect(orphanParents(resolved!).has(2005)).toBe(true);
  });

  it.each(["ssh-agent", "gpg-agent", "/usr/bin/ssh-agent"])(
    "keeps an unreadable %s row without a cwd",
    (comm) => {
      const resolved = resolveCwds([listed(40, comm)], { 40: { kind: "unreadable" } });

      expect(resolved).toEqual([{ ...listed(40, comm), cwd: undefined }]);
    },
  );

  it("returns undefined when any other live process has an unreadable cwd", () => {
    const resolved = resolveCwds([listed(2005, "systemd"), listed(50, "node", 2005)], {
      2005: { kind: "unreadable" },
      50: { kind: "unreadable" },
    });

    expect(resolved).toBeUndefined();
  });

  it("reads the cwds at the same time and fails with the first failed read in row order", async () => {
    const listedRows = [listed(1, "node"), listed(2, "node"), listed(3, "node")];
    const failure = await Effect.runPromise(
      Effect.gen(function* () {
        const allStarted = yield* Deferred.make<void>();
        let started = 0;
        const read = (pid: number): Effect.Effect<CwdProbe, string> =>
          Effect.gen(function* () {
            started += 1;
            if (started === listedRows.length) yield* Deferred.succeed(allStarted, undefined);
            // One read at a time never gets past the first row: it waits for every read.
            yield* Deferred.await(allStarted);
            if (pid === 1) {
              // Row 2 fails first; row 1 still decides the failure.
              yield* Effect.yieldNow;
              yield* Effect.yieldNow;
              return yield* Effect.fail("row 1 failed");
            }
            if (pid === 2) return yield* Effect.fail("row 2 failed");
            return { kind: "cwd", path: "/w" };
          });
        return yield* Effect.flip(resolveProcessCwds(listedRows, read));
      }),
    );

    expect(failure).toBe("row 1 failed");
  });
});

describe("isLocalDockerEndpoint", () => {
  it.each([
    "unix:///run/user/1000/docker.sock",
    "unix:///var/run/docker.sock",
    "unix:///Users/dev/.docker/run/docker.sock",
    "npipe:////./pipe/docker_engine",
    "npipe:////./pipe/dockerDesktopLinuxEngine",
  ])("accepts %j", (value) => {
    expect(isLocalDockerEndpoint(value)).toBe(true);
  });

  it.each([
    "",
    "ssh://prod",
    "ssh://user@prod:22",
    "tcp://10.0.0.5:2375",
    "tcp://localhost:2375",
    "fd://",
    "fd://3",
    "unix://relative",
    "unix://",
    "unix:///",
    " unix:///var/run/docker.sock",
    "unix:///var/run/docker.sock\nssh://prod",
    "unix:///var/run\\docker.sock",
    "npipe:////host/pipe/docker_engine",
    "npipe:////./pipe/",
    "npipe:////./pipe/a/b",
    "npipe:////./pipe/a\\b",
    "npipe://./pipe/docker_engine",
    "npipe:\\\\.\\pipe\\docker_engine",
    "npipe:////.\\pipe\\docker_engine",
  ])("rejects %j", (value) => {
    expect(isLocalDockerEndpoint(value)).toBe(false);
  });
});

describe("planTidy", () => {
  it("removes the merged idle worktree and keeps every other worktree with its reason", async () => {
    calls.length = 0;
    const tidyPlan = await plan(inputs, stubHost());
    const { merged, wip, dirty, recent, busy } = sandbox.worktrees;

    expect(dockerCalls().length).toBeGreaterThan(0);
    for (const call of dockerCalls()) {
      expect(call.startsWith(`docker --host ${LOCAL_ENDPOINT} `)).toBe(true);
    }

    expect(kinds(tidyPlan, "remove-worktree")).toEqual([
      {
        kind: "remove-worktree",
        path: merged,
        repo: sandbox.main,
        containerIds: ["c-merged"],
        projects: ["proj-merged"],
        reason: "merged into origin/main, idle 48 h",
      },
    ]);
    expect(keptReason(tidyPlan, `worktree ${wip}`)).toBe("not merged into origin/main");
    expect(keptReason(tidyPlan, `worktree ${dirty}`)).toBe("has changes");
    expect(keptReason(tidyPlan, `worktree ${recent}`)).toBe("active 0 h ago");
    expect(keptReason(tidyPlan, `worktree ${busy}`)).toBe("in use by a running process");

    expect(kinds(tidyPlan, "stop-process")).toEqual([
      {
        kind: "stop-process",
        pid: wipOrphan.pid,
        args: "node server.js",
        cwd: wip,
        reason: "orphaned for 30 h",
      },
    ]);

    // The orphan in wip uses that worktree, so its container keeps running.
    expect(kinds(tidyPlan, "stop-containers")).toEqual([]);
    expect(keptReason(tidyPlan, `containers of proj-wip in ${wip}`)).toBe(
      "in use by a running process",
    );
    expect(kinds(tidyPlan, "remove-containers")).toEqual([
      {
        kind: "remove-containers",
        project: "proj-gone",
        workingDir: sandbox.gone,
        ids: ["c-gone"],
        reason: "directory is gone",
      },
    ]);
    expect(JSON.stringify(tidyPlan)).not.toContain("c-other");

    expect(kinds(tidyPlan, "remove-scratch")).toEqual([
      {
        kind: "remove-scratch",
        path: join(sandbox.scratchRoot, "old-ab12"),
        reason: "idle 8 d",
      },
    ]);
    expect(keptReason(tidyPlan, `scratch ${join(sandbox.scratchRoot, "fresh-cd34")}`)).toBe(
      "active 0 h ago",
    );
  });

  it("keeps every in-use-dependent candidate when the process list is unavailable", async () => {
    const tidyPlan = await plan(inputs, stubHost({ processes: () => Effect.succeed(undefined) }));

    expect(tidyPlan.actions.map((action) => action.kind)).toEqual(["remove-containers"]);
    expect(keptReason(tidyPlan, `worktree ${sandbox.worktrees.merged}`)).toBe(
      "process list unavailable",
    );
    expect(keptReason(tidyPlan, `scratch ${join(sandbox.scratchRoot, "old-ab12")}`)).toBe(
      "process list unavailable",
    );
    expect(tidyPlan.notes).toContain(
      "process list unavailable; kept every candidate that a running process could use",
    );
  });

  it("refuses a root that contains the home directory", async () => {
    const tidyPlan = await plan({ ...inputs, worktreeRoot: sandbox.base }, stubHost());

    expect(tidyPlan.notes).toContain(
      `refusing root ${sandbox.base}: it contains the home directory`,
    );
    expect(kinds(tidyPlan, "remove-worktree")).toEqual([]);
  });

  it.skipIf(!CAN_DENY)("keeps the containers of a directory that it cannot check", async () => {
    const sealed = join(sandbox.worktreeRoot, "sealed");
    const workingDir = join(sealed, "app");
    mkdirSync(workingDir, { recursive: true });
    chmodSync(sealed, 0o000);
    try {
      const ps = ok(`c-sealed\texited\tproj-sealed\t${workingDir}\n`);
      const tidyPlan = await plan(inputs, stubHost({ ps }));

      // `existsSync` reports false for EACCES; only ENOENT or ENOTDIR means gone.
      expect(kinds(tidyPlan, "remove-containers")).toEqual([]);
      expect(tidyPlan.notes).toContain(`cannot check ${workingDir}: EACCES`);
    } finally {
      chmodSync(sealed, 0o700);
      rmSync(sealed, { recursive: true, force: true });
    }
  });

  it.skipIf(!CAN_DENY)("keeps an old scratch entry whose children it cannot list", async () => {
    const sealed = join(sandbox.scratchRoot, "sealed-ef56");
    mkdirSync(sealed);
    setAge(sealed, 8 * DAY_MS);
    chmodSync(sealed, 0o000);
    try {
      const tidyPlan = await plan(inputs, stubHost());

      const removed = tidyPlan.actions.some(
        (action) => action.kind === "remove-scratch" && action.path === sealed,
      );
      expect(removed).toBe(false);
      expect(keptReason(tidyPlan, `scratch ${sealed}`)).toBe(`cannot check ${sealed}: EACCES`);
    } finally {
      chmodSync(sealed, 0o700);
      rmSync(sealed, { recursive: true, force: true });
    }
  });

  it("counts a recent change to a file with a non-ASCII name toward the stack idle time", async () => {
    const accent = join(sandbox.worktreeRoot, "repo", "accent");
    sandbox.git(sandbox.main, "worktree", "add", "-q", "--detach", accent, "main");
    writeFileSync(join(accent, "café.ts"), "export {};\n");
    ageAdminFiles(accent, 48 * HOUR_MS);

    const ps = ok(`c-accent\trunning\tproj-accent\t${accent}\n`);
    const tidyPlan = await plan(inputs, stubHost({ ps }));

    // Plain porcelain quotes the name as "caf\303\251.ts"; `-z` keeps it as is.
    expect(keptReason(tidyPlan, `worktree ${accent}`)).toBe("has changes");
    expect(kinds(tidyPlan, "stop-containers")).toEqual([]);
    expect(keptReason(tidyPlan, `containers of proj-accent in ${accent}`)).toBe("active 0 h ago");
  });

  it("lists a linked worktree outside the worktree root with --repo", async () => {
    const outside = join(sandbox.base, "outside-wt");
    sandbox.git(sandbox.main, "worktree", "add", "-q", "--detach", outside, "main");
    try {
      const scanned = await plan(inputs, stubHost({ ps: ok("") }));
      const listed = await plan({ ...inputs, repo: sandbox.main }, stubHost({ ps: ok("") }));

      // The scan of the worktree root never reaches it; the --repo listing does.
      expect(keptReason(scanned, `worktree ${outside}`)).toBeUndefined();
      expect(keptReason(listed, `worktree ${outside}`)).toBe("active 0 h ago");
    } finally {
      sandbox.git(sandbox.main, "worktree", "remove", "--force", outside);
    }
  });
});

describe("scratch and marker reads", () => {
  const host = (): TidyHost => stubHost({ ps: ok(""), processes: () => Effect.succeed([]) });
  /** True for a direct child of a first-level scratch entry named `old-entry`. */
  const entryChild = (path: string): boolean => basename(dirname(path)) === "old-entry";

  it("keeps an idle scratch entry when a file appears in it during the scan of its children", async () => {
    const quiet = quietInputs("scan-race");
    const entry = join(quiet.scratchRoot, "old-entry");
    seedScratchEntry(entry);
    let written = false;

    const tidyPlan = await withFileSystem(planTidy(quiet, host()), (fs) => ({
      lstat: (path) => {
        // An agent writes into the entry while the scan reads its listed children.
        if (entryChild(path) && !written) {
          written = true;
          writeFileSync(join(entry, "new.txt"), "y\n");
        }
        return fs.lstat(path);
      },
    }));

    expect(written).toBe(true);
    expect(kinds(tidyPlan, "remove-scratch")).toEqual([]);
    expect(keptReason(tidyPlan, `scratch ${entry}`)).toBe(
      `cannot check ${entry}: changed during the check`,
    );
  });

  it("keeps a merged worktree whose admin index only the second metadata scan sees as new", async () => {
    const merged = sandbox.worktrees.merged;
    const marker = readFileSync(join(merged, ".git"), "utf8").trim();
    const index = join(realpathSync(marker.slice("gitdir: ".length)), "index");
    let reads = 0;

    const tidyPlan = await withFileSystem(planTidy(inputs, stubHost()), (fs) => ({
      lstat: (path) => {
        if (path !== index) return fs.lstat(path);
        reads += 1;
        // Git writes the index between the two scans: only the second read sees it.
        return reads === 1
          ? fs.lstat(path)
          : fs
              .lstat(path)
              .pipe(Effect.map((info) => ({ ...info, mtime: Option.some(new Date()) })));
      },
    }));

    expect(reads).toBe(2);
    expect(kinds(tidyPlan, "remove-worktree").map((action) => actionSubject(action))).not.toContain(
      `worktree ${merged} with 1 container`,
    );
    expect(keptReason(tidyPlan, `worktree ${merged}`)).toBe("active 0 h ago");
  });

  it("removes no scratch entry at apply time that its check finds missing", async () => {
    const quiet = quietInputs("missing-at-apply");
    const entry = join(quiet.scratchRoot, "old-entry");
    // The entry exists again when the removal would run, so only the check decides.
    seedScratchEntry(entry);
    // The real `lstat` of a path that does not exist gives the ENOENT of a missing entry.
    const absent = join(quiet.scratchRoot, "absent-entry");

    const outcome = await withFileSystem(
      applyTidy(
        planOf([{ kind: "remove-scratch", path: entry, reason: "idle 8 d" }]),
        quiet,
        host(),
      ),
      (fs) => ({
        lstat: (path) => fs.lstat(path === entry ? absent : path),
      }),
    );

    expect(outcome.lines).toEqual([`failed scratch ${entry}: does not exist`]);
    expect(outcome.failures).toBe(1);
    expect(existsSync(entry)).toBe(true);
  });

  it("keeps an idle scratch entry when one of its existing children changes during the scan", async () => {
    const quiet = quietInputs("child-write-race");
    const entry = join(quiet.scratchRoot, "old-entry");
    seedScratchEntry(entry);
    writeFileSync(join(entry, "second.txt"), "x\n");
    setAge(join(entry, "second.txt"), 8 * DAY_MS);
    setAge(entry, 8 * DAY_MS);
    let first: string | undefined;
    const otherStarted = Promise.withResolvers<void>();

    const tidyPlan = await withFileSystem(planTidy(quiet, host()), (fs) => ({
      lstat: (path) => {
        if (!entryChild(path)) return fs.lstat(path);
        if (first === undefined) first = path;
        if (path !== first) {
          // The read gives the modification time that the file has when the read starts.
          return Effect.suspend(() => {
            const seen = lstatSync(path).mtime;
            otherStarted.resolve();
            return fs
              .lstat(path)
              .pipe(Effect.map((info) => ({ ...info, mtime: Option.some(seen) })));
          });
        }
        const other = join(entry, basename(path) === "result.txt" ? "second.txt" : "result.txt");
        // A parallel scan starts the other read while this one waits; a serial scan has not started it.
        return Effect.promise(() => Promise.race([otherStarted.promise, sleep(200)])).pipe(
          Effect.andThen(fs.lstat(path)),
          Effect.tap(() => Effect.sync(() => writeFileSync(other, "y\n"))),
        );
      },
    }));

    expect(first).toBeDefined();
    expect(kinds(tidyPlan, "remove-scratch"), "serial child read").toEqual([]);
    expect(keptReason(tidyPlan, `scratch ${entry}`)).toBe("active 0 h ago");
  });

  it("keeps a worktree at the first failed metadata read without a later read", async () => {
    const merged = sandbox.worktrees.merged;
    const marker = readFileSync(join(merged, ".git"), "utf8").trim();
    const admin = realpathSync(marker.slice("gitdir: ".length));
    const head = join(admin, "HEAD");
    const index = join(admin, "index");
    let indexReads = 0;

    const tidyPlan = await withFileSystem(planTidy(inputs, stubHost()), (fs) => ({
      lstat: (path) => {
        if (path === head) {
          // The failure comes after an asynchronous step, so a parallel scan starts `index` first.
          return Effect.promise(() => sleep(50)).pipe(
            Effect.andThen(
              Effect.fail(
                systemError({
                  _tag: "PermissionDenied",
                  module: "FileSystem",
                  method: "lstat",
                  pathOrDescriptor: path,
                  cause: Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }),
                }),
              ),
            ),
          );
        }
        if (path === index) indexReads += 1;
        return fs.lstat(path);
      },
    }));

    expect(indexReads, "first worktree error").toBe(0);
    expect(keptReason(tidyPlan, `worktree ${merged}`)).toBe(`cannot check ${head}: EACCES`);
  });

  it("keeps a scratch entry at apply time whose check gives ENOTDIR, apart from a missing entry", async () => {
    const quiet = quietInputs("not-a-directory-at-apply");
    const entry = join(quiet.scratchRoot, "old-entry");
    seedScratchEntry(entry);

    const outcome = await withFileSystem(
      applyTidy(
        planOf([{ kind: "remove-scratch", path: entry, reason: "idle 8 d" }]),
        quiet,
        host(),
      ),
      (fs) => ({
        // The scratch root became a regular file: the `lstat` of its entry gives ENOTDIR.
        lstat: (path) =>
          path === entry
            ? Effect.fail(
                systemError({
                  _tag: "BadResource",
                  module: "FileSystem",
                  method: "lstat",
                  pathOrDescriptor: path,
                  cause: Object.assign(new Error("ENOTDIR: not a directory"), {
                    code: "ENOTDIR",
                  }),
                }),
              )
            : fs.lstat(path),
      }),
    );

    expect(outcome.lines).toEqual([`kept scratch ${entry}: cannot check ${entry}: ENOTDIR`]);
    expect(outcome.failures).toBe(0);
    expect(existsSync(entry)).toBe(true);
  });

  it("reports a log rotation that fails after the log was found as a failed log line", async () => {
    const quiet = quietInputs("rotation-race");
    const log = tidyLogPath(quiet.home);
    mkdirSync(kitCacheDir(quiet.home), { recursive: true, mode: 0o700 });
    writeFileSync(log, "x".repeat(LOG_ROTATE_BYTES + 1));
    const action: TidyAction = {
      kind: "remove-containers",
      project: "proj-gone",
      workingDir: join(quiet.home, "gone"),
      ids: ["c-gone"],
      reason: "directory is gone",
    };

    const outcome = await withFileSystem(
      applyTidy(
        { ...planOf([action]), docker: { kind: "missing", reason: "command not found" } },
        quiet,
        host(),
      ),
      (fs) => ({
        rename: (from, to) => {
          // The log goes away between its stat and its rotation.
          if (from === log) unlinkSync(log);
          return fs.rename(from, to);
        },
      }),
    );

    expect(outcome.lines).toHaveLength(2);
    expect(outcome.lines[0]).toBe(
      `failed 1 container of proj-gone in ${join(quiet.home, "gone")}: docker unavailable`,
    );
    expect(outcome.lines[1].startsWith(`failed log ${log}: ENOENT`)).toBe(true);
    expect(outcome.failures).toBe(2);
  });

  it("keeps a directory whose .git marker starts with a byte order mark as not a linked worktree", async () => {
    const quiet = quietInputs("bom-marker");
    const directory = join(quiet.worktreeRoot, "repo", "bom-worktree");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    writeFileSync(join(directory, ".git"), `\uFEFFgitdir: ${join(quiet.home, "admin")}\n`);

    const tidyPlan = await plan(quiet, host());

    expect(keptReason(tidyPlan, `directory ${directory}`)).toBe("not a linked worktree");
    expect(keptReason(tidyPlan, `worktree ${directory}`)).toBeUndefined();
  });
});

describe("planTidy without a verified local Docker endpoint", () => {
  it.each([
    { endpoint: ok("ssh://prod\n"), shown: "ssh://prod" },
    { endpoint: ok("tcp://10.0.0.5:2375\n"), shown: "tcp://10.0.0.5:2375" },
    {
      endpoint: ok("npipe:////host/pipe/docker_engine\n"),
      shown: "npipe:////host/pipe/docker_engine",
    },
    { endpoint: ok(""), shown: "<empty>" },
    {
      endpoint: { code: 1, stdout: "", stderr: "context not found", missing: false },
      shown: "<empty>",
    },
  ])("$shown: no container action, and every removable worktree stays", async (row) => {
    calls.length = 0;
    const tidyPlan = await plan(inputs, stubHost({ endpoint: row.endpoint }));

    // The orphan and scratch rules do not use Docker.
    expect(tidyPlan.actions.map((action) => action.kind).sort()).toEqual([
      "remove-scratch",
      "stop-process",
    ]);
    expect(keptReason(tidyPlan, `worktree ${sandbox.worktrees.merged}`)).toBe(
      "docker endpoint not local",
    );
    expect(tidyPlan.notes).toContain(
      `docker endpoint ${row.shown} is not local; skipped container rules`,
    );
    expect(dockerCalls()).toEqual([]);
  });

  it("keeps the worktree rule when docker is not installed", async () => {
    calls.length = 0;
    const missing = { code: null, stdout: "", stderr: "spawn docker ENOENT", missing: true };
    const tidyPlan = await plan(inputs, stubHost({ endpoint: missing }));

    expect(kinds(tidyPlan, "remove-worktree")).toEqual([
      expect.objectContaining({ path: sandbox.worktrees.merged, containerIds: [] }),
    ]);
    expect(kinds(tidyPlan, "remove-containers")).toEqual([]);
    expect(tidyPlan.notes).toContain("docker unavailable: spawn docker ENOENT");
    expect(dockerCalls()).toEqual([]);
  });

  it("keeps every removable worktree when the local daemon cannot list containers", async () => {
    const down = { code: 1, stdout: "", stderr: "Cannot connect to the daemon", missing: false };
    const tidyPlan = await plan(inputs, stubHost({ ps: down }));

    expect(tidyPlan.actions.map((action) => action.kind).sort()).toEqual([
      "remove-scratch",
      "stop-process",
    ]);
    expect(keptReason(tidyPlan, `worktree ${sandbox.worktrees.merged}`)).toBe(
      "container list unavailable",
    );
    expect(tidyPlan.notes).toContain("docker unavailable: Cannot connect to the daemon");
  });
});

/**
 * Seam for `tidy --apply` under the lock (plan #161, D-B). `commands/tidy.ts`
 * exports:
 *
 *   runTidy(
 *     options: { readonly apply: boolean; readonly report: boolean },
 *     inputs: TidyInputs,
 *     host: TidyHost,
 *   ): Effect.Effect<void, ProcessStopFailed | PlatformError | LockAcquireError, FileSystem>
 *
 * `tidyCommand` resolves `--repo` into `inputs.repo` and then runs
 * `runTidy({ apply, report }, inputs, yield* defaultTidyHost)`. With `apply`,
 * `runTidy` takes `<kitCacheDir(inputs.home)>/tidy-lock.db` through
 * `scopedKitLock` with no wait before `planTidy`, and
 * releases it after the apply. When another holder has the lock, it prints
 * only `another docks-kit tidy run holds <path>` and leaves
 * `process.exitCode` unset. A dry run takes no lock. Each line goes out
 * through `Console.log`.
 */
describe("runTidy", () => {
  function tidyLock(home: string): string {
    return join(kitCacheDir(home), "tidy-lock.db");
  }

  /** `held` when another connection holds `lock`; the probe gives a free lock back at once. */
  function lockState(lock: string): "held" | "acquired" {
    const probe = tryAcquireKitLock(lock, { privateDirectory: true });
    if (probe === undefined) return "held";
    releaseKitLock(probe);
    return "acquired";
  }

  /** Run `runTidy`, and return the printed lines and the exit code that it set. */
  async function run(
    options: { readonly apply: boolean; readonly report: boolean },
    tidyInputs: TidyInputs,
    host: TidyHost,
  ): Promise<{ lines: Array<string>; exitCode: typeof process.exitCode }> {
    const saved = process.exitCode;
    process.exitCode = undefined;
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await runWithServices(runTidy(options, tidyInputs, host));
      return {
        lines: log.mock.calls.map((args) => args.map(String).join(" ")),
        exitCode: process.exitCode,
      };
    } finally {
      log.mockRestore();
      process.exitCode = saved;
    }
  }

  it("prints the held line and plans nothing while another run holds the lock", async () => {
    const lock = tidyLock(sandbox.home);
    const held = tryAcquireKitLock(lock, {});
    if (held === undefined) throw new Error(`expected a free lock at ${lock}`);
    let listings = 0;
    const host = stubHost({
      processes: () =>
        Effect.sync(() => {
          listings += 1;
          return rows;
        }),
    });
    calls.length = 0;

    try {
      const result = await run({ apply: true, report: false }, inputs, host);

      expect(result.lines).toEqual([`another docks-kit tidy run holds ${lock}`]);
      expect(result.exitCode ?? 0).toBe(0);
      expect(listings).toBe(0);
      expect(calls).toEqual([]);
      expect(existsSync(sandbox.worktrees.merged)).toBe(true);
      expect(existsSync(join(sandbox.scratchRoot, "old-ab12"))).toBe(true);
      expect(wipOrphan.exitCode).toBeNull();
      expect(wipOrphan.signalCode).toBeNull();
    } finally {
      releaseKitLock(held);
    }
  });

  it("plans without the lock in a dry run", async () => {
    const lock = tidyLock(sandbox.home);
    const held = tryAcquireKitLock(lock, {});
    if (held === undefined) throw new Error(`expected a free lock at ${lock}`);

    try {
      const result = await run({ apply: false, report: false }, inputs, stubHost());

      expect(result.lines).not.toContain(`another docks-kit tidy run holds ${lock}`);
      expect(result.lines.some((line) => line.startsWith("Dry run: "))).toBe(true);
      expect(existsSync(sandbox.worktrees.merged)).toBe(true);
    } finally {
      releaseKitLock(held);
    }
  });

  it("plans only under the lock", async () => {
    const quiet = quietInputs("quiet");
    const lock = tidyLock(quiet.home);
    const duringPlan: Array<string> = [];
    const host = stubHost({
      ps: ok(""),
      processes: () =>
        Effect.sync(() => {
          duringPlan.push(lockState(lock));
          return [];
        }),
    });

    const result = await run({ apply: true, report: false }, quiet, host);

    expect(duringPlan).toEqual(["held"]);
    expect(result.lines).toContain("Nothing to tidy.");
    expect(result.exitCode ?? 0).toBe(0);
    expect(lockState(lock)).toBe("acquired");
  });

  for (const [name, first, expectedReads, resident] of [
    ["reuses the successful process list for a preview report", "present", 1, true],
    ["reuses an empty process list for a preview report", "empty", 1, false],
    ["reads the process list again when the preview had none", "missing", 2, true],
  ] as const) {
    it.skipIf(process.platform === "win32")(name, async () => {
      const quiet = quietInputs(`preview-${first}`);
      const entry = join(quiet.scratchRoot, "idle-entry");
      if (first === "missing") seedScratchEntry(entry);
      const session: ProcessRow = { ...rows[0], comm: "omp", cwd: undefined };
      let reads = 0;
      const host = stubHost({
        ps: ok(""),
        processes: () =>
          Effect.sync(() => {
            reads += 1;
            if (reads === 1 && first === "missing") return undefined;
            if (reads === 1 && first === "empty") return [];
            return [session];
          }),
      });
      const result = await run({ apply: false, report: true }, quiet, host);
      expect(result.lines.filter((line) => line.startsWith("omp processes:"))).toEqual(
        resident ? ["omp processes: 1, 1.0 MB resident"] : [],
      );
      if (first === "missing") {
        expect(result.lines).toContain(`keep scratch ${entry}: process list unavailable`);
      }
      expect(reads).toBe(expectedReads);
      expect(result.lines).not.toContain("unavailable: process list unavailable");
    });
  }

  // The report reads the process list only on Linux and macOS (buildTidyReport).
  it.skipIf(process.platform === "win32")("releases the lock before the report runs", async () => {
    const quiet = quietInputs("quiet-report");
    const lock = tidyLock(quiet.home);
    // planTidy reads the processes once, and the report reads them once after it.
    const lockStates: Array<string> = [];
    const host = stubHost({
      ps: ok(""),
      processes: () =>
        Effect.sync(() => {
          lockStates.push(lockState(lock));
          return [];
        }),
    });

    await run({ apply: true, report: true }, quiet, host);

    expect(lockStates).toEqual(["held", "acquired"]);
  });

  it.skipIf(process.platform === "win32")(
    "reuses git default branch and per-candidate location cache from planTidy during preview report",
    async () => {
      const gitCalls: Array<string> = [];
      const base = stubHost({ ps: ok(""), processes: () => Effect.succeed([]) });
      const host: TidyHost = {
        ...base,
        git: (args) =>
          Effect.suspend(() => {
            gitCalls.push(args.join(" "));
            return base.git(args);
          }),
      };

      const result = await run({ apply: false, report: true }, inputs, host);

      expect(result.lines).toContain("== Git");
      const symbolicCalls = gitCalls.filter((call) => call.includes("symbolic-ref"));
      const commonDirCalls = gitCalls.filter((call) => call.includes("--git-common-dir"));
      expect(symbolicCalls).toHaveLength(1);
      expect(commonDirCalls.filter((call) => call.includes(sandbox.worktrees.merged))).toHaveLength(
        1,
      );
      expect(new Set(commonDirCalls).size).toBe(commonDirCalls.length);
    },
  );

  it.skipIf(process.platform === "win32")(
    "validates gitLocation per candidate even when two candidates share an admin parent",
    async () => {
      const quiet = quietInputs("shared-admin-parent");
      const adminParent = join(quiet.home, "repo", ".git", "worktrees");
      const adminA = join(adminParent, "a");
      const adminB = join(adminParent, "b");
      const adminC = join(adminParent, "c");
      const candA = join(quiet.worktreeRoot, "a");
      const candB = join(quiet.worktreeRoot, "b");
      const candC = join(quiet.worktreeRoot, "c");
      const repoCommon = join(quiet.home, "repo", ".git");
      const otherCommon = join(quiet.home, "other", ".git");
      for (const dir of [adminA, adminB, adminC, candA, candB, candC, repoCommon, otherCommon]) {
        mkdirSync(dir, { recursive: true });
      }
      const probed: Array<string> = [];
      const base = stubHost();
      const host: TidyHost = {
        ...base,
        git: (args) =>
          Effect.sync(() => {
            const dir = args[1] ?? "";
            probed.push(dir);
            if (dir === candA) return { code: 128, stdout: "", stderr: "broken", missing: false };
            if (dir === candB) return ok(`${repoCommon}\n`);
            if (dir === candC) return ok(`${otherCommon}\n`);
            return { code: 1, stdout: "", stderr: "unexpected", missing: false };
          }),
      };

      const cache = createTidyCache();
      const repoA = await runWithServices(worktreeRepository(candA, adminA, host, cache));
      const repoB = await runWithServices(worktreeRepository(candB, adminB, host, cache));
      const repoC = await runWithServices(worktreeRepository(candC, adminC, host, cache));

      expect(repoA).toBeUndefined();
      expect(repoB).toBe(realpathSync(join(quiet.home, "repo")));
      expect(repoC).toBeUndefined();
      expect(probed).toEqual([candA, candB, candC]);
    },
  );

  it.skipIf(process.platform === "win32")(
    "does not share defaultBranchRef across --separate-git-dir repos under a common parent",
    async () => {
      const quiet = quietInputs("separate-git-dir");
      const gitDirs = join(quiet.home, "gitdirs");
      const remoteBare = join(quiet.home, "remote.git");
      const repoA = join(quiet.worktreeRoot, "a-with-remote");
      const repoB = join(quiet.worktreeRoot, "b-no-remote");
      const gitDirA = join(gitDirs, "a");
      const gitDirB = join(gitDirs, "b");
      mkdirSync(gitDirs, { recursive: true });
      mkdirSync(remoteBare, { recursive: true });
      mkdirSync(repoA, { recursive: true });
      mkdirSync(repoB, { recursive: true });

      runGit(remoteBare, ["init", "--bare", "--initial-branch=main"]);
      runGit(repoA, ["init", "--initial-branch=main", `--separate-git-dir=${gitDirA}`]);
      runGit(repoA, ["config", "user.email", "test@example.com"]);
      runGit(repoA, ["config", "user.name", "Test"]);
      writeFileSync(join(repoA, "a.txt"), "a\n");
      runGit(repoA, ["add", "a.txt"]);
      runGit(repoA, ["commit", "-m", "init a"]);
      runGit(repoA, ["remote", "add", "origin", remoteBare]);
      runGit(repoA, ["push", "-u", "origin", "main"]);
      ageAdminFiles(repoA, 48 * HOUR_MS);

      runGit(repoB, ["init", "--initial-branch=main", `--separate-git-dir=${gitDirB}`]);
      runGit(repoB, ["config", "user.email", "test@example.com"]);
      runGit(repoB, ["config", "user.name", "Test"]);
      writeFileSync(join(repoB, "b.txt"), "b\n");
      runGit(repoB, ["add", "b.txt"]);
      runGit(repoB, ["commit", "-m", "init b"]);
      ageAdminFiles(repoB, 48 * HOUR_MS);

      const remoteMaster = join(quiet.home, "remote-master.git");
      const repoC = join(quiet.worktreeRoot, "c-master-remote");
      const gitDirC = join(gitDirs, "c");
      mkdirSync(remoteMaster, { recursive: true });
      mkdirSync(repoC, { recursive: true });
      runGit(remoteMaster, ["init", "--bare", "--initial-branch=master"]);
      runGit(repoC, ["init", "--initial-branch=master", `--separate-git-dir=${gitDirC}`]);
      runGit(repoC, ["config", "user.email", "test@example.com"]);
      runGit(repoC, ["config", "user.name", "Test"]);
      writeFileSync(join(repoC, "c.txt"), "c\n");
      runGit(repoC, ["add", "c.txt"]);
      runGit(repoC, ["commit", "-m", "init c"]);
      runGit(repoC, ["remote", "add", "origin", remoteMaster]);
      runGit(repoC, ["push", "-u", "origin", "master"]);
      runGit(repoC, ["checkout", "-b", "topic"]);
      writeFileSync(join(repoC, "topic.txt"), "topic\n");
      runGit(repoC, ["add", "topic.txt"]);
      runGit(repoC, ["commit", "-m", "topic"]);
      ageAdminFiles(repoC, 48 * HOUR_MS);

      const tidyPlan = await plan(
        quiet,
        stubHost({ ps: ok(""), processes: () => Effect.succeed([]) }),
      );

      expect(keptReason(tidyPlan, `worktree ${realpathSync(repoA)}`)).toBe("not a linked worktree");
      expect(keptReason(tidyPlan, `worktree ${realpathSync(repoB)}`)).toBe(
        "no remote default branch",
      );
      expect(keptReason(tidyPlan, `worktree ${realpathSync(repoC)}`)).toBe(
        "not merged into origin/master",
      );
      expect(kinds(tidyPlan, "remove-worktree")).toEqual([]);
    },
  );

  it("runs planTidy processes and docker probes concurrently", async () => {
    const quiet = quietInputs("concurrent-probes");
    const bothStarted = Deferred.makeUnsafe<void>();
    let started = 0;
    const markStarted = Effect.gen(function* () {
      started += 1;
      if (started === 2) yield* Deferred.succeed(bothStarted, undefined);
      yield* Deferred.await(bothStarted);
    });
    const base = stubHost({ ps: ok(""), processes: () => Effect.succeed([]) });
    const host: TidyHost = {
      ...base,
      processes: () => markStarted.pipe(Effect.andThen(Effect.succeed([]))),
      dockerEndpoint: () => markStarted.pipe(Effect.andThen(base.dockerEndpoint())),
    };

    const tidyPlan = await plan(quiet, host);

    expect(started).toBe(2);
    expect(tidyPlan.actions).toEqual([]);
  });
});

describe("applyTidy", () => {
  it("reports a log line that it cannot stamp as one failed line and keeps the action lines", async () => {
    const quiet = quietInputs("invalid-clock");
    const action: TidyAction = {
      kind: "remove-containers",
      project: "proj-gone",
      workingDir: join(quiet.home, "gone"),
      ids: ["c-gone"],
      reason: "directory is gone",
    };
    // A clock that gives an invalid date: the timestamp of the log append throws.
    const host: TidyHost = { ...stubHost(), now: () => Number.NaN };
    const invalidDate = (() => {
      try {
        return new Date(Number.NaN).toISOString();
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        return error.message;
      }
    })();

    const outcome = await apply(
      { ...planOf([action]), docker: { kind: "missing", reason: "command not found" } },
      quiet,
      host,
    );

    expect(outcome.lines).toEqual([
      `failed 1 container of proj-gone in ${join(quiet.home, "gone")}: docker unavailable`,
      `failed log ${tidyLogPath(quiet.home)}: ${invalidDate}`,
    ]);
    expect(outcome.failures).toBe(2);
  });

  it("fails each container action when the plan carries no local endpoint", async () => {
    const host = stubHost();
    const tidyPlan = await plan(inputs, host);
    // A plan whose endpoint changed after the check: `localDocker` checks again.
    const tampered: TidyPlan = {
      ...tidyPlan,
      actions: tidyPlan.actions.filter(
        (action) => action.kind === "remove-worktree" || action.kind === "remove-containers",
      ),
      docker: { kind: "local", endpoint: "ssh://prod" },
    };
    calls.length = 0;

    const outcome = await apply(tampered, inputs, host);

    expect(outcome.failures).toBe(2);
    expect(outcome.lines).toContain(
      `failed worktree ${sandbox.worktrees.merged} with 1 container: docker endpoint ssh://prod is not local`,
    );
    expect(dockerCalls()).toEqual([]);
    expect(existsSync(sandbox.worktrees.merged)).toBe(true);
  });

  it("removes the compose networks of a removed worktree through the verified endpoint", async () => {
    const quiet = quietInputs("networks");
    const worktree = join(quiet.worktreeRoot, "repo", "stack");
    const host: TidyHost = {
      ...stubHost({ networks: ok("net-a\nnet-b\n") }),
      // The worktree removal itself is not under test here; git answers success.
      git: (args) =>
        Effect.sync(() => {
          calls.push(`git ${args.join(" ")}`);
          return ok();
        }),
    };
    calls.length = 0;

    const outcome = await apply(
      planOf([
        {
          kind: "remove-worktree",
          path: worktree,
          repo: sandbox.main,
          containerIds: ["c-stack"],
          projects: ["proj-stack"],
          reason: "merged into origin/main, idle 48 h",
        },
      ]),
      quiet,
      host,
    );

    expect(outcome.failures).toBe(0);
    expect(calls).toEqual([
      `docker --host ${LOCAL_ENDPOINT} rm --force --volumes c-stack`,
      `docker --host ${LOCAL_ENDPOINT} network ls -q --filter label=com.docker.compose.project=proj-stack`,
      `docker --host ${LOCAL_ENDPOINT} network rm net-a net-b`,
      `git -C ${sandbox.main} worktree remove -- ${worktree}`,
      `git -C ${sandbox.main} worktree prune`,
    ]);
  });

  it("moves a tidy.log past the rotation size to tidy.log.1 before the append", async () => {
    const quiet = quietInputs("rotation");
    const entry = join(quiet.scratchRoot, "old-entry");
    seedScratchEntry(entry);
    const log = tidyLogPath(quiet.home);
    mkdirSync(kitCacheDir(quiet.home), { recursive: true, mode: 0o700 });
    const old = "2026-01-01T00:00:00.000Z removed scratch /old\n".repeat(
      Math.ceil((LOG_ROTATE_BYTES + 1) / 45),
    );
    writeFileSync(log, old);

    const outcome = await apply(
      planOf([{ kind: "remove-scratch", path: entry, reason: "idle 8 d" }]),
      quiet,
      stubHost(),
    );

    expect(outcome.lines).toEqual([`removed scratch ${entry}`]);
    expect(readFileSync(`${log}.1`, "utf8")).toBe(old);
    const written = readFileSync(log, "utf8");
    expect(written).toMatch(/^\d{4}-\d{2}-\d{2}T\S+ /);
    expect(written.replace(/^\S+ /, "")).toBe(`removed scratch ${entry}\n`);
  });

  it("keeps a scratch entry that became active after the plan, with its keep line", async () => {
    const quiet = quietInputs("refreshed");
    const entry = join(quiet.scratchRoot, "old-entry");
    seedScratchEntry(entry);
    const host = stubHost({ ps: ok(""), processes: () => Effect.succeed([]) });
    const tidyPlan = await plan(quiet, host);
    expect(kinds(tidyPlan, "remove-scratch")).toEqual([
      { kind: "remove-scratch", path: entry, reason: "idle 8 d" },
    ]);

    // An agent writes into the entry between the plan and the apply.
    writeFileSync(join(entry, "result.txt"), "y\n");
    const outcome = await apply(tidyPlan, quiet, host);

    expect(outcome.failures).toBe(0);
    expect(outcome.lines).toEqual([`kept scratch ${entry}: active 0 h ago`]);
    expect(existsSync(entry)).toBe(true);
  });

  it("logs and prints the removed containers of a worktree when an interrupt comes during their network cleanup", async () => {
    const base = stubHost();
    const reached = Deferred.makeUnsafe<void>();
    // The cleanup of the case opens this gate, so the network call ends also when an
    // interrupt cannot stop it.
    const released = Deferred.makeUnsafe<void>();
    const host: TidyHost = {
      ...base,
      docker: (args) =>
        args[2] === "network" && args[3] === "ls"
          ? Deferred.succeed(reached, undefined).pipe(
              Effect.andThen(Deferred.await(released)),
              Effect.andThen(base.docker(args)),
            )
          : base.docker(args),
    };
    const tidyPlan = await plan(inputs, host);
    const onlyMerged: TidyPlan = {
      ...tidyPlan,
      actions: tidyPlan.actions.filter(
        (action) => action.kind === "remove-worktree" && action.path === sandbox.worktrees.merged,
      ),
    };
    expect(onlyMerged.actions).toHaveLength(1);
    const printed: Array<string> = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => void printed.push(String(line)));
    const fiber = Effect.runFork(
      applyTidy(onlyMerged, inputs, host).pipe(Effect.provide(BunServices.layer)),
    );
    // Each wait has a bound, so the cleanup restores the spy well before the case timeout.
    const bound = Symbol("bound");
    try {
      // The apply reaches the network cleanup, or the case fails at once when it ends first.
      const at = await Promise.race([
        Effect.runPromise(Deferred.await(reached)).then(() => "cleanup" as const),
        Effect.runPromise(Fiber.await(fiber)).then(() => "ended" as const),
        sleep(3_000, bound),
      ]);
      expect(at).toBe("cleanup");
      expect(
        await Promise.race([Effect.runPromise(Fiber.interrupt(fiber)), sleep(3_000, bound)]),
      ).not.toBe(bound);
    } finally {
      Deferred.doneUnsafe(released, Effect.void);
      await Promise.race([Effect.runPromise(Fiber.interrupt(fiber)), sleep(3_000)]);
      vi.mocked(console.log).mockRestore();
    }

    const line = `removed 1 container of worktree ${sandbox.worktrees.merged}`;
    expect(printed).toContain(line);
    expect(readFileSync(tidyLogPath(sandbox.home), "utf8")).toContain(line);
    // The worktree step did not run, so the worktree stays.
    expect(existsSync(sandbox.worktrees.merged)).toBe(true);
  });

  it("performs the plan: containers first, then the worktree, and only the selected PID", async () => {
    const host = stubHost();
    const tidyPlan = await plan(inputs, host);
    calls.length = 0;

    const outcome = await apply(tidyPlan, inputs, host);

    expect(outcome.failures).toBe(0);
    expect(existsSync(sandbox.worktrees.merged)).toBe(false);
    expect(sandbox.git(sandbox.main, "worktree", "list")).not.toContain("merged");
    const dockerRemove = calls.indexOf(
      `docker --host ${LOCAL_ENDPOINT} rm --force --volumes c-merged`,
    );
    const worktreeRemove = calls.indexOf(
      `git -C ${sandbox.main} worktree remove -- ${sandbox.worktrees.merged}`,
    );
    expect(dockerRemove).toBeGreaterThanOrEqual(0);
    expect(worktreeRemove).toBeGreaterThan(dockerRemove);
    expect(calls.some((call) => call.includes("--force") && call.startsWith("git "))).toBe(false);
    expect(calls).toContain(`docker --host ${LOCAL_ENDPOINT} rm --force --volumes c-gone`);
    expect(calls.some((call) => call.includes("c-other") || call.includes("c-wip"))).toBe(false);
    for (const call of dockerCalls()) {
      expect(call.startsWith(`docker --host ${LOCAL_ENDPOINT} `)).toBe(true);
    }

    const { signal } = await wipOrphanExit;
    if (POSIX) expect(signal).toBe("SIGTERM");
    expect(srvOrphan.exitCode).toBeNull();
    expect(srvOrphan.signalCode).toBeNull();
    expect(busyChild.exitCode).toBeNull();
    expect(busyChild.signalCode).toBeNull();

    expect(existsSync(join(sandbox.scratchRoot, "old-ab12"))).toBe(false);
    expect(existsSync(join(sandbox.scratchRoot, "fresh-cd34"))).toBe(true);
    const log = readFileSync(tidyLogPath(sandbox.home), "utf8");
    expect(log).toContain(`removed worktree ${sandbox.worktrees.merged} with 1 container`);
    expect(log).toMatch(/^\d{4}-\d{2}-\d{2}T\S+ stopped process /m);
  });

  it("runs stop-containers and remove-containers concurrently in deterministic order and cleans networks per project", async () => {
    const quiet = quietInputs("batch-containers");
    const bothStopped = Deferred.makeUnsafe<void>();
    const bothRemoved = Deferred.makeUnsafe<void>();
    let stopStarted = 0;
    let rmStarted = 0;
    const recorded: Array<string> = [];
    const base = stubHost();
    const host: TidyHost = {
      ...base,
      docker: (args) =>
        Effect.gen(function* () {
          const line = `docker ${args.join(" ")}`;
          recorded.push(line);
          if (args[2] === "stop") {
            stopStarted += 1;
            if (stopStarted === 2) yield* Deferred.succeed(bothStopped, undefined);
            yield* Deferred.await(bothStopped);
            if (args[3] === "c-stop-1") {
              yield* Effect.yieldNow;
              yield* Effect.yieldNow;
            }
            return ok();
          }
          if (args[2] === "rm") {
            rmStarted += 1;
            if (rmStarted === 2) yield* Deferred.succeed(bothRemoved, undefined);
            yield* Deferred.await(bothRemoved);
            if (args[5] === "c-rm-1") {
              yield* Effect.yieldNow;
              yield* Effect.yieldNow;
            }
            return ok();
          }
          if (args[2] === "network" && args[3] === "ls") {
            const filter = args[6] ?? "";
            if (filter.endsWith("=proj-a")) return ok("net-1\n");
            if (filter.endsWith("=proj-b")) return ok("net-2\n");
            return ok("");
          }
          return ok();
        }),
    };

    const outcome = await apply(
      planOf([
        {
          kind: "stop-containers",
          project: "proj-s1",
          workingDir: join(quiet.worktreeRoot, "s1"),
          ids: ["c-stop-1"],
          reason: "idle 30 h",
        },
        {
          kind: "stop-containers",
          project: "proj-s2",
          workingDir: join(quiet.worktreeRoot, "s2"),
          ids: ["c-stop-2"],
          reason: "idle 30 h",
        },
        {
          kind: "remove-containers",
          project: "proj-a",
          workingDir: join(quiet.worktreeRoot, "r1"),
          ids: ["c-rm-1"],
          reason: "directory is gone",
        },
        {
          kind: "remove-containers",
          project: "proj-b",
          workingDir: join(quiet.worktreeRoot, "r2"),
          ids: ["c-rm-2"],
          reason: "directory is gone",
        },
      ]),
      quiet,
      host,
    );

    expect(outcome.failures).toBe(0);
    expect(outcome.lines).toEqual([
      `stopped 1 container of proj-s1 in ${join(quiet.worktreeRoot, "s1")}`,
      `stopped 1 container of proj-s2 in ${join(quiet.worktreeRoot, "s2")}`,
      `removed 1 container of proj-a in ${join(quiet.worktreeRoot, "r1")}`,
      `removed 1 container of proj-b in ${join(quiet.worktreeRoot, "r2")}`,
    ]);
    const networkLsCalls = recorded.filter((call) => call.includes(" network ls "));
    const networkRmCalls = recorded.filter((call) => call.includes(" network rm "));
    expect(networkLsCalls.sort()).toEqual([
      `docker --host ${LOCAL_ENDPOINT} network ls -q --filter label=com.docker.compose.project=proj-a`,
      `docker --host ${LOCAL_ENDPOINT} network ls -q --filter label=com.docker.compose.project=proj-b`,
    ]);
    expect(networkRmCalls.sort()).toEqual([
      `docker --host ${LOCAL_ENDPOINT} network rm net-1`,
      `docker --host ${LOCAL_ENDPOINT} network rm net-2`,
    ]);
  });

  it("removes the first project's networks before an interrupt during the second container removal", async () => {
    const quiet = quietInputs("interrupt-remove-containers");
    const firstNetworksRemoved = Deferred.makeUnsafe<void>();
    const secondRmStarted = Deferred.makeUnsafe<void>();
    const released = Deferred.makeUnsafe<void>();
    const recorded: Array<string> = [];
    const base = stubHost();
    const host: TidyHost = {
      ...base,
      docker: (args) =>
        Effect.gen(function* () {
          const line = `docker ${args.join(" ")}`;
          recorded.push(line);
          if (args[2] === "rm" && args[5] === "c-rm-2") {
            yield* Deferred.succeed(secondRmStarted, undefined);
            yield* Deferred.await(released);
            return ok();
          }
          if (args[2] === "network" && args[3] === "ls") {
            return ok("net-1\n");
          }
          if (args[2] === "network" && args[3] === "rm") {
            yield* Deferred.succeed(firstNetworksRemoved, undefined);
            return ok();
          }
          return ok();
        }),
    };
    const tidyPlan = planOf([
      {
        kind: "remove-containers",
        project: "proj-a",
        workingDir: join(quiet.worktreeRoot, "r1"),
        ids: ["c-rm-1"],
        reason: "directory is gone",
      },
      {
        kind: "remove-containers",
        project: "proj-b",
        workingDir: join(quiet.worktreeRoot, "r2"),
        ids: ["c-rm-2"],
        reason: "directory is gone",
      },
    ]);
    const printed: Array<string> = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => void printed.push(String(line)));
    const fiber = Effect.runFork(
      applyTidy(tidyPlan, quiet, host).pipe(Effect.provide(BunServices.layer)),
    );
    const bound = Symbol("bound");
    try {
      const ready = await Promise.race([
        Effect.runPromise(
          Effect.all([Deferred.await(firstNetworksRemoved), Deferred.await(secondRmStarted)], {
            concurrency: "unbounded",
          }),
        ).then(() => "ready" as const),
        Effect.runPromise(Fiber.await(fiber)).then(() => "ended" as const),
        sleep(3_000, bound),
      ]);
      expect(ready).toBe("ready");
      expect(
        await Promise.race([Effect.runPromise(Fiber.interrupt(fiber)), sleep(3_000, bound)]),
      ).not.toBe(bound);
    } finally {
      Deferred.doneUnsafe(released, Effect.void);
      await Promise.race([Effect.runPromise(Fiber.interrupt(fiber)), sleep(3_000)]);
      vi.mocked(console.log).mockRestore();
    }

    expect(recorded).toContain(`docker --host ${LOCAL_ENDPOINT} network rm net-1`);
    expect(printed).toEqual([`removed 1 container of proj-a in ${join(quiet.worktreeRoot, "r1")}`]);
  });

  it("still cleans other projects' networks when one project's network ls fails", async () => {
    const quiet = quietInputs("network-ls-partial-fail");
    const recorded: Array<string> = [];
    const base = stubHost();
    const host: TidyHost = {
      ...base,
      docker: (args) =>
        Effect.sync(() => {
          recorded.push(`docker ${args.join(" ")}`);
          if (args[2] === "network" && args[3] === "ls") {
            const filter = args[6] ?? "";
            if (filter.endsWith("=proj-a")) {
              return { code: 1, stdout: "", stderr: "network ls failed", missing: false };
            }
            if (filter.endsWith("=proj-b")) return ok("net-b\n");
          }
          return ok();
        }),
    };

    const outcome = await apply(
      planOf([
        {
          kind: "remove-containers",
          project: "proj-a",
          workingDir: join(quiet.worktreeRoot, "r1"),
          ids: ["c-rm-1"],
          reason: "directory is gone",
        },
        {
          kind: "remove-containers",
          project: "proj-b",
          workingDir: join(quiet.worktreeRoot, "r2"),
          ids: ["c-rm-2"],
          reason: "directory is gone",
        },
      ]),
      quiet,
      host,
    );

    expect(outcome.failures).toBe(0);
    expect(recorded).toContain(`docker --host ${LOCAL_ENDPOINT} network rm net-b`);
  });

  it("preserves original action order for interleaved multi-repo worktrees and runs per-repo prune after its removals", async () => {
    const quiet = quietInputs("interleaved-worktrees");
    const repoA = join(quiet.home, "repo-a");
    const repoB = join(quiet.home, "repo-b");
    const a1 = join(quiet.worktreeRoot, "a1");
    const b1 = join(quiet.worktreeRoot, "b1");
    const a2 = join(quiet.worktreeRoot, "a2");
    const bDone = Deferred.makeUnsafe<void>();
    const gitCalls: Array<string> = [];
    const base = stubHost();
    const host: TidyHost = {
      ...base,
      git: (args) =>
        Effect.gen(function* () {
          if (args[2] === "worktree" && args[3] === "remove" && args[5] === a1) {
            yield* Deferred.await(bDone);
          }
          gitCalls.push(`git ${args.join(" ")}`);
          if (args[2] === "worktree" && args[3] === "prune" && args[1] === repoB) {
            yield* Deferred.succeed(bDone, undefined);
          }
          return ok();
        }),
    };

    const outcome = await apply(
      planOf([
        {
          kind: "remove-worktree",
          path: a1,
          repo: repoA,
          containerIds: [],
          projects: [],
          reason: "merged into origin/main, idle 48 h",
        },
        {
          kind: "remove-worktree",
          path: b1,
          repo: repoB,
          containerIds: [],
          projects: [],
          reason: "merged into origin/main, idle 48 h",
        },
        {
          kind: "remove-worktree",
          path: a2,
          repo: repoA,
          containerIds: [],
          projects: [],
          reason: "merged into origin/main, idle 48 h",
        },
      ]),
      quiet,
      host,
    );

    expect(outcome.failures).toBe(0);
    expect(outcome.lines).toEqual([
      `removed worktree ${a1}`,
      `removed worktree ${b1}`,
      `removed worktree ${a2}`,
    ]);
    const idxA1 = gitCalls.indexOf(`git -C ${repoA} worktree remove -- ${a1}`);
    const idxA2 = gitCalls.indexOf(`git -C ${repoA} worktree remove -- ${a2}`);
    const idxPruneA = gitCalls.indexOf(`git -C ${repoA} worktree prune`);
    const idxB1 = gitCalls.indexOf(`git -C ${repoB} worktree remove -- ${b1}`);
    const idxPruneB = gitCalls.indexOf(`git -C ${repoB} worktree prune`);
    expect(idxA1).toBeGreaterThanOrEqual(0);
    expect(idxA2).toBeGreaterThan(idxA1);
    expect(idxPruneA).toBeGreaterThan(idxA2);
    expect(idxB1).toBeGreaterThanOrEqual(0);
    expect(idxPruneB).toBeGreaterThan(idxB1);
  });

  it("prints unfinished worktree container lines in deterministic original action order on interrupt", async () => {
    const quiet = quietInputs("unfinished-order");
    const repoA = join(quiet.home, "repo-a");
    const repoB = join(quiet.home, "repo-b");
    const a1 = join(quiet.worktreeRoot, "a1");
    const b1 = join(quiet.worktreeRoot, "b1");
    const bEnteredCleanup = Deferred.makeUnsafe<void>();
    const aEnteredCleanup = Deferred.makeUnsafe<void>();
    const released = Deferred.makeUnsafe<void>();
    const base = stubHost();
    const host: TidyHost = {
      ...base,
      docker: (args) =>
        Effect.gen(function* () {
          if (args[2] === "rm" && args[5] === "c-a1") {
            yield* Deferred.await(bEnteredCleanup);
            return ok();
          }
          if (args[2] === "network" && args[3] === "ls") {
            const filter = args[6] ?? "";
            if (filter.endsWith("=proj-b")) {
              yield* Deferred.succeed(bEnteredCleanup, undefined);
              yield* Deferred.await(released);
              return ok("");
            }
            if (filter.endsWith("=proj-a")) {
              yield* Deferred.succeed(aEnteredCleanup, undefined);
              yield* Deferred.await(released);
              return ok("");
            }
          }
          return ok();
        }),
    };
    const tidyPlan = planOf([
      {
        kind: "remove-worktree",
        path: a1,
        repo: repoA,
        containerIds: ["c-a1"],
        projects: ["proj-a"],
        reason: "merged into origin/main, idle 48 h",
      },
      {
        kind: "remove-worktree",
        path: b1,
        repo: repoB,
        containerIds: ["c-b1"],
        projects: ["proj-b"],
        reason: "merged into origin/main, idle 48 h",
      },
    ]);
    const printed: Array<string> = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => void printed.push(String(line)));
    const fiber = Effect.runFork(
      applyTidy(tidyPlan, quiet, host).pipe(Effect.provide(BunServices.layer)),
    );
    const bound = Symbol("bound");
    try {
      const ready = await Promise.race([
        Effect.runPromise(
          Effect.all([Deferred.await(aEnteredCleanup), Deferred.await(bEnteredCleanup)], {
            concurrency: "unbounded",
          }),
        ).then(() => "ready" as const),
        Effect.runPromise(Fiber.await(fiber)).then(() => "ended" as const),
        sleep(3_000, bound),
      ]);
      expect(ready).toBe("ready");
      expect(
        await Promise.race([Effect.runPromise(Fiber.interrupt(fiber)), sleep(3_000, bound)]),
      ).not.toBe(bound);
    } finally {
      Deferred.doneUnsafe(released, Effect.void);
      await Promise.race([Effect.runPromise(Fiber.interrupt(fiber)), sleep(3_000)]);
      vi.mocked(console.log).mockRestore();
    }

    const lineA = `removed 1 container of worktree ${a1}`;
    const lineB = `removed 1 container of worktree ${b1}`;
    expect(printed).toEqual([lineA, lineB]);
    const log = readFileSync(tidyLogPath(quiet.home), "utf8");
    expect(log.indexOf(lineA)).toBeGreaterThanOrEqual(0);
    expect(log.indexOf(lineB)).toBeGreaterThan(log.indexOf(lineA));
  });
});

// ------------------------------------------------------ spawned CLI cases ----

/**
 * Spawned `docks-kit tidy` runs. Each case has one fixture root in the system
 * temporary folder with the working folder, the home, the Bun caches, and a
 * stub folder that is the whole PATH of the CLI on POSIX: `ps`, which prints
 * valid rows only for its parent process (the CLI, which `joinRows` drops as
 * its own process), `lsof`, which prints nothing, and the stubs or the links
 * to the real tools that a case needs. No case puts a real `docker` on it.
 * On Windows a `--repo` case adds the folder of the real `git`.
 *
 * The self-signal preload of the CLI (`cli/test/lib/signalSelfPreload.ts`)
 * publishes its pid record before the CLI entry runs. A signal case asks the
 * CLI to raise SIGTERM on itself through the request file that the preload
 * watches; the test itself signals no process. The CLI then stops its
 * running child with SIGTERM to its process group. Each stub run holds a
 * ticket in the root while it runs and renames it to its exit record on
 * every exit path. A waiting
 * stub reads the pid record of its CLI once and ends on its own once that CLI
 * is gone, once the teardown writes the release file of the root, or after a
 * hard lifetime past every bound of the case. On the SIGTERM of its CLI it
 * writes its pid into its acknowledgment file and waits until the test opens
 * the barrier of the root (or the teardown writes the release file). A
 * root goes only after the CLI has exited and the ticket folder could be
 * closed with a non-recursive `rmdir`, which fails while a stub holds a
 * ticket; after it, no stub can start its body there.
 */
const SIGNAL_PRELOAD = join(REPO_DIR, "cli", "test", "lib", "signalSelfPreload.ts");
/** The hard lifetime of a waiting stub, past the exit bound and the case timeout. */
const STUB_MAX_LIFETIME_MS = 90_000;
/** How long a signalled CLI may take to exit; a wait for a waiting stub would never end. */
const EXIT_BOUND_MS = 10_000;
/** How long the teardown waits for the CLI and the stubs of a root. */
const TEARDOWN_BOUND_MS = 10_000;
/** The size that the `du` stubs print for a path that they do not measure, in KiB. */
const STUB_DU_KB = 4;

interface Ending {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

interface Launch {
  readonly ended: Promise<Ending>;
  readonly stdout: () => string;
  readonly stderr: () => string;
  readonly running: () => boolean;
}

interface Fixture {
  readonly root: string;
  readonly work: string;
  readonly home: string;
  readonly stubs: string;
  readonly tickets: string;
  readonly records: string;
  readonly request: string;
  /** Written by the teardown: every waiting stub of the root then exits. */
  readonly release: string;
  /** Written by a case: a waiting stub that its CLI stopped then exits. */
  readonly barrier: string;
  readonly env: Record<string, string>;
  readonly launches: Array<Launch>;
}

const caseFixtures = new Set<Fixture>();

/** The real path of the tool `name` on the PATH of the test run. */
function realTool(name: string): string {
  const names = POSIX ? [name] : [`${name}.exe`, `${name}.cmd`];
  for (const directory of (process.env["PATH"] ?? "").split(delimiter)) {
    if (directory === "") continue;
    for (const candidate of names.map((file) => join(directory, file))) {
      if (existsSync(candidate)) return realpathSync(candidate);
    }
  }
  throw new Error(`${name} is not on PATH`);
}

function shQuote(text: string): string {
  return `'${text.replaceAll("'", `'\\''`)}'`;
}

function makeFixture(): Fixture {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "docks-kit-tidy-fixture-")));
  const folder = (name: string): string => join(root, name);
  const fixture: Fixture = {
    root,
    work: folder("work"),
    home: folder("home"),
    stubs: folder("stubs"),
    tickets: folder("active"),
    records: folder("stub-records"),
    request: folder("signal-request"),
    release: folder("release-stubs"),
    barrier: folder("barrier"),
    env: {
      HOME: folder("home"),
      USERPROFILE: folder("home"),
      XDG_DATA_HOME: "",
      PATH: folder("stubs"),
      LC_ALL: "C",
      BUN_INSTALL_CACHE_DIR: folder("bun-cache"),
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: folder("bun-transpiler"),
      SIGNAL_REQUEST_FILE: folder("signal-request"),
      [PID_RECORD_ENV]: folder("cli.pid"),
    },
    launches: [],
  };
  for (const name of ["work", "home", "stubs", "active", "stub-records"]) {
    mkdirSync(folder(name), { mode: 0o700 });
  }
  caseFixtures.add(fixture);
  return fixture;
}

/**
 * A POSIX stub `name` whose sh `body` runs while it holds a ticket of the
 * root. `before` runs first, without a ticket, for a branch that hands the
 * run to another program with `exec`. Every path is quoted, and the exit trap
 * calls a function, so a path may hold any character. From its ticket to its
 * exit the stub ignores SIGHUP, SIGINT, and SIGTERM: the stop of its CLI
 * signals the whole group, which would otherwise end the shell after it took
 * the ticket but before its exit trap was set, or end the `mv` of that trap,
 * and leave the ticket. A `body` therefore ends on its own, at once.
 */
function writeShStub(fixture: Fixture, name: string, body: string, before = ""): void {
  const path = join(fixture.stubs, name);
  writeFileSync(
    path,
    `#!/bin/sh
${before}
trap '' HUP INT TERM
ticket=${shQuote(join(fixture.tickets, name))}-$$
record=${shQuote(join(fixture.records, name))}-$$.exited
if ! (set -C; : > "$ticket") 2>/dev/null; then exit 1; fi
release_ticket() { ${shQuote(realTool("mv"))} -f "$ticket" "$record"; }
trap release_ticket EXIT
${body}
`,
  );
  chmodSync(path, 0o755);
}

/**
 * The Bun runner of a waiting stub: it takes its ticket, reads the pid record
 * of its CLI once, asks the CLI to raise SIGTERM on itself through the request
 * file, and waits until that CLI is gone or is no longer its parent, until the
 * release file exists, or until its hard lifetime ends. On a SIGTERM it
 * writes its pid into `stopped-<name>` of the root and waits until the
 * barrier or the release file exists. Its exit record is the renamed ticket.
 */
function writeWaitingRunner(fixture: Fixture): string {
  const runner = join(fixture.stubs, "waiting-stub.mjs");
  writeFileSync(
    runner,
    `import { closeSync, existsSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
const name = process.argv[2]
const ticket = join(${JSON.stringify(fixture.tickets)}, \`\${name}-\${process.pid}\`)
try {
  closeSync(openSync(ticket, "wx"))
} catch (error) {
  process.stderr.write(\`waiting stub: no ticket in a closed fixture: \${String(error)}\\n\`)
  process.exit(1)
}
process.on("exit", () => {
  try {
    renameSync(ticket, join(${JSON.stringify(fixture.records)}, \`\${name}-\${process.pid}.exited\`))
  } catch (error) {
    process.stderr.write(\`waiting stub: the ticket \${ticket} stays: \${String(error)}\\n\`)
  }
})
setTimeout(() => process.exit(1), ${STUB_MAX_LIFETIME_MS})
// The CLI published its pid record before its entry ran, so before it started this stub.
let cli
try {
  const text = readFileSync(process.env[${JSON.stringify(PID_RECORD_ENV)}], "utf8").trim()
  if (/^\\d+$/.test(text) && Number(text) > 0) cli = Number(text)
} catch (error) {
  process.stderr.write(\`waiting stub: \${String(error)}\\n\`)
}
if (cli === undefined) {
  process.stderr.write("waiting stub: no valid pid record of its CLI\\n")
  process.exit(1)
}
const done = () => {
  if (existsSync(${JSON.stringify(fixture.release)}) || process.ppid !== cli) return true
  try {
    process.kill(cli, 0)
    return false
  } catch {
    return true
  }
}
if (done()) process.exit(0)
// The stop of the CLI: acknowledge it, then wait at the barrier of the test.
process.on("SIGTERM", () => {
  writeFileSync(join(${JSON.stringify(fixture.root)}, \`stopped-\${name}\`), String(process.pid))
  setInterval(() => {
    if (existsSync(${JSON.stringify(fixture.barrier)}) || existsSync(${JSON.stringify(fixture.release)})) process.exit(0)
  }, 20)
})
// The CLI raises the signal on itself; the request appears whole, by rename.
const request = process.env["SIGNAL_REQUEST_FILE"]
writeFileSync(\`\${request}.pending\`, "SIGTERM")
renameSync(\`\${request}.pending\`, request)
// A watch, not a delay: the stub waits until its CLI ends or the teardown releases it.
setInterval(() => {
  if (done()) process.exit(0)
}, 50)
`,
  );
  return runner;
}

/** The `ps` and `lsof` stubs of every POSIX case. */
function writeProcessStubs(fixture: Fixture): void {
  writeShStub(
    fixture,
    "ps",
    `case "$*" in
  *"pid=,comm="*) printf '%s bun\\n' "$PPID" ;;
  *"etimes="*) printf '%s 1 60 1024 bun tidy\\n' "$PPID" ;;
  *) printf '%s 1 01:00 1024 bun tidy\\n' "$PPID" ;;
esac`,
  );
  writeShStub(fixture, "lsof", ":");
}

/**
 * A `du` stub that runs the real `du` for `measured`, inside its ticket and
 * with its exit status, and prints `STUB_DU_KB` for any other path.
 */
function writeMeasuringDu(fixture: Fixture, measured: string): void {
  writeShStub(
    fixture,
    "du",
    `for arg in "$@"; do
  if [ "$arg" = ${shQuote(measured)} ]; then
    ${shQuote(realTool("du"))} "$@"
    exit $?
  fi
done
shift
if [ "$1" = "--" ]; then shift; fi
for arg in "$@"; do
  printf '${STUB_DU_KB}\\t%s\\n' "$arg"
done`,
  );
}

/** A `du` stub that waits on `waitPath` and prints `STUB_DU_KB` for any other path. */
function writeWaitingDu(fixture: Fixture, waitPath: string): void {
  const runner = writeWaitingRunner(fixture);
  writeShStub(
    fixture,
    "du",
    `shift
if [ "$1" = "--" ]; then shift; fi
for arg in "$@"; do
  printf '${STUB_DU_KB}\\t%s\\n' "$arg"
done`,
    `for arg in "$@"; do if [ "$arg" = ${shQuote(waitPath)} ]; then exec ${shQuote(process.execPath)} ${shQuote(runner)} du-wait "$@"; fi; done`,
  );
}

/**
 * The PATH of a CLI that needs the real `git`: on POSIX, the stub folder with
 * a link to it; on Windows, where a link needs a privilege, the stub folder
 * and the folder of the real `git`.
 */
function pathWithGit(fixture: Fixture): string {
  const git = realTool("git");
  if (!POSIX) return `${fixture.stubs}${delimiter}${dirname(git)}`;
  symlinkSync(git, join(fixture.stubs, "git"));
  return fixture.stubs;
}

/** Start `docks-kit tidy <args>` in the fixture with the self-signal preload and `preloads`. */
function launchTidy(
  fixture: Fixture,
  args: ReadonlyArray<string>,
  options: {
    readonly preloads?: ReadonlyArray<string>;
    readonly env?: Record<string, string>;
  } = {},
): Launch {
  // The entry may come relative from DOCKS_KIT_TEST_CLI_ENTRY; the CLI runs in the fixture folder.
  const entry = resolve(cliEntry());
  // A preload that wraps `node:fs` goes first: Bun fixes the ESM bindings of
  // `node:fs` at its first ESM import, and the self-signal preload makes one.
  const preloads = [...(options.preloads ?? []), SIGNAL_PRELOAD];
  const child = spawn(
    BUN_RUNTIME,
    [
      "--no-env-file",
      ...preloads.flatMap((preload) => ["--preload", preload]),
      entry,
      "tidy",
      ...args,
    ],
    {
      cwd: fixture.work,
      env: childEnv({ ...fixture.env, ...options.env }),
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  return track(fixture, child);
}

/** Follow `child`, a process that this test spawned, as a launch of `fixture`. */
function track(fixture: Fixture, child: ChildProcessByStdio<null, Readable, Readable>): Launch {
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  const closed = Promise.withResolvers<Ending>();
  child.once("close", (code, signal) => closed.resolve({ code, signal }));
  child.once("error", () => closed.resolve({ code: null, signal: null }));
  const ended = closed.promise;
  let open = true;
  void ended.then(() => {
    open = false;
  });
  const launch: Launch = {
    ended,
    stdout: () => stdout,
    stderr: () => stderr,
    running: () => open,
  };
  fixture.launches.push(launch);
  return launch;
}

/** The ending of `run`, or `timed out` when it runs past `boundMs`. */
async function endingWithin(run: Launch, boundMs: number): Promise<Ending | "timed out"> {
  const { promise, resolve: timeOut } = Promise.withResolvers<"timed out">();
  // The bound only caps a CLI that waits; a prompt exit resolves first.
  const timer = setTimeout(() => timeOut("timed out"), Math.max(0, boundMs));
  try {
    return await Promise.race([run.ended, promise]);
  } finally {
    clearTimeout(timer);
  }
}

/** Wait until the request file asks for SIGTERM; fail when the CLI ends first. */
async function signalRequested(fixture: Fixture, run: Launch): Promise<void> {
  const deadline = performance.now() + SPAWN_TIMEOUT_MS / 2;
  const asked = (): boolean =>
    existsSync(fixture.request) && readFileSync(fixture.request, "utf8").trim() === "SIGTERM";
  while (!asked()) {
    if (!run.running()) {
      throw new Error(`the CLI ended before it asked for a signal: ${run.stdout()}${run.stderr()}`);
    }
    if (performance.now() > deadline) throw new Error("no signal request appeared");
    await sleep(20);
  }
}

/**
 * Wait until the CLI stopped the waiting stub `name` and the stub
 * acknowledged it, check that the CLI still runs, then open the barrier.
 * Return the pid of the stub.
 */
async function stopAcknowledged(fixture: Fixture, run: Launch, name: string): Promise<number> {
  const deadline = performance.now() + SPAWN_TIMEOUT_MS / 2;
  const acknowledgment = join(fixture.root, `stopped-${name}`);
  while (!existsSync(acknowledgment) || readFileSync(acknowledgment, "utf8") === "") {
    if (!run.running()) {
      throw new Error(`the CLI ended before it stopped ${name}: ${run.stdout()}${run.stderr()}`);
    }
    if (performance.now() > deadline) throw new Error(`${name} got no stop`);
    await sleep(20);
  }
  // The CLI waits for its stopped child.
  expect(run.running()).toBe(true);
  writeFileSync(fixture.barrier, "");
  return Number(readFileSync(acknowledgment, "utf8"));
}

/** The exit records of the waiting stub `name`. */
function exitRecords(fixture: Fixture, name: string): Array<string> {
  return readdirSync(fixture.records).filter(
    (record) => record.startsWith(`${name}-`) && record.endsWith(".exited"),
  );
}

/**
 * Release every waiting stub of the fixture through its release file, wait
 * until every launch of the fixture has ended and its ticket folder can be
 * closed, then remove the root. It sends no signal. Return a problem line
 * when the root stays.
 */
async function removeFixture(fixture: Fixture): Promise<string | undefined> {
  const deadline = performance.now() + TEARDOWN_BOUND_MS;
  writeFileSync(fixture.release, "");
  for (const run of fixture.launches) {
    if ((await endingWithin(run, deadline - performance.now())) === "timed out") {
      return `a CLI of ${fixture.root} did not exit; the root stays`;
    }
  }
  for (;;) {
    try {
      // It fails while a stub holds a ticket; after it, no ticket can be created.
      rmdirSync(fixture.tickets);
      break;
    } catch (error) {
      // Only this teardown closes the folder, so a missing folder proves no closure.
      if (errnoCode(error) === "ENOENT") {
        return `the ticket folder of ${fixture.root} is gone; the root stays`;
      }
      if (performance.now() > deadline) {
        return `a stub of ${fixture.root} still holds a ticket; the root stays`;
      }
      await sleep(20);
    }
  }
  rmSync(fixture.root, { recursive: true, force: true });
  return undefined;
}

afterEach(async () => {
  const problems: Array<string> = [];
  for (const fixture of caseFixtures) {
    const problem = await removeFixture(fixture);
    if (problem !== undefined) problems.push(problem);
  }
  caseFixtures.clear();
  if (problems.length > 0) throw new Error(`teardown:\n${problems.join("\n")}`);
}, TEARDOWN_BOUND_MS * 3);

/** The lines of the report section `title`, up to the next section. */
function reportSection(stdout: string, title: string): Array<string> {
  const lines = stdout.split("\n");
  const start = lines.indexOf(`== ${title}`);
  if (start < 0) return [];
  const end = lines.findIndex((line, index) => index > start && line.startsWith("== "));
  return lines.slice(start + 1, end < 0 ? undefined : end);
}

describe("spawned docks-kit tidy", () => {
  it(
    "lists a seeded idle scratch entry",
    async () => {
      const fixture = makeFixture();
      if (POSIX) writeProcessStubs(fixture);
      const entry = join(scratchRoot(fixture.home), "idle-entry");
      seedScratchEntry(entry);

      const run = launchTidy(fixture, []);

      expect(await run.ended).toEqual({ code: 0, signal: null });
      const lines = run.stdout().split("\n");
      if (POSIX) {
        expect(lines).toContain(`remove scratch ${entry}: idle 8 d`);
        expect(lines).toContain(
          "Dry run: 1 actions. Run 'docks-kit tidy --apply' to perform them.",
        );
      } else {
        // Windows has no tidy process list, so the entry stays.
        expect(lines).toContain(`keep scratch ${entry}: process list unavailable`);
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it.skipIf(!POSIX)(
    "keeps a scratch entry whose root becomes a file between the plan and the apply, and exits 0",
    async () => {
      // Skipped on Windows: it has no tidy process list, and libuv maps ENOTDIR to ENOENT.
      const fixture = makeFixture();
      writeProcessStubs(fixture);
      const root = scratchRoot(fixture.home);
      const entry = join(root, "idle-entry");
      seedScratchEntry(entry);
      const preload = join(fixture.root, "root-to-file.mjs");
      writeFileSync(preload, ROOT_TO_FILE_PRELOAD);

      const run = launchTidy(fixture, ["--apply"], {
        preloads: [preload],
        env: { TIDY_RACE_ENTRY: entry },
      });

      expect(await run.ended).toEqual({ code: 0, signal: null });
      const lines = run.stdout().split("\n");
      expect(lines).toContain(`remove scratch ${entry}: idle 8 d`);
      expect(lines).toContain(`kept scratch ${entry}: cannot check ${entry}: ENOTDIR`);
      expect(existsSync(join(`${root}.moved`, "idle-entry"))).toBe(true);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "prints the measured entry of a seeded .npm folder in the package cache section of --report",
    async () => {
      const fixture = makeFixture();
      const npm = join(fixture.home, ".npm");
      mkdirSync(npm);
      // A cache that `du` measures above 0.0 MB, the size of the stub answer. Its bytes come
      // from a seeded generator: the same on every run, and no file system can compress them.
      const content = Buffer.alloc(1024 * 1024);
      let state = 0x2545f491;
      for (let index = 0; index < content.length; index += 1) {
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        content[index] = state & 0xff;
      }
      writeFileSync(join(npm, "content.bin"), content);
      if (POSIX) {
        writeProcessStubs(fixture);
        writeMeasuringDu(fixture, npm);
      }

      const run = launchTidy(fixture, ["--report"]);

      expect(await run.ended).toEqual({ code: 0, signal: null });
      if (POSIX) {
        // The report formats KiB below 1 GiB as MB with one decimal.
        const megabytes = (kb: number): string => `${(kb / 1024).toFixed(1)} MB`;
        const measured = spawnSync(realTool("du"), ["-sk", npm], { encoding: "utf8" });
        const expected = megabytes(Number.parseInt(measured.stdout, 10));
        expect(expected).not.toBe(megabytes(0));
        expect(expected).not.toBe(megabytes(STUB_DU_KB));
        const caches = reportSection(run.stdout(), "Package and tool caches");
        expect(caches.filter((line) => line.endsWith(`  ${npm}`))).toEqual([`${expected}  ${npm}`]);
        expect(caches).toContain("hint: npm cache verify");
      } else {
        expect(reportSection(run.stdout(), "Report")).toContain(
          "docks-kit tidy --report supports Linux and macOS",
        );
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "prints the error and exits 2 for a --repo folder that is not a git repository",
    async () => {
      const fixture = makeFixture();
      const folder = join(fixture.work, "plain");
      mkdirSync(folder);

      const run = launchTidy(fixture, ["--repo", folder], { env: { PATH: pathWithGit(fixture) } });

      expect(await run.ended).toEqual({ code: 2, signal: null });
      expect(run.stderr()).toContain(`--repo ${folder} is not a git repository`);
      expect(run.stdout()).toBe("");
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "plans the worktrees of a --repo folder that is a git repository",
    async () => {
      const fixture = makeFixture();
      if (POSIX) writeProcessStubs(fixture);
      const repository = join(fixture.work, "repository");
      runGit(fixture.work, ["init", "-q", repository]);

      const run = launchTidy(fixture, ["--repo", repository], {
        env: { PATH: pathWithGit(fixture) },
      });

      expect(await run.ended).toEqual({ code: 0, signal: null });
      expect(run.stderr()).toBe("");
      // The main worktree is no candidate, so the plan has no action.
      expect(run.stdout().split("\n")).toContain("Nothing to tidy.");
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "prints the held line, exits 0, and changes nothing while another tidy run holds its lock",
    async () => {
      const created = mkdtempSync(join(tmpdir(), "tidy-held-"));
      try {
        const home = realpathSync.native(created);
        // An old scratch entry that an unlocked tidy --apply would remove.
        const scratch = join(kitCacheDir(home), "scratch", "old-entry");
        mkdirSync(scratch, { recursive: true });
        setAge(scratch, 8 * DAY_MS);
        // An empty PATH folder outside the listed home: no real docker is reachable.
        const bin = mkdtempSync(join(tmpdir(), "tidy-held-bin-"));
        const lockPath = tidyApplyLockPath(home);
        const held = tryAcquireKitLock(lockPath, {});
        if (held === undefined) throw new Error(`expected a free lock at ${lockPath}`);
        try {
          const listing = () => readdirSync(home, { recursive: true }).map(String).sort();
          const before = listing();

          const run = spawnSync(BUN_RUNTIME, [cliEntry(), "tidy", "--apply"], {
            cwd: home,
            encoding: "utf8",
            env: childEnv({
              HOME: home,
              USERPROFILE: home,
              XDG_DATA_HOME: "",
              PATH: bin,
            }),
            timeout: SPAWN_TIMEOUT_MS,
          });

          expect(run.status).toBe(0);
          expect(run.stdout.trim()).toBe(`another docks-kit tidy run holds ${lockPath}`);
          expect(listing()).toEqual(before);
        } finally {
          releaseKitLock(held);
          rmSync(bin, { recursive: true, force: true });
        }
      } finally {
        rmSync(created, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  describe.skipIf(!POSIX)(
    "signals (skipped on Windows: process.kill force-terminates the process there instead of delivering the signal)",
    () => {
      it(
        "ends a waiting stub at once, with no signal request, when its recorded CLI has exited",
        async () => {
          const fixture = makeFixture();
          const runner = writeWaitingRunner(fixture);
          // The pid record names a process that has exited: a finished child of this test.
          const finished = spawnSync(
            process.execPath,
            ["-e", "process.stdout.write(String(process.pid))"],
            { encoding: "utf8" },
          );
          writeFileSync(fixture.env[PID_RECORD_ENV], finished.stdout);

          // The stub starts after its CLI has ended; its parent, this test, still runs.
          const stub = track(
            fixture,
            spawn(process.execPath, [runner, "du-wait"], {
              cwd: fixture.work,
              env: childEnv(fixture.env),
              stdio: ["ignore", "pipe", "pipe"],
            }),
          );

          expect(await endingWithin(stub, EXIT_BOUND_MS)).toEqual({ code: 0, signal: null });
          expect(existsSync(fixture.request)).toBe(false);
          expect(exitRecords(fixture, "du-wait")).toHaveLength(1);
        },
        SPAWN_TIMEOUT_MS,
      );

      it(
        "exits 130 on one SIGTERM while a du of --report waits",
        async () => {
          const fixture = makeFixture();
          writeProcessStubs(fixture);
          const npm = join(fixture.home, ".npm");
          mkdirSync(npm);
          writeWaitingDu(fixture, npm);

          const run = launchTidy(fixture, ["--report"]);
          await signalRequested(fixture, run);
          const stub = await stopAcknowledged(fixture, run, "du-wait");

          expect(await endingWithin(run, EXIT_BOUND_MS)).toEqual({ code: 130, signal: null });
          // The CLI ended only after its stopped child.
          expect(processIsAlive(stub)).toBe(false);
          expect(run.stdout()).not.toContain("== Package and tool caches");
          await removeFixtureAfterRecord(fixture, "du-wait");
        },
        SPAWN_TIMEOUT_MS,
      );

      it(
        "exits 130 within the bound on one SIGTERM while docker rm of --apply waits",
        async () => {
          const fixture = makeFixture();
          writeProcessStubs(fixture);
          const worktreeRoot = join(fixture.home, ".local", "share", "agent-worktrees");
          mkdirSync(worktreeRoot, { recursive: true });
          const gone = join(worktreeRoot, "repo", "gone-app");
          const runner = writeWaitingRunner(fixture);
          writeShStub(
            fixture,
            "docker",
            `case "$*" in
  "context inspect"*) printf '%s\\n' ${shQuote(LOCAL_ENDPOINT)} ;;
  *" ps "*) printf 'c-gone\\texited\\tproj-gone\\t%s\\n' ${shQuote(gone)} ;;
esac`,
            `case "$*" in *" rm "*) exec ${shQuote(process.execPath)} ${shQuote(runner)} docker-wait "$@" ;; esac`,
          );

          const run = launchTidy(fixture, ["--apply"]);
          await signalRequested(fixture, run);
          const stub = await stopAcknowledged(fixture, run, "docker-wait");

          expect(await endingWithin(run, EXIT_BOUND_MS)).toEqual({ code: 130, signal: null });
          expect(processIsAlive(stub)).toBe(false);
          expect(run.stdout()).toContain(
            `remove 1 container of proj-gone in ${gone}: directory is gone`,
          );
          // The interrupted removal did not finish, so neither the output nor the log has a step line.
          expect(run.stdout()).not.toContain("removed container");
          const log = tidyLogPath(fixture.home);
          expect(existsSync(log) ? readFileSync(log, "utf8") : "").not.toContain(
            "removed container",
          );
          await removeFixtureAfterRecord(fixture, "docker-wait");
        },
        SPAWN_TIMEOUT_MS,
      );

      it(
        "prints and logs a finished docker rm of --apply when a SIGTERM comes during its network cleanup",
        async () => {
          const fixture = makeFixture();
          writeProcessStubs(fixture);
          const worktreeRoot = join(fixture.home, ".local", "share", "agent-worktrees");
          mkdirSync(worktreeRoot, { recursive: true });
          const gone = join(worktreeRoot, "repo", "gone-app");
          const runner = writeWaitingRunner(fixture);
          writeShStub(
            fixture,
            "docker",
            `case "$*" in
  "context inspect"*) printf '%s\\n' ${shQuote(LOCAL_ENDPOINT)} ;;
  *" ps "*) printf 'c-gone\\texited\\tproj-gone\\t%s\\n' ${shQuote(gone)} ;;
esac`,
            `case "$*" in *" network ls "*) exec ${shQuote(process.execPath)} ${shQuote(runner)} network-wait "$@" ;; esac`,
          );

          const run = launchTidy(fixture, ["--apply"]);
          await signalRequested(fixture, run);
          await stopAcknowledged(fixture, run, "network-wait");

          expect(await endingWithin(run, EXIT_BOUND_MS)).toEqual({ code: 130, signal: null });
          const removed = `removed 1 container of proj-gone in ${gone}`;
          expect(run.stdout()).toContain(removed);
          expect(readFileSync(tidyLogPath(fixture.home), "utf8")).toContain(removed);
          await removeFixtureAfterRecord(fixture, "network-wait");
        },
        SPAWN_TIMEOUT_MS,
      );

      it(
        "removes the scratch entry of --apply --report, then exits 130 on one SIGTERM while a du of the report waits",
        async () => {
          const fixture = makeFixture();
          writeProcessStubs(fixture);
          const entry = join(scratchRoot(fixture.home), "idle-entry");
          seedScratchEntry(entry);
          const npm = join(fixture.home, ".npm");
          mkdirSync(npm);
          writeWaitingDu(fixture, npm);

          const run = launchTidy(fixture, ["--apply", "--report"]);
          await signalRequested(fixture, run);
          const stub = await stopAcknowledged(fixture, run, "du-wait");

          expect(await endingWithin(run, EXIT_BOUND_MS)).toEqual({ code: 130, signal: null });
          expect(processIsAlive(stub)).toBe(false);
          expect(run.stdout().split("\n")).toContain(`removed scratch ${entry}`);
          expect(existsSync(entry)).toBe(false);
          expect(readFileSync(tidyLogPath(fixture.home), "utf8")).toContain(
            `removed scratch ${entry}`,
          );
          await removeFixtureAfterRecord(fixture, "du-wait");
        },
        SPAWN_TIMEOUT_MS,
      );

      /**
       * A test preload of the CLI wraps one file operation: when it is
       * reached, it asks for SIGTERM through the request file and holds the
       * result of that operation until the signal has reached the process.
       * At the recheck of the second entry, the interrupt ends the actions,
       * so that entry stays; at the log rotation, the log step finishes. In
       * both cases the run prints and logs every finished step and exits 130.
       */
      for (const point of ["recheck", "rotation"] as const) {
        it(
          point === "recheck"
            ? "stops the apply on a SIGTERM at the recheck of the second scratch entry, and logs and prints the first"
            : "finishes the log step on a SIGTERM at the log rotation, before the append, and prints every line",
          async () => {
            const fixture = makeFixture();
            writeProcessStubs(fixture);
            const first = join(scratchRoot(fixture.home), "a-entry");
            const second = join(scratchRoot(fixture.home), "b-entry");
            seedScratchEntry(first);
            seedScratchEntry(second);
            const log = tidyLogPath(fixture.home);
            const old = "2026-01-01T00:00:00.000Z removed scratch /old\n".repeat(
              Math.ceil((LOG_ROTATE_BYTES + 1) / 45),
            );
            writeFileSync(log, old);
            const preload = join(fixture.root, "signal-at-file-operation.mjs");
            writeFileSync(preload, FILE_OPERATION_SIGNAL_PRELOAD);

            const run = launchTidy(fixture, ["--apply"], {
              preloads: [preload],
              env: {
                TIDY_SIGNAL_POINT: point,
                TIDY_SIGNAL_TARGET: point === "recheck" ? second : log,
                TIDY_SIGNAL_AFTER_REMOVAL: first,
              },
            });
            await signalRequested(fixture, run);

            expect(await endingWithin(run, EXIT_BOUND_MS)).toEqual({ code: 130, signal: null });
            const finished =
              point === "recheck"
                ? [`removed scratch ${first}`]
                : [`removed scratch ${first}`, `removed scratch ${second}`];
            const lines = run.stdout().split("\n");
            for (const line of finished) expect(lines).toContain(line);
            expect(existsSync(first)).toBe(false);
            expect(existsSync(second)).toBe(point === "recheck");
            if (point === "recheck") expect(lines).not.toContain(`removed scratch ${second}`);
            expect(readFileSync(`${log}.1`, "utf8")).toBe(old);
            const logged = readFileSync(log, "utf8").split("\n").filter(Boolean);
            expect(logged.map((line) => line.replace(/^\S+ /, ""))).toEqual(finished);
          },
          SPAWN_TIMEOUT_MS,
        );
      }
    },
  );
});

/**
 * Wait for the exit record of the waiting stub `name` after the CLI exited;
 * the teardown then closes the ticket folder and removes the root.
 */
async function removeFixtureAfterRecord(fixture: Fixture, name: string): Promise<void> {
  const deadline = performance.now() + TEARDOWN_BOUND_MS;
  while (exitRecords(fixture, name).length === 0) {
    if (performance.now() > deadline) throw new Error(`the ${name} stub recorded no exit`);
    await sleep(20);
  }
}

/**
 * The test preload of the root-to-file race. It wraps `console.log`: at the
 * plan line of the entry `TIDY_RACE_ENTRY`, which the CLI prints before the
 * apply, it moves the scratch root aside to `<root>.moved` and leaves a
 * regular file in its place, so the apply-time check of the entry gives ENOTDIR.
 */
const ROOT_TO_FILE_PRELOAD = `import { renameSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
const entry = process.env["TIDY_RACE_ENTRY"]
const root = dirname(entry)
const log = console.log
let moved = false
console.log = (...args) => {
  if (!moved && typeof args[0] === "string" && args[0].startsWith(\`remove scratch \${entry}:\`)) {
    moved = true
    renameSync(root, \`\${root}.moved\`)
    writeFileSync(root, "")
  }
  return log.apply(console, args)
}
`;

/**
 * The test preload of the deferral cases. `TIDY_SIGNAL_POINT` `recheck`
 * wraps `lstat`: the first `lstat` of `TIDY_SIGNAL_TARGET` after
 * `TIDY_SIGNAL_AFTER_REMOVAL` is gone, which is the apply-time recheck of the
 * second scratch entry. `rotation` wraps `rename`: the rename of
 * `TIDY_SIGNAL_TARGET`, the log, to `tidy.log.1`, so the signal comes between
 * the rotation and the append. At that point it asks for SIGTERM through the
 * request file of `signalSelfPreload.ts` and gives the result of the
 * operation back only once the signal has reached the process.
 */
const FILE_OPERATION_SIGNAL_PRELOAD = `import { createRequire } from "node:module"
const fs = createRequire(import.meta.url)("node:fs")
const point = process.env["TIDY_SIGNAL_POINT"]
const target = process.env["TIDY_SIGNAL_TARGET"]
const removed = process.env["TIDY_SIGNAL_AFTER_REMOVAL"]
let asked = false
const askThenResume = (resume) => {
  asked = true
  process.once("SIGTERM", () => setImmediate(resume))
  const request = process.env["SIGNAL_REQUEST_FILE"]
  fs.writeFileSync(\`\${request}.pending\`, "SIGTERM")
  fs.renameSync(\`\${request}.pending\`, request)
}
if (point === "recheck") {
  const lstat = fs.lstat
  fs.lstat = function (path, ...rest) {
    if (asked || String(path) !== target || fs.existsSync(removed)) return lstat.call(this, path, ...rest)
    const done = rest.pop()
    return lstat.call(this, path, ...rest, (...result) => askThenResume(() => done(...result)))
  }
} else if (point === "rotation") {
  const rename = fs.rename
  fs.rename = function (from, to, done) {
    if (asked || String(from) !== target) return rename.call(this, from, to, done)
    return rename.call(this, from, to, (...result) => askThenResume(() => done(...result)))
  }
}
`;
